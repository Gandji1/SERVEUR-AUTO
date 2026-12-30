/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any -- les inventaires YAML sont des documents libres, construits et modifiés par les essais */
/**
 * Nœud de stockage ANDROID (rôle noeud-stockage-android, ADR-07, INV-06) : un Android avec carte mémoire REJOINT la grappe d'objets
 * Garage existante ; ce n'est pas un nouveau type de stockage. Exigences : INV-06 (une technologie et une couche de réplication :
 * Garage, même version et même empreinte), DAT-09 (trois copies sur trois zones de SERVEURS : un Android n'y compte pas), CLU-09,
 * INV-04 (aucune disposition d'un nœud isolé, aucune capacité supérieure à l'espace libre), ENG-01 (binaire arm64 figé par
 * empreinte, rien d'inventé : « version à figer par le MOA »), ENG-08 (idempotence, --simuler sans effet), ENG-10 (secrets sur
 * place, jamais dans le dépôt), INV-01 (appareils du MOA).
 *
 * Ce que ces essais exécutent VRAIMENT : les scripts bash et le validateur Python ; la logique du rôle contre un FAUX Garage
 * (script d'essai) et un faux `uname`/`df`/`getconf` ; la jonction réelle contre de VRAIES instances Garage v2.6.0 (binaire
 * x86_64 de l'image figée, lancé sur cet hôte) avec le MÊME rôle et le MÊME fichier de configuration.
 * NON VÉRIFIÉ : sur un Android réel (Termux, carte, batterie, Termux:Boot, réveil) et sur arm64 (aucune émulation arm64 ici) ;
 * le binaire arm64 n'est pas exécuté ; sa somme est celle que préparer-garage-android.sh relève de l'image figée.
 */
import { spawn, spawnSync } from 'node:child_process';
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const INST = `${R}/infra/installation`;
const ENTREE = `${R}/infra/livraison/installer-android.sh`;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
type Inv = Record<string, any>;
interface Sortie {
  code: number | null;
  out: string;
  stdout: string;
}
const BASE_PATH = process.env['PATH'] ?? '/usr/bin:/bin';
const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});

const CARTE = '/storage/1234-ABCD/Android/data/com.termux/files/souverain';
const ID_PAIR = 'ab'.repeat(32);
const sha = (t: string | Buffer): string => createHash('sha256').update(t).digest('hex');

/** Faux Garage : le minimum de la ligne de commande (état dans STUB_ETAT, appels journalisés). */
const FAUX_GARAGE = `#!/bin/bash
E=\${STUB_ETAT:?}
mkdir -p "$E"
if [ "$1" = --version ]; then echo "garage v2.6.0 [faux garage d'essai]"; exit 0; fi
if [ "$1" = -c ]; then shift 2; fi
MOI=a1b2c3d4e5f60718
echo "$*" >>"$E/appels"
v=$(cat "$E/version" 2>/dev/null || echo "\${STUB_VERSION0:-1}")
case "$1 $2" in
  "server "*) touch "$E/up"; echo $$ >"$E/serveur.pid"; trap 'rm -f "$E/up"; exit 0' TERM INT
    while :; do sleep 0.3 & wait $!; done ;;
  "status "*) [ -f "$E/up" ] || exit 1
    echo "==== HEALTHY NODES ===="; echo "ID Hostname Address Tags Zone Capacity DataAvail ResyncQueue Version"
    echo "$MOI  tel  127.0.0.1:3901  NO ROLE ASSIGNED  N/A"
    if [ -f "$E/connecte" ]; then echo "9999aaaabbbbcccc  ?  10.60.0.21:3901  []  zone-a  1G  ?  N/A"; fi ;;
  "node id") echo "\${MOI}$(printf '0%.0s' $(seq 1 48))@127.0.0.1:3901" ;;
  "node connect") [ ! -f "$E/refuse" ] || exit 1; [[ "$3" =~ ^[0-9a-f]{64}@ ]] || exit 1; touch "$E/connecte" ;;
  "layout show") echo "==== CURRENT CLUSTER LAYOUT ===="; echo "ID Tags Zone Capacity Usable capacity"
    [ ! -f "$E/connecte" ] || echo "9999aaaabbbbcccc  []  zone-a  1G  1G (100%)"
    [ ! -f "$E/role" ] || echo "$MOI  [] $(cat "$E/role")"
    echo; echo "Current cluster layout version: $v"
    if [ -f "$E/staged" ] || [ -n "\${STUB_STAGE_AUTRE:-}" ]; then echo "==== STAGED ROLE CHANGES ===="; echo "ID Tags Zone Capacity"; echo "\${STUB_STAGE_AUTRE:-$MOI}  []  z  1G"; fi ;;
  "layout assign") [ "$3" = "$MOI" ] || exit 1; echo "$5 $7" >"$E/staged" ;;
  "layout remove") echo remove >"$E/staged" ;;
  "layout apply") [ "$4" = "$((v + 1))" ] || exit 1
    if [ "$(cat "$E/staged" 2>/dev/null)" = remove ]; then rm -f "$E/role"; else cp "$E/staged" "$E/role"; fi
    rm -f "$E/staged"; echo "$4" >"$E/version" ;;
  *) exit 2 ;;
esac
`;

interface Bac {
  dir: string;
  racine: string; // $PREFIX de Termux
  sys: string; // chemins système de l'appareil (/storage)
  fiche: string;
  env: Record<string, string>;
  etat: string;
  appels: () => string[];
  journalWake: string;
}
const sectionAndroid = (somme: string, version = 'v2.6.0'): string =>
  `\n[garage-android]\nadr = ADR-07\nversion = ${version}\nfichier = garage-aarch64-${version}\nsha256 = ${somme}\n`;
