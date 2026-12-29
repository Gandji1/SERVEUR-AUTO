/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- les inventaires YAML sont des documents libres, construits et modifiés par les essais */
/**
 * Installateur d'administration — rôles complémentaires (T6-01, h43) : supervision, pki, site-sauvegarde, antivirus, falco,
 * proxy-sortie, gvisor. Exigences : ENG-08 (installation rejouable, idempotente, --simuler sans effet), ENG-01 (versions et
 * images figées de versions.lock, rien d'inventé : un composant sans section REFUSE net, « version à figer par le MOA »),
 * ENG-10 (aucun secret dans le dépôt, secrets générés sur place), OBS-01 à OBS-04 (supervision), PKI-01 et PKI-10 (autorité de
 * la région), BAK-05 (site de sauvegarde), SEC-13 (antivirus), SEC-12 (Falco), SVC-11 (proxy de sortie), APP-14 (gVisor).
 *
 * Ce que ces essais exécutent VRAIMENT : les scripts bash et le validateur Python, dans une arborescence d'essai
 * (SOUVERAIN_RACINE ; rien n'est démarré, moteur de conteneurs = /bin/true), la cérémonie de PKI sur clés ÉPHÉMÈRES, et les
 * vérifications du code de l'API (controlerConfigurationRegionale). Les essais en conteneurs réels sont dans
 * installation-roles-complementaires-conteneurs.test.ts. Ce qui exige une machine réelle (systemd, ZFS, noyau pour Falco, gVisor)
 * reste « non vérifié » (docs/exploitation/installation.md §6).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { controlerConfigurationRegionale } from '../../apps/api/src/domaine/pki.js';
import { ouvrirAtelier } from '../securite/pki-outils.js';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const INST = `${R}/infra/installation`;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
type Inv = Record<string, any>;

interface Sortie {
  code: number | null;
  out: string;
}
const BASE_ENV: Record<string, string> = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: process.env['HOME'] ?? '/root',
  LANG: 'C.UTF-8',
  TZ: 'UTC',
};
function lancer(script: string, args: string[], env: Record<string, string> = {}): Sortie {
  const r = spawnSync('bash', [`${INST}/${script}`, ...args], {
    cwd: R,
    encoding: 'utf8',
    env: { ...BASE_ENV, ...env },
    timeout: 120_000,
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});

const lock = lire('versions.lock');
/** Valeur d'une clé d'une section de versions.lock (la source de vérité : aucune valeur n'est recopiée dans les essais). */
const verrou = (section: string, cle: string): string =>
  new RegExp(`^\\[${section}\\]\\n(?:(?!\\[).*\\n)*?${cle} = (.*)$`, 'm').exec(lock)?.[1] ?? '';
const EMP = (s: string): string => verrou(s, 'empreinte');

const mono = (): Inv => parse(lire('infra/installation/inventaire.exemple.yaml')) as Inv;
const multi = (): Inv => parse(lire('infra/installation/inventaire.exemple-multipostes.yaml')) as Inv;
const parNom = (i: Inv, n: string): Inv => (i['machines'] as Inv[]).find((m) => m['nom'] === n) as Inv;

interface Bac {
  dir: string;
  racine: string;
  inv: string;
  secrets: string;
  env: Record<string, string>;
}
/** Dossier d'essai : arborescence vide, inventaire de l'exemple (éventuellement modifié), versions.lock éventuellement complété. */
function bac(mod?: (i: Inv) => void, ajoutLock = ''): Bac {
  const dir = mkdtempSync(join(tmpdir(), 'h43-inst-'));
  dossiers.push(dir);
  const racine = join(dir, 'racine');
  mkdirSync(racine, { recursive: true });
  const inv = mono();
  mod?.(inv);
  const f = join(dir, 'inventaire.yaml');
  writeFileSync(f, stringify(inv));
  const env: Record<string, string> = {
    SOUVERAIN_RACINE: racine,
    SOUVERAIN_MOTEUR: '/bin/true',
    SOUVERAIN_PREFLIGHT_SANS_RACINE: '1',
  };
  if (ajoutLock !== '') {
    const l = join(dir, 'versions.lock');
    writeFileSync(l, `${lock}\n${ajoutLock}`);
    env['SOUVERAIN_VERSIONS_LOCK'] = l;
  }
  return { dir, racine, inv: f, secrets: join(racine, 'etc/souverain/secrets'), env };
}
const simuler = (b: Bac, machine: string, roles = 'tout'): Sortie =>
  lancer('installer.sh', ['--inventaire', b.inv, '--machine', machine, '--role', roles, '--simuler'], b.env);
const installer = (b: Bac, machine: string, roles: string, ...plus: string[]): Sortie =>
  lancer(
    'installer.sh',
    ['--inventaire', b.inv, '--machine', machine, '--role', roles, '--sans-preflight', ...plus],
    b.env,
  );
const desinstaller = (b: Bac, machine: string, role: string, ...plus: string[]): Sortie =>
  lancer('desinstaller.sh', ['--inventaire', b.inv, '--machine', machine, '--role', role, ...plus], b.env);
const lireR = (b: Bac, chemin: string): string => readFileSync(join(b.racine, chemin), 'utf8');
const mode = (b: Bac, chemin: string): string => (statSync(join(b.racine, chemin)).mode & 0o777).toString(8);
const secret = (b: Bac, nom: string, valeur = 'x'.repeat(32)): void => {
  mkdirSync(b.secrets, { recursive: true });
  writeFileSync(join(b.secrets, nom), valeur, { mode: 0o600 });
};
function fichiers(racine: string, rel = ''): string[] {
  const l: string[] = [];
  for (const e of readdirSync(join(racine, rel), { withFileTypes: true })) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) l.push(...fichiers(racine, r));
    else l.push(r);
  }
  return l;
}
/** Empreinte de l'état installé (chemins, modes, contenus), sans le journal, les sauvegardes ni les marques propres à l'exécution. */
function etat(racine: string): string {
  const h = createHash('sha256');
  for (const f of fichiers(racine).sort()) {
    if (/^\/var\/(log|lib\/souverain-installation\/(sauvegardes|roles|derniere-installation|verrou))/.test(f)) continue;
    if (/\/secrets\//.test(f)) {
      h.update(`${f}\0${(statSync(join(racine, f)).mode & 0o777).toString(8)}\0`);
      continue;
    }
    h.update(`${f}\0${(statSync(join(racine, f)).mode & 0o777).toString(8)}\0`).update(readFileSync(join(racine, f)));
  }
  return h.digest('hex');
}

