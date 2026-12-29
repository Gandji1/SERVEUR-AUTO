/**
 * Rôles de données de l'installateur contre les VRAIS programmes, en conteneurs jetables (aucune machine du MOA, aucune
 * grappe) — ENG-08 (rejouable, idempotent), ENG-01 (images et paquets figés), ENG-07 (ce qui n'est pas prouvé reste
 * « non vérifié »), DAT-09 (Garage : trois copies, une zone par machine), INV-06 (une couche de réplication : celle de Garage),
 * CLU-12 / CLU-09 (la disposition place chaque copie dans une zone distincte), INF-12 / INF-17 (DHCP), AUT-01 (registre du socle).
 *
 *  - Garage : trois vraies instances (image de versions.lock par empreinte, tirée du miroir) ; la disposition est posée par
 *    lib/garage.sh, deux fois ; l'état est le même ; un écart de zone est signalé.
 *  - Zot : l'image de versions.lock exécute le « zot verify » de la configuration produite par le rôle, puis sert, avec la
 *    ligne ExecStart de l'unité écrite par le rôle (adaptée : chemins d'essai, port publié) ; dépôt et lecture d'une image.
 *  - Kea : le paquet de versions.lock est installé par apt dans Ubuntu 26.04 ; la configuration produite est acceptée par
 *    « kea-dhcp4 -t » ; deux exécutions donnent le même état.
 * Ignorés sans Docker (jamais déclarés réussis). Ce qu'un conteneur ne prouve pas : voir docs/exploitation/installation-multi-postes.md.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const lock = readFileSync(`${R}/versions.lock`, 'utf8');
const section = (nom: string, champ: string): string =>
  new RegExp(`^\\[${nom}\\]\\n(?:.*\\n)*?${champ} = (.*)$`, 'm').exec(lock)?.[1] ?? '';
const docker = spawnSync('docker', ['info'], { encoding: 'utf8' }).status === 0;
const sh = (
  cmd: string,
  args: string[],
  opt: { input?: string; timeout?: number; env?: Record<string, string> } = {},
) =>
  spawnSync(cmd, args, {
    encoding: 'utf8',
    input: opt.input,
    timeout: opt.timeout ?? 120_000,
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', LANG: 'C.UTF-8', ...opt.env },
  });
const SUFFIXE = String(process.pid);
const dossiers: string[] = [];
const conteneurs: string[] = [];
const reseaux: string[] = [];
afterAll(() => {
  for (const c of conteneurs) sh('docker', ['rm', '-f', c]);
  for (const n of reseaux) sh('docker', ['network', 'rm', n]);
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});
const temp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  dossiers.push(d);
  return d;
};
const miroir = (image: string, empreinte: string): string => {
  // Docker Hub est saturé : le même contenu (même empreinte) vient du miroir public ; l'empreinte est contrôlée après tirage.
  const ref = image.replace(/^docker\.io\//, 'mirror.gcr.io/');
  const r = sh('docker', ['pull', '-q', `${ref}@${empreinte}`], { timeout: 300_000 });
  return r.status === 0 ? `${ref}@${empreinte}` : '';
};

// ------------------------------------------------------------------------------------------------------------------
describe.skipIf(!docker)(
  'DAT-09 / ENG-08 — Garage : disposition par zones posée par lib/garage.sh sur trois VRAIES instances',
  () => {
    const image = miroir(section('garage', 'image'), section('garage', 'empreinte'));
    const dispo = image !== '';
    const prefixe = `h32t-garage-${SUFFIXE}`;
    const reseau = `${prefixe}-net`;
    const zones = ['zone-a', 'zone-b', 'zone-c'];

    function demarrer(): void {
      const d = temp('h32-garage-');
      reseaux.push(reseau);
      expect(sh('docker', ['network', 'create', reseau]).status).toBe(0);
      const secret = 'a'.repeat(64); // secret d'essai de la grappe jetable ; aucune valeur d'exploitation (ENG-10)
      for (let i = 0; i < 3; i++) {
        writeFileSync(
          join(d, `g${String(i)}.toml`),
          [
            'metadata_dir = "/var/lib/garage/meta"',
            'data_dir = "/var/lib/garage/data"',
            'db_engine = "sqlite"',
            'replication_factor = 3',
            'consistency_mode = "consistent"',
            'rpc_bind_addr = "0.0.0.0:3901"',
            `rpc_public_addr = "${prefixe}-${String(i)}:3901"`,
            `rpc_secret = "${secret}"`,
            '[s3_api]',
            's3_region = "souverain"',
            'api_bind_addr = "0.0.0.0:3900"',
            '',
          ].join('\n'),
        );
        conteneurs.push(`${prefixe}-${String(i)}`);
        const r = sh('docker', [
          'run',
          '-d',
          '--name',
          `${prefixe}-${String(i)}`,
          '--network',
          reseau,
          '-v',
          `${d}/g${String(i)}.toml:/etc/garage.toml:ro`,
          image,
          '/garage',
          'server',
        ]);
        expect(r.status, r.stderr).toBe(0);
      }
    }
    const script = (): string => `
set -euo pipefail
export INSTALL_DIR=${R}/infra/installation SOUVERAIN_RACINE=$(mktemp -d) SIMULER=0 FORCER=0
export SOUVERAIN_KUBECTL=/bin/false
. "$INSTALL_DIR/lib/commun.sh"; . "$INSTALL_DIR/lib/garage.sh"
ZONES=(${zones.join(' ')})
garage_exec() { local i=$1; shift; docker exec ${prefixe}-"\${i##*-}" /garage "$@"; }
garage_zone_de() { echo "\${ZONES[\${1##*-}]}"; }
garage_adresse_de() { printf '${prefixe}-%s:3901' "\${1##*-}"; }
attendre() { for _ in $(seq 1 60); do garage_exec garage-0 status >/dev/null 2>&1 && garage_exec garage-2 status >/dev/null 2>&1 && return 0; sleep 1; done; echo "INSTANCES-NON-PRETES"; exit 9; }
attendre
garage_connecter 3
sleep 3
garage_disposer 3 500M
echo "ETAT1=$(garage_exec garage-0 layout show 2>/dev/null | sed 's/\\x1b\\[[0-9;]*m//g' | grep -E '^[0-9a-f]{16} ' | awk '{print $1,$2,$3}' | sort | sha256sum | cut -c1-16)"
garage_verifier 3 3
garage_disposer 3 500M
echo "ETAT2=$(garage_exec garage-0 layout show 2>/dev/null | sed 's/\\x1b\\[[0-9;]*m//g' | grep -E '^[0-9a-f]{16} ' | awk '{print $1,$2,$3}' | sort | sha256sum | cut -c1-16)"
garage_exec garage-0 layout show 2>/dev/null | sed 's/\\x1b\\[[0-9;]*m//g' | grep -E '^Current cluster layout version' | sed 's/^/VERSION /'
garage_exec garage-0 layout show 2>/dev/null | sed 's/\\x1b\\[[0-9;]*m//g' | grep -E '^[0-9a-f]{16} ' | awk '{print "ROLE", $3}' | sort | sed 's/^/Z /'
ZONES=(zone-a zone-a zone-c)
garage_disposer 3 500M 2>&1 | grep -E 'ALERTE' | sed 's/^/ECART /' || true
ZONES=(zone-a zone-b zone-c)
(garage_verifier 3 4) 2>&1 || echo "REFUS-QUATRE-ZONES=$?"
`;

    it.skipIf(!dispo)(
      'trois instances, une zone chacune, disposition appliquée une seule fois ; refus de l’exigence de zones non atteinte',
      () => {
        demarrer();
        const r = sh('bash', ['-c', script()], { timeout: 240_000 });
        const sortie = r.stdout + r.stderr;
        expect(sortie, sortie).not.toContain('INSTANCES-NON-PRETES');
        const e1 = /^ETAT1=(\w+)$/m.exec(sortie)?.[1];
        expect(e1).toMatch(/^[0-9a-f]{16}$/);
        // Idempotence : la seconde disposition ne change rien (même état, même version de disposition).
        expect(/^ETAT2=(\w+)$/m.exec(sortie)?.[1]).toBe(e1);
        expect(sortie).toMatch(/Garage : 3 instances en disposition, 3 zones distinctes/);
        expect(sortie).toMatch(/disposition de Garage déjà en place : inchangée/);
        expect(sortie).toMatch(/^VERSION .*: *1\s*$/m);
        // Chaque zone porte exactement une copie.
        const lignes = sortie.split('\n').filter((l) => l.startsWith('Z ROLE'));
        expect(lignes.map((l) => l.split(' ')[2]).sort()).toEqual(['zone-a', 'zone-b', 'zone-c']);
        // Un écart entre la zone de la machine et celle de la disposition est SIGNALÉ, jamais corrigé en silence.
        expect(sortie).toMatch(/ECART .*ALERTE .*sa zone dans la disposition diffère/);
        // Exiger plus de zones que la disposition n'en a : refus.
        expect(sortie).toMatch(/3 zone\(s\) dans la disposition, 4 exigées \(DAT-09\)/);
        expect(sortie).toMatch(/REFUS-QUATRE-ZONES=1/);
      },
      300_000,
    );
  },
);

// ------------------------------------------------------------------------------------------------------------------
describe.skipIf(!docker)(
  'AUT-01 / INF-17 — Zot : la configuration du rôle est acceptée par le vrai Zot, qui sert et conserve une image',
  () => {
    const reference = `${section('zot', 'image')}@${section('zot', 'empreinte')}`;
    const present = docker && sh('docker', ['image', 'inspect', reference]).status === 0;
    const tirable = present || (docker && sh('docker', ['pull', '-q', reference], { timeout: 300_000 }).status === 0);

    function installerRole(tls: boolean): { racine: string; dir: string; sortie: string; code: number | null } {
      const dir = temp('h32-zot-');
      const racine = join(dir, 'racine');
      mkdirSync(join(racine, 'src'), { recursive: true });
      mkdirSync(join(racine, 'etc/souverain/secrets'), { recursive: true });
      const inv = parse(readFileSync(`${R}/infra/installation/inventaire.exemple-multipostes.yaml`, 'utf8')) as {
        sources?: unknown;
        machines: { nom: string; registre?: unknown }[];
      };
      inv.sources = { dossier_local: '/src' };
      const bas = inv.machines.find((m) => m.nom === 'bas-1');
      if (bas === undefined) throw new Error('bas-1 absente de l’exemple multi-postes');
      bas.registre = { amorcage: 'present', tls };
      writeFileSync(join(dir, 'inv.yaml'), stringify(inv));
      if (tls) {
        // Certificat d'essai auto-signé, créé ici, jeté avec le dossier : ce n'est ni un secret ni une clé d'exploitation.
        const o = sh('openssl', [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-keyout',
          join(racine, 'etc/souverain/secrets/registre-cle.pem'),
          '-out',
          join(racine, 'etc/souverain/secrets/registre-cert.pem'),
        ]);
        expect(o.status, o.stderr).toBe(0);
      }
      const r = sh(
        'bash',
        [
          `${R}/infra/installation/installer.sh`,
          '--inventaire',
          join(dir, 'inv.yaml'),
          '--machine',
          'bas-1',
          '--role',
          'registre-images',
          '--sans-preflight',
        ],
        {
          env: { SOUVERAIN_RACINE: racine, SOUVERAIN_MOTEUR: 'docker' },
        },
      );
      return { racine, dir, sortie: r.stdout + r.stderr, code: r.status };
    }
    /** Lance la ligne ExecStart de l'unité écrite par le rôle, adaptée à l'essai (chemins, nom, port publié, détachée). */
    function servir(racine: string, nom: string, port: number): void {
      const unite = readFileSync(join(racine, 'etc/systemd/system/souverain-registre.service'), 'utf8');
      const exec = /^ExecStart=((?:.*\\\n)*.*)$/m.exec(unite)?.[1] as string;
      const ligne = exec.replace(/\\\n/g, ' ');
      expect(ligne).toContain('--read-only');
      expect(ligne).toContain('--cap-drop=ALL');
      expect(ligne).toContain('--pull=never');
      const adapte = ligne
        .replace('--network host', `-d -p 127.0.0.1:${String(port)}:5000`)
        .replace('--name souverain-registre', `--name ${nom}`)
        .replace('-v /var/lib/souverain/registre:', `-v ${racine}/var/lib/souverain/registre:`)
        .replace('-v /etc/souverain/registre:', `-v ${racine}/etc/souverain/registre:`)
        .replace(/souverain-zot:\S+/, reference); // l'étiquette locale n'existe que sur le socle ; ici, l'image par empreinte
      conteneurs.push(nom);
      mkdirSync(join(racine, 'var/lib/souverain/registre'), { recursive: true });
      const r = sh('sh', ['-c', adapte.replace(/^\S*docker/, 'docker')]);
      expect(r.status, r.stderr).toBe(0);
    }
    const attendre = (url: string, args: string[] = []): string => {
      let c = '000';
      for (let i = 0; i < 40; i++) {
        c = sh('curl', ['-s', '-o', '/dev/null', '-m', '3', '-w', '%{http_code}', ...args, url]).stdout;
        if (c === '200') break;
        sh('sleep', ['0.5']);
      }
      return c;
    };

    it.skipIf(!tirable)(
      'sans TLS : « zot verify » accepte la configuration ; le registre sert ; un dépôt puis une lecture réussissent et survivent à un redémarrage',
      () => {
        const { racine, sortie, code } = installerRole(false);
        expect(code, sortie).toBe(0);
        const conf = join(racine, 'etc/souverain/registre/config.json');
        const v = sh('docker', [
          'run',
          '--rm',
          '-v',
          `${conf}:/c.json:ro`,
          '--entrypoint',
          '/usr/local/bin/zot-linux-amd64',
          reference,
          'verify',
          '/c.json',
        ]);
        expect(v.status, v.stdout + v.stderr).toBe(0);
        const nom = `h32t-zot-${SUFFIXE}`;
        servir(racine, nom, 35731);
        expect(attendre('http://127.0.0.1:35731/v2/')).toBe('200');
        // Dépôt et lecture d'une image réelle (image de petite taille déjà présente localement).
        const base = 'mirror.gcr.io/library/debian:stable-slim';
        expect(sh('docker', ['image', 'inspect', base]).status).toBe(0);
        expect(sh('docker', ['tag', base, '127.0.0.1:35731/h32/essai:v1']).status).toBe(0);
        const p = sh('docker', ['push', '127.0.0.1:35731/h32/essai:v1'], { timeout: 180_000 });
        expect(p.status, p.stdout + p.stderr).toBe(0);
        const tags = sh('curl', ['-s', 'http://127.0.0.1:35731/v2/h32/essai/tags/list']).stdout;
        expect(JSON.parse(tags)).toEqual({ name: 'h32/essai', tags: ['v1'] });
        // Le contenu survit à un redémarrage (volume /var/lib/registry sur disque de la machine).
        sh('docker', ['restart', nom]);
        expect(attendre('http://127.0.0.1:35731/v2/')).toBe('200');
        expect(
          (JSON.parse(sh('curl', ['-s', 'http://127.0.0.1:35731/v2/h32/essai/tags/list']).stdout) as { tags: string[] })
            .tags,
        ).toEqual(['v1']);
        sh('docker', ['rmi', '127.0.0.1:35731/h32/essai:v1']);
      },
      400_000,
    );

    it.skipIf(!tirable)(
      'avec TLS : « zot verify » accepte la configuration ; le registre répond en https et refuse le clair ; la clé est en 0600',
      () => {
        const { racine, sortie, code } = installerRole(true);
        expect(code, sortie).toBe(0);
        const conf = join(racine, 'etc/souverain/registre/config.json');
        expect((JSON.parse(readFileSync(conf, 'utf8')) as { http: { tls: unknown } }).http.tls).toEqual({
          cert: '/etc/zot/tls/cert.pem',
          key: '/etc/zot/tls/cle.pem',
        });
        const mode = sh('stat', ['-c', '%a', join(racine, 'etc/souverain/registre/tls/cle.pem')]).stdout.trim();
        expect(mode).toBe('600');
        const v = sh('docker', [
          'run',
          '--rm',
          '-v',
          `${racine}/etc/souverain/registre:/etc/zot:ro`,
          '--entrypoint',
          '/usr/local/bin/zot-linux-amd64',
          reference,
          'verify',
          '/etc/zot/config.json',
        ]);
        expect(v.status, v.stdout + v.stderr).toBe(0);
        servir(racine, `h32t-zot-tls-${SUFFIXE}`, 35732);
        expect(attendre('https://127.0.0.1:35732/v2/', ['-k'])).toBe('200');
        expect(
          sh('curl', ['-s', '-o', '/dev/null', '-m', '3', '-w', '%{http_code}', 'http://127.0.0.1:35732/v2/']).stdout,
        ).not.toBe('200');
        // Seconde exécution du rôle : aucune réécriture (idempotence).
        const r2 = sh(
          'bash',
          [
            `${R}/infra/installation/installer.sh`,
            '--inventaire',
            join(racine, '..', 'inv.yaml'),
            '--machine',
            'bas-1',
            '--role',
            'registre-images',
            '--sans-preflight',
          ],
          {
            env: { SOUVERAIN_RACINE: racine, SOUVERAIN_MOTEUR: 'docker' },
          },
        );
        expect(r2.status, r2.stdout + r2.stderr).toBe(0);
        expect(r2.stdout + r2.stderr).not.toMatch(/INFO écrit /);
      },
      300_000,
    );
  },
);