/** versions.lock du dépôt, SANS toute section [garage-android] (l'état du dépôt avant la décision du MOA). */
const lockSansAndroid = (): string => lire('versions.lock').replace(/\n\[garage-android\]\n(?:(?!\[).*\n?)*/, '\n');
function fiche(o: Record<string, string> = {}): string {
  const v: Record<string, string> = {
    INV_MACHINE: 'tel-1',
    INV_ADRESSE: '10.60.0.40',
    INV_INTERFACE: 'wlan0',
    INV_ROLES: 'noeud-stockage-android',
    INV_DOMAINE: 'exemple.invalid',
    INV_REGION: 'mere',
    INV_SOURCES_BINAIRES: '',
    INV_SOURCES_LOCALES: '/src',
    INV_ANDROID_CARTE: CARTE,
    INV_ANDROID_CAPACITE: '100G',
    INV_ANDROID_ZONE: 'zone-d',
    INV_ANDROID_GRAPPE: `${ID_PAIR}@10.60.0.21:3901`,
    INV_ANDROID_PORT_RPC: '3901',
    INV_ANDROID_PORT_S3: '3900',
    INV_ANDROID_PORT_ADMIN: '3903',
    INV_ANDROID_NOEUDS: 'tel-1=zone-d',
    INV_PORTEURS_OBJETS: 'calcul-1=zone-a calcul-2=zone-b calcul-3=zone-c calcul-4=zone-a',
    INV_OBJETS_REPLIQUES: '3',
    ...o,
  };
  return Object.entries(v)
    .map(([k, x]) => `${k}='${x}'`)
    .join('\n')
    .concat('\n');
}

function bac(
  opt: { binaire?: string | Buffer; lock?: string; fiche?: Record<string, string>; sansCarte?: boolean } = {},
): Bac {
  const dir = mkdtempSync(join(tmpdir(), 'h49-and-'));
  dossiers.push(dir);
  const racine = join(dir, 'prefix');
  const sys = join(dir, 'sys');
  const bin = join(dir, 'bin');
  const etat = join(dir, 'stub');
  mkdirSync(join(racine, 'src'), { recursive: true });
  mkdirSync(join(dir, 'home'), { recursive: true });
  mkdirSync(bin);
  if (opt.sansCarte !== true) mkdirSync(join(sys, CARTE), { recursive: true });
  const binaire = opt.binaire ?? FAUX_GARAGE;
  writeFileSync(join(racine, 'src', 'garage-aarch64-v2.6.0'), binaire);
  const lock = opt.lock ?? lockSansAndroid() + sectionAndroid(sha(binaire));
  writeFileSync(join(dir, 'versions.lock'), lock);
  const journalWake = join(dir, 'wake.log');
  const script = (nom: string, corps: string): void => {
    writeFileSync(join(bin, nom), `#!/bin/sh\n${corps}\n`);
    chmodSync(join(bin, nom), 0o755);
  };
  script('uname', 'if [ "$1" = -m ]; then echo "${FAKE_UNAME:-aarch64}"; else exec /usr/bin/uname "$@"; fi');
  script('getconf', 'if [ "$1" = LONG_BIT ]; then echo "${FAKE_LONG_BIT:-64}"; else exec /usr/bin/getconf "$@"; fi');
  script(
    'df',
    'case "$2" in */storage/*) ko=${FAKE_DF_CARTE_KO:-209715200} ;; *) ko=${FAKE_DF_INTERNE_KO:-8388608} ;; esac\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "x 0 0 $ko 0% /mnt"',
  );
  script('termux-wake-lock', `echo wake-lock >>'${journalWake}'`);
  script('termux-wake-unlock', `echo wake-unlock >>'${journalWake}'`);
  script('curl', `echo "curl $*" >>'${join(dir, 'reseau.log')}'; exit 99`);
  const f = join(dir, 'fiche-tel-1.env');
  writeFileSync(f, fiche(opt.fiche));
  return {
    dir,
    racine,
    sys,
    fiche: f,
    etat,
    journalWake,
    appels: () =>
      existsSync(join(etat, 'appels')) ? readFileSync(join(etat, 'appels'), 'utf8').trim().split('\n') : [],
    env: {
      PATH: `${bin}:${BASE_PATH}`,
      HOME: join(dir, 'home'),
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      PREFIX: racine,
      TERMUX_VERSION: '0.118.0',
      SOUVERAIN_RACINE: racine,
      SOUVERAIN_ANDROID_RACINE: sys,
      SOUVERAIN_ANDROID_BOOT: join(dir, 'home/.termux/boot'),
      SOUVERAIN_ANDROID_ELF: 'script',
      SOUVERAIN_ANDROID_ATTENTE: '10',
      SOUVERAIN_VERSIONS_LOCK: join(dir, 'versions.lock'),
      STUB_ETAT: etat,
    },
  };
}

function lancerEntree(
  b: Bac,
  cmd: string,
  args: string[] = [],
  env: Record<string, string> = {},
  entree = b.fiche,
): Sortie {
  const r = spawnSync('bash', [ENTREE, cmd, entree, ...args], {
    cwd: R,
    encoding: 'utf8',
    env: { ...b.env, ...env },
    timeout: 120_000,
  });
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
}
const poser = (b: Bac, env: Record<string, string> = {}, args: string[] = []): Sortie =>
  lancerEntree(b, 'poser', args, env);
const arreter = (b: Bac): void => {
  spawnSync('sh', [join(b.racine, 'bin/souverain-garage-arreter')], { env: b.env, encoding: 'utf8' });
};
/** Empreinte de l'état (chemins, modes, contenus), sans journaux, marques d'exécution, état du faux Garage ni identifiant de processus. */
function etatArbre(racine: string): string {
  const h = createHash('sha256');
  const marcher = (rel: string): void => {
    for (const nom of readdirSync(join(racine, rel)).sort()) {
      const r = `${rel}/${nom}`;
      if (
        [
          '/src',
          '/var/log',
          '/var/lib/souverain-installation',
          '/var/lib/souverain/android/garage.pid',
          '/var/lib/souverain/android/garage/meta',
          '/tmp',
        ].includes(r)
      )
        continue; // meta : état du démon Garage
      const st = statSync(join(racine, r));
      if (st.isDirectory()) {
        h.update(`${r}\0d\0${(st.mode & 0o777).toString(8)}\0`);
        marcher(r);
      } else if (/\/secrets\//.test(r)) h.update(`${r}\0${(st.mode & 0o777).toString(8)}\0${String(st.size)}\0`);
      else h.update(`${r}\0${(st.mode & 0o777).toString(8)}\0`).update(readFileSync(join(racine, r)));
    }
  };
  marcher('');
  return h.digest('hex');
}
const deposerSecretRpc = (b: Bac, v = 'c'.repeat(64)): void => {
  const d = join(b.racine, 'etc/souverain/secrets');
  mkdirSync(d, { recursive: true, mode: 0o700 });
  writeFileSync(join(d, 'garage-rpc'), `${v}\n`, { mode: 0o600 });
};
function pret(opt: Parameters<typeof bac>[0] = {}): Bac {
  const b = bac(opt);
  deposerSecretRpc(b);
  return b;
}

// ------------------------------------------------------------------------------------------------------------------
describe("INV-06 : le rôle est une entrée du schéma, des exemples et de l'ordre d'installation", () => {
  const schema = JSON.parse(lire('infra/installation/inventaire.schema.json'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const valideAjv = ajv.compile(schema);
  const multi = (): Inv => parse(lire('infra/installation/inventaire.exemple-multipostes.yaml')) as Inv;
  const valider = (inv: Inv): Sortie => {
    const d = mkdtempSync(join(tmpdir(), 'h49-inv-'));
    dossiers.push(d);
    const f = join(d, 'inv.yaml');
    writeFileSync(f, stringify(inv));
    const r = spawnSync(
      'python3',
      ['-I', `${INST}/lib/inventaire.py`, 'valider', f, `${INST}/inventaire.schema.json`],
      { encoding: 'utf8' },
    );
    return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
  };
  const tel = (inv: Inv): Inv => (inv['machines'] as Inv[]).find((m) => m['nom'] === 'tel-1') as Inv;

  it("INV-06 : l'exemple multi-postes porte un Android, valide pour Ajv et pour le validateur de l'installateur, sans alerte nouvelle", () => {
    expect(tel(multi())['roles']).toEqual(['noeud-stockage-android']);
    expect(valideAjv(multi()), JSON.stringify(valideAjv.errors)).toBe(true);
    const r = valider(multi());
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/Android/);
  });
  it("INV-06 : le schéma, l'ordre de installer.sh, le validateur, preflight.sh et « roles » connaissent le même rôle", () => {
    expect(schema.properties.machines.items.properties.roles.items.enum).toContain('noeud-stockage-android');
    expect(lire('infra/installation/installer.sh')).toMatch(/stockage-objets noeud-stockage-android bases-postgres/);
    expect(lire('infra/installation/lib/inventaire.py')).toMatch(/"stockage-objets",\n {4}"noeud-stockage-android"/);
    expect(lire('infra/installation/preflight.sh')).toMatch(/stockage-objets \| noeud-stockage-android/);
    expect(existsSync(`${INST}/roles/noeud-stockage-android.sh`)).toBe(true);
  });
  const refus: [string, (i: Inv) => void, RegExp][] = [
    ['sans bloc android', (i) => delete tel(i)['android'], /exige le bloc « android »/],
    [
      'avec k3s (noeud-travail)',
      (i) => (tel(i)['roles'] = ['noeud-stockage-android', 'noeud-travail']),
      /ne porte que le rôle noeud-stockage-android/,
    ],
    [
      'avec un bloc donnees (réplique de serveur)',
      (i) => (tel(i)['donnees'] = { zone: 'zone-d', porte: ['objets'] }),
      /pas de bloc « donnees »/,
    ],
    [
      'données sur le stockage interne (emulated)',
      (i) => ((tel(i)['android'] as Inv)['carte'] = '/storage/emulated/0/souverain'),
      /pas une carte mémoire/,
    ],
    [
      'chemin hors /storage',
      (i) => ((tel(i)['android'] as Inv)['carte'] = '/data/data/com.termux/files/home'),
      /format attendu/,
    ],
    [
      'chemin relatif (..)',
      (i) => ((tel(i)['android'] as Inv)['carte'] = '/storage/1234-ABCD/../emulated/0'),
      /format attendu|pas une carte mémoire/,
    ],
    ['capacité sans unité', (i) => ((tel(i)['android'] as Inv)['capacite'] = '100'), /format attendu/],
    [
      'identité de grappe invalide',
      (i) => ((tel(i)['android'] as Inv)['grappe'] = 'abc@10.60.0.21:3901'),
      /format attendu/,
    ],
    [
      "pair = l'appareil lui-même",
      (i) => ((tel(i)['android'] as Inv)['grappe'] = `${ID_PAIR}@10.60.0.40:3901`),
      /pas être celle de l'appareil/,
    ],
    ['port hors plage', (i) => ((tel(i)['android'] as Inv)['port_rpc'] = 80), /< 1024/],
    ['bloc android sans le rôle', (i) => (tel(i)['roles'] = ['socle']), /exige le rôle noeud-stockage-android/],
    [
      "aucune grappe d'objets à rejoindre",
      (i) => {
        for (const m of i['machines'] as Inv[])
          m['roles'] = (m['roles'] as string[]).filter((r) => r !== 'stockage-objets');
      },
      /aucune grappe d'objets à rejoindre/,
    ],
    [
      "Android majoritaires (plus d'Android que de serveurs d'objets)",
      (i) => {
        for (const n of ['tel-2', 'tel-3', 'tel-4', 'tel-5']) {
          (i['machines'] as Inv[]).push({ ...structuredClone(tel(i)), nom: n, adresse: `10.60.0.4${n.slice(-1)}` });
        }
      },
      /jamais être majoritaires/,
    ],
  ];
  for (const [nom, mod, motif] of refus) {
    it(`DAT-09 : inventaire refusé — ${nom}`, () => {
      const i = multi();
      mod(i);
      const r = valider(i);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toMatch(motif);
    });
  }
  it('DAT-09 : les Android ne comptent pas dans les trois zones de serveurs (deux zones de serveurs + un Android = refusé)', () => {
    const i = multi();
    for (const m of i['machines'] as Inv[]) if (m['donnees']?.zone === 'zone-c') m['donnees'].zone = 'zone-a';
    const r = valider(i);
    expect(r.code, r.out).toBe(3);
    expect(r.out).toMatch(/Garage exige trois zones au minimum/);
  });
  it('DAT-09 : une zone qui ne contient que des Android est signalée comme fragile (alerte, jamais un silence)', () => {
    const i = multi();
    (tel(i)['android'] as Inv)['zone'] = 'zone-tel';
    const r = valider(i);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/zone « zone-tel » n'est portée que par des Android \(zone fragile/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 : validateur shell de la fiche (sans python3) = validateur Python complet', () => {
  /** Charge la fiche puis la valide : code et message. */
  function valideFiche(contenu: string): Sortie {
    const d = mkdtempSync(join(tmpdir(), 'h49-fiche-'));
    dossiers.push(d);
    const f = join(d, 'f.env');
    writeFileSync(f, contenu);
    const r = spawnSync(
      'bash',
      [
        '-c',
        `INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/lib/android-fiche.sh'; android_fiche_charger '${f}'; android_fiche_valider; echo VALIDE`,
      ],
      { encoding: 'utf8', env: { PATH: BASE_PATH } },
    );
    return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
  }
  it("ENG-08 : la fiche produite par « fiche » depuis l'exemple multi-postes est acceptée par le validateur shell", () => {
    const f = spawnSync(
      'bash',
      [ENTREE, 'fiche', `${INST}/inventaire.exemple-multipostes.yaml`, '--machine', 'tel-1'],
      { encoding: 'utf8' },
    );
    expect(f.status, f.stderr).toBe(0);
    expect(f.stdout).toMatch(/^INV_ANDROID_CARTE=\/storage\/0000-0000\/Android\/data\/com\.termux\/files\/souverain$/m);
    expect(f.stdout).not.toMatch(/ALERTES|secret|rpc_secret/i);
    const v = valideFiche(f.stdout);
    expect(v.code, v.out).toBe(0);
    expect(v.out).toMatch(/VALIDE/);
  });
  const cas: [string, Record<string, string>, (i: Inv) => void][] = [
    [
      'carte sur le stockage interne',
      { INV_ANDROID_CARTE: '/storage/emulated/0/s' },
      (i) => (i['android'].carte = '/storage/emulated/0/s'),
    ],
    ['carte hors /storage', { INV_ANDROID_CARTE: '/data/data/x' }, (i) => (i['android'].carte = '/data/data/x')],
    ['capacité sans unité', { INV_ANDROID_CAPACITE: '100' }, (i) => (i['android'].capacite = '100')],
    ['zone invalide', { INV_ANDROID_ZONE: 'Zone_D' }, (i) => (i['android'].zone = 'Zone_D')],
    [
      'grappe invalide',
      { INV_ANDROID_GRAPPE: 'xyz@10.0.0.1:3901' },
      (i) => (i['android'].grappe = 'xyz@10.0.0.1:3901'),
    ],
    ['port hors plage', { INV_ANDROID_PORT_RPC: '80' }, (i) => (i['android'].port_rpc = 80)],
    [
      'rôle en plus',
      { INV_ROLES: 'noeud-stockage-android noeud-travail' },
      (i) => (i['roles'] = ['noeud-stockage-android', 'noeud-travail']),
    ],
  ];
  for (const [nom, vars, mod] of cas) {
    it(`ENG-08 : même refus du validateur shell et du validateur Python — ${nom}`, () => {
      const s = valideFiche(fiche(vars));
      expect(s.code, s.out).toBe(3);
      const inv = parse(lire('infra/installation/inventaire.exemple-multipostes.yaml')) as Inv;
      const tel = (inv['machines'] as Inv[]).find((m) => m['nom'] === 'tel-1') as Inv;
      mod(tel);
      const d = mkdtempSync(join(tmpdir(), 'h49-diff-'));
      dossiers.push(d);
      writeFileSync(join(d, 'i.yaml'), stringify(inv));
      const p = spawnSync(
        'python3',
        ['-I', `${INST}/lib/inventaire.py`, 'valider', join(d, 'i.yaml'), `${INST}/inventaire.schema.json`],
        { encoding: 'utf8' },
      );
      expect(p.status, p.stderr).toBe(3);
    });
  }
  it('DAT-09 : le validateur shell refuse deux zones de serveurs et des Android majoritaires', () => {
    const a = valideFiche(fiche({ INV_PORTEURS_OBJETS: 'a=zone-a b=zone-a c=zone-b' }));
    expect(a.code, a.out).toBe(3);
    expect(a.out).toMatch(/trois serveurs en trois zones au moins/);
    const b = valideFiche(fiche({ INV_ANDROID_NOEUDS: 't1=z t2=z t3=z t4=z t5=z' }));
    expect(b.code, b.out).toBe(3);
    expect(b.out).toMatch(/jamais être majoritaires/);
  });
  it("ENG-10 : la fiche n'exécute rien (substitution, guillemets, nom inconnu, apostrophe) : refus code 3, aucun effet", () => {
    const d = mkdtempSync(join(tmpdir(), 'h49-inj-'));
    dossiers.push(d);
    const piege = join(d, 'piege');
    for (const l of [
      `INV_MACHINE='$(touch ${piege})'`,
      `INV_MACHINE='\`touch ${piege}\`'`,
      `INV_MACHINE='a'; touch ${piege}`,
      `PATH=/x`,
      `INV_X='a'b'`,
      `INV_MACHINE=tel-1; echo`,
    ]) {
      const r = valideFiche(`${l}\n`);
      expect(r.code, `${l} : ${r.out}`).toBe(3);
      expect(existsSync(piege)).toBe(false);
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-01 : binaire arm64 figé par empreinte — refus net sans somme (aucune somme inventée)', () => {
  it("ENG-01 : sans section [garage-android] dans versions.lock, simuler ET poser refusent (code 4, « version à figer par le MOA »), rien n'est écrit", () => {
    const b = pret({ lock: lockSansAndroid() });
    for (const cmd of ['simuler', 'poser']) {
      const r = lancerEntree(b, cmd);
      expect(r.code, r.out).toBe(4);
      expect(r.out).toMatch(/version à figer par le MOA/);
      expect(r.out).toMatch(/n'invente ni version, ni image, ni empreinte|n'invente aucune somme/);
    }
    expect(existsSync(join(b.racine, 'bin/souverain-garage'))).toBe(false);
    expect(existsSync(join(b.sys, CARTE, 'garage'))).toBe(false);
  });
  it("ENG-01 : le versions.lock du dépôt est refusé tant que le MOA n'a pas figé la somme (état actuel)", () => {
    if (/^\[garage-android\]/m.test(lire('versions.lock'))) return; // le MOA l'a figée : le cas est couvert par les essais avec section
    const b = pret({ lock: lire('versions.lock') });
    const r = lancerEntree(b, 'simuler');
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/version à figer par le MOA/);
  });
  it('ENG-01 : une section sans sha256, ou à sha256 invalide, est refusée (code 4)', () => {
    for (const sec of [
      '\n[garage-android]\nadr = ADR-07\nversion = v2.6.0\n',
      sectionAndroid('tropcourt'),
      sectionAndroid('A'.repeat(64)),
    ]) {
      const b = pret({ lock: lockSansAndroid() + sec });
      const r = lancerEntree(b, 'simuler');
      expect(r.code, r.out).toBe(4);
      expect(r.out).toMatch(/version à figer par le MOA/);
    }
  });
  it('INV-06 : la version du binaire Android doit être celle de Garage dans la grappe, sinon refus (code 4)', () => {
    const b = pret({ lock: lockSansAndroid() + sectionAndroid(sha(FAUX_GARAGE), 'v2.5.0') });
    const r = lancerEntree(b, 'simuler');
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/même version/);
  });
  it("ENG-01 : somme fausse = binaire refusé (code 5), rien n'est installé, le fichier téléchargé est effacé", () => {
    const b = pret({ lock: lockSansAndroid() + sectionAndroid('0'.repeat(63) + '1') });
    const r = poser(b);
    expect(r.code, r.out).toBe(5);
    expect(r.out).toMatch(/somme de contrôle fausse/);
    expect(existsSync(join(b.racine, 'bin/souverain-garage'))).toBe(false);
    expect(existsSync(join(b.racine, 'var/lib/souverain/android/garage.telechargement'))).toBe(false);
  });
  it('ENG-01 : le fichier doit être un exécutable ELF arm64 64 bits (script, x86_64 et ELF 32 bits refusés par défaut)', () => {
    const en = (machine: number, classe: number): Buffer => {
      const e = Buffer.alloc(64);
      e.write('\x7fELF', 0, 'latin1');
      e[4] = classe;
      e[18] = machine;
      return e;
    };
    for (const [nom, contenu] of [
      ['script', Buffer.from(FAUX_GARAGE)],
      ['x86_64', en(0x3e, 2)],
      ['ARM 32 bits', en(0x28, 1)],
      ['texte', Buffer.from('rien')],
    ] as [string, Buffer][]) {
      const b = pret({ binaire: contenu });
      const r = poser(b, { SOUVERAIN_ANDROID_ELF: 'b7' });
      expect(r.code, `${nom} : ${r.out}`).toBe(5);
      expect(r.out, nom).toMatch(/pas un exécutable ELF arm64 64 bits/);
      expect(existsSync(join(b.racine, 'bin/souverain-garage')), nom).toBe(false);
    }
    // L'en-tête aarch64 est reconnu (le binaire est ensuite refusé sur cet hôte x86_64 : il ne s'exécute pas).
    const h = spawnSync(
      'bash',
      [
        '-c',
        `INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/lib/android.sh'; android_elf_machine "$1"`,
        'x',
        join(mkdtempSync(join(tmpdir(), 'h49-elf-')), 'x'),
      ],
      { encoding: 'utf8' },
    );
    expect(h.stdout.trim()).toBe('pas-elf'); // fichier absent : pas un ELF
    const d = mkdtempSync(join(tmpdir(), 'h49-elf-'));
    dossiers.push(d);
    writeFileSync(join(d, 'a64'), en(0xb7, 2));
    const m = spawnSync(
      'bash',
      [
        '-c',
        `INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/lib/android.sh'; android_elf_machine '${join(d, 'a64')}'`,
      ],
      { encoding: 'utf8' },
    );
    expect(m.stdout.trim()).toBe('b7');
  });
  it('ENG-01 : sans binaire dans le dossier local ni miroir, le rôle refuse (code 8) sans aucun appel réseau', () => {
    const b = pret();
    rmSync(join(b.racine, 'src/garage-aarch64-v2.6.0'));
    const r = poser(b);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/introuvable/);
    expect(existsSync(join(b.dir, 'reseau.log'))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("INV-04 : refus nets de l'appareil (architecture, 32 bits, carte, autorisation, espace, secret)", () => {
  const refuse = (b: Bac, code: number, motif: RegExp, env: Record<string, string> = {}): void => {
    const r = poser(b, env);
    expect(r.code, r.out).toBe(code);
    expect(r.out).toMatch(motif);
    expect(existsSync(join(b.racine, 'bin/souverain-garage')), "rien n'est installé").toBe(false);
    expect(existsSync(join(b.sys, CARTE, 'garage')), "rien n'est écrit sur la carte").toBe(false);
  };
  it('INV-04 : architecture 32 bits (armv7l, armv8l, i686) refusée, code 6', () => {
    for (const u of ['armv7l', 'armv8l', 'i686']) refuse(pret(), 6, /32 bits refusé/, { FAKE_UNAME: u });
  });
  it('INV-04 : x86_64 et architecture inconnue refusées ; espace utilisateur 32 bits sur noyau arm64 refusé', () => {
    refuse(pret(), 6, /seul l'arm64/, { FAKE_UNAME: 'x86_64' });
    refuse(pret(), 6, /non prise en charge/, { FAKE_UNAME: 'riscv64' });
    refuse(pret(), 6, /32 bits/, { FAKE_LONG_BIT: '32' });
  });
  it('INV-04 : hors Termux (TERMUX_VERSION et PREFIX Termux absents), refus code 8', () => {
    const b = pret();
    const env = { ...b.env, PREFIX: '/usr' };
    delete (env as Record<string, string | undefined>)['TERMUX_VERSION'];
    const r = spawnSync('bash', [ENTREE, 'poser', b.fiche], {
      cwd: R,
      encoding: 'utf8',
      env: { ...env, SOUVERAIN_RACINE: b.racine },
    });
    expect(r.status, r.stdout + r.stderr).toBe(8);
    expect(r.stdout + r.stderr).toMatch(/dans Termux/);
  });
  it("INV-04 : carte mémoire absente (volume non monté) refusée, code 6, rien n'est écrit", () => {
    refuse(pret({ sansCarte: true }), 6, /carte mémoire absente/);
  });
  it('INV-04 : autorisation de stockage refusée (dossier de la carte non inscriptible) refusée, code 6', () => {
    const b = pret({ sansCarte: true });
    mkdirSync(join(b.sys, '/storage/1234-ABCD'), { recursive: true });
    writeFileSync(join(b.sys, '/storage/1234-ABCD/Android'), 'obstacle'); // mkdir -p échoue : accès refusé
    const r = poser(b);
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/autorisation de stockage refusée.*termux-setup-storage/);
  });
  it('INV-04 : un chemin sur le stockage interne est refusé par le rôle lui-même (défense en profondeur)', () => {
    for (const c of [
      '/storage/emulated/0/souverain',
      '/sdcard/souverain',
      '/storage/self/primary/x',
      '/data/x',
      '/storage/1234-ABCD/../emulated',
    ]) {
      const b = pret();
      const r = spawnSync(
        'bash',
        [
          '-c',
          `INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/lib/android.sh'; INV_ANDROID_CARTE='${c}'; SIMULER=0; android_controler_carte`,
        ],
        { encoding: 'utf8', env: { ...b.env } },
      );
      expect(r.status, `${c} : ${r.stderr}`).toBe(6);
      expect(r.stderr).toMatch(/hors carte mémoire/);
    }
  });
  it("INV-04 : capacité déclarée supérieure à l'espace libre mesuré refusée (jamais plus que le libre), code 6", () => {
    // 100G déclarés = 102400 Mio ; libre mesuré 50 Gio
    refuse(pret(), 6, /supérieure à l'espace libre mesuré/, { FAKE_DF_CARTE_KO: String(50 * 1024 * 1024) });
  });
  it("INV-04 : capacité égale au libre acceptée (pas d'alerte forte absente) ; libre sous 2 Gio refusé même pour une petite capacité", () => {
    const ok = pret({ fiche: { INV_ANDROID_CAPACITE: '10G' } });
    const r = poser(ok, { FAKE_DF_CARTE_KO: String(10 * 1024 * 1024) });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/plus de 90 % de l'espace libre mesuré/);
    arreter(ok);
    refuse(pret({ fiche: { INV_ANDROID_CAPACITE: '1G' } }), 6, /espace libre insuffisant sur la carte/, {
      FAKE_DF_CARTE_KO: String(1024 * 1024),
    });
  });
  it('INV-04 : stockage interne insuffisant pour le binaire et les métadonnées refusé, code 6', () => {
    refuse(pret(), 6, /stockage interne/, { FAKE_DF_INTERNE_KO: String(100 * 1024) });
  });
  it("ENG-10 : sans le secret RPC de la grappe (fourni par le MOA), refus code 8 : il n'est jamais généré ; secret mal formé refusé", () => {
    const b = bac();
    const r = poser(b);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/fichier à fournir par le MOA, absent .*garage-rpc/);
    expect(existsSync(join(b.racine, 'etc/souverain/secrets/garage-rpc'))).toBe(false);
    const m = bac();
    deposerSecretRpc(m, 'pashex');
    const r2 = poser(m);
    expect(r2.code, r2.out).toBe(8);
    expect(r2.out).toMatch(/64 caractères hexadécimaux/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('INV-06 : pose complète contre un faux Garage — données sur la carte, capacité déclarée, jonction, secrets', () => {
  it("ENG-08 : simuler n'écrit rien, n'appelle pas le réseau, donne la même sortie deux fois et ne dit rien de faux", () => {
    const b = pret();
    const avant = etatArbre(b.racine);
    const a = lancerEntree(b, 'simuler');
    const c = lancerEntree(b, 'simuler');
    expect(a.code, a.out).toBe(0);
    expect(a.out).toBe(c.out);
    expect(etatArbre(b.racine)).toBe(avant);
    expect(existsSync(join(b.dir, 'reseau.log'))).toBe(false);
    expect(existsSync(join(b.sys, CARTE, 'garage'))).toBe(false);
    expect(existsSync(join(b.dir, 'home/.termux'))).toBe(false);
    expect(a.out).toMatch(/SIMULER installerait le binaire Garage arm64 v2\.6\.0/);
    expect(a.out).toMatch(/SIMULER se connecterait à la grappe/);
    expect(a.out).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    expect(a.out).toMatch(new RegExp(`SIMULER contrôlerait : .*${CARTE}`));
  });
  it("INV-06 : poser — binaire figé, données SUR la carte, métadonnées en interne, config sans secret, démarrage à l'allumage, nœud en disposition à la capacité déclarée", () => {
    const b = pret();
    const secretsRepo = spawnSync('git', ['status', '--porcelain'], { cwd: R, encoding: 'utf8' }).stdout;
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    // binaire : mode 0755 et somme du verrou
    const bin = join(b.racine, 'bin/souverain-garage');
    expect(sha(readFileSync(bin))).toBe(sha(FAUX_GARAGE));
    expect(statSync(bin).mode & 0o777).toBe(0o755);
    // données SUR la carte, métadonnées en interne
    const carte = join(b.sys, CARTE);
    expect(statSync(join(carte, 'garage/data')).isDirectory()).toBe(true);
    expect(readFileSync(join(carte, 'garage/.souverain-carte'), 'utf8')).toBe(
      readFileSync(join(b.racine, 'var/lib/souverain/android/carte-id'), 'utf8'),
    );
    const conf = readFileSync(join(b.racine, 'etc/souverain/android/garage.toml'), 'utf8');
    expect(conf).toContain(`data_dir = "${carte}/garage/data"`);
    expect(conf).toContain(`metadata_dir = "${b.racine}/var/lib/souverain/android/garage/meta"`);
    expect(conf).not.toContain(carte + '/garage/meta');
    expect(conf).toContain('replication_factor = 3');
    expect(conf).toContain('consistency_mode = "consistent"');
    expect(conf).toContain('rpc_public_addr = "10.60.0.40:3901"');
    expect(conf).toContain('rpc_bind_addr = "10.60.0.40:3901"'); // jamais toutes les adresses
    expect(conf).toContain('api_bind_addr = "127.0.0.1:3900"');
    expect(conf).toContain('api_bind_addr = "127.0.0.1:3903"');
    expect(conf).not.toMatch(/rpc_secret\s*=/); // jamais le secret lui-même
    expect(conf).toContain(`rpc_secret_file = "${b.racine}/etc/souverain/secrets/garage-rpc"`);
    expect(statSync(join(b.racine, 'etc/souverain/android/garage.toml')).mode & 0o777).toBe(0o600);
    // secrets : fournis (inchangé) et tirés sur place, mode 0600, jamais le même ; rien dans le dépôt
    const sd = join(b.racine, 'etc/souverain/secrets');
    for (const f of ['garage-rpc', 'garage-android-admin', 'garage-android-metriques'])
      expect(statSync(join(sd, f)).mode & 0o777, f).toBe(0o600);
    expect(readFileSync(join(sd, 'garage-rpc'), 'utf8').trim()).toBe('c'.repeat(64));
    expect(readFileSync(join(sd, 'garage-android-admin'), 'utf8')).not.toBe(
      readFileSync(join(sd, 'garage-android-metriques'), 'utf8'),
    );
    expect(conf).not.toContain(readFileSync(join(sd, 'garage-android-admin'), 'utf8'));
    expect(spawnSync('git', ['status', '--porcelain'], { cwd: R, encoding: 'utf8' }).stdout).toBe(secretsRepo);
    expect(r.out).not.toContain(readFileSync(join(sd, 'garage-android-admin'), 'utf8'));
    // démarrage à l'allumage (Termux:Boot) et verrou de réveil
    const boot = join(b.dir, 'home/.termux/boot/souverain-garage.sh');
    expect(statSync(boot).mode & 0o111).not.toBe(0);
    expect(readFileSync(boot, 'utf8')).toMatch(
      new RegExp(`exec \\S+/bin/sh ${b.racine}/bin/souverain-garage-demarrer`),
    );
    expect(readFileSync(b.journalWake, 'utf8')).toMatch(/wake-lock/);
    // jonction : capacité et zone DÉCLARÉES, disposition passée à la version suivante, une seule fois
    expect(b.appels()).toContain('node connect ' + ID_PAIR + '@10.60.0.21:3901');
    expect(b.appels()).toContain('layout assign a1b2c3d4e5f60718 -z zone-d -c 100G');
    expect(b.appels().filter((a) => a.startsWith('layout apply'))).toEqual(['layout apply --version 2']);
    expect(readFileSync(join(b.etat, 'role'), 'utf8').trim()).toBe('zone-d 100G');
    arreter(b);
  });
  it("ENG-08 : deux exécutions = même état (fichiers, modes, contenus), Garage non redémarré, disposition non réappliquée ; --forcer rejoue sans changer l'état", () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const e1 = etatArbre(b.racine);
    const pid1 = readFileSync(join(b.racine, 'var/lib/souverain/android/garage.pid'), 'utf8');
    const r2 = poser(b);
    expect(r2.code, r2.out).toBe(0);
    expect(etatArbre(b.racine)).toBe(e1);
    expect(r2.out).toMatch(/reprise : étape noeud-stockage-android\/jonction déjà faite/);
    const r3 = poser(b, {}, ['--forcer']);
    expect(r3.code, r3.out).toBe(0);
    expect(etatArbre(b.racine)).toBe(e1);
    expect(readFileSync(join(b.racine, 'var/lib/souverain/android/garage.pid'), 'utf8')).toBe(pid1);
    expect(r3.out).toMatch(/Garage déjà actif, inchangé/);
    expect(r3.out).toMatch(/disposition déjà en place pour ce nœud/);
    expect(r3.out).toMatch(/binaire Garage arm64 déjà en place/);
    expect(b.appels().filter((a) => a.startsWith('layout apply'))).toEqual(['layout apply --version 2']);
    arreter(b);
  });
  it('ENG-08 : une configuration modifiée est prise en compte (Garage arrêté proprement puis redémarré)', () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const pid1 = readFileSync(join(b.racine, 'var/lib/souverain/android/garage.pid'), 'utf8');
    writeFileSync(b.fiche, fiche({ INV_ANDROID_PORT_S3: '3910' }));
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Garage arrêté pour prendre la configuration/);
    expect(readFileSync(join(b.racine, 'var/lib/souverain/android/garage.pid'), 'utf8')).not.toBe(pid1);
    expect(readFileSync(join(b.racine, 'etc/souverain/android/garage.toml'), 'utf8')).toContain('127.0.0.1:3910');
    arreter(b);
  });
  it("INV-04 : sans adresse de grappe, le nœud démarre mais n'est PAS joint ; les commandes à lancer côté grappe sont données ; verifier échoue", () => {
    const b = pret({ fiche: { INV_ANDROID_GRAPPE: '' } });
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/ce nœud n'est PAS joint/);
    expect(r.out).toMatch(/garage node connect [0-9a-f]{64}@/);
    expect(r.out).toMatch(/garage layout assign a1b2c3d4e5f60718[0-9a-f]* -z zone-d -c 100G/);
    expect(b.appels().some((a) => a.startsWith('layout assign') || a.startsWith('layout apply'))).toBe(false);
    const v = lancerEntree(b, 'verifier');
    expect(v.code, v.out).toBe(1);
    expect(v.out).toMatch(/ECHEC +garage-android-pairs/);
    expect(v.out).toMatch(/ECHEC +garage-android-disposition/);
    arreter(b);
  });
  it("INV-04 : disposition isolée refusée — grappe sans disposition reçue (version 0) : aucune disposition n'est créée depuis un nœud isolé", () => {
    const b = pret();
    const r = poser(b, { STUB_VERSION0: '0' });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/aucune disposition n'est créée depuis un nœud isolé/);
    expect(b.appels().some((a) => a.startsWith('layout assign') || a.startsWith('layout apply'))).toBe(false);
    arreter(b);
  });
  it("INV-04 : changements de disposition déjà en attente chez la grappe : refus, rien n'est appliqué à l'insu du MOA", () => {
    const b = pret();
    const r = poser(b, { STUB_STAGE_AUTRE: 'ffffeeeeddddcccc' });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/déjà en attente/);
    expect(b.appels().some((a) => a.startsWith('layout apply'))).toBe(false);
    arreter(b);
  });
  it('INV-04 : connexion refusée par la grappe (secret, adresse, pare-feu) : refus explicite, pas de disposition', () => {
    const b = pret();
    mkdirSync(b.etat, { recursive: true });
    writeFileSync(join(b.etat, 'refuse'), '');
    const r = poser(b);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/connexion refusée à la grappe/);
    expect(b.appels().some((a) => a.startsWith('layout assign'))).toBe(false);
    arreter(b);
  });
  it("ENG-01 : l'identité de grappe d'exemple (64 zéros) est refusée en pose réelle", () => {
    const b = pret({ fiche: { INV_ANDROID_GRAPPE: `${'0'.repeat(64)}@10.60.0.21:3901` } });
    const r = poser(b);
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/identité de grappe d'exemple/);
    arreter(b);
  });
  it("INV-04 : un nœud déjà en disposition dans une autre zone n'est pas modifié en silence (alerte)", () => {
    const b = pret();
    mkdirSync(b.etat, { recursive: true });
    writeFileSync(join(b.etat, 'role'), 'zone-x 5G\n');
    writeFileSync(join(b.etat, 'version'), '4\n');
    const r = poser(b);
    expect(r.code, r.out).toBe(1); // la vérification échoue : la grappe dit une autre zone que l'inventaire
    expect(r.out).toMatch(/ECHEC garage-android-disposition : zone de la disposition ≠ zone de l'inventaire/);
    expect(r.out).toMatch(/ALERTE ce nœud est en zone zone-x dans la disposition, l'inventaire dit zone-d/);
    expect(b.appels().some((a) => a.startsWith('layout assign'))).toBe(false);
    arreter(b);
  });
  it('ENG-08 : verifier — sondes réelles (processus, pairs, disposition, carte, secrets, allumage) ; la batterie est IGNORÉE, jamais déclarée vérifiée', () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const v = lancerEntree(b, 'verifier');
    expect(v.code, v.out).toBe(0);
    for (const s of ['processus', 'pairs', 'disposition', 'carte', 'secrets', 'allumage', 'reveil'])
      expect(v.out).toMatch(new RegExp(`^OK +garage-android-${s} :`, 'm'));
    expect(v.out).toMatch(/^IGNORÉ +garage-android-batterie : .*adb.*non vérifié/m);
    expect(v.out).toMatch(/VERDICT : CONFORME/);
    arreter(b);
    const v2 = lancerEntree(b, 'verifier');
    expect(v2.code, v2.out).toBe(1);
    expect(v2.out).toMatch(/ECHEC +garage-android-processus/);
  });
  it("INV-04 : démarrage refusé si la carte est absente, ou n'est pas celle qui a été installée ; arrêt propre avant retrait de la carte", () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const dem = join(b.racine, 'bin/souverain-garage-demarrer');
    const a = spawnSync('sh', [join(b.racine, 'bin/souverain-garage-arreter')], { env: b.env, encoding: 'utf8' });
    expect(a.status, a.stderr).toBe(0);
    expect(a.stdout).toMatch(/arrêté proprement : la carte peut être retirée/);
    expect(existsSync(join(b.racine, 'var/lib/souverain/android/garage.pid'))).toBe(false);
    expect(readFileSync(b.journalWake, 'utf8')).toMatch(/wake-unlock/);
    // carte différente : marque modifiée
    const marque = join(b.sys, CARTE, 'garage/.souverain-carte');
    const orig = readFileSync(marque, 'utf8');
    writeFileSync(marque, 'autre carte\n');
    const d1 = spawnSync('sh', [dem], { env: b.env, encoding: 'utf8' });
    expect(d1.status).toBe(4);
    expect(d1.stderr).toMatch(/carte différente/);
    // carte retirée
    rmSync(join(b.sys, CARTE, 'garage'), { recursive: true });
    const d2 = spawnSync('sh', [dem], { env: b.env, encoding: 'utf8' });
    expect(d2.status).toBe(3);
    expect(d2.stderr).toMatch(/carte absente/);
    // carte d'origine remise : Garage repart (marque rétablie)
    mkdirSync(join(b.sys, CARTE, 'garage/data'), { recursive: true });
    writeFileSync(marque, orig);
    const d3 = spawnSync('sh', [dem], { env: b.env, encoding: 'utf8' });
    expect(d3.status, d3.stderr).toBe(0);
    arreter(b);
    // réinstallation avec une carte vidée (marque absente, état interne présent) : refus, jamais de démarrage sur une carte étrangère
    rmSync(marque);
    const r = poser(b, {}, ['--forcer']);
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/n'est pas celle qui a été installée/);
  });
  it('INV-04 : désinstaller garde les données, les métadonnées et les secrets ; --retirer-de-la-grappe retire le nœud de la disposition ; la purge exige la confirmation', () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const donnees = join(b.sys, CARTE, 'garage/data');
    writeFileSync(join(donnees, 'bloc'), 'donnée confirmée');
    const sim = lancerEntree(b, 'desinstaller', ['--simuler']);
    expect(sim.code, sim.out).toBe(0);
    expect(existsSync(join(b.racine, 'bin/souverain-garage-demarrer'))).toBe(true);
    const r = lancerEntree(b, 'desinstaller', ['--retirer-de-la-grappe']);
    expect(r.code, r.out).toBe(0);
    expect(b.appels()).toContain('layout remove a1b2c3d4e5f60718');
    expect(b.appels().filter((a) => a.startsWith('layout apply'))).toEqual([
      'layout apply --version 2',
      'layout apply --version 3',
    ]);
    expect(r.out).toMatch(/ATTENDRE la fin .* avant de retirer la carte/);
    for (const f of [
      'home/.termux/boot/souverain-garage.sh',
      'prefix/etc/souverain/android/garage.toml',
      'prefix/bin/souverain-garage-demarrer',
      'prefix/bin/souverain-garage-arreter',
    ]) {
      expect(existsSync(join(b.dir, f)), f).toBe(false);
    }
    expect(existsSync(join(b.racine, 'var/lib/souverain/android/garage.pid'))).toBe(false);
    expect(readFileSync(join(donnees, 'bloc'), 'utf8')).toBe('donnée confirmée');
    expect(readFileSync(join(b.racine, 'etc/souverain/secrets/garage-rpc'), 'utf8').trim()).toBe('c'.repeat(64));
    expect(existsSync(join(b.racine, 'var/lib/souverain/android/garage/meta'))).toBe(true);
    // purge sans confirmation : refus, données intactes
    const p = lancerEntree(b, 'desinstaller', ['--purger-donnees']);
    expect(p.code, p.out).toBe(2);
    expect(readFileSync(join(donnees, 'bloc'), 'utf8')).toBe('donnée confirmée');
    const p2 = lancerEntree(b, 'desinstaller', ['--purger-donnees', '--confirmer-destruction']);
    expect(p2.code, p2.out).toBe(0);
    expect(existsSync(donnees)).toBe(false);
    // réinstallation possible après la désinstallation
    const again = poser(b);
    expect(again.code, again.out).toBe(0);
    arreter(b);
  });
  it("ENG-08 : un seul installateur à la fois sur l'appareil (verrou par dossier, sans flock)", () => {
    const b = pret();
    mkdirSync(join(b.racine, 'var/lib/souverain-installation/verrou.d'), { recursive: true });
    const s = spawn('sleep', ['30']);
    writeFileSync(join(b.racine, 'var/lib/souverain-installation/verrou.d/pid'), String(s.pid));
    const r = poser(b);
    s.kill();
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/un autre installateur tourne déjà/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe("ENG-08 : point d'entrée Android et intégration à l'installateur d'administration", () => {
  it("ENG-08 : « controler » vérifie l'appareil sans rien installer", () => {
    const b = pret();
    const r = lancerEntree(b, 'controler');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/VERDICT : PRÊT/);
    expect(existsSync(join(b.racine, 'bin/souverain-garage'))).toBe(false);
    expect(existsSync(join(b.sys, CARTE, '.souverain-ecriture'))).toBe(false);
    const k = lancerEntree(b, 'controler', [], { FAKE_UNAME: 'armv7l' });
    expect(k.code, k.out).toBe(6);
  });
  it("ENG-08 : sans python3 (Termux de base), la fiche suffit : poser fonctionne ; l'inventaire complet est refusé avec la marche à suivre", () => {
    const b = pret();
    const sans = join(b.dir, 'sans-python');
    mkdirSync(sans);
    for (const c of [
      'awk',
      'od',
      'head',
      'tr',
      'cut',
      'sed',
      'grep',
      'sort',
      'cat',
      'mkdir',
      'rm',
      'cp',
      'mv',
      'chmod',
      'stat',
      'cmp',
      'du',
      'basename',
      'dirname',
      'date',
      'sha256sum',
      'mktemp',
      'install',
      'sleep',
      'kill',
      'seq',
      'printf',
      'touch',
      'tail',
      'tac',
      'id',
      'hostname',
      'sh',
      'env',
      'wc',
      'bash',
      'getconf',
      'ls',
      'nohup',
      'expr',
      'true',
      'false',
      'test',
    ]) {
      const w = [`/usr/bin/${c}`, `/bin/${c}`].find((x) => existsSync(x));
      if (w !== undefined) symlinkSync(w, join(sans, c));
    }
    const env = { ...b.env, PATH: `${b.env['PATH']?.split(':')[0] as string}:${sans}` };
    expect(spawnSync('sh', ['-c', 'command -v python3'], { env, encoding: 'utf8' }).status).not.toBe(0);
    const r = spawnSync('bash', [ENTREE, 'poser', b.fiche], { cwd: R, encoding: 'utf8', env });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    arreter(b);
    const inv = join(b.dir, 'inv.yaml');
    writeFileSync(inv, lire('infra/installation/inventaire.exemple-multipostes.yaml'));
    const r2 = spawnSync('bash', [ENTREE, 'simuler', inv, '--machine', 'tel-1'], { cwd: R, encoding: 'utf8', env });
    expect(r2.status, r2.stdout + r2.stderr).toBe(8);
    expect(r2.stderr).toMatch(/python3 absent : fournir la FICHE/);
  });
  it("ENG-08 : avec python3, l'inventaire complet est accepté directement (--machine) ; une autre machine que celle de la fiche est refusée", () => {
    const b = pret();
    const inv = join(b.dir, 'inv.yaml');
    writeFileSync(inv, lire('infra/installation/inventaire.exemple-multipostes.yaml'));
    const r = lancerEntree(b, 'simuler', ['--machine', 'tel-1'], {}, inv);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/SIMULER se connecterait à la grappe/);
    const r1 = lancerEntree(b, 'simuler', [], {}, inv);
    expect(r1.code, r1.out).toBe(2);
    const x = lancerEntree(b, 'simuler', ['--machine', 'calcul-1'], {}, inv);
    expect(x.code, x.out).toBe(3);
    expect(x.out).toMatch(/n'a pas le rôle noeud-stockage-android/);
    const y = lancerEntree(b, 'simuler', ['--machine', 'tel-2']);
    expect(y.code, y.out).toBe(2);
  });
  it("ENG-08 : « installer.sh --simuler --role noeud-stockage-android » (poste d'administration) simule le rôle ; preflight.sh l'accepte sans seuils de serveur", () => {
    const b = pret();
    const r = spawnSync(
      'bash',
      [
        `${INST}/installer.sh`,
        '--inventaire',
        `${INST}/inventaire.exemple-multipostes.yaml`,
        '--machine',
        'tel-1',
        '--role',
        'noeud-stockage-android',
        '--simuler',
      ],
      {
        cwd: R,
        encoding: 'utf8',
        env: { ...b.env, SOUVERAIN_VERSIONS_LOCK: join(b.dir, 'versions.lock') },
      },
    );
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toMatch(/rôles : noeud-stockage-android/);
    expect(r.stderr).toMatch(/SIMULER installerait le binaire Garage arm64/);
    const p = spawnSync('bash', [`${INST}/preflight.sh`, '--role', 'noeud-stockage-android'], {
      cwd: R,
      encoding: 'utf8',
      env: b.env,
    });
    expect(p.status, p.stdout + p.stderr).toBe(0);
    expect(p.stdout).toMatch(/VERDICT : PRÊT/);
    // en réel hors Termux : refus code 8
    const env = { ...b.env };
    delete (env as Record<string, string | undefined>)['TERMUX_VERSION'];
    env['PREFIX'] = '/usr';
    const q = spawnSync(
      'bash',
      [
        `${INST}/installer.sh`,
        '--inventaire',
        `${INST}/inventaire.exemple-multipostes.yaml`,
        '--machine',
        'tel-1',
        '--role',
        'noeud-stockage-android',
        '--sans-preflight',
      ],
      { cwd: R, encoding: 'utf8', env },
    );
    expect(q.status, q.stdout + q.stderr).toBe(8);
  });
  it("ENG-08 : l'archive d'administration contient installer-android.sh à la racine (exécutable, somme déclarée), « roles » liste le rôle", () => {
    const sortie = mkdtempSync(join(tmpdir(), 'h49-arch-'));
    dossiers.push(sortie);
    const c = spawnSync('bash', [`${R}/infra/livraison/construire.sh`, '--administration'], {
      cwd: R,
      encoding: 'utf8',
      env: {
        PATH: BASE_PATH,
        HOME: process.env['HOME'] ?? '/root',
        SOUVERAIN_LIVRAISON_SORTIE: sortie,
        SOUVERAIN_LIVRAISON_TRAVAIL: join(sortie, 'travail'),
        SOUVERAIN_ARBRE_SALE: 'oui',
      },
      timeout: 300_000,
    });
    expect(c.status, c.stderr).toBe(0);
    const archive = readdirSync(sortie).find((f) => /^souverainnet-administration-.*\.tar\.gz$/.test(f)) as string;
    const x = join(sortie, 'x');
    mkdirSync(x);
    expect(spawnSync('tar', ['-xzf', join(sortie, archive), '-C', x]).status).toBe(0);
    const racine = join(x, readdirSync(x)[0] as string);
    expect(statSync(join(racine, 'installer-android.sh')).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(racine, 'SHA256SUMS'), 'utf8')).toMatch(/ installer-android\.sh$/m);
    const s = spawnSync('bash', [join(racine, 'installer'), 'somme'], { encoding: 'utf8' });
    expect(s.status, s.stderr).toBe(0);
    const roles = spawnSync('bash', [join(racine, 'installer'), 'roles'], { encoding: 'utf8' }).stdout;
    expect(roles).toMatch(/^noeud-stockage-android$/m);
    // l'entrée de l'archive trouve les rôles dans l'archive et simule la fiche
    const lock = join(sortie, 'versions.lock');
    writeFileSync(lock, lockSansAndroid() + sectionAndroid(sha(FAUX_GARAGE)));
    const b = pret();
    const r = spawnSync('bash', [join(racine, 'installer-android.sh'), 'simuler', b.fiche], {
      cwd: racine,
      encoding: 'utf8',
      env: { ...b.env, SOUVERAIN_VERSIONS_LOCK: lock },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(racine, 'docs/exploitation/noeud-stockage-android.md'), 'utf8')).toMatch(/Termux/);
  }, 330_000);
});

// ------------------------------------------------------------------------------------------------------------------
/** Binaire Garage x86_64 de la MÊME version (image figée, manifeste amd64) pour essayer la vraie jonction sur cet hôte. */
function garageHote(): string | undefined {
  for (const c of [process.env['SOUVERAIN_GARAGE_HOTE'], '/home/user/SERVEUR-AUTO/build/h49/garage-amd64']) {
    if (c !== undefined && existsSync(c)) return c;
  }
  if (process.arch !== 'x64' || spawnSync('docker', ['info'], { encoding: 'utf8' }).status !== 0) return undefined;
  const empreinte = /^\[garage\]\n(?:(?!\[).*\n)*?empreinte = (sha256:[0-9a-f]{64})$/m.exec(lire('versions.lock'))?.[1];
  if (empreinte === undefined) return undefined;
  const d = mkdtempSync(join(tmpdir(), 'h49-garage-hote-'));
  dossiers.push(d);
  const nom = `h49-garage-hote-${String(process.pid)}`;
  const cr = spawnSync('docker', ['create', '--name', nom, `mirror.gcr.io/dxflrs/garage@${empreinte}`, '/garage'], {
    encoding: 'utf8',
  });
  if (cr.status !== 0) return undefined;
  const cp = spawnSync('docker', ['cp', `${nom}:/garage`, join(d, 'garage')], { encoding: 'utf8' });
  spawnSync('docker', ['rm', '-f', nom]);
  return cp.status === 0 ? join(d, 'garage') : undefined;
}
const HOTE = garageHote();

describe.skipIf(HOTE === undefined)(
  'INV-06 : jonction RÉELLE — le même rôle, le même fichier de configuration, de vraies instances Garage v2.6.0 (x86_64, hôte)',
  () => {
    const procs: number[] = [];
    afterAll(() => {
      for (const p of procs) {
        try {
          process.kill(p, 'SIGKILL');
        } catch {
          /* déjà arrêté */
        }
      }
    });
    it('INV-06 : trois serveurs en trois zones + un Android : le nœud rejoint la disposition (4 nœuds, zone et capacité déclarées), idempotent, vérifié, retiré proprement', () => {
      const hote = HOTE as string;
      const d = mkdtempSync(join(tmpdir(), 'h49-reel-'));
      dossiers.push(d);
      const secret = 'd'.repeat(64);
      const serveur = (i: number): { conf: string; id: () => string } => {
        mkdirSync(join(d, `n${String(i)}/meta`), { recursive: true });
        mkdirSync(join(d, `n${String(i)}/data`), { recursive: true });
        const conf = join(d, `n${String(i)}.toml`);
        writeFileSync(
          conf,
          `metadata_dir = "${d}/n${String(i)}/meta"\ndata_dir = "${d}/n${String(i)}/data"\ndb_engine = "sqlite"\nreplication_factor = 3\nconsistency_mode = "consistent"\nrpc_bind_addr = "127.0.0.${String(i)}:3901"\nrpc_public_addr = "127.0.0.${String(i)}:3901"\nrpc_secret = "${secret}"\n[s3_api]\ns3_region = "souverain"\napi_bind_addr = "127.0.0.${String(i)}:3900"\n[admin]\napi_bind_addr = "127.0.0.${String(i)}:3903"\n`,
        );
        const p = spawn(hote, ['-c', conf, 'server'], {
          stdio: 'ignore',
          detached: true,
          env: { RUST_LOG: 'garage=warn' },
        });
        p.unref();
        procs.push(p.pid as number);
        return {
          conf,
          id: () =>
            spawnSync(hote, ['-c', conf, 'node', 'id', '-q'], { encoding: 'utf8' })
              .stdout.trim()
              .split('\n')
              .pop() as string,
        };
      };
      const g = (conf: string, ...a: string[]): ReturnType<typeof spawnSync> =>
        spawnSync(hote, ['-c', conf, ...a], { encoding: 'utf8' });
      const S = [1, 2, 3].map(serveur);
      const attendre = (cond: () => boolean, s = 30): void => {
        for (let i = 0; i < s * 2 && !cond(); i++) spawnSync('sleep', ['0.5']);
        expect(cond()).toBe(true);
      };
      const [s1, s2, s3] = S as [ReturnType<typeof serveur>, ReturnType<typeof serveur>, ReturnType<typeof serveur>];
      attendre(() => g(s1.conf, 'status').status === 0);
      attendre(() => g(s2.conf, 'status').status === 0 && g(s3.conf, 'status').status === 0);
      expect(g(s1.conf, 'node', 'connect', s2.id()).status).toBe(0);
      expect(g(s1.conf, 'node', 'connect', s3.id()).status).toBe(0);
      for (const [i, s] of [s1, s2, s3].entries()) {
        const z = `zone-${String.fromCharCode(97 + i)}`;
        expect(g(s1.conf, 'layout', 'assign', s.id().slice(0, 16), '-z', z, '-c', '1G').status).toBe(0);
      }
      expect(g(s1.conf, 'layout', 'apply', '--version', '1').status).toBe(0);

      // L'Android (adresse 127.0.0.9 : mêmes ports que les serveurs sont libres sur cette adresse ; S3 et administration sur 127.0.0.1)
      const b = bac({
        binaire: readFileSync(hote),
        fiche: {
          INV_ADRESSE: '127.0.0.9',
          INV_ANDROID_ZONE: 'zone-d',
          INV_ANDROID_CAPACITE: '2G',
          INV_ANDROID_GRAPPE: s1.id(),
          INV_ANDROID_PORT_S3: '3910',
          INV_ANDROID_PORT_ADMIN: '3913',
        },
      });
      deposerSecretRpc(b, secret);
      const env = { SOUVERAIN_ANDROID_ELF: '3e', SOUVERAIN_ANDROID_ATTENTE: '60' };
      const r = poser(b, env);
      expect(r.code, r.out).toBe(0);
      const st = (): string => String(g(s1.conf, 'status').stdout);
      attendre(() => (st().match(/^[0-9a-f]{16} /gm) ?? []).length === 4);
      const lay = String(g(s1.conf, 'layout', 'show').stdout);
      expect(lay).toMatch(/Current cluster layout version: 2/);
      expect(lay).toMatch(/^[0-9a-f]{16} +\[\] +zone-d +1[.0-9]* GiB/m); // 2G déclarés : 1.9 GiB
      expect(lay).toMatch(/zone-d +[0-9.]+ GiB/);
      // vérifié par les sondes réelles et idempotent
      const v = lancerEntree(b, 'verifier', [], env);
      expect(v.code, v.out).toBe(0);
      expect(v.out).toMatch(/OK +garage-android-pairs : 3 pair\(s\)/);
      const e1 = etatArbre(b.racine);
      const r2 = poser(b, env, ['--forcer']);
      expect(r2.code, r2.out).toBe(0);
      expect(etatArbre(b.racine)).toBe(e1);
      expect(String(g(s1.conf, 'layout', 'show').stdout)).toMatch(/Current cluster layout version: 2/);
      // retrait propre de la disposition puis arrêt ; les données de la carte restent
      const dsi = lancerEntree(b, 'desinstaller', ['--retirer-de-la-grappe'], env);
      expect(dsi.code, dsi.out).toBe(0);
      expect(String(g(s1.conf, 'layout', 'show').stdout)).toMatch(/Current cluster layout version: 3/);
      expect(existsSync(join(b.sys, CARTE, 'garage/data'))).toBe(true);
    }, 240_000);
  },
);