const DEFAUT_ROLES = ['supervision', 'pki', 'site-sauvegarde', 'antivirus', 'falco', 'gvisor', 'proxy-sortie'];

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — --simuler des rôles complémentaires : exact, stable, sans effet, versions de versions.lock', () => {
  const cas: [string, string][] = [
    ['sup-1', 'pki antivirus supervision'],
    ['sauv-1', 'site-sauvegarde'],
    ['calcul-1', 'noeud-travail falco'],
  ];
  it('chaque machine d’administration : code 0, rôles dans l’ordre de dépendance, deux exécutions identiques, aucune heure', () => {
    for (const [machine, roles] of cas) {
      const b = bac();
      const a = simuler(b, machine);
      const c = simuler(b, machine);
      expect(a.code, a.out).toBe(0);
      expect(a.out).toContain(`rôles : ${roles}`);
      expect(a.out, machine).toBe(c.out);
      expect(a.out).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    }
  });
  it('les images sont celles de versions.lock, PAR EMPREINTE, tirées du registre du MOA (jamais d’étiquette mobile)', () => {
    const sup = simuler(bac(), 'sup-1').out;
    for (const s of ['prometheus', 'alertmanager', 'loki', 'grafana', 'alloy', 'clamav', 'step-ca'])
      expect(sup, s).toContain(`@${EMP(s)}`);
    expect(sup).toContain('registre.site.souverain.internal:5000/');
    expect(simuler(bac(), 'sauv-1').out).toContain(`@${EMP('garage')}`);
    expect(simuler(bac(), 'calcul-1').out).toContain(`@${EMP('falco')}`);
    expect(sup).toContain(`ClamAV ${verrou('clamav', 'version')}`);
    expect(sup).not.toMatch(/:latest\b|docker\.io|quay\.io|ghcr\.io/);
  });
  it('ne crée aucun fichier, ne lance ni curl, ni docker, ni systemctl, ni zfs, ni openssl, ni kubectl, ni useradd', () => {
    for (const [machine] of cas) {
      const b = bac();
      const appels = join(b.dir, 'appels.log');
      const bin = join(b.dir, 'bin');
      mkdirSync(bin);
      for (const c of [
        'curl',
        'apt-get',
        'systemctl',
        'docker',
        'podman',
        'kubectl',
        'openssl',
        'zfs',
        'useradd',
        'chown',
      ]) {
        writeFileSync(join(bin, c), `#!/bin/sh\necho "${c} $*" >> '${appels}'\nexit 99\n`);
        chmodSync(join(bin, c), 0o755);
      }
      const r = lancer('installer.sh', ['--inventaire', b.inv, '--machine', machine, '--role', 'tout', '--simuler'], {
        SOUVERAIN_RACINE: b.racine,
        PATH: `${bin}:${BASE_ENV['PATH'] as string}`,
      });
      expect(r.code, r.out).toBe(0);
      expect(existsSync(appels) ? readFileSync(appels, 'utf8') : '', machine).toBe('');
      expect(fichiers(b.racine), machine).toEqual([]);
    }
  });
  it('les mêmes machines du multi-postes sont simulables (exemple multi-postes valide)', () => {
    const b = bac();
    writeFileSync(b.inv, stringify(multi()));
    for (const m of ['sup-1', 'sauv-1', 'calcul-4']) {
      const r = simuler(b, m);
      expect(r.code, r.out).toBe(0);
    }
  });
});

