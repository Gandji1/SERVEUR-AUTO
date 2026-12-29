/**
 * Installateur, rôle socle, dans un conteneur jetable Ubuntu 26.04 (l'image figée de versions.lock) : installation
 * RÉELLE des paquets aux versions figées (apt), écriture des configurations, deux exécutions, même état.
 * Exigences : ENG-08 (installation rejouable depuis une machine vierge), ENG-01 (versions figées respectées),
 * INF-12 (noms internes : le résolveur du socle accepte la configuration produite), ENG-07 (ce qui n'est pas prouvé
 * ici — démarrage des services par systemd, ports, disques, TPM — reste « non vérifié », voir
 * docs/exploitation/installation.md §6 : un conteneur n'a pas de systemd et ne prouve rien de tel).
 * Ignoré sans Docker ou sans accès au réseau des paquets (SOUVERAIN_SANS_RESEAU=1).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const IMAGE_UBUNTU = (
  /^\[ubuntu\][\s\S]*?^image = (\S+)[\s\S]*?^empreinte = (sha256:[0-9a-f]{64})/m.exec(
    readFileSync(`${R}/versions.lock`, 'utf8'),
  ) ?? []
).slice(1);
const IMAGE = `mirror.gcr.io/library/ubuntu@${IMAGE_UBUNTU[1] as string}`;

const docker = spawnSync('docker', ['info'], { encoding: 'utf8' });
// Les paquets doivent être joignables depuis un conteneur : sinon l'essai est ignoré (jamais déclaré réussi).
const dispo =
  docker.status === 0 &&
  process.env['SOUVERAIN_SANS_RESEAU'] !== '1' &&
  spawnSync('docker', ['run', '--rm', IMAGE, 'sh', '-c', 'apt-get update -qq'], { encoding: 'utf8', timeout: 120_000 })
    .status === 0;
const dossier = mkdtempSync(join(tmpdir(), 'h29-ctn-'));
afterAll(() => {
  rmSync(dossier, { recursive: true, force: true });
});

const D = '$';
const SCRIPT = String.raw`
set +e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 python3-yaml curl ca-certificates iproute2 bind9-dnsutils >/tmp/apt.log 2>&1 || { echo "PREREQUIS-ECHEC"; tail -5 /tmp/apt.log; exit 9; }
cd /depot/infra/installation
./preflight.sh --role socle --laboratoire >/tmp/pre.log 2>&1; echo "PREFLIGHT=$? $(grep VERDICT /tmp/pre.log | head -1)"
etat() { (cd / && find etc/chrony etc/powerdns etc/souverain/socle etc/systemd/resolved.conf.d etc/systemd/system/tangd.socket.d -type f | sort | xargs sha256sum; dpkg-query -W -f='${D}{Package}=${D}{Version}\n' chrony tang clevis pdns-recursor) | sha256sum | cut -c1-16; }
./installer.sh --inventaire /inv/inv.yaml --machine bas-1 --role socle --laboratoire --sans-preflight >/tmp/r1.log 2>&1; echo "RC1=$?"
echo "ETAT1=$(etat)"
./installer.sh --inventaire /inv/inv.yaml --machine bas-1 --role socle --laboratoire --sans-preflight >/tmp/r2.log 2>&1; echo "RC2=$?"
echo "ETAT2=$(etat)"
echo "REECRITURES2=$(grep -c ' INFO écrit ' /tmp/r2.log)"
echo "APT2=$(grep -c 'apt : ' /tmp/r2.log)"
dpkg-query -W -f='PAQUET ${D}{Package}=${D}{Version}\n' chrony tang clevis pdns-recursor
pdns_recursor --config-dir=/etc/powerdns --config=check >/tmp/rec.log 2>&1; echo "RECURSOR=$?"
grep -c 'YAML config found and processed' /tmp/rec.log | sed 's/^/RECURSOR_YAML=/'
./verifier-installation.sh --inventaire /inv/inv.yaml --machine bas-1 --role socle >/tmp/v.log 2>&1; echo "VERIF=$?"
grep -E '^(IGNORÉ|ECHEC|VERDICT)' /tmp/v.log | sed 's/^/V /'
`;

describe.skipIf(!dispo)(
  'ENG-08 / ENG-01 — rôle socle dans un conteneur Ubuntu 26.04 vierge (paquets réels, rien démarré)',
  () => {
    it('installe les paquets aux versions figées, écrit la configuration, et deux exécutions donnent le même état', () => {
      const inv = parse(readFileSync(`${R}/infra/installation/inventaire.exemple.yaml`, 'utf8')) as Record<
        string,
        unknown
      >;
      writeFileSync(join(dossier, 'inv.yaml'), stringify(inv));
      writeFileSync(join(dossier, 'run.sh'), SCRIPT);
      const r = spawnSync(
        'docker',
        ['run', '--rm', '-v', `${R}:/depot:ro`, '-v', `${dossier}:/inv:ro`, IMAGE, 'bash', '/inv/run.sh'],
        { encoding: 'utf8', timeout: 540_000 },
      );
      const sortie = r.stdout + r.stderr;
      expect(sortie).not.toContain('PREREQUIS-ECHEC');
      expect(sortie).toMatch(/^RC1=0$/m);
      expect(sortie).toMatch(/^RC2=0$/m);
      const e1 = /^ETAT1=(\w+)$/m.exec(sortie)?.[1];
      expect(e1).toMatch(/^[0-9a-f]{16}$/);
      expect(/^ETAT2=(\w+)$/m.exec(sortie)?.[1]).toBe(e1);
      expect(sortie).toMatch(/^REECRITURES2=0$/m);
      expect(sortie).toMatch(/^APT2=0$/m);
      const lock = readFileSync(`${R}/versions.lock`, 'utf8');
      for (const p of ['chrony', 'tang', 'clevis', 'pdns-recursor']) {
        const v = new RegExp(`^\\[${p}\\]\\n(?:.*\\n)*?version = (.*)$`, 'm').exec(lock)?.[1];
        expect(sortie, p).toContain(`PAQUET ${p}=${v as string}`);
      }
      // Le résolveur PowerDNS Recursor réel lit et accepte la configuration produite par l'installateur.
      expect(sortie).toMatch(/^RECURSOR=0$/m);
      expect(sortie).toMatch(/^RECURSOR_YAML=1$/m);
      // Sans systemd ni service démarré, les sondes ne peuvent PAS conclure : IGNORÉ ou ECHEC, jamais un faux succès.
      expect(sortie).toMatch(/^VERIF=1$/m);
      expect(sortie).toMatch(/^V IGNORÉ +service-chrony/m);
      expect(sortie).toMatch(/^V VERDICT : ÉCHEC/m);
      expect(sortie).not.toMatch(/^V VERDICT : CONFORME/m);
    }, 580_000);
  },
);