// ------------------------------------------------------------------------------------------------------------------
const IMAGE_UBUNTU = `mirror.gcr.io/library/ubuntu@${section('ubuntu', 'empreinte')}`;
const apt =
  docker &&
  process.env['SOUVERAIN_SANS_RESEAU'] !== '1' &&
  sh('docker', ['run', '--rm', IMAGE_UBUNTU, 'sh', '-c', 'apt-get update -qq'], { timeout: 120_000 }).status === 0;
describe.skipIf(!apt)(
  'INF-12 / INF-17 / ENG-08 — Kea : paquet figé installé par apt, configuration acceptée par le vrai kea-dhcp4, deux exécutions = même état',
  () => {
    it('rôle dhcp de bas-1 puis de bas-2 : plages disjointes, « kea-dhcp4 -t » accepte, la seconde exécution ne réécrit rien', () => {
      const dir = temp('h32-kea-');
      const inv = parse(readFileSync(`${R}/infra/installation/inventaire.exemple-multipostes.yaml`, 'utf8')) as Record<
        string,
        unknown
      >;
      writeFileSync(join(dir, 'inv-eno1.yaml'), stringify(inv));
      // Dans le conteneur, l'interface réseau s'appelle eth0 : « kea-dhcp4 -t » exige que l'interface déclarée existe.
      for (const m of inv['machines'] as Record<string, unknown>[])
        if (m['nom'] === 'bas-1' || m['nom'] === 'bas-2') m['interface'] = 'eth0';
      writeFileSync(join(dir, 'inv.yaml'), stringify(inv));
      const D = '$';
      writeFileSync(
        join(dir, 'run.sh'),
        String.raw`
set +e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 python3-yaml curl ca-certificates iproute2 >/tmp/apt.log 2>&1 || { echo "PREREQUIS-ECHEC"; tail -5 /tmp/apt.log; exit 9; }
cd /depot/infra/installation
etat() { (cd / && sha256sum etc/kea/kea-dhcp4.conf; dpkg-query -W -f='${D}{Package}=${D}{Version}\n' kea-dhcp4-server) | sha256sum | cut -c1-16; }
./installer.sh --inventaire /inv/inv-eno1.yaml --machine bas-1 --role dhcp --laboratoire --sans-preflight >/tmp/refus.log 2>&1; echo "RC-INTERFACE-ABSENTE=$?"
grep -o "Kea refuse la configuration produite[^:]*" /tmp/refus.log | head -1 | sed 's/^/REFUS-MSG /'
tail -3 /tmp/refus.log | sed 's/^/LOG-REFUS /'
echo "CONF-INCHANGEE=$(grep -c site.souverain.internal /etc/kea/kea-dhcp4.conf | sed s/^0$/oui/)"
for m in bas-1 bas-2; do
  rm -rf /var/lib/souverain-installation # une autre machine : le conteneur sert ici de deux machines successives
  ./installer.sh --inventaire /inv/inv.yaml --machine $m --role dhcp --laboratoire --sans-preflight >/tmp/r1-$m.log 2>&1; echo "RC1-$m=$?"
  tail -2 /tmp/r1-$m.log | sed "s/^/LOG-$m /"
  echo "ETAT1-$m=$(etat)"
  ./installer.sh --inventaire /inv/inv.yaml --machine $m --role dhcp --laboratoire --sans-preflight >/tmp/r2-$m.log 2>&1; echo "RC2-$m=$?"
  echo "ETAT2-$m=$(etat)"
  echo "REECRITURES2-$m=$(grep -c ' INFO écrit ' /tmp/r2-$m.log)"
  kea-dhcp4 -t /etc/kea/kea-dhcp4.conf >/dev/null 2>&1; echo "KEA-T-$m=$?"
  python3 -c "import json;c=json.load(open('/etc/kea/kea-dhcp4.conf'))['Dhcp4'];print('POOL-$m', c['subnet4'][0]['pools'][0]['pool'], c['lease-database']['persist'])"
done
dpkg-query -W -f='PAQUET ${D}{Package}=${D}{Version}\n' kea-dhcp4-server
printf '{ "Dhcp4": { "subnet4": [ { "subnet": "10.0.0.0/24", "pools": [ { "pool": "10.1.0.5 - 10.1.0.9" } ] } ] } }' >/tmp/mauvaise.conf
kea-dhcp4 -t /tmp/mauvaise.conf >/dev/null 2>&1; echo "KEA-REFUSE=$?"
`,
      );
      const r = sh(
        'docker',
        ['run', '--rm', '-v', `${R}:/depot:ro`, '-v', `${dir}:/inv:ro`, IMAGE_UBUNTU, 'bash', '/inv/run.sh'],
        { timeout: 540_000 },
      );
      const sortie = r.stdout + r.stderr;
      expect(sortie).not.toContain('PREREQUIS-ECHEC');
      for (const m of ['bas-1', 'bas-2']) {
        expect(sortie).toMatch(new RegExp(`^RC1-${m}=0$`, 'm'));
        expect(sortie).toMatch(new RegExp(`^RC2-${m}=0$`, 'm'));
        const e1 = new RegExp(`^ETAT1-${m}=(\\w+)$`, 'm').exec(sortie)?.[1];
        expect(e1).toMatch(/^[0-9a-f]{16}$/);
        expect(new RegExp(`^ETAT2-${m}=(\\w+)$`, 'm').exec(sortie)?.[1]).toBe(e1);
        expect(sortie).toMatch(new RegExp(`^REECRITURES2-${m}=0$`, 'm'));
        expect(sortie).toMatch(new RegExp(`^KEA-T-${m}=0$`, 'm'));
      }
      expect(sortie).toMatch(/^POOL-bas-2 10\.60\.0\.150 - 10\.60\.0\.199 True$/m);
      expect(sortie).toContain(`PAQUET kea-dhcp4-server=${section('kea-dhcp4-server', 'version')}`);
      // Le vrai Kea refuse une configuration dont la plage sort du réseau : un contrôle qui peut échouer.
      expect(sortie).toMatch(/^KEA-REFUSE=[1-9]/m);
    }, 580_000);
  },
);