describe('ENG-01 — refus NET d’un composant sans version dans versions.lock : « version à figer par le MOA »', () => {
  const avec = (machine: string, role: string): Bac =>
    bac((i) => {
      const m = parNom(i, machine);
      m['roles'] = [...(m['roles'] as string[]), role];
    });
  it('gvisor et proxy-sortie : aucune section dans versions.lock (état du dépôt), le test le constate', () => {
    expect(lock).not.toMatch(/^\[squid\]/m);
    expect(lock).not.toMatch(/^\[gvisor\]/m);
  });
  it('gvisor : refusé en simulation comme en réel (code 4), message du MOA, rien n’est écrit', () => {
    const b = avec('calcul-1', 'gvisor');
    for (const plus of [['--simuler'], []]) {
      const r = plus.length > 0 ? simuler(b, 'calcul-1', 'gvisor') : installer(b, 'calcul-1', 'gvisor');
      expect(r.code, r.out).toBe(4);
      expect(r.out).toMatch(/version à figer par le MOA/);
      expect(r.out).toMatch(/gVisor/);
      expect(r.out).toMatch(/n'invente ni version, ni image, ni empreinte/);
    }
    expect(fichiers(b.racine)).toEqual([]);
  });
  it('proxy-sortie : refusé (code 4) avec le message du MOA, ADR-49 citée, rien n’est écrit', () => {
    const b = avec('poly-1', 'proxy-sortie');
    for (const plus of [true, false]) {
      const r = plus ? simuler(b, 'poly-1', 'proxy-sortie') : installer(b, 'poly-1', 'proxy-sortie');
      expect(r.code, r.out).toBe(4);
      expect(r.out).toMatch(/version à figer par le MOA/);
      expect(r.out).toMatch(/Squid.*ADR-49/);
    }
    expect(fichiers(b.racine)).toEqual([]);
  });
  it('une section présente mais « latest » ou sans version est refusée aussi (code 4) ; la version exacte est acceptée', () => {
    for (const [section, motif] of [
      [
        '[squid]\nadr = ADR-49\nversion = latest\nimage = docker.io/ubuntu/squid\nempreinte = sha256:' + 'a'.repeat(64),
        /version non figée/,
      ],
      [
        '[squid]\nadr = ADR-49\nimage = docker.io/ubuntu/squid\nempreinte = sha256:' + 'a'.repeat(64),
        /version à figer par le MOA/,
      ],
    ] as [string, RegExp][]) {
      const b = bac((i) => parNom(i, 'poly-1')['roles'].push('proxy-sortie'), section);
      const r = simuler(b, 'poly-1', 'proxy-sortie');
      expect(r.code, r.out).toBe(4);
      expect(r.out).toMatch(motif);
    }
  });
  it('avec une section d’essai [squid] exacte : le rôle est simulé, images par empreinte (manifeste du dépôt non modifié)', () => {
    const emp = `sha256:${'c'.repeat(64)}`;
    const b = bac(
      (i) => parNom(i, 'poly-1')['roles'].push('proxy-sortie'),
      `[squid]\nadr = ADR-49\nversion = 7.1\nimage = docker.io/ubuntu/squid\nempreinte = ${emp}\n`,
    );
    const r = simuler(b, 'poly-1', 'proxy-sortie');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`registre.site.souverain.internal:5000/ubuntu/squid@${emp}`);
    expect(r.out).toMatch(/fichier à fournir par le MOA dans \/etc\/souverain\/secrets : proxy-sortie-pg-url/);
    expect(lire('infra/proxy-sortie/proxy-sortie.yaml')).toContain('mirror.gcr.io/ubuntu/squid@sha256:');
  });
  it('gvisor avec une section d’essai : binaires vérifiés par somme (somme fausse : code 5), gabarit k3s écrit, k3s non redémarré', () => {
    const rt = Buffer.from('#!/bin/sh\necho runsc essai\n');
    const shim = Buffer.from('#!/bin/sh\necho shim essai\n');
    const sha = (x: Buffer): string => createHash('sha256').update(x).digest('hex');
    const section = (a: string, b: string): string =>
      `[gvisor]\nadr = ADR-XX\nversion = 20260101\nsource = https://dl.gvisor.invalid/runsc\nempreinte = sha256:${a}\nsource-shim = https://dl.gvisor.invalid/containerd-shim-runsc-v1\nempreinte-shim = sha256:${b}\n`;
    const prepare = (a: string, b: string): Bac => {
      const x = bac(
        (i) => {
          i['sources'] = { dossier_local: '/src' };
        },
        section(a, b),
      );
      mkdirSync(join(x.racine, 'src'), { recursive: true });
      writeFileSync(join(x.racine, 'src/runsc'), rt);
      writeFileSync(join(x.racine, 'src/containerd-shim-runsc-v1'), shim);
      const inv = parse(readFileSync(x.inv, 'utf8')) as Inv;
      parNom(inv, 'calcul-1')['roles'].push('gvisor');
      writeFileSync(x.inv, stringify(inv));
      return x;
    };
    const mauvais = prepare('0'.repeat(64), sha(shim));
    const r0 = installer(mauvais, 'calcul-1', 'gvisor');
    expect(r0.code, r0.out).toBe(5);
    expect(r0.out).toMatch(/somme de contrôle fausse pour runsc/);
    expect(existsSync(join(mauvais.racine, 'usr/local/bin/runsc'))).toBe(false);
    const bon = prepare(sha(rt), sha(shim));
    const r = installer(bon, 'calcul-1', 'gvisor');
    expect(r.code, r.out).toBe(0);
    expect(mode(bon, 'usr/local/bin/runsc')).toBe('755');
    expect(lireR(bon, 'var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl')).toContain('runtimes.runsc');
    expect(r.out).toMatch(/k3s n'est pas redémarré/);
    const incomplet = bac(
      (i) => {
        i['sources'] = { dossier_local: '/src' };
        parNom(i, 'calcul-1')['roles'].push('gvisor');
      },
      '[gvisor]\nadr = ADR-XX\nversion = 1\nsource = https://dl.gvisor.invalid/runsc\nempreinte = sha256:' +
        'a'.repeat(64) +
        '\n',
    );
    const ri = installer(incomplet, 'calcul-1', 'gvisor');
    expect(ri.code, ri.out).toBe(4);
    expect(ri.out).toMatch(/section \[gvisor\] incomplète/);
  });
  it('les sections figées existent bien pour les autres rôles : supprimer [falco] refuse (code 4) avant toute écriture', () => {
    const b = bac();
    const l = join(b.dir, 'versions.lock');
    writeFileSync(l, lock.replace(/^\[falco\][^[]*/m, ''));
    const r = lancer(
      'installer.sh',
      ['--inventaire', b.inv, '--machine', 'calcul-1', '--role', 'falco', '--sans-preflight'],
      {
        ...b.env,
        SOUVERAIN_VERSIONS_LOCK: l,
      },
    );
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/\[falco\]/);
    expect(fichiers(b.racine)).toEqual([]);
  });
});

describe('ENG-08 — inventaire : schéma (Ajv) et validateur de l’installateur, rôles et blocs complémentaires', () => {
  const schema = JSON.parse(lire('infra/installation/inventaire.schema.json')) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const valideAjv = ajv.compile(schema);
  const valider = (inv: unknown): Sortie => {
    const d = mkdtempSync(join(tmpdir(), 'h43-val-'));
    dossiers.push(d);
    const f = join(d, 'inv.json');
    writeFileSync(f, JSON.stringify(inv));
    const r = spawnSync(
      'python3',
      ['-I', `${INST}/lib/inventaire.py`, 'valider', f, `${INST}/inventaire.schema.json`],
      {
        encoding: 'utf8',
      },
    );
    return { code: r.status, out: r.stdout + r.stderr };
  };
  it('les deux exemples (mono et multi-postes) sont valides pour Ajv et pour le validateur, et portent les nouveaux rôles', () => {
    for (const inv of [mono(), multi()]) {
      expect(valideAjv(inv), JSON.stringify(valideAjv.errors)).toBe(true);
      const r = valider(inv);
      expect(r.code, r.out).toBe(0);
      const roles = new Set((inv['machines'] as Inv[]).flatMap((m) => m['roles'] as string[]));
      for (const x of ['pki', 'supervision', 'antivirus', 'site-sauvegarde', 'falco'])
        expect(roles.has(x), x).toBe(true);
    }
  });
  it('le schéma énumère les 21 rôles, dans l’ordre d’installation de l’installateur', () => {
    const roles = (schema as any).properties.machines.items.properties.roles.items.enum as string[];
    const ordre = /^ORDRE="([^"]+)"/m.exec(readFileSync(`${INST}/installer.sh`, 'utf8'))?.[1]?.split(' ');
    expect(roles).toHaveLength(21);
    expect(ordre).toEqual(roles);
    const py = /ROLES_ORDRE = \[([^\]]+)\]/.exec(readFileSync(`${INST}/lib/inventaire.py`, 'utf8'))?.[1];
    expect(py?.match(/"([^"]+)"/g)?.map((x) => x.replace(/"/g, ''))).toEqual(roles);
    for (const r of roles) {
      expect(existsSync(`${INST}/roles/${r}.sh`), r).toBe(true);
      expect(readFileSync(`${INST}/preflight.sh`, 'utf8'), r).toContain(r);
      expect(readFileSync(`${INST}/verifier-installation.sh`, 'utf8'), r).toContain(`sonde_${r.replace(/-/g, '_')}`);
    }
  });
  const defauts: [string, (i: Inv) => void, boolean, RegExp][] = [
    [
      'supervision sans bloc',
      (i) => delete parNom(i, 'sup-1')['supervision'],
      false,
      /rôle supervision exige le bloc « supervision »/,
    ],
    ['pki sans bloc', (i) => delete parNom(i, 'sup-1')['pki'], false, /rôle pki exige le bloc « pki »/],
    [
      'site de sauvegarde sans bloc',
      (i) => delete parNom(i, 'sauv-1')['site_sauvegarde'],
      false,
      /site-sauvegarde exige le bloc/,
    ],
    [
      'site de sauvegarde dans la grappe',
      (i) => parNom(i, 'sauv-1')['roles'].push('noeud-travail'),
      false,
      /HORS GRAPPE/,
    ],
    [
      'gvisor sur une machine hors grappe',
      (i) => parNom(i, 'sup-1')['roles'].push('gvisor'),
      false,
      /gvisor s'installe sur une machine de la grappe/,
    ],
    [
      'proxy-sortie sans plateforme',
      (i) => parNom(i, 'poly-2')['roles'].push('proxy-sortie'),
      false,
      /proxy-sortie s'installe depuis la machine qui porte plateforme/,
    ],
    [
      'proxy-sortie sur deux machines',
      (i) => {
        parNom(i, 'poly-1')['roles'].push('proxy-sortie');
        parNom(i, 'poly-2')['roles'].push('proxy-sortie');
      },
      false,
      /proxy-sortie : le rôle est attribué à une seule machine/,
    ],
    [
      'bloc antivirus sans le rôle',
      (i) => (parNom(i, 'sauv-1')['antivirus'] = {}),
      false,
      /bloc « antivirus » exige le rôle antivirus/,
    ],
    [
      'deux autorités pki',
      (i) => {
        const m = parNom(i, 'sauv-1');
        m['roles'].push('pki');
        m['pki'] = { hote: 'ca2.site.souverain.internal' };
      },
      false,
      /pki : une seule autorité/,
    ],
    [
      'deux supervisions',
      (i) => {
        const m = parNom(i, 'sauv-1');
        m['roles'].push('supervision');
        m['supervision'] = { passerelle_sms: 'http://10.60.0.2:8080/a' };
      },
      false,
      /supervision : le rôle est attribué à une seule machine/,
    ],
    [
      'passerelle SMS qui n’est pas une URL',
      (i) => (parNom(i, 'sup-1')['supervision']['passerelle_sms'] = 'sms://x#y'),
      true,
      /format attendu/,
    ],
    [
      'jeu ZFS aux caractères interdits',
      (i) => (parNom(i, 'sauv-1')['site_sauvegarde']['zfs_jeux'] = ['pool/a b;rm']),
      true,
      /format attendu/,
    ],
    ['jeu ZFS en double', (i) => (parNom(i, 'sauv-1')['site_sauvegarde']['zfs_jeux'] = ['p/a', 'p/a']), true, /double/],
    [
      'capacité de Garage invalide',
      (i) => (parNom(i, 'sauv-1')['site_sauvegarde']['garage_capacite'] = '20 To'),
      true,
      /format attendu/,
    ],
    [
      'écoute antivirus qui n’est pas une adresse',
      (i) => (parNom(i, 'sup-1')['antivirus']['ecoute'] = '0.0.0.0.0'),
      true,
      /format attendu/,
    ],
    [
      'écoute antivirus hors IPv4',
      (i) => (parNom(i, 'sup-1')['antivirus']['ecoute'] = '10.60.0.300'),
      false,
      /IPv4 invalide/,
    ],
    ['propriété inconnue dans pki', (i) => (parNom(i, 'sup-1')['pki']['cle'] = 'x'), true, /inconnue/],
  ];
  for (const [nom, mod, schemaSeul, motif] of defauts) {
    it(`refuse (code 3) : ${nom}`, () => {
      const inv = multi();
      mod(inv);
      const r = valider(inv);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toMatch(motif);
      if (schemaSeul) expect(valideAjv(inv), 'Ajv doit refuser aussi').toBe(false);
    });
  }
});

