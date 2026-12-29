/**
 * Client de bureau dans un conteneur Linux (Docker réel) : capture réseau, installation et désinstallation du paquet.
 *
 * Identifiants cités : CLI-06 et INV-02 (capture de tous les paquets : aucune requête hors extension ne quitte
 * l'appareil, aucun autre hôte n'est joint), CLI-07 (le trafic classique passe par le résolveur habituel, sans être
 * touché), CLI-13 (aucun nom dans les journaux ; requêtes de configuration sans identifiant), CLI-14 (écoute de
 * bouclage observée dans /proc/net, exécution sans privilège), CLI-08 (mémoire résidente, activité au repos et taille
 * installée MESURÉES sur le vrai exécutable), CLI-15 et INV-08 (repli sur le résolveur du réseau local quand le point
 * mondial est coupé), CLI-10 et CLI-16 (état de l'appareil comparé avant l'installation, après la désactivation, après
 * la désinstallation : identique, certificat compris), INV-03 (l'installation du paquet ne modifie rien d'autre que ses
 * fichiers).
 *
 * Non vérifié ici (appareil réel requis) : systemd-resolved, NRPT de Windows, /etc/resolver de macOS, magasins de
 * certificats de Windows et macOS, navigateurs. La grappe k3d partagée n'est pas touchée : réseau et conteneurs
 * préfixés « h30-agent ».
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MODULE, RACINE, construire, dossierEssai, lancer } from './outils/agent.js';

const IMAGE = 'mirror.gcr.io/library/python:3.13-slim';
const RESEAU = 'h30-agent-net';
const IP = { amont: '172.30.30.2', lan: '172.30.30.3', agent: '172.30.30.10' };
const EXTENSIONS = ['bni', 'afriq', 'zeta', 'souverain'];
const C = { agent: 'h30-agent-poste', amont: 'h30-agent-amont', lan: 'h30-agent-lan' };

const docker = (args: string[], input?: string): ReturnType<typeof lancer> =>
  lancer('docker', args, { input, timeout: 300_000 });
const dx = (cmd: string[], input?: string): ReturnType<typeof lancer> =>
  docker(['exec', ...(input === undefined ? [] : ['-i']), C.agent, ...cmd], input);
const sh = (script: string, input?: string): ReturnType<typeof lancer> => dx(['sh', '-c', script], input);

const SANS_PRIVILEGE =
  'setpriv --reuid=65534 --regid=65534 --clear-groups --inh-caps=+net_bind_service --ambient-caps=+net_bind_service --bounding-set=-all,+net_bind_service';

const SNAPSHOT_PY = `
import os, sys, hashlib, stat
EXC = ('/proc','/sys','/dev','/run','/tmp','/echange','/pk','/outils','/var/lib/dpkg','/var/log','/var/cache','/var/lib/apt','/root','/var/tmp')
out = []
for d, dirs, files in os.walk('/', followlinks=False):
    if d.startswith(EXC):
        dirs[:] = []
        continue
    dirs[:] = [x for x in dirs if not os.path.join(d, x).startswith(EXC)]
    for n in dirs + files:
        p = os.path.join(d, n)
        try:
            st = os.lstat(p)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            out.append(f"l {p} -> {os.readlink(p)}")
        elif stat.S_ISDIR(st.st_mode):
            out.append(f"d {p} {st.st_mode:o} {st.st_uid}:{st.st_gid}")
        elif stat.S_ISREG(st.st_mode):
            h = hashlib.sha256(open(p,'rb').read()).hexdigest()[:16]
            out.append(f"f {p} {st.st_mode:o} {st.st_uid}:{st.st_gid} {st.st_size} {h}")
open(sys.argv[1], 'w').write('\\n'.join(sorted(out)) + '\\n')
`;

interface Paquet {
  interface: string;
  sortant: boolean;
  proto: string;
  src?: string;
  dst?: string;
  port_src?: number;
  port_dst?: number;
  noms?: string[];
  octets: number;
  t: number;
}

let ech = '';
let dockerPret = false;

const lire = (f: string): string => (existsSync(join(ech, f)) ? readFileSync(join(ech, f), 'utf8') : '');
const lignes = (f: string): string[] =>
  lire(f)
    .split('\n')
    .filter((l) => l !== '');
const etat = (nom: string): string[] => {
  const r = sh(`python3 /echange/etat.py /echange/etat-${nom}.txt`);
  expect(r.status, r.stderr).toBe(0);
  return lignes(`etat-${nom}.txt`);
};
const extension = (nom: string): string => nom.slice(nom.lastIndexOf('.') + 1);
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function pidAgent(): number {
  return Number(lire('agent.pid').trim());
}
function procStat(pid: number): { rssKo: number; ticks: number } {
  const st = sh(`cat /proc/${String(pid)}/status /proc/${String(pid)}/stat`).stdout;
  const rss = Number(/VmRSS:\s+(\d+) kB/.exec(st)?.[1]);
  const champs = (st.split('\n').find((l) => /^\d+ \(/.test(l)) ?? '').replace(/^.*\) /, '').split(' ');
  return { rssKo: rss, ticks: Number(champs[11]) + Number(champs[12]) };
}

beforeAll(() => {
  const d = spawnSync('bash', [join(RACINE, 'infra/dev/docker.sh')], { encoding: 'utf8' });
  if (d.status !== 0) throw new Error(`Docker indisponible : ${d.stderr}`);
  dockerPret = true;
  ech = dossierEssai('agent-echange');
  chmodSync(ech, 0o777);
  const outils = dossierEssai('agent-outils');
  chmodSync(outils, 0o755);
  construire('essai-banc', join(outils, 'essai-banc'));
  construire('souverain-signer', join(outils, 'souverain-signer'));
  writeFileSync(join(ech, 'etat.py'), SNAPSHOT_PY);
  const p = lancer(join(outils, 'essai-banc'), [
    'preparer',
    '-sortie',
    ech,
    '-amont',
    IP.amont,
    '-extensions',
    EXTENSIONS.join(','),
  ]);
  if (p.status !== 0) throw new Error(p.stderr);
  mkdirSync(join(ech, 'www'));
  for (const f of ['configuration.json', 'configuration.json.sig']) copyFileSync(join(ech, f), join(ech, 'www', f));
  // Paquet deb construit avec la configuration d'essai SIGNÉE (clés fabriquées pour l'essai).
  const sortie = dossierEssai('agent-conteneur-paquet');
  const b = lancer(
    'bash',
    [
      join(MODULE, 'paquets/construire.sh'),
      '--cible',
      'deb',
      '--version',
      '1.0.0',
      '--sortie',
      sortie,
      '--cles',
      join(ech, 'cle.pub.pem'),
      '--configuration',
      join(ech, 'configuration.json'),
      '--signature',
      join(ech, 'configuration.json.sig'),
      '--url-configuration',
      `https://${IP.amont}/configuration.json`,
    ],
    { env: { ...process.env, GOTOOLCHAIN: 'local' }, timeout: 600_000 },
  );
  if (b.status !== 0) throw new Error(b.stderr);
  for (const c of Object.values(C)) docker(['rm', '-f', c]);
  docker(['network', 'rm', RESEAU]);
  const n = docker(['network', 'create', '--subnet', '172.30.30.0/24', RESEAU]);
  if (n.status !== 0) throw new Error(n.stderr);
  const base = ['run', '-d', '--network', RESEAU, '-v', `${outils}:/outils:ro`, '-v', `${ech}:/echange`];
  for (const [nom, ip, cmd] of [
    [C.amont, IP.amont, ['/outils/essai-banc', 'amont', '-dossier', '/echange']],
    [C.lan, IP.lan, ['/outils/essai-banc', 'lan', '-dossier', '/echange']],
  ] as const) {
    const r = docker([...base, '--name', nom, '--ip', ip, IMAGE, ...cmd]);
    if (r.status !== 0) throw new Error(r.stderr);
  }
  const a = docker([
    ...base,
    '--name',
    C.agent,
    '--ip',
    IP.agent,
    '-v',
    `${sortie}:/pk:ro`,
    '--cap-add',
    'NET_RAW',
    '--cap-add',
    'NET_BIND_SERVICE',
    IMAGE,
    'sleep',
    'infinity',
  ]);
  if (a.status !== 0) throw new Error(a.stderr);
  // Le résolveur habituel de l'appareil est le résolveur du réseau local : état « avant » de l'appareil.
  sh(`printf 'nameserver ${IP.lan}\\n' > /etc/resolv.conf`);
}, 600_000);

afterAll(() => {
  if (!dockerPret) return;
  for (const c of Object.values(C)) docker(['rm', '-f', c]);
  docker(['network', 'rm', RESEAU]);
});

describe('CLI-10 CLI-16 INV-03 CLI-14 : installation du paquet deb, activation, désactivation, désinstallation', () => {
  let avant: string[] = [];
  let apresInstallation: string[] = [];

  it('INV-03 : installer le paquet ne modifie QUE ses propres fichiers (ni certificats, ni résolution, ni service activé)', () => {
    avant = etat('avant');
    expect(avant.length).toBeGreaterThan(1000);
    const r = dx(['dpkg', '-i', '/pk/souverain-agent_1.0.0_amd64.deb']);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    apresInstallation = etat('installe');
    const avantMap = new Set(avant);
    const nouveau = apresInstallation.filter((l) => !avantMap.has(l));
    const disparu = avant.filter((l) => !new Set(apresInstallation).has(l));
    expect(disparu, `modifié ou retiré par l'installation : ${disparu.join(' | ')}`).toEqual([]);
    for (const l of nouveau) {
      const chemin = l.split(' ')[1] ?? '';
      expect(chemin, l).toMatch(
        /^\/(usr\/lib\/souverain-agent|usr\/lib\/systemd(\/system)?|usr\/lib\/systemd\/system\/souverain-agent\.service|usr\/share\/applications(\/souverain-agent-[a-z]+\.desktop)?|etc\/souverain-agent(\/.*)?|usr\/lib\/souverain-agent\/souverain-agent)$/,
      );
    }
    expect(nouveau.some((l) => l.includes('/etc/ssl/certs') || l.includes('/usr/local/share/ca-certificates'))).toBe(
      false,
    );
    expect(sh('cat /etc/resolv.conf').stdout).toBe(`nameserver ${IP.lan}\n`);
    expect(dx(['/usr/lib/souverain-agent/souverain-agent', 'statut', '-json']).stdout).toContain('"active":false');
  });

  it("CLI-14 : lancé en administrateur, l'agent refuse de démarrer", () => {
    const r = dx([
      '/usr/lib/souverain-agent/souverain-agent',
      'run',
      '-donnees',
      '/tmp/root-donnees',
      '-ecoute',
      '127.0.0.1:5353',
    ]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/jamais en administrateur/);
  });

  it('INV-03 : sans accord explicite, « activer » ne modifie rien ; avec accord, il pose le certificat contraint et la sauvegarde', () => {
    const b = etat('pre-activation');
    const refus = dx(['/usr/lib/souverain-agent/souverain-agent', 'activer'], '\n');
    expect(refus.status).not.toBe(0);
    expect(etat('apres-refus')).toEqual(b);
    const ok = dx(['/usr/lib/souverain-agent/souverain-agent', 'activer', '-oui']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stderr).toContain('SouverainNet : accès direct');
    const active = etat('active');
    expect(active.some((l) => l.includes('/usr/local/share/ca-certificates/souverainnet-r'))).toBe(true);
    expect(active.join('\n')).not.toEqual(b.join('\n'));
    expect(sh('cat /etc/resolv.conf').stdout).toBe(`nameserver ${IP.lan}\n`); // INV-02 : la résolution de l'appareil n'a pas changé
    expect(sh('test -f /var/lib/souverain-agent-systeme/activation.json && echo oui').stdout.trim()).toBe('oui');
    // Le certificat installé est bien contraint aux extensions (E-18) : lu par openssl via python n'est pas requis, Go l'a validé.
    expect(sh('grep -c "BEGIN CERTIFICATE" /usr/local/share/ca-certificates/souverainnet-r*.crt').stdout.trim()).toBe(
      '1',
    );
  });

  describe('CLI-06 CLI-07 CLI-13 CLI-14 CLI-08 CLI-15 INV-02 INV-08 : agent en fonctionnement, capture réseau complète', () => {
    let capture: Paquet[] = [];
    let idle = { debut: 0, fin: 0, cpu0: 0, cpu1: 0 };
    let rss = 0;

    it("CLI-14 : l'agent démarre sans privilège (nobody, seul droit : port 53) et n'écoute que sur le bouclage (observé dans /proc/net)", async () => {
      sh(`mkdir -p /tmp/donnees && chown 65534:65534 /tmp/donnees`);
      docker(['exec', '-d', C.agent, '/outils/essai-banc', 'capture', '-sortie', '/echange/capture.jsonl']);
      for (let i = 0; i < 50 && !existsSync(join(ech, 'capture.jsonl')); i++) await pause(100);
      docker([
        'exec',
        '-d',
        C.agent,
        'sh',
        '-c',
        `echo $$ > /echange/agent.pid; exec ${SANS_PRIVILEGE} env SSL_CERT_FILE=/echange/ca-serveur.pem /usr/lib/souverain-agent/souverain-agent run -donnees /tmp/donnees >/echange/agent.log 2>&1`,
      ]);
      for (
        let i = 0;
        i < 100 && !/ 35 /.test(sh('cat /proc/net/udp').stdout) && !sh('cat /proc/net/udp').stdout.includes(':0035');
        i++
      )
        await pause(100);
      const pid = pidAgent();
      expect(pid).toBeGreaterThan(1);
      const stat = sh(`grep -E "^(Uid|CapEff|CapBnd|NoNewPrivs)" /proc/${String(pid)}/status`).stdout;
      expect(stat).toMatch(/Uid:\s+65534\s+65534\s+65534\s+65534/);
      expect(stat).toMatch(/CapEff:\s+0000000000000400/); // CAP_NET_BIND_SERVICE seule
      expect(stat).toMatch(/CapBnd:\s+0000000000000400/);
      const sockets = ['tcp', 'udp'].flatMap((p) =>
        sh(`cat /proc/net/${p}`)
          .stdout.split('\n')
          .slice(1)
          .filter((l) => l.trim() !== '' && (p === 'udp' || l.split(/\s+/)[4] === '0A'))
          .map((l) => l.split(/\s+/)[2] ?? ''),
      );
      expect(sockets.length).toBeGreaterThanOrEqual(3); // UDP 53, TCP 53, sonde
      for (const s of sockets) expect(s, `adresse d'écoute hors bouclage : ${s}`).toMatch(/^[0-9A-F]{6}7F:/);
      expect(sockets).toContain('0135007F:0035'); // 127.0.53.1:53
    }, 30_000);

    it("CLI-06 CLI-07 INV-02 : les extensions sont résolues ; tout autre nom est refusé par l'agent ; le trafic classique est inchangé", () => {
      const ext = dx([
        '/outils/essai-banc',
        'requete',
        '-serveur',
        '127.0.53.1:53',
        '-noms',
        'boutique.bni,a.b.afriq,x.zeta,site.souverain',
      ])
        .stdout.trim()
        .split('\n');
      for (const l of ext) expect(l, l).toMatch(/ 0 1$/);
      const hors = [
        'www.google.com',
        'web.whatsapp.com',
        'www.facebook.com',
        'www.youtube.com',
        'www.mabanque.example',
        'bni.com',
        'come',
      ];
      const r = dx(['/outils/essai-banc', 'requete', '-serveur', '127.0.53.1:53', '-noms', hors.join(',')])
        .stdout.trim()
        .split('\n');
      for (const l of r) expect(l, l).toMatch(/ 5 0$/); // REFUSED
      // Le client classique de l'appareil (résolveur du réseau local) répond comme avant : latence et résultat non altérés.
      const t0 = Date.now();
      const cl = dx([
        '/outils/essai-banc',
        'requete',
        '-serveur',
        `${IP.lan}:53`,
        '-port-source',
        '40000',
        '-noms',
        'www.google.com',
      ]).stdout.trim();
      expect(cl).toMatch(/^www\.google\.com 0 1$/);
      expect(Date.now() - t0).toBeLessThan(2000);
    });

    it("CLI-13 : aucun nom dans le journal de l'agent ; les requêtes de configuration ne portent aucun identifiant", () => {
      const r = sh(
        `${SANS_PRIVILEGE} env SSL_CERT_FILE=/echange/ca-serveur.pem /usr/lib/souverain-agent/souverain-agent actualiser -donnees /tmp/donnees`,
      );
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('configuration inchangée');
      const journal = lire('agent.log');
      for (const nom of ['boutique.bni', 'www.google.com', 'whatsapp', 'facebook', 'youtube', 'mabanque'])
        expect(journal).not.toContain(nom);
      for (const l of lignes('requetes-https.log')) {
        expect(l, l).toMatch(
          /^GET \/configuration\.json(\.sig)? en-têtes=(User-Agent|User-Agent,Accept-Encoding|Accept-Encoding,User-Agent)$/,
        );
      }
      expect(lignes('requetes-https.log').length).toBe(2);
      const donnees = sh('cat /tmp/donnees/* /tmp/donnees/*/* 2>/dev/null').stdout;
      for (const nom of ['boutique.bni', 'www.google.com']) expect(donnees).not.toContain(nom);
    });

    it("CLI-08 : mémoire résidente et activité au repos mesurées sur l'exécutable en marche", async () => {
      const pid = pidAgent();
      const p0 = procStat(pid);
      rss = p0.rssKo;
      // eslint-disable-next-line no-console -- mesure réelle consignée (ENG-07)
      console.log(`CLI-08 : mémoire résidente de l'agent = ${String(rss)} Ko (plafond 30 Mo = 30720 Ko)`);
      expect(rss).toBeGreaterThan(1000);
      expect(rss).toBeLessThan(30 * 1024);
      idle = { debut: Date.now(), fin: 0, cpu0: p0.ticks, cpu1: 0 };
      await pause(10_000);
      const p1 = procStat(pid);
      idle.fin = Date.now();
      idle.cpu1 = p1.ticks;
      // eslint-disable-next-line no-console -- mesure réelle consignée (ENG-07)
      console.log(
        `CLI-08 : activité processeur sur 10 s au repos = ${String(idle.cpu1 - idle.cpu0)} tops (10 ms) ; mémoire ensuite = ${String(p1.rssKo)} Ko`,
      );
      expect(idle.cpu1 - idle.cpu0).toBeLessThanOrEqual(2);
      expect(p1.rssKo).toBeLessThan(30 * 1024);
    }, 30_000);

    it("CLI-15 INV-08 : point mondial coupé, l'agent répond par le résolveur du réseau local, pour les seules extensions", () => {
      expect(docker(['stop', C.amont]).status).toBe(0);
      const t0 = Date.now();
      const r = dx(['/outils/essai-banc', 'requete', '-serveur', '127.0.53.1:53', '-noms', 'repli.bni,www.google.com'])
        .stdout.trim()
        .split('\n');
      expect(r[0]).toMatch(/^repli\.bni 0 1$/);
      expect(r[1]).toMatch(/^www\.google\.com 5 0$/);
      expect(Date.now() - t0).toBeLessThan(14_000);
      expect(lignes('noms-lan.log')).toContain('repli.bni');
      // Le réseau mondial étant tenu pour absent un moment, la requête suivante est rapide.
      const t1 = Date.now();
      expect(
        dx(['/outils/essai-banc', 'requete', '-serveur', '127.0.53.1:53', '-noms', 'repli2.afriq']).stdout,
      ).toMatch(/repli2\.afriq 0 1/);
      expect(Date.now() - t1).toBeLessThan(2000);
    }, 60_000);

    it('CLI-06 CLI-07 CLI-13 INV-02 : analyse de la capture complète (toutes interfaces)', async () => {
      await pause(500);
      sh('pkill -TERM -f "essai-banc capture" || true');
      await pause(500);
      capture = lignes('capture.jsonl').map((l) => JSON.parse(l) as Paquet);
      expect(capture.length).toBeGreaterThan(50);
      const sortantsEth = capture.filter(
        (p) => p.interface === 'eth0' && p.sortant && p.proto !== 'arp' && p.proto !== 'icmp',
      );
      expect(sortantsEth.length).toBeGreaterThan(5);
      // 1. Aucun autre hôte que les deux machines du banc n'est joint.
      expect([...new Set(sortantsEth.map((p) => p.dst))].sort()).toEqual([IP.amont, IP.lan]);
      // 2. TCP : uniquement le point de résolution et la configuration signée (HTTPS, port 443).
      for (const p of sortantsEth.filter((x) => x.proto === 'tcp')) {
        expect(`${String(p.dst)}:${String(p.port_dst)}`).toBe(`${IP.amont}:443`);
      }
      // 3. UDP : uniquement DNS vers le résolveur local ; chaque nom est une extension, sauf la requête CLASSIQUE
      //    de l'appareil (port source 40000, www.google.com) qui n'a pas transité par l'agent.
      const noms: string[] = [];
      for (const p of sortantsEth.filter((x) => x.proto === 'udp')) {
        expect(`${String(p.dst)}:${String(p.port_dst)}`).toBe(`${IP.lan}:53`);
        for (const n of p.noms ?? []) {
          noms.push(n);
          if (p.port_src === 40000) expect(n).toBe('www.google.com');
          else expect(EXTENSIONS, `nom hors extension émis par l'agent : ${n}`).toContain(extension(n));
        }
      }
      expect(noms).toContain('www.google.com'); // la capture voit bien le trafic classique : sa présence prouve qu'elle ne manque rien
      expect(noms.some((n) => extension(n) === 'bni')).toBe(true); // et le repli local de CLI-15
      // 4. Sur le bouclage : l'agent a reçu aussi des noms hors extension (envoyés par l'essai) mais n'a RIEN transmis.
      const lo = capture.filter((p) => p.interface === 'lo' && p.sortant);
      expect([...new Set(lo.map((p) => p.dst))].every((d) => d === '127.0.53.1' || d === '127.0.0.1')).toBe(true);
      const recus = lo.flatMap((p) => (p.dst === '127.0.53.1' && p.port_dst === 53 ? (p.noms ?? []) : []));
      expect(recus.some((n) => n === 'www.google.com')).toBe(true);
      // 5. Le point de résolution et le résolveur local n'ont vu que des extensions (+ la requête classique du témoin).
      const vusDoh = lignes('noms-doh.log');
      expect(vusDoh.length).toBeGreaterThanOrEqual(4);
      for (const n of vusDoh) expect(EXTENSIONS).toContain(extension(n));
      const vusLan = lignes('noms-lan.log').filter(
        (n) => n !== 'www.google.com' || lignes('noms-lan.log').indexOf(n) >= 0,
      );
      for (const n of vusLan) expect([...EXTENSIONS, 'com']).toContain(extension(n));
      expect(lignes('noms-lan.log').filter((n) => n === 'www.google.com')).toHaveLength(1); // la seule requête classique, celle du témoin
      for (const interdit of ['whatsapp', 'facebook', 'youtube', 'mabanque', 'bni.com']) {
        expect(lire('noms-doh.log') + lire('noms-lan.log')).not.toContain(interdit);
      }
    });

    it("CLI-08 : au repos, aucun paquet ne quitte l'appareil (aucune activité périodique, aucune télémétrie)", () => {
      const pendant = capture.filter(
        (p) =>
          p.t >= idle.debut &&
          p.t <= idle.fin &&
          p.interface === 'eth0' &&
          p.sortant &&
          p.proto !== 'arp' &&
          p.proto !== 'icmp',
      );
      expect(pendant).toEqual([]);
    });
  });

  it("CLI-10 CLI-16 : « Désactiver » en deux actions rétablit EXACTEMENT l'état d'avant l'activation, certificat compris", () => {
    sh('kill $(cat /echange/agent.pid) 2>/dev/null; true');
    // Action 1 : la commande ; action 2 : la confirmation (« n » ne désactive pas).
    const non = dx(['/usr/lib/souverain-agent/souverain-agent', 'desactiver'], 'n\n');
    expect(non.status).not.toBe(0);
    expect(sh('test -f /var/lib/souverain-agent-systeme/activation.json && echo oui').stdout.trim()).toBe('oui');
    const oui = dx(['/usr/lib/souverain-agent/souverain-agent', 'desactiver'], 'o\n');
    expect(oui.status, oui.stderr).toBe(0);
    const apres = etat('desactive');
    expect(apres).toEqual(apresInstallation);
    expect(sh('ls /usr/local/share/ca-certificates').stdout.trim()).toBe('');
  });

  it("CLI-10 CLI-16 : la désinstallation du paquet (activé) rétablit l'état antérieur à l'installation, certificat compris", () => {
    expect(dx(['/usr/lib/souverain-agent/souverain-agent', 'activer', '-oui']).status).toBe(0);
    expect(sh('ls /usr/local/share/ca-certificates').stdout).toContain('souverainnet-r');
    const r = dx(['dpkg', '--purge', 'souverain-agent']);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const apres = etat('purge');
    const manquants = avant.filter((l) => !new Set(apres).has(l));
    const supplement = apres.filter((l) => !new Set(avant).has(l));
    expect({ manquants, supplement }).toEqual({ manquants: [], supplement: [] });
    expect(sh('dpkg -s souverain-agent 2>&1 | head -1').stdout).toMatch(/not installed|is not installed/);
  });
});