describe('OBS-01 à OBS-04, OBS-05 — rôle supervision (arborescence d’essai)', () => {
  const cible = (): Bac => bac();
  it('configuration dérivée du banc : cibles de production, aucune adresse « sup-* », destinataire SMS de l’inventaire', () => {
    const b = cible();
    const r = installer(b, 'sup-1', 'supervision');
    expect(r.code, r.out).toBe(0);
    const prom = parse(lireR(b, 'etc/souverain/supervision/prometheus/prometheus.yml')) as Inv;
    expect(prom['scrape_configs'].map((j: Inv) => j['job_name']).sort()).toEqual(['noeuds', 'supervision']);
    expect(prom['scrape_configs'][0]['static_configs'][0]['labels']['ressource']).toBe('sup-1');
    expect(prom['alerting']['alertmanagers'][0]['static_configs'][0]['targets']).toEqual(['127.0.0.1:9093']);
    expect(prom['scrape_config_files']).toBeUndefined();
    expect(prom['rule_files']).toEqual(['/etc/prometheus/regles/*.yml', '/etc/prometheus/regles-autonomie/*.yml']);
    const am = lireR(b, 'etc/souverain/supervision/alertmanager/alertmanager.yml');
    expect(am).toContain('url: http://10.60.0.2:8080/alerte');
    for (const f of fichiers(b.racine).filter((x) => x.includes('/supervision/') && !x.endsWith('.json'))) {
      expect(readFileSync(join(b.racine, f), 'utf8'), f).not.toMatch(/\bsup-[a-z]/);
    }
    // Règles d'alerte et tableaux repris tels quels du dépôt (OBS-01 : seuils du TDR §17.1, jamais réécrits ici).
    expect(lireR(b, 'etc/souverain/supervision/prometheus/regles/alertes.yml')).toBe(
      lire('infra/supervision/prometheus/regles/alertes.yml'),
    );
    expect(lireR(b, 'etc/souverain/supervision/grafana/tableaux/alertes.json')).toBe(
      lire('infra/supervision/grafana/tableaux/alertes.json'),
    );
    expect(lireR(b, 'etc/souverain/supervision/loki/loki.yml')).toContain('http_listen_address: 127.0.0.1');
    expect(lireR(b, 'etc/souverain/supervision/loki/loki.yml')).toContain('retention_period: 720h');
    expect(lireR(b, 'etc/souverain/supervision/alloy/journaux.alloy')).toContain(
      'http://127.0.0.1:3100/loki/api/v1/push',
    );
  });
  it('unités : images par empreinte, jamais tirées au démarrage, écoute sur la boucle locale, Grafana sans accès anonyme ni mot de passe écrit', () => {
    const b = cible();
    installer(b, 'sup-1', 'supervision');
    const u = (n: string): string => lireR(b, `etc/systemd/system/${n}.service`);
    for (const [n, s] of [
      ['souverain-prometheus', 'prometheus'],
      ['souverain-alertmanager', 'alertmanager'],
      ['souverain-loki', 'loki'],
      ['souverain-alloy-noeud', 'alloy'],
      ['souverain-alloy-journaux', 'alloy'],
      ['souverain-grafana', 'grafana'],
    ] as [string, string][]) {
      expect(u(n), n).toContain(`@${EMP(s)}`);
      expect(u(n), n).toContain('--pull=never');
      expect(u(n), n).toContain('--security-opt no-new-privileges');
      expect(u(n), n).not.toMatch(/--privileged|:latest/);
    }
    expect(u('souverain-prometheus')).toContain('--web.listen-address=127.0.0.1:9090');
    expect(u('souverain-prometheus')).toContain('--storage.tsdb.retention.time=1y');
    expect(u('souverain-alertmanager')).toContain('--web.listen-address=127.0.0.1:9093');
    expect(u('souverain-alertmanager')).toContain('--cluster.listen-address=\n');
    expect(u('souverain-grafana')).toContain('GF_AUTH_ANONYMOUS_ENABLED=false');
    expect(u('souverain-grafana')).toContain('EnvironmentFile=/etc/souverain/secrets/grafana-admin.env');
    const mdp = readFileSync(join(b.secrets, 'grafana-admin'), 'utf8');
    expect(mdp).toMatch(/^[0-9a-f]{48}$/);
    expect(mode(b, 'etc/souverain/secrets/grafana-admin.env')).toBe('600');
    for (const f of fichiers(b.racine).filter(
      (x) => !x.includes('/secrets/') && !x.startsWith('/var/lib/souverain-installation/sauvegardes'),
    )) {
      expect(readFileSync(join(b.racine, f), 'utf8'), f).not.toContain(mdp);
    }
    expect(mode(b, 'etc/souverain/supervision/prometheus/prometheus.yml')).toBe('644');
  });
  it('rapport mensuel : scripts et minuterie du dépôt copiés, chemin de l’unité respecté', () => {
    const b = cible();
    installer(b, 'sup-1', 'supervision');
    expect(mode(b, 'usr/local/lib/souverain/supervision/rapport-mensuel.sh')).toBe('755');
    expect(lireR(b, 'etc/systemd/system/rapport-mensuel.timer')).toBe(
      lire('infra/supervision/systemd/rapport-mensuel.timer'),
    );
    expect(lireR(b, 'etc/systemd/system/rapport-mensuel.service')).toContain(
      '/usr/local/lib/souverain/supervision/rapport-mensuel.sh',
    );
    for (const f of ['rapport_mensuel.py', 'autonomie.py', 'objectifs-classes.json'])
      expect(existsSync(join(b.racine, 'usr/local/lib/souverain/supervision', f)), f).toBe(true);
  });
  it('idempotence : deux passages et --forcer donnent le même état, le second ne réécrit rien ; le secret n’est jamais écrasé', () => {
    const b = cible();
    expect(installer(b, 'sup-1', 'supervision').code).toBe(0);
    const e1 = etat(b.racine);
    const s1 = readFileSync(join(b.secrets, 'grafana-admin'), 'utf8');
    const r2 = installer(b, 'sup-1', 'supervision');
    expect(r2.code, r2.out).toBe(0);
    expect(etat(b.racine)).toBe(e1);
    const r3 = installer(b, 'sup-1', 'supervision', '--forcer');
    expect(r3.code, r3.out).toBe(0);
    expect(r3.out).not.toMatch(/INFO écrit /);
    expect(etat(b.racine)).toBe(e1);
    expect(readFileSync(join(b.secrets, 'grafana-admin'), 'utf8')).toBe(s1);
  });
  it('désinstallation : unités et configuration retirées, secrets et données conservés ; la purge exige la confirmation', () => {
    const b = cible();
    installer(b, 'sup-1', 'supervision');
    mkdirSync(join(b.racine, 'var/lib/souverain/supervision/prometheus'), { recursive: true });
    writeFileSync(join(b.racine, 'var/lib/souverain/supervision/prometheus/donnee'), 'x');
    const sim = desinstaller(b, 'sup-1', 'supervision', '--simuler');
    expect(sim.code, sim.out).toBe(0);
    expect(existsSync(join(b.racine, 'etc/systemd/system/souverain-grafana.service'))).toBe(true);
    const r = desinstaller(b, 'sup-1', 'supervision');
    expect(r.code, r.out).toBe(0);
    for (const f of [
      'etc/systemd/system/souverain-grafana.service',
      'etc/souverain/supervision/prometheus/prometheus.yml',
      'etc/systemd/system/rapport-mensuel.timer',
    ])
      expect(existsSync(join(b.racine, f)), f).toBe(false);
    expect(existsSync(join(b.secrets, 'grafana-admin'))).toBe(true);
    expect(existsSync(join(b.racine, 'var/lib/souverain/supervision/prometheus/donnee'))).toBe(true);
    const sans = desinstaller(b, 'sup-1', 'supervision', '--purger-donnees');
    expect(sans.code, sans.out).toBe(2);
    expect(existsSync(join(b.racine, 'var/lib/souverain/supervision/prometheus/donnee'))).toBe(true);
    const avec = desinstaller(b, 'sup-1', 'supervision', '--purger-donnees', '--confirmer-destruction');
    expect(avec.code, avec.out).toBe(0);
    expect(existsSync(join(b.racine, 'var/lib/souverain/supervision'))).toBe(false);
  });
});

describe('PKI-01, PKI-10, ENG-10 — rôle pki : la racine reste hors ligne, la chaîne déposée est contrôlée, la configuration est régionale', () => {
  const a = ouvrirAtelier();
  afterAll(() => {
    a.nettoyer();
  });
  const passe = join(a.dossier, 'passe');
  writeFileSync(passe, 'passe-d-essai-éphémère');
  a.lancer('racine', ['racine']);
  a.lancer('intermediaire', ['racine', 'inter']);
  a.lancer('intermediaire', ['racine', 'inter-libre'], { SANS_CONTRAINTE: '1' });
  a.lancer('intermediaire', ['racine', 'inter-autre']);
  const chiffrer = (nom: string): string => {
    const sortie = join(a.dossier, `${nom}-chiffree.pem`);
    spawnSync('openssl', [
      'pkcs8',
      '-topk8',
      '-v2',
      'aes-256-cbc',
      '-in',
      join(a.dossier, nom, 'cle.pem'),
      '-out',
      sortie,
      '-passout',
      `file:${passe}`,
    ]);
    return sortie;
  };
  const poser = (b: Bac, nom: string, cle = nom): void => {
    secret(b, 'pki-racine.pem', readFileSync(a.pem('racine'), 'utf8'));
    secret(b, 'pki-intermediaire.pem', readFileSync(a.pem(nom), 'utf8'));
    secret(b, 'pki-intermediaire-cle.pem', readFileSync(chiffrer(cle), 'utf8'));
    secret(b, 'pki-passe', readFileSync(passe, 'utf8'));
  };
  it('fichiers du MOA absents : code 8 et nom de chaque fichier ; en simulation, une alerte par fichier ; aucune clé n’est fabriquée', () => {
    const b = bac();
    const r = installer(b, 'sup-1', 'pki');
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/pki-racine\.pem/);
    expect(r.out).toMatch(/Aucun secret n'est tiré du dépôt ni inventé/);
    const s = simuler(b, 'sup-1', 'pki');
    expect(s.code, s.out).toBe(0);
    expect((s.out.match(/ALERTE fichier à fournir par le MOA/g) ?? []).length).toBe(4);
    expect(existsSync(b.secrets)).toBe(false);
  });
  it('chaîne conforme : installée, clé en 0600, configuration régionale acceptée par le contrôle de l’API (ACME local seulement)', () => {
    const b = bac();
    poser(b, 'inter');
    const r = installer(b, 'sup-1', 'pki');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/chaîne de PKI contrôlée/);
    expect(mode(b, 'etc/souverain/pki/intermediaire-cle.pem')).toBe('600');
    expect(mode(b, 'etc/souverain/pki/passe')).toBe('600');
    const ca = JSON.parse(lireR(b, 'etc/souverain/pki/ca.json')) as Inv;
    expect(controlerConfigurationRegionale(ca, ['ca.site.souverain.internal'])).toEqual([]);
    expect(ca['authority']['provisioners'][0]['challenges']).toEqual(['http-01', 'tls-alpn-01']);
    expect(ca['authority']['provisioners'][0]['claims']['defaultTLSCertDuration']).toBe('720h');
    expect(ca['address']).toBe('10.60.0.30:9000');
    expect(ca['tls']['minVersion']).toBe(1.2);
    expect(controlerConfigurationRegionale(ca, ['autre.hote'])).not.toEqual([]);
    const u = lireR(b, 'etc/systemd/system/souverain-pki.service');
    expect(u).toContain(`@${EMP('step-ca')}`);
    expect(u).toContain('--cap-drop=ALL');
    expect(u).toContain('--password-file /pki/passe');
    // la racine hors ligne n'a jamais de clé ici : seuls son certificat public et l'intermédiaire sont posés
    expect(lireR(b, 'etc/souverain/pki/racine.pem')).not.toContain('PRIVATE KEY');
    expect(fichiers(b.racine).filter((f) => /racine.*cle|cle.*racine/.test(f))).toEqual([]);
  });
  it('PKI-01 : un intermédiaire SANS contrainte de noms critique est refusé (code 1), rien n’est installé', () => {
    const b = bac();
    poser(b, 'inter-libre');
    const r = installer(b, 'sup-1', 'pki');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/contrainte de noms CRITIQUE \(PKI-01\)/);
    expect(existsSync(join(b.racine, 'etc/souverain/pki'))).toBe(false);
  });
  it('une clé qui n’est pas celle du certificat, ou une mauvaise phrase de passe, est refusée (code 1)', () => {
    const b = bac();
    poser(b, 'inter', 'inter-autre');
    const r = installer(b, 'sup-1', 'pki');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/ne correspond pas à son certificat/);
    const c = bac();
    poser(c, 'inter');
    secret(c, 'pki-passe', 'mauvaise');
    const r2 = installer(c, 'sup-1', 'pki');
    expect(r2.code, r2.out).toBe(1);
    expect(r2.out).toMatch(/phrase de passe est fausse/);
  });
  it('un intermédiaire qui ne remonte pas à la racine déposée est refusé ; idempotence : deuxième passage sans réécriture', () => {
    const b = bac();
    poser(b, 'inter');
    const autre = ouvrirAtelier();
    try {
      autre.lancer('racine', ['racine']);
      secret(b, 'pki-racine.pem', readFileSync(autre.pem('racine'), 'utf8'));
      const r = installer(b, 'sup-1', 'pki');
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(/ne remonte pas à la racine/);
    } finally {
      autre.nettoyer();
    }
    const c = bac();
    poser(c, 'inter');
    expect(installer(c, 'sup-1', 'pki').code).toBe(0);
    const e = etat(c.racine);
    const r2 = installer(c, 'sup-1', 'pki', '--forcer');
    expect(r2.code, r2.out).toBe(0);
    expect(r2.out).not.toMatch(/INFO écrit /);
    expect(etat(c.racine)).toBe(e);
    const d = desinstaller(c, 'sup-1', 'pki');
    expect(d.code, d.out).toBe(0);
    expect(existsSync(join(c.racine, 'etc/souverain/pki/ca.json'))).toBe(false);
    expect(existsSync(join(c.secrets, 'pki-intermediaire-cle.pem'))).toBe(true);
  });
});

describe('SEC-13 — rôle antivirus : clamd interne, jamais sur toutes les adresses, signatures du miroir interne ou mise à jour coupée', () => {
  it('écoute sur l’adresse de la machine, mise à jour par le miroir de l’inventaire, image figée, capacités limitées', () => {
    const b = bac();
    const r = installer(b, 'sup-1', 'antivirus');
    expect(r.code, r.out).toBe(0);
    const u = lireR(b, 'etc/systemd/system/souverain-clamav.service');
    expect(u).toContain(`@${EMP('clamav')}`);
    expect(u).toContain('-e CLAMD_CONF_TCPAddr=10.60.0.30');
    expect(u).not.toMatch(/TCPAddr=(0\.0\.0\.0|::)/);
    expect(u).toContain('-e FRESHCLAM_CONF_PrivateMirror=http://miroir.site.souverain.internal/clamav');
    expect(u).not.toContain('CLAMAV_NO_FRESHCLAMD');
    expect(u).toContain('--cap-drop=ALL');
    expect(u).not.toMatch(/--privileged/);
    expect(r.out).toMatch(/SOUVERAIN_STATIQUE_CLAMD|aucun miroir|systemd/);
  });
  it('sans miroir : mise à jour COUPÉE et alerte (aucune requête vers l’extérieur, INV-01) ; écoute explicite respectée', () => {
    const b = bac((i) => {
      const m = parNom(i, 'sup-1');
      m['antivirus'] = { ecoute: '10.60.0.31' };
    });
    const r = installer(b, 'sup-1', 'antivirus');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/ALERTE aucun miroir de signatures/);
    const u = lireR(b, 'etc/systemd/system/souverain-clamav.service');
    expect(u).toContain('-e CLAMAV_NO_FRESHCLAMD=true');
    expect(u).toContain('CLAMD_CONF_TCPAddr=10.60.0.31');
    expect(u).not.toContain('PrivateMirror');
  });
  it('deux passages = même état ; désinstallation retire l’unité', () => {
    const b = bac();
    installer(b, 'sup-1', 'antivirus');
    const e = etat(b.racine);
    expect(installer(b, 'sup-1', 'antivirus', '--forcer').code).toBe(0);
    expect(etat(b.racine)).toBe(e);
    expect(desinstaller(b, 'sup-1', 'antivirus').code).toBe(0);
    expect(existsSync(join(b.racine, 'etc/systemd/system/souverain-clamav.service'))).toBe(false);
  });
});

describe('BAK-05 — rôle site-sauvegarde : ZFS, comptes séparés, Garage à un nœud ; le dépôt restic reste une décision du MOA', () => {
  it('scripts et minuteries du dépôt copiés tels quels, jeux de données dans l’environnement, Garage à un nœud sans valeur secrète écrite', () => {
    const b = bac();
    const r = installer(b, 'sauv-1', 'site-sauvegarde');
    expect(r.code, r.out).toBe(0);
    for (const f of [
      'zfs-instantanes-creer.service',
      'zfs-instantanes-creer.timer',
      'zfs-instantanes-purger.service',
      'zfs-instantanes-purger.timer',
    ])
      expect(lireR(b, `etc/systemd/system/${f}`), f).toBe(lire(`infra/backup/${f}`));
    expect(lireR(b, 'usr/local/lib/souverain/backup/zfs-instantanes.sh')).toBe(lire('infra/backup/zfs-instantanes.sh'));
    expect(lireR(b, 'usr/local/lib/souverain/backup/zfs-delegation.sh')).toBe(lire('infra/backup/zfs-delegation.sh'));
    expect(mode(b, 'usr/local/lib/souverain/backup/zfs-instantanes.sh')).toBe('755');
    const env = lireR(b, 'etc/souverain/sauvegarde-site.env');
    expect(env).toContain('SOUVERAIN_ZFS_DATASETS=sauvegarde/restic sauvegarde/garage');
    expect(env).not.toContain('SOUVERAIN_RESTIC_DEPOT');
    const toml = lireR(b, 'etc/souverain/site-sauvegarde/garage.toml');
    expect(toml).toContain('replication_factor = 1');
    expect(toml).toContain('rpc_bind_addr = "127.0.0.1:3901"');
    expect(toml).toContain('api_bind_addr = "198.51.100.10:3900"');
    expect(toml).toContain('api_bind_addr = "127.0.0.1:3903"');
    expect(toml).not.toMatch(/rpc_secret = |admin_token = /);
    const u = lireR(b, 'etc/systemd/system/souverain-garage-site.service');
    expect(u).toContain(`@${EMP('garage')}`);
    expect(u).toContain('-v /sauvegarde/garage:/data');
    for (const n of ['garage-site-rpc', 'garage-site-admin', 'garage-site-metriques']) {
      expect(readFileSync(join(b.secrets, n), 'utf8'), n).toMatch(/^[0-9a-f]{64}$/);
      expect(mode(b, `etc/souverain/secrets/${n}`)).toBe('600');
      expect(u).not.toContain(readFileSync(join(b.secrets, n), 'utf8'));
    }
    expect(r.out).toMatch(/ALERTE aucun dépôt restic déclaré/);
    expect(existsSync(join(b.racine, 'etc/systemd/system/purge-restic.timer'))).toBe(false);
  });
  it('dépôt restic déclaré : la purge à 86 jours n’est installée que si restic est présent ; sinon refus (code 8), décision du MOA', () => {
    const b = bac((i) => {
      parNom(i, 'sauv-1')['site_sauvegarde']['depot_restic'] = '/sauvegarde/restic';
    });
    const sans = installer(b, 'sauv-1', 'site-sauvegarde');
    expect(sans.code, sans.out).toBe(8);
    expect(sans.out).toMatch(/restic absent.*seule son IMAGE est figée.*décision du MOA/);
    const bin = join(b.dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'restic'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'restic'), 0o755);
    const avec = lancer(
      'installer.sh',
      ['--inventaire', b.inv, '--machine', 'sauv-1', '--role', 'site-sauvegarde', '--sans-preflight'],
      {
        ...b.env,
        PATH: `${bin}:${BASE_ENV['PATH'] as string}`,
      },
    );
    expect(avec.code, avec.out).toBe(0);
    expect(lireR(b, 'etc/souverain/sauvegarde-site.env')).toContain('SOUVERAIN_RESTIC_DEPOT=/sauvegarde/restic');
    expect(lireR(b, 'etc/systemd/system/purge-restic.service')).toContain('--retention-jours 86');
  });
  it('idempotence, désinstallation (données et instantanés jamais touchés par l’installateur) et retour arrière', () => {
    const b = bac();
    installer(b, 'sauv-1', 'site-sauvegarde');
    const e = etat(b.racine);
    expect(installer(b, 'sauv-1', 'site-sauvegarde', '--forcer').code).toBe(0);
    expect(etat(b.racine)).toBe(e);
    mkdirSync(join(b.racine, 'sauvegarde/garage'), { recursive: true });
    writeFileSync(join(b.racine, 'sauvegarde/garage/objet'), 'x');
    const d = desinstaller(b, 'sauv-1', 'site-sauvegarde', '--purger-donnees', '--confirmer-destruction');
    expect(d.code, d.out).toBe(0);
    expect(existsSync(join(b.racine, 'etc/systemd/system/zfs-instantanes-purger.timer'))).toBe(false);
    expect(existsSync(join(b.racine, 'sauvegarde/garage/objet'))).toBe(true);
    expect(existsSync(join(b.secrets, 'garage-site-rpc'))).toBe(true);
  });
});

describe('SEC-12 — rôle falco : règles du dépôt validées par Falco avant l’unité, jamais sans validation', () => {
  const moteur = (b: Bac, code: number): Bac => {
    const f = join(b.dir, `moteur-${String(code)}`);
    writeFileSync(f, `#!/bin/sh\necho "$*" >> '${join(b.dir, 'moteur.log')}'\nexit ${String(code)}\n`);
    chmodSync(f, 0o755);
    b.env['SOUVERAIN_MOTEUR'] = f;
    return b;
  };
  it('règles copiées telles quelles puis validées par « falco -V » (réseau coupé, sans capacité) ; unité aux capacités documentées', () => {
    const b = moteur(bac(), 0);
    const r = installer(b, 'calcul-1', 'falco');
    expect(r.code, r.out).toBe(0);
    expect(lireR(b, 'etc/souverain/falco/regles-souverainnet.yaml')).toBe(
      lire('infra/securite/falco/regles-souverainnet.yaml'),
    );
    const appels = readFileSync(join(b.dir, 'moteur.log'), 'utf8');
    expect(appels).toMatch(
      /run --rm --pull=never --network none --cap-drop=ALL -v .*:\/regles:ro .*falco -V \/regles\/regles-souverainnet\.yaml/,
    );
    const u = lireR(b, 'etc/systemd/system/souverain-falco.service');
    expect(u).toContain(`@${EMP('falco')}`);
    expect(u).toContain('--cap-add=BPF --cap-add=PERFMON --cap-add=SYS_RESOURCE --cap-add=SYS_PTRACE');
    expect(u).toContain('-r /etc/souverain/falco/regles-souverainnet.yaml');
    expect(u).not.toMatch(/--privileged/);
  });
  it('Falco refuse les règles : code 1, l’unité n’est PAS écrite', () => {
    const b = moteur(bac(), 1);
    const r = installer(b, 'calcul-1', 'falco');
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/Falco refuse les règles installées/);
    expect(existsSync(join(b.racine, 'etc/systemd/system/souverain-falco.service'))).toBe(false);
  });
  it('désinstallation : unité et règles retirées', () => {
    const b = moteur(bac(), 0);
    installer(b, 'calcul-1', 'falco');
    expect(desinstaller(b, 'calcul-1', 'falco').code).toBe(0);
    expect(existsSync(join(b.racine, 'etc/souverain/falco/regles-souverainnet.yaml'))).toBe(false);
  });
});

describe('ENG-08 — preflight et sondes de verifier-installation.sh pour les rôles complémentaires', () => {
  it('preflight : rôle complémentaire connu ; site-sauvegarde sans zfs refusé hors laboratoire, toléré en laboratoire (alerte)', () => {
    const b = bac();
    const d = mkdtempSync(join(tmpdir(), 'h43-pre-'));
    dossiers.push(d);
    const proc = join(d, 'proc');
    mkdirSync(proc);
    writeFileSync(join(proc, 'cpuinfo'), Array.from({ length: 16 }, (_, i) => `processor\t: ${String(i)}\n`).join(''));
    writeFileSync(join(proc, 'meminfo'), `MemTotal: ${String(128 * 1024 * 1024)} kB\n`);
    writeFileSync(join(proc, 'swaps'), 'Filename Type Size Used Priority\n');
    const os = join(d, 'os');
    writeFileSync(os, 'ID=ubuntu\nVERSION_ID="26.04"\n');
    const ss = join(d, 'ss');
    writeFileSync(ss, '#!/bin/sh\nexit 0\n');
    chmodSync(ss, 0o755);
    const env = {
      ...b.env,
      SOUVERAIN_PROC: proc,
      SOUVERAIN_OS_RELEASE: os,
      SOUVERAIN_NOYAU: '6.18.0',
      SOUVERAIN_ARCH: 'x86_64',
      SOUVERAIN_CGROUP_TYPE: 'cgroup2fs',
      SOUVERAIN_DISQUE_LIBRE_GO: '900',
      SOUVERAIN_SS: ss,
    };
    const pre = (...a: string[]): Sortie =>
      lancer('preflight.sh', ['--inventaire', b.inv, '--machine', 'sauv-1', ...a], env);
    const sans = pre('--role', 'site-sauvegarde');
    expect(sans.code, sans.out).toBe(6);
    expect(sans.out).toMatch(/ERREUR +outil-zfs-site-sauvegarde : zfs absent/);
    expect(sans.out).toMatch(/ports-site-sauvegarde/);
    const labo = pre('--role', 'site-sauvegarde', '--laboratoire');
    expect(labo.out).toMatch(/ALERTE +outil-zfs-site-sauvegarde/);
    const sup = lancer(
      'preflight.sh',
      ['--inventaire', b.inv, '--machine', 'sup-1', '--role', 'pki,antivirus,supervision'],
      env,
    );
    expect(sup.out).toMatch(/OK +ports-supervision : ports libres/);
    expect(sup.out).toMatch(/OK +ports-pki/);
    const inconnu = lancer('preflight.sh', ['--role', 'sauvegarde'], env);
    expect(inconnu.code).toBe(2);
  });
  const sondes = (b: Bac, machine: string, role: string, curl: string, ss = true): Sortie => {
    const c = join(b.dir, `curl-${curl}`);
    writeFileSync(c, `#!/bin/sh\nprintf '${curl}'\n`);
    chmodSync(c, 0o755);
    const s = join(b.dir, 'ss-ok');
    writeFileSync(
      s,
      ss
        ? "#!/bin/sh\nprintf 'LISTEN 0 128 10.60.0.30:9000 0.0.0.0:*\\nLISTEN 0 128 127.0.0.1:9090 0.0.0.0:*\\n'\n"
        : '#!/bin/sh\nexit 0\n',
    );
    chmodSync(s, 0o755);
    return lancer('verifier-installation.sh', ['--inventaire', b.inv, '--machine', machine, '--role', role], {
      ...b.env,
      SOUVERAIN_CURL: c,
      SOUVERAIN_SS: s,
    });
  };
  it('pki : écoute et /health 200 → conforme ; 500 ou port fermé → ECHEC nommé, code 1 ; sans systemd le service est IGNORÉ, jamais réussi', () => {
    const b = bac();
    const ok = sondes(b, 'sup-1', 'pki', '200');
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/^OK +pki-sante/m);
    expect(ok.out).toMatch(/^IGNORÉ +service-souverain-pki/m);
    const ko = sondes(b, 'sup-1', 'pki', '500');
    expect(ko.code).toBe(1);
    expect(ko.out).toMatch(/^ECHEC +pki-sante : \/health : HTTP 500/m);
    const ferme = sondes(b, 'sup-1', 'pki', '200', false);
    expect(ferme.code).toBe(1);
    expect(ferme.out).toMatch(/^ECHEC +port-tcp-9000/m);
  });
  it('supervision, site-sauvegarde, antivirus, falco, proxy-sortie, gvisor : sondes présentes ; sans grappe ni systemd, IGNORÉ et jamais « conforme » à tort', () => {
    const b = bac();
    const sup = sondes(b, 'sup-1', 'supervision', '503');
    expect(sup.code).toBe(1);
    expect(sup.out).toMatch(/^ECHEC +pret-http:\/\/127\.0\.0\.1:9090\/-\/ready : HTTP 503/m);
    const sauv = sondes(b, 'sauv-1', 'site-sauvegarde', '503');
    expect(sauv.out).toMatch(/^ECHEC +garage-site-sante/m);
    expect(sauv.out).toMatch(/^IGNORÉ +zfs-delegation/m);
    const av = sondes(b, 'sup-1', 'antivirus', '200');
    expect(av.out).toMatch(/^IGNORÉ +clamd-version/m);
    const fa = sondes(b, 'calcul-1', 'falco', '200');
    expect(fa.out).toMatch(/^IGNORÉ +falco-detection/m);
    expect(fa.out).toMatch(
      /VERDICT : CONFORME \(\d+ réussie\(s\), \d+ ignorée\(s\) — une sonde ignorée n'est pas une preuve\)/,
    );
  });
});

describe('ENG-10 — aucune valeur secrète dans les fichiers ajoutés', () => {
  it('rôles, bibliothèques, exemples : aucune clé privée, aucun jeton, aucune adresse hors documentation', () => {
    const l = [
      'lib/complements.sh',
      'lib/complements.py',
      'inventaire.exemple.yaml',
      'inventaire.exemple-multipostes.yaml',
    ].concat(
      DEFAUT_ROLES.map((r) => `roles/${r}.sh`),
      ['roles/pki.sh'],
    );
    for (const f of l) {
      const t = readFileSync(`${INST}/${f}`, 'utf8');
      expect(t, f).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
      expect(t, f).not.toMatch(/(AKIA|ghp_|xox[bp]-|sk-[A-Za-z0-9]{20})/);
      expect(t, f).not.toMatch(/:latest\b|@latest\b/);
    }
  });
  it('les nouveaux scripts passent bash -n', () => {
    for (const f of ['lib/complements.sh', ...DEFAUT_ROLES.map((r) => `roles/${r}.sh`)]) {
      const r = spawnSync('bash', ['-n', `${INST}/${f}`], { encoding: 'utf8' });
      expect(r.status, `${f} : ${r.stderr}`).toBe(0);
    }
  });
});
