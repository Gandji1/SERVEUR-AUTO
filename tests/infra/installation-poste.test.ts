/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any -- les inventaires YAML sont des documents libres, construits et modifiés par les essais */
/**
 * Nœud de stockage sur POSTE d'administrateur (rôles noeud-stockage-poste-linux, -windows, -macos) : un poste REJOINT la grappe d'objets
 * Garage existante ; ce n'est pas un nouveau type de stockage. Exigences : INV-06 (une technologie et une couche de réplication :
 * Garage, même version et même empreinte), DAT-09 (trois copies sur trois zones de SERVEURS : un poste n'y compte pas), CLU-09,
 * INV-04 (aucune disposition d'un nœud isolé, aucune capacité supérieure à l'espace libre), ENG-01 (binaire figé par somme, rien
 * d'inventé : « version à figer par le MOA »), ENG-08 (idempotence, --simuler sans effet), ENG-10 (secrets sur place, jamais dans
 * le dépôt), INV-01 (appareils du MOA).
 *
 * Ce que ces essais exécutent VRAIMENT : les scripts bash et le validateur Python ; la logique du rôle (Linux, et Windows/macOS tels
 * qu'ils s'exécutent dans WSL2 / Colima) contre un FAUX Garage et de faux `uname`/`df`/`wslpath` ; la jonction réelle contre de VRAIES
 * instances Garage v2.6.0 (binaire x86_64 de l'image figée) avec le MÊME rôle et le MÊME fichier de configuration, sur l'hôte puis dans
 * un conteneur Linux amd64 (utilisateur sans privilège).
 * NON VÉRIFIÉ : Windows réel, WSL2, macOS réel, Colima, systemd d'un poste réel, arm64 (aucune émulation arm64 ici) ; le binaire arm64
 * n'est pas exécuté.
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
const ENTREE = `${R}/infra/livraison/installer-noeud-linux.sh`;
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
const tmp = (p: string): string => {
  const d = mkdtempSync(join(tmpdir(), p));
  dossiers.push(d);
  return d;
};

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
    echo "$MOI  pc  127.0.0.1:3901  NO ROLE ASSIGNED  N/A"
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
  racine: string; // racine du poste (SOUVERAIN_RACINE)
  disque: string; // dossier de données déclaré (réel, dans le bac)
  fiche: string;
  env: Record<string, string>;
  etat: string;
  appels: () => string[];
  unites: string;
}
const sectionPoste = (amd: string, arm: string, version = 'v2.6.0'): string =>
  `\n[garage-poste]\nadr = ADR-07\nversion = ${version}\nfichier_amd64 = garage-x86_64-${version}\nsha256_amd64 = ${amd}\nfichier_arm64 = garage-aarch64-${version}\nsha256_arm64 = ${arm}\n`;
/** versions.lock du dépôt, SANS section [garage-poste] ni [garage-android] (l'état du dépôt avant la décision du MOA). */
const lockSansPoste = (): string =>
  lire('versions.lock')
    .replace(/\n\[garage-poste\]\n(?:(?!\[).*\n?)*/, '\n')
    .replace(/\n\[garage-android\]\n(?:(?!\[).*\n?)*/, '\n');
function fiche(o: Record<string, string> = {}, disque = '/disque/souverain'): string {
  const v: Record<string, string> = {
    INV_MACHINE: 'pc-linux-1',
    INV_ADRESSE: '10.60.0.41',
    INV_INTERFACE: 'enp3s0',
    INV_ROLES: 'noeud-stockage-poste-linux',
    INV_DOMAINE: 'exemple.invalid',
    INV_REGION: 'mere',
    INV_SOURCES_BINAIRES: '',
    INV_SOURCES_LOCALES: '/src',
    INV_POSTE_DOSSIER: disque,
    INV_POSTE_CAPACITE: '100G',
    INV_POSTE_ZONE: 'zone-e',
    INV_POSTE_GRAPPE: `${ID_PAIR}@10.60.0.21:3901`,
    INV_POSTE_PORT_RPC: '3901',
    INV_POSTE_PORT_S3: '3900',
    INV_POSTE_PORT_ADMIN: '3903',
    INV_POSTE_NOEUDS: 'pc-linux-1=zone-e',
    INV_WINDOWS_DISTRIBUTION: '',
    INV_MACOS_MOTEUR: '',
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
  opt: {
    binaire?: string | Buffer;
    lock?: string;
    fiche?: Record<string, string>;
    sansDossier?: boolean;
    plateforme?: string;
    service?: string;
    nom?: string;
  } = {},
): Bac {
  const dir = tmp('h51-poste-');
  const racine = join(dir, 'racine');
  const disque = join(dir, 'disque/souverain');
  const bin = join(dir, 'bin');
  const etat = join(dir, 'stub');
  mkdirSync(join(racine, 'src'), { recursive: true });
  mkdirSync(join(dir, 'home'), { recursive: true });
  mkdirSync(bin);
  if (opt.sansDossier !== true) mkdirSync(disque, { recursive: true });
  const binaire = opt.binaire ?? FAUX_GARAGE;
  writeFileSync(join(racine, 'src', 'garage-x86_64-v2.6.0'), binaire);
  writeFileSync(join(racine, 'src', 'garage-aarch64-v2.6.0'), binaire);
  const lock = opt.lock ?? lockSansPoste() + sectionPoste(sha(binaire), sha(binaire));
  writeFileSync(join(dir, 'versions.lock'), lock);
  const script = (nom: string, corps: string): void => {
    writeFileSync(join(bin, nom), `#!/bin/sh\n${corps}\n`);
    chmodSync(join(bin, nom), 0o755);
  };
  script(
    'uname',
    'case "$1" in -m) echo "${FAKE_UNAME:-x86_64}" ;; -s) echo "${FAKE_UNAME_S:-Linux}" ;; *) exec /usr/bin/uname "$@" ;; esac',
  );
  script('getconf', 'if [ "$1" = LONG_BIT ]; then echo "${FAKE_LONG_BIT:-64}"; else exec /usr/bin/getconf "$@"; fi');
  script(
    'df',
    `case "$2" in */disque*|*/mnt/*) ko=\${FAKE_DF_DOSSIER_KO:-209715200} ;; *) ko=\${FAKE_DF_INTERNE_KO:-8388608} ;; esac\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "x 0 0 $ko 0% /mnt"`,
  );
  script('curl', `echo "curl $*" >>'${join(dir, 'reseau.log')}'; exit 99`);
  // WSL2 d'essai : wslpath fait correspondre D:/… à un dossier du bac ; /proc/version annonce un noyau WSL2.
  script(
    'wslpath',
    `d=$(printf '%s' "$2" | cut -c1 | tr A-Z a-z); r=$(printf '%s' "$2" | cut -c3-); echo '${dir}/mnt/'"$d$r"`,
  );
  writeFileSync(join(dir, 'proc-version'), 'Linux version 5.15.153.1-microsoft-standard-WSL2 (root@x) (gcc)\n');
  const f = join(dir, 'fiche-pc.env');
  writeFileSync(f, fiche(opt.fiche, disque));
  return {
    dir,
    racine,
    disque,
    fiche: f,
    etat,
    unites: join(dir, 'unites'),
    appels: () =>
      existsSync(join(etat, 'appels')) ? readFileSync(join(etat, 'appels'), 'utf8').trim().split('\n') : [],
    env: {
      PATH: `${bin}:${BASE_PATH}`,
      HOME: join(dir, 'home'),
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      SOUVERAIN_RACINE: racine,
      SOUVERAIN_POSTE_SERVICE: opt.service ?? 'script',
      SOUVERAIN_POSTE_UNITE_DIR: join(dir, 'unites'),
      SOUVERAIN_POSTE_ELF: 'script',
      SOUVERAIN_POSTE_ATTENTE: '10',
      SOUVERAIN_POSTE_PROC_VERSION: join(dir, 'proc-version'),
      SOUVERAIN_VERSIONS_LOCK: join(dir, 'versions.lock'),
      STUB_ETAT: etat,
      ...(opt.plateforme !== undefined ? { SOUVERAIN_POSTE_PLATEFORME: opt.plateforme } : {}),
    },
  };
}

function lancer(b: Bac, cmd: string, args: string[] = [], env: Record<string, string> = {}, entree = b.fiche): Sortie {
  const r = spawnSync('bash', [ENTREE, cmd, entree, ...args], {
    cwd: R,
    encoding: 'utf8',
    env: { ...b.env, ...env },
    timeout: 120_000,
  });
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
}
const poser = (b: Bac, env: Record<string, string> = {}, args: string[] = []): Sortie => lancer(b, 'poser', args, env);
const arreter = (b: Bac): void => {
  spawnSync('sh', [join(b.racine, 'usr/local/bin/souverain-garage-arreter')], { env: b.env, encoding: 'utf8' });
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
          '/var/lib/souverain/poste/garage.pid',
          '/var/lib/souverain/poste/garage/meta',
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
describe("INV-06 : les rôles de poste sont une entrée du schéma, de l'exemple et de l'ordre d'installation", () => {
  const schema = JSON.parse(lire('infra/installation/inventaire.schema.json'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const valideAjv = ajv.compile(schema);
  const exemple = (): Inv => parse(lire('infra/installation/inventaire.exemple-postes.yaml')) as Inv;
  const valider = (inv: Inv): Sortie => {
    const d = tmp('h51-inv-');
    const f = join(d, 'inv.yaml');
    writeFileSync(f, stringify(inv));
    const r = spawnSync(
      'python3',
      ['-I', `${INST}/lib/inventaire.py`, 'valider', f, `${INST}/inventaire.schema.json`],
      { encoding: 'utf8' },
    );
    return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
  };
  const mach = (inv: Inv, nom: string): Inv => (inv['machines'] as Inv[]).find((m) => m['nom'] === nom) as Inv;
  const lin = (i: Inv): Inv => mach(i, 'pc-linux-1');
  const win = (i: Inv): Inv => mach(i, 'pc-windows-1');
  const mac = (i: Inv): Inv => mach(i, 'mac-1');

  it("INV-06 : l'exemple porte un poste Linux, un Windows et un Mac, valide pour Ajv et pour le validateur de l'installateur ; le moteur macOS absent est une ALERTE, jamais un silence", () => {
    expect(lin(exemple())['roles']).toEqual(['noeud-stockage-poste-linux']);
    expect(win(exemple())['roles']).toEqual(['noeud-stockage-poste-windows']);
    expect(mac(exemple())['roles']).toEqual(['noeud-stockage-poste-macos']);
    expect(valideAjv(exemple()), JSON.stringify(valideAjv.errors)).toBe(true);
    const r = valider(exemple());
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/moteur/);
    const i = exemple();
    delete mac(i)['macos'];
    const r2 = valider(i);
    expect(r2.code, r2.out).toBe(0);
    expect(r2.out).toMatch(/macos\.moteur absent : le moteur Linux d'un Mac est à choisir par le MOA/);
  });
  it("INV-06 : le schéma, l'ordre de installer.sh, le validateur, preflight.sh et les rôles connaissent les mêmes trois rôles", () => {
    for (const r of ['linux', 'windows', 'macos']) {
      const role = `noeud-stockage-poste-${r}`;
      expect(schema.properties.machines.items.properties.roles.items.enum).toContain(role);
      expect(lire('infra/installation/installer.sh')).toContain(role);
      expect(lire('infra/installation/lib/inventaire.py')).toContain(`"${role}"`);
      expect(lire('infra/installation/preflight.sh')).toContain(role);
      expect(existsSync(`${INST}/roles/${role}.sh`)).toBe(true);
    }
  });
  const refus: [string, (i: Inv) => void, RegExp][] = [
    ['sans bloc poste', (i) => delete lin(i)['poste'], /exige le bloc « poste »/],
    [
      'avec k3s (noeud-travail)',
      (i) => (lin(i)['roles'] = ['noeud-stockage-poste-linux', 'noeud-travail']),
      /ne porte que son rôle noeud-stockage-poste/,
    ],
    [
      'deux rôles de poste',
      (i) => (lin(i)['roles'] = ['noeud-stockage-poste-linux', 'noeud-stockage-poste-macos']),
      /qu'un seul rôle noeud-stockage-poste/,
    ],
    [
      'avec un bloc donnees (réplique de serveur)',
      (i) => (lin(i)['donnees'] = { zone: 'zone-d', porte: ['objets'] }),
      /pas de bloc « donnees »/,
    ],
    ['dossier = racine du système', (i) => (lin(i)['poste'].dossier = '/'), /format attendu|racine ou dossier commun/],
    ['dossier = /etc', (i) => (lin(i)['poste'].dossier = '/etc'), /dossier du système refusé/],
    ['dossier = /usr/lib/x', (i) => (lin(i)['poste'].dossier = '/usr/lib/x'), /dossier du système refusé/],
    ['dossier = /home (commun)', (i) => (lin(i)['poste'].dossier = '/home'), /racine ou dossier commun/],
    ['dossier relatif', (i) => (lin(i)['poste'].dossier = 'donnees/x'), /format attendu/],
    ['dossier avec ..', (i) => (lin(i)['poste'].dossier = '/srv/../etc'), /format attendu|relatif/],
    ['Windows : dossier Linux', (i) => (win(i)['poste'].dossier = '/srv/x'), /disque Windows est exigé/],
    ['Windows : dossier système', (i) => (win(i)['poste'].dossier = 'C:/Windows/x'), /système Windows/],
    ['Windows : racine du disque', (i) => (win(i)['poste'].dossier = 'D:/'), /format attendu/],
    ['Windows : sans distribution WSL', (i) => delete win(i)['windows'], /exige le bloc « windows »/],
    [
      'Windows : archive racine sans somme',
      (i) => (win(i)['windows'].archive_racine = 'D:/racine/minimale.tar'),
      /vont ensemble/,
    ],
    ['Linux : bloc windows', (i) => (lin(i)['windows'] = { distribution: 'x' }), /bloc « windows » exige le rôle/],
    ['Linux : bloc macos', (i) => (lin(i)['macos'] = { moteur: 'colima' }), /bloc « macos » exige le rôle/],
    ['capacité sans unité', (i) => (lin(i)['poste'].capacite = '100'), /format attendu/],
    ['identité de grappe invalide', (i) => (lin(i)['poste'].grappe = 'abc@10.60.0.21:3901'), /format attendu/],
    [
      'pair = le poste lui-même',
      (i) => (lin(i)['poste'].grappe = `${ID_PAIR}@10.60.0.41:3901`),
      /pas être celle du poste/,
    ],
    ['port hors plage', (i) => (lin(i)['poste'].port_rpc = 80), /< 1024/],
    ['bloc poste sans le rôle', (i) => (lin(i)['roles'] = ['socle']), /exige un rôle noeud-stockage-poste/],
    [
      "aucune grappe d'objets à rejoindre",
      (i) => {
        for (const m of i['machines'] as Inv[])
          m['roles'] = (m['roles'] as string[]).filter((r) => r !== 'stockage-objets');
      },
      /noeud-stockage-poste : aucune grappe d'objets à rejoindre/,
    ],
    [
      'appareils majoritaires (Android et postes ensemble)',
      (i) => {
        (i['machines'] as Inv[]).push({ ...structuredClone(lin(i)), nom: 'pc-linux-2', adresse: '10.60.0.44' });
      },
      /appareils ne doivent jamais être majoritaires/,
    ],
  ];
  for (const [nom, mod, motif] of refus) {
    it(`DAT-09 : inventaire refusé — ${nom}`, () => {
      const i = exemple();
      mod(i);
      const r = valider(i);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toMatch(motif);
    });
  }
  it('DAT-09 : les postes ne comptent pas dans les trois zones de serveurs (deux zones de serveurs + des postes = refusé)', () => {
    const i = exemple();
    for (const m of i['machines'] as Inv[]) if (m['donnees']?.zone === 'zone-c') m['donnees'].zone = 'zone-a';
    const r = valider(i);
    expect(r.code, r.out).toBe(3);
    expect(r.out).toMatch(/Garage exige trois zones au minimum/);
  });
  it('DAT-09 : une zone qui ne contient que des postes est signalée comme fragile (alerte)', () => {
    const i = exemple();
    lin(i)['poste'].zone = 'zone-pc';
    const r = valider(i);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/zone « zone-pc » n'est portée que par des postes \(zone fragile/);
  });
  it('INV-04 : des données sur le disque système Windows (C:) sont signalées (alerte), pas refusées', () => {
    const i = exemple();
    win(i)['poste'].dossier = 'C:/Souverain';
    const r = valider(i);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/disque système C:/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 : validateur shell de la fiche (sans python3) = validateur Python complet', () => {
  function valideFiche(contenu: string): Sortie {
    const d = tmp('h51-fiche-');
    const f = join(d, 'f.env');
    writeFileSync(f, contenu);
    const r = spawnSync(
      'bash',
      [
        '-c',
        `INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/lib/complements.sh'; . '${INST}/lib/poste-fiche.sh'; poste_fiche_charger '${f}'; poste_fiche_valider; echo VALIDE`,
      ],
      { encoding: 'utf8', env: { PATH: BASE_PATH } },
    );
    return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
  }
  for (const [machine, role] of [
    ['pc-linux-1', 'noeud-stockage-poste-linux'],
    ['pc-windows-1', 'noeud-stockage-poste-windows'],
    ['mac-1', 'noeud-stockage-poste-macos'],
  ] as const) {
    it(`ENG-08 : la fiche produite par « fiche » depuis l'exemple (${machine}) est acceptée par le validateur shell`, () => {
      const f = spawnSync('bash', [ENTREE, 'fiche', `${INST}/inventaire.exemple-postes.yaml`, '--machine', machine], {
        encoding: 'utf8',
      });
      expect(f.status, f.stderr).toBe(0);
      expect(f.stdout).toContain(`INV_ROLES=${role}`);
      expect(f.stdout).not.toMatch(/ALERTES|secret|rpc_secret/i);
      const v = valideFiche(f.stdout);
      expect(v.code, v.out).toBe(0);
      // Une fiche écrite sous Windows (fins de ligne CR LF) est lue de la même façon.
      const w = valideFiche(f.stdout.replace(/\n/g, '\r\n'));
      expect(w.code, w.out).toBe(0);
    });
  }
  const cas: [string, Record<string, string>, (i: Inv) => void][] = [
    ['dossier = /etc', { INV_POSTE_DOSSIER: '/etc' }, (i) => (i['poste'].dossier = '/etc')],
    ['dossier = /usr/x', { INV_POSTE_DOSSIER: '/usr/x' }, (i) => (i['poste'].dossier = '/usr/x')],
    ['dossier = /home', { INV_POSTE_DOSSIER: '/home' }, (i) => (i['poste'].dossier = '/home')],
    ['capacité sans unité', { INV_POSTE_CAPACITE: '100' }, (i) => (i['poste'].capacite = '100')],
    ['zone invalide', { INV_POSTE_ZONE: 'Zone_D' }, (i) => (i['poste'].zone = 'Zone_D')],
    ['grappe invalide', { INV_POSTE_GRAPPE: 'xyz@10.0.0.1:3901' }, (i) => (i['poste'].grappe = 'xyz@10.0.0.1:3901')],
    ['port hors plage', { INV_POSTE_PORT_RPC: '80' }, (i) => (i['poste'].port_rpc = 80)],
    [
      'rôle en plus',
      { INV_ROLES: 'noeud-stockage-poste-linux noeud-travail' },
      (i) => (i['roles'] = ['noeud-stockage-poste-linux', 'noeud-travail']),
    ],
  ];
  for (const [nom, vars, mod] of cas) {
    it(`ENG-08 : même refus du validateur shell et du validateur Python — ${nom}`, () => {
      const s = valideFiche(fiche(vars));
      expect(s.code, s.out).toBe(3);
      const inv = parse(lire('infra/installation/inventaire.exemple-postes.yaml')) as Inv;
      const pc = (inv['machines'] as Inv[]).find((m) => m['nom'] === 'pc-linux-1') as Inv;
      mod(pc);
      const d = tmp('h51-diff-');
      writeFileSync(join(d, 'i.yaml'), stringify(inv));
      const p = spawnSync(
        'python3',
        ['-I', `${INST}/lib/inventaire.py`, 'valider', join(d, 'i.yaml'), `${INST}/inventaire.schema.json`],
        { encoding: 'utf8' },
      );
      expect(p.status, p.stderr).toBe(3);
    });
  }
  it('ENG-08 : Windows — dossier Linux et dossier système refusés par les deux validateurs ; distribution WSL exigée', () => {
    const w = { INV_ROLES: 'noeud-stockage-poste-windows', INV_WINDOWS_DISTRIBUTION: 'Ubuntu-24.04' };
    expect(valideFiche(fiche({ ...w, INV_POSTE_DOSSIER: 'D:/Souverain' })).code).toBe(0);
    for (const d of ['/srv/x', 'C:/Windows/x', 'C:/ProgramData/x'])
      expect(valideFiche(fiche({ ...w, INV_POSTE_DOSSIER: d })).code, d).toBe(3);
    const sans = valideFiche(fiche({ ...w, INV_WINDOWS_DISTRIBUTION: '', INV_POSTE_DOSSIER: 'D:/Souverain' }));
    expect(sans.code, sans.out).toBe(3);
    expect(sans.out).toMatch(/distribution WSL2/);
  });
  it('DAT-09 : le validateur shell refuse deux zones de serveurs et des appareils majoritaires', () => {
    const a = valideFiche(fiche({ INV_PORTEURS_OBJETS: 'a=zone-a b=zone-a c=zone-b' }));
    expect(a.code, a.out).toBe(3);
    expect(a.out).toMatch(/trois serveurs en trois zones au moins/);
    const b = valideFiche(fiche({ INV_POSTE_NOEUDS: 'p1=z p2=z p3=z', INV_ANDROID_NOEUDS: 't1=z t2=z' }));
    expect(b.code, b.out).toBe(3);
    expect(b.out).toMatch(/jamais être majoritaires/);
  });
  it("ENG-10 : la fiche n'exécute rien (substitution, guillemets, nom inconnu, apostrophe) : refus code 3, aucun effet", () => {
    const d = tmp('h51-inj-');
    const piege = join(d, 'piege');
    for (const l of [
      `INV_MACHINE='$(touch ${piege})'`,
      `INV_MACHINE='\`touch ${piege}\`'`,
      `INV_MACHINE='a'; touch ${piege}`,
      `PATH=/x`,
      `INV_X='a'b'`,
    ]) {
      const r = valideFiche(`${l}\n`);
      expect(r.code, `${l} : ${r.out}`).toBe(3);
      expect(existsSync(piege)).toBe(false);
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-01 : binaire Garage figé par somme (amd64 et arm64) — refus net sans somme (aucune somme inventée)', () => {
  it("ENG-01 : sans section [garage-poste] dans versions.lock, simuler ET poser refusent (code 4, « version à figer par le MOA »), rien n'est écrit", () => {
    const b = pret({ lock: lockSansPoste() });
    for (const cmd of ['simuler', 'poser']) {
      const r = lancer(b, cmd);
      expect(r.code, r.out).toBe(4);
      expect(r.out).toMatch(/version à figer par le MOA/);
      expect(r.out).toMatch(/garage-poste/);
    }
    expect(existsSync(join(b.racine, 'usr/local/bin/souverain-garage'))).toBe(false);
    expect(existsSync(join(b.disque, 'garage'))).toBe(false);
    expect(existsSync(join(b.dir, 'reseau.log'))).toBe(false);
  });
  it('ENG-01 : le versions.lock du dépôt fige les sommes Garage décidées par le MOA (à signer) : plus de refus « à figer »', () => {
    const lock = readFileSync(`${R}/versions.lock`, 'utf8');
    expect(lock).toMatch(/^\[garage-poste\]$/m);
    expect(lock).toMatch(/^sha256_amd64 = c270bd65431ca32f0b0d5df23bab71e3b64a08517fdf9037968f146ed17c51c7$/m);
    expect(lock).toMatch(/^sha256_arm64 = 529903efab83da4a0284e66891edcec6491af26e2dacca148f860245d39e7ff4$/m);
    const b = pret();
    const r = lancer(b, 'poser', [], { SOUVERAIN_VERSIONS_LOCK: `${R}/versions.lock` });
    // Les sommes sont figées : le refus « version à figer » disparaît ; sans binaire déposé, le rôle refuse autrement (rien n'est téléchargé).
    expect(r.out).not.toMatch(/version à figer par le MOA/);
    expect(r.code, r.out).not.toBe(0);
    expect(existsSync(join(b.racine, 'usr/local/bin/souverain-garage'))).toBe(false);
  });
  it("ENG-01 : sans sha256 de l'architecture, ou à sha256 invalide, refus code 4", () => {
    const sans = `${lockSansPoste()}\n[garage-poste]\nadr = ADR-07\nversion = v2.6.0\nsha256_arm64 = ${'a'.repeat(64)}\n`;
    const r = lancer(pret({ lock: sans }), 'poser');
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/sans sha256_amd64/);
    const mauvais = `${lockSansPoste()}${sectionPoste('xyz', 'a'.repeat(64))}`;
    const r2 = lancer(pret({ lock: mauvais }), 'poser');
    expect(r2.code, r2.out).toBe(4);
  });
  it('INV-06 : la version du binaire de poste doit être celle de Garage dans la grappe, sinon refus (code 4)', () => {
    const b = pret({ lock: lockSansPoste() + sectionPoste(sha(FAUX_GARAGE), sha(FAUX_GARAGE), 'v9.9.9') });
    const r = lancer(b, 'poser');
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/tous les nœuds de la couche d'objets ont la même version/);
  });
  it('ENG-01 : arm64 sans [garage-poste] reprend la somme de [garage-android] (même binaire aarch64) ; amd64 reste refusé', () => {
    const lock = `${lockSansPoste()}\n[garage-android]\nadr = ADR-07\nversion = v2.6.0\nfichier = garage-aarch64-v2.6.0\nsha256 = ${sha(FAUX_GARAGE)}\n`;
    const b = pret({ lock });
    const arm = lancer(b, 'poser', [], { FAKE_UNAME: 'aarch64' });
    expect(arm.code, arm.out).toBe(0);
    expect(arm.out).toMatch(/binaire Garage arm64 installé/);
    const b2 = pret({ lock });
    const amd = lancer(b2, 'poser');
    expect(amd.code, amd.out).toBe(4);
    expect(amd.out).toMatch(/version à figer par le MOA/);
  });
  it("ENG-01 : somme fausse = binaire refusé (code 5), rien n'est installé, le fichier téléchargé est effacé", () => {
    const b = pret({ lock: lockSansPoste() + sectionPoste('f'.repeat(64), 'f'.repeat(64)) });
    const r = poser(b);
    expect(r.code, r.out).toBe(5);
    expect(r.out).toMatch(/somme de contrôle fausse/);
    expect(existsSync(join(b.racine, 'usr/local/bin/souverain-garage'))).toBe(false);
    expect(existsSync(join(b.racine, 'var/lib/souverain/poste/garage.telechargement'))).toBe(false);
  });
  it('ENG-01 : le fichier doit être un exécutable ELF de la bonne architecture (script refusé hors essai, mauvaise machine refusée)', () => {
    const elf = (machine: number): Buffer => {
      const b = Buffer.alloc(64);
      b.write('\x7fELF', 0, 'latin1');
      b[4] = 2;
      b[18] = machine;
      return b;
    };
    const lance = (contenu: Buffer, env: Record<string, string>): Sortie => {
      const b = pret({ binaire: contenu });
      return poser(b, env);
    };
    const sansEssai = { SOUVERAIN_POSTE_ELF: '' };
    const script = lance(Buffer.from(FAUX_GARAGE), sansEssai);
    expect(script.code, script.out).toBe(5);
    expect(script.out).toMatch(/pas un exécutable ELF amd64 64 bits \(trouvé : script\)/);
    const arm = lance(elf(0xb7), sansEssai); // aarch64 sur une machine amd64
    expect(arm.code, arm.out).toBe(5);
    expect(arm.out).toMatch(/trouvé : b7/);
    const x86sur32 = elf(0x3e);
    x86sur32[4] = 1; // ELF 32 bits
    expect(lance(x86sur32, sansEssai).out).toMatch(/trouvé : elf32/);
    const ok = lance(elf(0x3e), sansEssai); // en-tête conforme : passe le contrôle d'en-tête (puis ne s'exécute pas)
    expect(ok.out).not.toMatch(/pas un exécutable ELF/);
  });
  it('ENG-01 : sans binaire dans le dossier local ni miroir, le rôle refuse (code 8) sans aucun appel réseau', () => {
    const b = pret();
    rmSync(join(b.racine, 'src', 'garage-x86_64-v2.6.0'));
    const r = poser(b);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/binaire Garage amd64 introuvable/);
    expect(existsSync(join(b.dir, 'reseau.log'))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('INV-04 : refus nets du poste (architecture, système, dossier, espace, secret)', () => {
  const refuse = (b: Bac, env: Record<string, string>, code: number, motif: RegExp, cmd = 'poser'): void => {
    const r = lancer(b, cmd, [], env);
    expect(r.code, r.out).toBe(code);
    expect(r.out).toMatch(motif);
    expect(existsSync(join(b.racine, 'usr/local/bin/souverain-garage'))).toBe(false);
    expect(existsSync(join(b.disque, 'garage'))).toBe(false);
  };
  it('INV-04 : architecture 32 bits (armv7l, armv8l, i686) refusée, code 6 ; architecture inconnue refusée', () => {
    for (const a of ['armv7l', 'armv8l', 'i686']) refuse(pret(), { FAKE_UNAME: a }, 6, /32 bits refusé/);
    refuse(pret(), { FAKE_UNAME: 'ppc64le' }, 6, /non prise en charge \(amd64 ou arm64 exigé\)/);
    refuse(pret(), { FAKE_LONG_BIT: '32' }, 6, /32 bits/);
  });
  it("INV-04 : amd64 et arm64 sont acceptés ; « controler » nomme l'architecture figée", () => {
    for (const a of ['x86_64', 'aarch64']) {
      const r = lancer(pret(), 'controler', [], { FAKE_UNAME: a });
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/VERDICT : PRÊT/);
      expect(r.out).toMatch(/BINAIRE : Garage (amd64|arm64) figé/);
    }
  });
  it('INV-04 : « controler » dit que la version est à figer par le MOA, sans refuser ni rien écrire', () => {
    const b = pret({ lock: lockSansPoste() });
    const r = lancer(b, 'controler');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/BINAIRE : version à figer par le MOA/);
  });
  it('INV-04 : système autre que Linux refusé par le rôle Linux (macOS directement : il passe par Colima), code 8', () => {
    refuse(pret(), { FAKE_UNAME_S: 'Darwin' }, 8, /Linux/);
  });
  it('INV-04 : dossier de données absent (disque non monté) refusé, code 6, rien écrit ; un fichier à la place aussi', () => {
    refuse(pret({ sansDossier: true }), {}, 6, /dossier de données absent/);
    const b = pret({ sansDossier: true });
    mkdirSync(join(b.dir, 'disque'), { recursive: true });
    writeFileSync(b.disque, 'pas un dossier');
    refuse(b, {}, 6, /dossier de données absent/);
  });
  it('INV-04 : un dossier du système (/etc/…), ou un lien vers un dossier du système, est refusé par le rôle lui-même (défense en profondeur)', () => {
    const b = pret({ fiche: { INV_POSTE_DOSSIER: '/etc/souverain-x' } });
    refuse(b, {}, 3, /dossier du système refusé/);
    const c = pret();
    rmSync(c.disque, { recursive: true });
    symlinkSync('/etc', c.disque);
    // la fiche déclare le lien, qui désigne /etc : refus code 6 et rien n'est écrit dans /etc
    const r = lancer(c, 'poser');
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/désigne \/etc : dossier du système refusé/);
    expect(existsSync('/etc/garage')).toBe(false);
  });
  it("INV-04 : capacité déclarée supérieure à l'espace libre mesuré refusée (jamais plus que le libre), code 6", () => {
    refuse(pret(), { FAKE_DF_DOSSIER_KO: String(50 * 1048576) }, 6, /supérieure à l'espace libre mesuré/); // 50 Gio libres, 100G déclarés
  });
  it('INV-04 : capacité égale au libre acceptée ; libre sous 2 Gio refusé même pour une petite capacité', () => {
    const b = pret({ fiche: { INV_POSTE_CAPACITE: '100G' } });
    const ok = lancer(b, 'controler', [], { FAKE_DF_DOSSIER_KO: String(100 * 1048576) });
    expect(ok.code, ok.out).toBe(0);
    const peu = pret({ fiche: { INV_POSTE_CAPACITE: '500M' } });
    refuse(peu, { FAKE_DF_DOSSIER_KO: String(1024 * 1024) }, 6, /espace libre insuffisant/, 'controler');
  });
  it('INV-04 : espace du disque système insuffisant pour le binaire et les métadonnées refusé, code 6', () => {
    refuse(pret(), { FAKE_DF_INTERNE_KO: '1024' }, 6, /espace des métadonnées/);
  });
  it("ENG-10 : sans le secret RPC de la grappe (fourni par le MOA), refus code 8 : il n'est jamais généré ; secret mal formé refusé", () => {
    const b = bac();
    const r = poser(b);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/fichier à fournir par le MOA, absent/);
    expect(existsSync(join(b.racine, 'etc/souverain/secrets/garage-rpc'))).toBe(false);
    const c = bac();
    deposerSecretRpc(c, 'pas-hexa');
    const r2 = poser(c);
    expect(r2.code, r2.out).toBe(8);
    expect(r2.out).toMatch(/64 caractères hexadécimaux/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('INV-06 : pose complète contre un faux Garage — données dans le dossier déclaré, capacité déclarée, jonction, secrets', () => {
  it("ENG-08 : simuler n'écrit rien, n'appelle pas le réseau, donne la même sortie deux fois et ne dit rien de faux", () => {
    const b = pret();
    const avant = etatArbre(b.racine);
    const s1 = lancer(b, 'simuler');
    const s2 = lancer(b, 'simuler');
    expect(s1.code, s1.out).toBe(0);
    expect(s1.out).toBe(s2.out);
    expect(etatArbre(b.racine)).toBe(avant);
    expect(existsSync(join(b.disque, 'garage'))).toBe(false);
    expect(existsSync(join(b.dir, 'reseau.log'))).toBe(false);
    expect(s1.out).toMatch(/SIMULER installerait le binaire Garage amd64 v2\.6\.0/);
    expect(s1.out).toMatch(/SIMULER se connecterait à la grappe/);
    expect(b.appels()).toEqual([]);
  });
  it('INV-06 : poser — binaire figé, données DANS le dossier, métadonnées sur le disque système, config sans secret, nœud en disposition à la capacité déclarée', () => {
    const b = pret();
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    arreter(b);
    expect(statSync(join(b.racine, 'usr/local/bin/souverain-garage')).mode & 0o111).not.toBe(0);
    expect(statSync(join(b.disque, 'garage/data')).isDirectory()).toBe(true);
    expect(existsSync(join(b.disque, 'garage/.souverain-disque'))).toBe(true);
    expect(statSync(join(b.racine, 'var/lib/souverain/poste/garage/meta')).mode & 0o777).toBe(0o700);
    const conf = readFileSync(join(b.racine, 'etc/souverain/poste/garage.toml'), 'utf8');
    expect(conf).toContain(`data_dir = "${b.disque}/garage/data"`);
    expect(conf).toContain(`metadata_dir = "${b.racine}/var/lib/souverain/poste/garage/meta"`);
    expect(conf).toContain('rpc_bind_addr = "10.60.0.41:3901"');
    expect(conf).toContain('rpc_public_addr = "10.60.0.41:3901"');
    expect(conf).toContain('api_bind_addr = "127.0.0.1:3900"');
    expect(conf).toContain('api_bind_addr = "127.0.0.1:3903"');
    expect(conf).toContain('replication_factor = 3');
    expect(conf).toContain('consistency_mode = "consistent"');
    expect(conf).not.toContain('c'.repeat(64));
    expect(statSync(join(b.racine, 'etc/souverain/poste/garage.toml')).mode & 0o777).toBe(0o600);
    for (const s of ['garage-rpc', 'garage-poste-admin', 'garage-poste-metriques'])
      expect(statSync(join(b.racine, 'etc/souverain/secrets', s)).mode & 0o777).toBe(0o600);
    const appels = b.appels().join('\n');
    expect(appels).toMatch(/node connect (ab){32}/);
    expect(appels).toMatch(/layout assign a1b2c3d4e5f60718 -z zone-e -c 100G/);
    expect(appels).toMatch(/layout apply --version 2/);
    expect(existsSync(join(b.dir, 'reseau.log'))).toBe(false);
  });
  it("ENG-10 : aucun secret ni valeur réelle dans les fichiers du dépôt livrés pour les postes (clé, jeton, 64 hexadécimaux hors zéros d'exemple)", () => {
    for (const f of [
      'infra/installation/lib/poste.sh',
      'infra/installation/lib/poste-fiche.sh',
      'infra/livraison/installer-noeud-linux.sh',
      'infra/livraison/installer-noeud-macos.sh',
      'infra/livraison/installer-noeud-windows.ps1',
      'infra/installation/lib/poste-macos.sh',
      'infra/installation/preparer-garage-poste.sh',
      'infra/installation/inventaire.exemple-postes.yaml',
    ]) {
      const t = lire(f);
      expect(t, f).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
      expect(t.replace(/0{64}/g, ''), f).not.toMatch(/\b[0-9a-f]{64}\b/);
    }
  });
  it("ENG-08 : deux exécutions = même état (fichiers, modes, contenus), Garage non redémarré, disposition non réappliquée ; --forcer rejoue sans changer l'état", () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const pid1 = readFileSync(join(b.racine, 'var/lib/souverain/poste/garage.pid'), 'utf8');
    const e1 = etatArbre(b.racine);
    const r2 = poser(b);
    expect(r2.code, r2.out).toBe(0);
    expect(etatArbre(b.racine)).toBe(e1);
    const r3 = poser(b, {}, ['--forcer']);
    expect(r3.code, r3.out).toBe(0);
    expect(etatArbre(b.racine)).toBe(e1);
    expect(readFileSync(join(b.racine, 'var/lib/souverain/poste/garage.pid'), 'utf8')).toBe(pid1);
    expect(b.appels().filter((a) => a.startsWith('layout apply'))).toHaveLength(1);
    expect(r3.out).toMatch(/Garage déjà actif, inchangé/);
    arreter(b);
  });
  it('ENG-08 : une configuration modifiée est prise en compte (Garage arrêté proprement puis redémarré)', () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const pid1 = readFileSync(join(b.racine, 'var/lib/souverain/poste/garage.pid'), 'utf8');
    writeFileSync(b.fiche, fiche({ INV_POSTE_PORT_S3: '3910' }, b.disque));
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Garage arrêté pour prendre la configuration/);
    expect(readFileSync(join(b.racine, 'var/lib/souverain/poste/garage.pid'), 'utf8')).not.toBe(pid1);
    arreter(b);
  });
  it("INV-04 : sans adresse de grappe, le nœud démarre mais n'est PAS joint ; les commandes à lancer côté grappe sont données ; verifier échoue", () => {
    const b = pret({ fiche: { INV_POSTE_GRAPPE: '' } });
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/ce nœud n'est PAS joint/);
    expect(r.out).toMatch(/garage layout assign a1b2c3d4e5f60718[0-9a-f]+ -z zone-e -c 100G/);
    expect(b.appels().some((a) => a.startsWith('layout assign'))).toBe(false);
    const v = lancer(b, 'verifier');
    expect(v.code, v.out).toBe(1);
    arreter(b);
  });
  it("INV-04 : disposition isolée refusée — grappe sans disposition reçue (version 0) : aucune disposition n'est créée depuis un nœud isolé", () => {
    const b = pret();
    const r = poser(b, { STUB_VERSION0: '0', SOUVERAIN_POSTE_ATTENTE: '4' });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/aucune disposition n'est créée depuis un nœud isolé/);
    expect(b.appels().some((a) => a.startsWith('layout assign'))).toBe(false);
    arreter(b);
  });
  it("INV-04 : changements de disposition déjà en attente chez la grappe : refus, rien n'est appliqué à l'insu du MOA", () => {
    const b = pret();
    const r = poser(b, { STUB_STAGE_AUTRE: '1234567890abcdef' });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/déjà en attente/);
    expect(b.appels().some((a) => a.startsWith('layout apply'))).toBe(false);
    arreter(b);
  });
  it("INV-04 : connexion refusée par la grappe (secret, adresse, pare-feu) : refus explicite, pas de disposition ; identité de grappe d'exemple refusée", () => {
    const b = pret();
    mkdirSync(b.etat, { recursive: true });
    writeFileSync(join(b.etat, 'refuse'), '');
    const r = poser(b);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/connexion refusée à la grappe/);
    arreter(b);
    const c = pret({ fiche: { INV_POSTE_GRAPPE: `${'0'.repeat(64)}@10.60.0.21:3901` } });
    const r2 = poser(c);
    expect(r2.code, r2.out).toBe(4);
    expect(r2.out).toMatch(/identité de grappe d'exemple/);
    arreter(c);
  });
  it("INV-04 : un nœud déjà en disposition dans une autre zone n'est pas modifié en silence (alerte)", () => {
    const b = pret();
    mkdirSync(b.etat, { recursive: true });
    writeFileSync(join(b.etat, 'role'), 'zone-x 5G\n');
    writeFileSync(join(b.etat, 'version'), '4\n');
    const r = poser(b);
    expect(r.code, r.out).toBe(1); // la vérification échoue : la grappe dit une autre zone que l'inventaire
    expect(r.out).toMatch(/ECHEC poste-disposition : zone de la disposition ≠ zone de l'inventaire/);
    expect(r.out).toMatch(/ALERTE ce nœud est en zone zone-x dans la disposition, l'inventaire dit zone-e/);
    expect(b.appels().some((a) => a.startsWith('layout assign'))).toBe(false);
    arreter(b);
  });
  it('ENG-08 : verifier — sondes réelles (processus, pairs, disposition, disque, secrets, démarrage) ; veille et démarrage automatique sont IGNORÉS, jamais déclarés vérifiés', () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const v = lancer(b, 'verifier');
    expect(v.code, v.out).toBe(0);
    for (const s of ['poste-processus', 'poste-pairs', 'poste-disposition', 'poste-disque', 'poste-secrets'])
      expect(v.out).toMatch(new RegExp(`OK +${s} :`));
    expect(v.out).toMatch(/IGNORÉ +poste-veille : la mise en veille/);
    expect(v.out).toMatch(/IGNORÉ +poste-demarrage/);
    expect(v.out).toMatch(/VERDICT : CONFORME/);
    arreter(b);
    const v2 = lancer(b, 'verifier');
    expect(v2.code, v2.out).toBe(1);
    expect(v2.out).toMatch(/ECHEC +poste-processus/);
  });
  it("INV-04 : démarrage refusé si le dossier est absent ou n'est pas celui qui a été installé (disque remplacé) ; arrêt propre avant de débrancher", () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const dem = join(b.racine, 'usr/local/bin/souverain-garage-demarrer');
    const arr = join(b.racine, 'usr/local/bin/souverain-garage-arreter');
    const arret = spawnSync('sh', [arr], { env: b.env, encoding: 'utf8' });
    expect(arret.status).toBe(0);
    expect(arret.stdout).toMatch(/le disque peut être débranché/);
    // disque remplacé : la marque du dossier diffère de celle du disque système
    writeFileSync(join(b.disque, 'garage/.souverain-disque'), 'souverain-poste autre disque\n');
    const d1 = spawnSync('sh', [dem], { env: b.env, encoding: 'utf8' });
    expect(d1.status).toBe(4);
    expect(d1.stderr).toMatch(/disque différent/);
    // disque absent
    rmSync(join(b.disque, 'garage'), { recursive: true });
    const d2 = spawnSync('sh', [dem], { env: b.env, encoding: 'utf8' });
    expect(d2.status).toBe(3);
    expect(d2.stderr).toMatch(/dossier de données absent/);
    // une réinstallation sur un disque vierge mais déjà marqué en interne refuse de marquer à nouveau
    const r = poser(b, {}, ['--forcer']);
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/le disque présent n'est pas celui qui a été installé/);
  });
  it('INV-04 : desinstaller garde les données, les métadonnées et les secrets ; --retirer-de-la-grappe retire le nœud de la disposition ; la purge exige la confirmation', () => {
    const b = pret();
    expect(poser(b).code).toBe(0);
    const simul = lancer(b, 'desinstaller', ['--simuler']);
    expect(simul.code, simul.out).toBe(0);
    expect(existsSync(join(b.racine, 'etc/souverain/poste/garage.toml'))).toBe(true);
    const sans = lancer(b, 'desinstaller', ['--purger-donnees']);
    expect(sans.code, sans.out).toBe(2);
    expect(sans.out).toMatch(/exige --confirmer-destruction/);
    expect(existsSync(join(b.disque, 'garage/data'))).toBe(true);
    const r = lancer(b, 'desinstaller', ['--retirer-de-la-grappe']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/nœud retiré de la disposition \(version 3\)/);
    expect(b.appels().some((a) => a === 'layout remove a1b2c3d4e5f60718')).toBe(true);
    for (const f of [
      'etc/souverain/poste/garage.toml',
      'usr/local/bin/souverain-garage-demarrer',
      'usr/local/bin/souverain-garage-arreter',
    ])
      expect(existsSync(join(b.racine, f)), f).toBe(false);
    // les données, la marque, les métadonnées et les secrets restent
    expect(existsSync(join(b.disque, 'garage/data'))).toBe(true);
    expect(existsSync(join(b.disque, 'garage/.souverain-disque'))).toBe(true);
    expect(existsSync(join(b.racine, 'var/lib/souverain/poste/garage/meta'))).toBe(true);
    expect(existsSync(join(b.racine, 'etc/souverain/secrets/garage-rpc'))).toBe(true);
    // purge confirmée
    writeFileSync(join(b.disque, 'garage/data/objet'), 'x');
    const p = lancer(b, 'desinstaller', ['--purger-donnees', '--confirmer-destruction']);
    expect(p.code, p.out).toBe(0);
    expect(existsSync(join(b.disque, 'garage/data'))).toBe(false);
    expect(existsSync(join(b.disque))).toBe(true); // le dossier du MOA lui-même n'est jamais supprimé
  });
  it('ENG-08 : un seul installateur à la fois sur le poste (verrou par dossier, sans flock)', () => {
    const b = pret();
    const verrou = join(b.racine, 'var/lib/souverain-installation/verrou.d');
    mkdirSync(verrou, { recursive: true });
    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    writeFileSync(join(verrou, 'pid'), String(sleeper.pid));
    const r = poser(b);
    sleeper.kill();
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/un autre installateur tourne déjà/);
  });
  it("ENG-08 : --secret-rpc dépose le secret de la grappe en mode 0600 sans jamais l'afficher", () => {
    const b = bac();
    const f = join(b.dir, 'secret-rpc.txt');
    writeFileSync(f, `${'e'.repeat(64)}\r\n`);
    const r = poser(b, {}, ['--secret-rpc', f]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('e'.repeat(64));
    const s = join(b.racine, 'etc/souverain/secrets/garage-rpc');
    expect(readFileSync(s, 'utf8')).toBe('e'.repeat(64));
    expect(statSync(s).mode & 0o777).toBe(0o600);
    arreter(b);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('INV-06 : démarrage automatique sous Linux — unité systemd (utilisateur ou système), sans root pour le service utilisateur', () => {
  it("INV-06 : mode systemd-utilisateur : unité écrite dans le dossier de l'utilisateur, Garage démarré par script faute de systemd dans l'essai (alerte), unité inchangée au second passage", () => {
    const b = pret({ service: 'systemd-utilisateur' });
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    const u = join(b.unites, 'souverain-garage-poste.service');
    const t = readFileSync(u, 'utf8');
    expect(t).toContain(`ExecStart=${b.racine}/usr/local/bin/souverain-garage-demarrer --premier-plan`);
    expect(t).toContain('WantedBy=default.target');
    expect(t).toContain('RestartPreventExitStatus=3 4');
    expect(t).toContain('NoNewPrivileges=true');
    expect(t).not.toMatch(/RequiresMountsFor/); // service utilisateur
    expect(t).not.toContain('c'.repeat(64));
    expect(r.out).toMatch(/systemd inutilisable dans cette session/);
    const r2 = poser(b, {}, ['--forcer']);
    expect(r2.code, r2.out).toBe(0);
    expect(r2.out).toMatch(/inchangé .*souverain-garage-poste\.service/);
    const v = lancer(b, 'verifier');
    expect(v.out).toMatch(/IGNORÉ +poste-demarrage : unité écrite \(systemd-utilisateur\)/);
    arreter(b);
    // désinstaller retire l'unité
    expect(lancer(b, 'desinstaller').code).toBe(0);
    expect(existsSync(u)).toBe(false);
  });
  it("INV-06 : mode systemd-systeme : unité système qui n'exige le dossier de données monté (RequiresMountsFor) et démarre à multi-user.target", () => {
    const b = pret({ service: 'systemd-systeme' });
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    const t = readFileSync(join(b.racine, 'etc/systemd/system/souverain-garage-poste.service'), 'utf8');
    expect(t).toContain(`RequiresMountsFor=${b.disque}`);
    expect(t).toContain('WantedBy=multi-user.target');
    arreter(b);
  });
  it('INV-04 : un mode de service inconnu est refusé (code 2)', () => {
    const r = poser(pret(), { SOUVERAIN_POSTE_SERVICE: 'cron' });
    expect(r.code, r.out).toBe(2);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('INV-06 : Windows — le même rôle dans WSL2 (données sur le disque Windows, /mnt/…)', () => {
  const win = (extra: Record<string, string> = {}): Bac => {
    const b = pret({
      plateforme: 'windows',
      fiche: {
        INV_ROLES: 'noeud-stockage-poste-windows',
        INV_POSTE_DOSSIER: 'D:/SouverainStockage',
        INV_WINDOWS_DISTRIBUTION: 'Ubuntu-24.04',
        ...extra,
      },
    });
    mkdirSync(join(b.dir, 'mnt/d/SouverainStockage'), { recursive: true });
    return b;
  };
  it('INV-06 : poser dans WSL2 — données sous /mnt/d (dossier Windows déclaré), métadonnées sur le disque Linux, jonction à la grappe', () => {
    const b = win();
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    const d = join(b.dir, 'mnt/d/SouverainStockage');
    expect(existsSync(join(d, 'garage/data'))).toBe(true);
    const conf = readFileSync(join(b.racine, 'etc/souverain/poste/garage.toml'), 'utf8');
    expect(conf).toContain(`data_dir = "${d}/garage/data"`);
    expect(conf).toContain(`metadata_dir = "${b.racine}/var/lib/souverain/poste/garage/meta"`);
    // WSL2 : l'écoute couvre l'environnement, l'adresse annoncée est celle du poste Windows
    expect(conf).toContain('rpc_bind_addr = "0.0.0.0:3901"');
    expect(conf).toContain('rpc_public_addr = "10.60.0.41:3901"');
    expect(b.appels().join('\n')).toMatch(/layout assign a1b2c3d4e5f60718 -z zone-e -c 100G/);
    const v = lancer(b, 'verifier');
    expect(v.code, v.out).toBe(0);
    expect(v.out).toMatch(/OK +poste-disque : données de Garage dans le dossier déclaré \(D:\/SouverainStockage\)/);
    // désinstaller garde les données du disque Windows
    arreter(b);
    expect(lancer(b, 'desinstaller').code).toBe(0);
    expect(existsSync(join(d, 'garage/data'))).toBe(true);
  });
  it('INV-04 : hors WSL (noyau sans « microsoft ») ou WSL 1 : refus code 8', () => {
    const b = win();
    writeFileSync(join(b.dir, 'proc-version'), 'Linux version 6.1.0-debian (gcc)\n');
    const r = poser(b);
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/ce n'est pas WSL/);
    writeFileSync(join(b.dir, 'proc-version'), 'Linux version 4.4.0-19041-Microsoft (gcc)\n');
    const r1 = poser(b);
    expect(r1.code, r1.out).toBe(8);
    expect(r1.out).toMatch(/WSL 1 refusé/);
  });
  it("INV-04 : disque Windows absent (non visible dans WSL2) refusé, code 6, rien n'est écrit", () => {
    const b = win();
    rmSync(join(b.dir, 'mnt'), { recursive: true });
    const r = poser(b);
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/disque D: n'est pas visible dans WSL2/);
  });
  it('INV-04 : dossier Windows système (C:/Windows/…) refusé par le rôle ; capacité > libre refusée sur le disque Windows', () => {
    const b = win({ INV_POSTE_DOSSIER: 'C:/Windows/x' });
    const r = poser(b);
    expect(r.code, r.out).toBe(3);
    const c = win();
    const r2 = poser(c, { FAKE_DF_DOSSIER_KO: String(10 * 1048576) });
    expect(r2.code, r2.out).toBe(6);
    expect(r2.out).toMatch(/supérieure à l'espace libre mesuré/);
  });
  it("INV-04 : le rôle Windows n'est pas lancé sous Linux nu : sans SOUVERAIN_POSTE_PLATEFORME=windows, refus (code 3)", () => {
    const b = win();
    const r = lancer(b, 'poser', [], { SOUVERAIN_POSTE_PLATEFORME: '' });
    expect(r.code, r.out).toBe(3);
    expect(r.out).toMatch(/utiliser l'installateur de son système/);
  });
  it('DAT-09 : un poste Windows de plus ne remplace pas les copies de serveurs : placement refusé avec deux zones de serveurs', () => {
    const b = win({ INV_PORTEURS_OBJETS: 'a=zone-a b=zone-a c=zone-b' });
    const r = poser(b);
    expect(r.code, r.out).toBe(3);
    expect(r.out).toMatch(/trois serveurs en trois zones au moins/);
  });
});

describe('INV-06 : macOS — le même rôle dans la machine virtuelle Colima (celle que lance installer-noeud-macos.sh)', () => {
  it('INV-06 : poser dans Colima — dossier macOS partagé, même binaire, même disposition', () => {
    const b = pret({
      plateforme: 'macos',
      fiche: { INV_ROLES: 'noeud-stockage-poste-macos', INV_MACOS_MOTEUR: 'colima' },
    });
    const r = poser(b);
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(b.disque, 'garage/data'))).toBe(true);
    const conf = readFileSync(join(b.racine, 'etc/souverain/poste/garage.toml'), 'utf8');
    expect(conf).toContain('rpc_bind_addr = "0.0.0.0:3901"');
    expect(conf).toContain('rpc_public_addr = "10.60.0.41:3901"');
    expect(b.appels().join('\n')).toMatch(/layout assign a1b2c3d4e5f60718 -z zone-e -c 100G/);
    arreter(b);
  });
});

// ------------------------------------------------------------------------------------------------------------------
// macOS : la partie qui s'exécute SUR LE MAC (installer-noeud-macos.sh). Un faux `colima` exécute sur l'hôte de l'essai les commandes
// passées à « colima ssh » (la machine virtuelle de l'essai est l'hôte lui-même, avec son propre uname -s = Linux).
const MAC = `${R}/infra/livraison/installer-noeud-macos.sh`;
interface BacMac extends Bac {
  hote: string; // racine du Mac (SOUVERAIN_RACINE du script macOS)
  log: string;
  plist: string;
  env: Record<string, string>;
}
function bacMac(
  opt: { fiche?: Record<string, string>; colima?: boolean; lock?: string } = {},
  sansColima = false,
): BacMac {
  const b = bac({
    ...(opt.lock === undefined ? {} : { lock: opt.lock }),
    fiche: {
      INV_MACHINE: 'mac-1',
      INV_ROLES: 'noeud-stockage-poste-macos',
      INV_MACOS_MOTEUR: 'colima',
      INV_ADRESSE: '10.60.0.43',
      ...opt.fiche,
    },
  });
  deposerSecretRpc(b);
  const hote = join(b.dir, 'hote');
  mkdirSync(hote, { recursive: true });
  const bin = join(b.dir, 'bin');
  const log = join(b.dir, 'colima.log');
  const script = (nom: string, corps: string): void => {
    writeFileSync(join(bin, nom), `#!/bin/sh\n${corps}\n`);
    chmodSync(join(bin, nom), 0o755);
  };
  if (!sansColima) {
    script(
      'colima',
      `echo "colima $*" >>'${log}'
case "$1" in
  status) [ -f '${join(b.dir, 'colima-up')}' ] ;;
  start) touch '${join(b.dir, 'colima-up')}' ;;
  ssh) shift; [ "$1" = --profile ] && shift 2; [ "$1" = -- ] && shift
    exec env FAKE_UNAME_S=Linux SOUVERAIN_RACINE="$FAKE_VM_RACINE" "$@" ;;
  *) exit 0 ;;
esac`,
    );
    script('limactl', 'exit 0');
  }
  script('launchctl', `echo "launchctl $*" >>'${join(b.dir, 'launchctl.log')}'`);
  script('nc', 'exit "${FAKE_NC:-0}"');
  const env = {
    ...b.env,
    SOUVERAIN_RACINE: hote,
    FAKE_VM_RACINE: b.racine,
    FAKE_UNAME_S: 'Darwin',
    SOUVERAIN_POSTE_LAUNCHD_DIR: join(b.dir, 'LaunchAgents'),
  };
  return { ...b, hote, log, plist: join(b.dir, 'LaunchAgents/souverainnet.noeud-stockage-poste.plist'), env };
}
function lancerMac(b: BacMac, cmd: string, args: string[] = [], env: Record<string, string> = {}): Sortie {
  const r = spawnSync('bash', [MAC, cmd, b.fiche, ...args], {
    cwd: R,
    encoding: 'utf8',
    env: { ...b.env, ...env },
    timeout: 120_000,
  });
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout };
}
const appelsColima = (b: BacMac): string[] => (existsSync(b.log) ? readFileSync(b.log, 'utf8').trim().split('\n') : []);

describe("ENG-01 : macOS — le moteur est lu à l'inventaire ; absent ou non reconnu = refus net (code 9), rien n'est changé", () => {
  const rien = (b: BacMac): void => {
    expect(appelsColima(b)).toEqual([]);
    expect(existsSync(join(b.disque, 'garage'))).toBe(false);
    expect(existsSync(b.plist)).toBe(false);
    expect(existsSync(join(b.racine, 'usr/local/bin/souverain-garage'))).toBe(false);
  };
  for (const cmd of ['controler', 'simuler', 'poser', 'verifier', 'desinstaller']) {
    it(`ENG-01 : moteur absent — « ${cmd} » refuse « moteur à choisir par le MOA » (code 9)`, () => {
      const b = bacMac({ fiche: { INV_MACOS_MOTEUR: '' } });
      const r = lancerMac(b, cmd);
      expect(r.code, r.out).toBe(9);
      expect(r.out).toMatch(/moteur à choisir par le MOA/);
      rien(b);
    });
  }
  for (const m of ['lima', 'docker-desktop', 'conteneur-apple', 'podman', 'Colima', 'colima2']) {
    it(`ENG-01 : moteur « ${m} » non reconnu (autre que celui désigné par le MOA) : refus code 9, poser comme simuler`, () => {
      const b = bacMac({ fiche: { INV_MACOS_MOTEUR: m } });
      for (const cmd of ['poser', 'simuler']) {
        const r = lancerMac(b, cmd);
        expect(r.code, `${cmd} : ${r.out}`).toBe(9);
        expect(r.out).toMatch(/non pris en charge|invalide|moteur/);
      }
      rien(b);
    });
  }
  it('ENG-01 : le refus du moteur passe avant tout autre refus (système, dossier, somme)', () => {
    const b = bacMac({ fiche: { INV_MACOS_MOTEUR: '' }, lock: lockSansPoste() });
    rmSync(b.disque, { recursive: true });
    const r = lancerMac(b, 'poser', [], { FAKE_UNAME_S: 'Linux' });
    expect(r.code, r.out).toBe(9);
  });
});

describe("INV-04 : macOS — contrôle de l'hôte (système, architecture, dossier, espace, Colima) et simulation", () => {
  it('INV-04 : « controler » accepte un Mac arm64 ou x86_64 avec Colima, sans rien écrire', () => {
    for (const a of ['arm64', 'x86_64']) {
      const b = bacMac();
      const r = lancerMac(b, 'controler', [], { FAKE_UNAME: a });
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/VERDICT : PRÊT \(Mac accepté pour mac-1, moteur colima/);
      expect(r.out).toMatch(/BINAIRE : Garage (arm64|amd64) figé/);
      expect(appelsColima(b)).toEqual([]);
      expect(existsSync(join(b.disque, 'garage'))).toBe(false);
    }
  });
  it("INV-04 : Colima ou Lima absent : refus code 8 avec la commande à lancer (brew install colima), rien n'est installé", () => {
    const b = bacMac({}, true);
    for (const cmd of ['controler', 'poser']) {
      const r = lancerMac(b, cmd);
      expect(r.code, `${cmd} : ${r.out}`).toBe(8);
      expect(r.out).toMatch(/colima est absent de ce Mac/);
      expect(r.out).toMatch(/brew install colima/);
    }
    expect(existsSync(join(b.disque, 'garage'))).toBe(false);
    // limactl seul absent
    const c = bacMac();
    rmSync(join(c.dir, 'bin/limactl'));
    const r2 = lancerMac(c, 'controler');
    expect(r2.code, r2.out).toBe(8);
    expect(r2.out).toMatch(/limactl est absent/);
  });
  it('INV-04 : refus nets — système autre que macOS, architecture, dossier absent, capacité > libre, espace insuffisant', () => {
    const refus = (b: BacMac, env: Record<string, string>, code: number, motif: RegExp): void => {
      const r = lancerMac(b, 'controler', [], env);
      expect(r.code, r.out).toBe(code);
      expect(r.out).toMatch(motif);
    };
    refus(bacMac(), { FAKE_UNAME_S: 'Linux' }, 8, /s'exécute sur un Mac/);
    refus(bacMac(), { FAKE_UNAME: 'ppc' }, 6, /32 bits refusé|non prise en charge/);
    refus(bacMac(), { FAKE_UNAME: 'i386' }, 6, /32 bits refusé/);
    const sans = bacMac();
    rmSync(sans.disque, { recursive: true });
    refus(sans, {}, 6, /dossier de données absent/);
    refus(bacMac(), { FAKE_DF_DOSSIER_KO: String(50 * 1048576) }, 6, /supérieure à l'espace libre mesuré/);
    refus(
      bacMac({ fiche: { INV_POSTE_CAPACITE: '500M' } }),
      { FAKE_DF_DOSSIER_KO: '1048576' },
      6,
      /espace libre insuffisant/,
    );
    refus(bacMac({ fiche: { INV_POSTE_DOSSIER: '/System/Volumes/x' } }), {}, 3, /dossier du système refusé/);
  });
  it('ENG-01 : sans somme figée par le MOA, simuler et poser refusent (code 4) avant de toucher à Colima', () => {
    const b = bacMac({ lock: lockSansPoste() });
    for (const cmd of ['simuler', 'poser']) {
      const r = lancerMac(b, cmd);
      expect(r.code, `${cmd} : ${r.out}`).toBe(4);
      expect(r.out).toMatch(/version à figer par le MOA/);
    }
    expect(appelsColima(b)).toEqual([]);
  });
  it('ENG-08 : simuler — aucun effet, sortie stable, Colima absent signalé par une alerte sans refus', () => {
    const b = bacMac({}, true);
    const s1 = lancerMac(b, 'simuler');
    const s2 = lancerMac(b, 'simuler');
    expect(s1.code, s1.out).toBe(0);
    expect(s1.out).toBe(s2.out);
    expect(s1.out).toMatch(
      /ALERTE colima absent de ce Mac : « poser » refusera ; commande à lancer : brew install colima \(non exécutée\)/,
    );
    expect(s1.out).toMatch(/SIMULER démarrerait la machine virtuelle Colima « souverain »/);
    expect(s1.out).toMatch(/SIMULER écrirait le script de lancement .* et le LaunchAgent/);
    expect(existsSync(b.plist)).toBe(false);
    expect(existsSync(join(b.disque, 'garage'))).toBe(false);
  });
});

describe('INV-06 : macOS — pose complète (Colima simulé par un faux colima) : même rôle, même binaire, dossier partagé, LaunchAgent', () => {
  it('INV-06 : poser — Colima démarré avec les dossiers partagés, rôle lancé dans la machine virtuelle, nœud en disposition, LaunchAgent, idempotent', () => {
    const b = bacMac();
    const r = lancerMac(b, 'poser');
    expect(r.code, r.out).toBe(0);
    const a = appelsColima(b);
    const debut = a.find((l) => l.startsWith('colima start')) as string;
    expect(debut).toContain('--profile souverain');
    expect(debut).toContain(`--mount ${R}/infra/livraison:r`);
    expect(debut).toContain(`--mount ${b.disque}:w`);
    expect(r.out).not.toContain('c'.repeat(64));
    // le rôle a tourné DANS la machine virtuelle : données dans le dossier partagé, métadonnées dans la machine virtuelle
    expect(existsSync(join(b.disque, 'garage/data'))).toBe(true);
    expect(b.appels().join('\n')).toMatch(/layout assign a1b2c3d4e5f60718 -z zone-e -c 100G/);
    // LaunchAgent : lance Colima puis Garage au premier plan ; aucun secret
    const plist = readFileSync(b.plist, 'utf8');
    expect(plist).toContain('<key>Label</key><string>souverainnet.noeud-stockage-poste</string>');
    expect(plist).toContain('<key>RunAtLoad</key><true/>');
    const lancement = readFileSync(join(b.hote, 'usr/local/bin/souverain-garage-colima'), 'utf8');
    expect(lancement).toContain(
      `colima start --profile souverain --mount ${R}/infra/livraison:r --mount ${b.disque}:w`,
    );
    expect(lancement).toContain(`souverain-garage-demarrer --premier-plan`);
    expect(lancement + plist).not.toContain('c'.repeat(64));
    // idempotent : une seconde pose ne redémarre pas Colima, ne réapplique pas la disposition et laisse le LaunchAgent identique
    const avant = readFileSync(b.plist, 'utf8');
    const r2 = lancerMac(b, 'poser');
    expect(r2.code, r2.out).toBe(0);
    expect(readFileSync(b.plist, 'utf8')).toBe(avant);
    expect(r2.out).toMatch(/déjà démarrée/);
    expect(r2.out).toMatch(/inchangé .*\.plist/);
    expect(appelsColima(b).filter((l) => l.startsWith('colima start'))).toHaveLength(1);
    expect(b.appels().filter((l) => l.startsWith('layout apply'))).toHaveLength(1);
    arreter(b);
  });
  it("INV-06 : poser avec --secret-rpc : le secret traverse l'entrée standard (jamais un argument) et arrive en mode 0600", () => {
    const b = bacMac();
    rmSync(join(b.racine, 'etc/souverain/secrets/garage-rpc'));
    const f = join(b.dir, 'secret.txt');
    writeFileSync(f, `${'e'.repeat(64)}\n`);
    const r = lancerMac(b, 'poser', ['--secret-rpc', f]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain('e'.repeat(64));
    expect(readFileSync(join(b.dir, 'colima.log'), 'utf8')).not.toContain('e'.repeat(64));
    const s = join(b.racine, 'etc/souverain/secrets/garage-rpc');
    expect(readFileSync(s, 'utf8')).toBe('e'.repeat(64));
    expect(statSync(s).mode & 0o777).toBe(0o600);
    arreter(b);
  });
  it("INV-04 : dossier non partagé avec la machine virtuelle (profil existant aux autres montages) : refus avec la marche à suivre, rien n'est posé", () => {
    const b = bacMac();
    writeFileSync(join(b.dir, 'colima-up'), '');
    // le dossier n'est pas inscriptible vu de la machine virtuelle : `test -w` du faux colima est remplacé par un échec
    writeFileSync(
      join(b.dir, 'bin/colima'),
      `#!/bin/sh\necho "colima $*" >>'${b.log}'\ncase "$1" in status) exit 0 ;; ssh) exit 1 ;; *) exit 0 ;; esac\n`,
    );
    chmodSync(join(b.dir, 'bin/colima'), 0o755);
    const r = lancerMac(b, 'poser');
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/n'est pas partagé en écriture avec la machine virtuelle/);
    expect(r.out).toMatch(/colima delete --profile souverain/);
    expect(existsSync(b.plist)).toBe(false);
  });
  it('ENG-08 : verifier — sondes du rôle dans la machine virtuelle, LaunchAgent et joignabilité ; RPC non joignable = ECHEC, jamais un silence', () => {
    const b = bacMac();
    expect(lancerMac(b, 'poser').code).toBe(0);
    const v = lancerMac(b, 'verifier');
    expect(v.code, v.out).toBe(0);
    expect(v.out).toMatch(/OK +poste-vm :/);
    expect(v.out).toMatch(/OK +poste-launchd :/);
    expect(v.out).toMatch(/OK +poste-joignable : RPC joignable sur 10\.60\.0\.43:3901/);
    const v2 = lancerMac(b, 'verifier', [], { FAKE_NC: '1' });
    expect(v2.code, v2.out).toBe(1);
    expect(v2.out).toMatch(/ECHEC +poste-joignable : RPC non joignable/);
    arreter(b);
  });
  it('INV-04 : desinstaller — retire le LaunchAgent et le service, GARDE la machine virtuelle, les données et les secrets ; la purge exige la confirmation', () => {
    const b = bacMac();
    expect(lancerMac(b, 'poser').code).toBe(0);
    const sans = lancerMac(b, 'desinstaller', ['--purger-donnees']);
    expect(sans.code, sans.out).toBe(2);
    expect(existsSync(b.plist)).toBe(true);
    const r = lancerMac(b, 'desinstaller', ['--retirer-de-la-grappe']);
    expect(r.code, r.out).toBe(0);
    expect(existsSync(b.plist)).toBe(false);
    expect(existsSync(join(b.hote, 'usr/local/bin/souverain-garage-colima'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc/souverain/poste/garage.toml'))).toBe(false);
    expect(existsSync(join(b.disque, 'garage/data'))).toBe(true);
    expect(existsSync(join(b.racine, 'etc/souverain/secrets/garage-rpc'))).toBe(true);
    expect(b.appels().some((l) => l === 'layout remove a1b2c3d4e5f60718')).toBe(true);
    expect(appelsColima(b).some((l) => /delete|stop/.test(l.split(' ')[1] ?? ''))).toBe(false); // la machine virtuelle reste
    expect(r.out).toMatch(/machine virtuelle Colima « souverain » et données du dossier conservées/);
  });
  it("ENG-08 : « fiche » est celle de l'entrée Linux ; une entrée qui n'est pas une fiche est refusée", () => {
    const f = spawnSync('bash', [MAC, 'fiche', `${INST}/inventaire.exemple-postes.yaml`, '--machine', 'mac-1'], {
      encoding: 'utf8',
    });
    expect(f.status, f.stderr).toBe(0);
    expect(f.stdout).toMatch(/^INV_MACOS_MOTEUR=colima$/m);
    const b = bacMac();
    writeFileSync(join(b.dir, 'inv.yaml'), 'version: 1\n');
    const r = spawnSync('bash', [MAC, 'controler', join(b.dir, 'inv.yaml')], { encoding: 'utf8', env: b.env });
    expect(r.status).toBe(2);
  });
});

// ------------------------------------------------------------------------------------------------------------------
// Windows : la partie PowerShell. Aucun PowerShell n'est disponible ici : le script n'est PAS exécuté (« NON VÉRIFIÉ sur un vrai
// Windows »). Ces essais contrôlent ce qui peut l'être sans PowerShell : la structure du fichier, l'absence de ce que le MOA interdit
// (téléchargement, logiciel tiers, exécution de texte), la présence de chaque refus et de chaque commande annoncés, et l'ACCORD des
// motifs de la fiche et des dossiers refusés avec ceux du validateur shell et du validateur Python (exécutés, eux).
describe('INV-06 : Windows — installer-noeud-windows.ps1 (NON VÉRIFIÉ sur un vrai Windows ; logique contrôlée sans PowerShell)', () => {
  const ps = lire('infra/livraison/installer-noeud-windows.ps1');
  const code = ps.replace(/<#[\s\S]*?#>/, '').replace(/^\s*#.*$/gm, '');
  it("INV-06 : structure — accolades, parenthèses et crochets équilibrés ; chaînes fermées ; commentaire d'aide fermé", () => {
    const sansChaines = code.replace(/"(?:`.|[^"`])*"/g, '""').replace(/'(?:''|[^'])*'/g, "''");
    for (const [o, f] of [
      ['{', '}'],
      ['(', ')'],
      ['[', ']'],
    ] as const) {
      expect(sansChaines.split(o).length, o).toBe(sansChaines.split(f).length);
    }
    expect((ps.match(/<#/g) ?? []).length).toBe((ps.match(/#>/g) ?? []).length);
    expect(ps).toMatch(/^<#\n\.SYNOPSIS/);
    expect(ps).toMatch(/\[CmdletBinding\(\)\]\nparam\(/);
    expect(ps).toMatch(/Set-StrictMode -Version 2\.0\n\$ErrorActionPreference = 'Stop'/);
  });
  it('INV-01 : aucun téléchargement, aucun logiciel tiers, aucune exécution de texte (Invoke-Expression, iex, DownloadString, winget, choco, scoop, msiexec)', () => {
    for (const interdit of [
      /Invoke-Expression/i,
      /\biex\b/i,
      /Invoke-WebRequest|Invoke-RestMethod|\bcurl\b|\bwget\b|DownloadString|DownloadFile|Start-BitsTransfer/i,
      /\bwinget\b|\bchoco\b|\bscoop\b|msiexec|Install-Module|Install-Package/i,
      /Set-ExecutionPolicy|-ExecutionPolicy\s+Bypass/i,
    ])
      expect(code).not.toMatch(interdit);
    // la seule installation évoquée est la COMMANDE À LANCER par le MOA, dans un message de refus
    expect(code).toMatch(
      /Commande à lancer dans PowerShell en administrateur, puis redémarrer : wsl --install {2}\(ce script ne l'installe pas\)/i,
    );
    expect(code).not.toMatch(/&\s*wsl\.exe\s+--install/);
  });
  it("ENG-01 : refus nets annoncés — WSL2 absent (code 8, wsl --install), distribution absente ou en WSL 1 (code 8), réseau miroir (code 8), somme de l'archive racine (code 8)", () => {
    expect(code).toContain('Fail 8 "WSL2 est absent de ce poste');
    expect(code).toContain('wsl --install');
    expect(code).toContain('la distribution WSL2 « $Distribution » est absente. Le MOA décide');
    expect(code).toContain('wsl --install -d $Distribution');
    expect(code).toContain('WSL2 exigé (wsl --set-version $Distribution 2)');
    expect(code).toContain('networkingMode=mirrored');
    expect(code).toContain('Fail 8 "somme de l\'archive racine fausse');
    expect(code).toContain('aucune distribution importée sans somme déclarée');
    expect(code).toContain('Get-FileHash');
    expect(code).toContain('wsl.exe --import');
  });
  it('INV-06 : le MÊME rôle tourne dans WSL2 (installer-noeud-linux.sh, SOUVERAIN_POSTE_PLATEFORME=windows) ; le script ne duplique ni capacité, ni jonction, ni secret', () => {
    expect(code).toContain('SOUVERAIN_POSTE_PLATEFORME=windows');
    expect(code).toContain('installer-noeud-linux.sh');
    expect(code).not.toMatch(/layout assign|garage\.toml|rpc_secret|sha256sum/);
    expect(code).toContain('--secret-rpc');
    expect(code).toContain("'/dev/stdin'"); // le secret passe par l'entrée standard, jamais en argument
  });
  it("ENG-08 : -Simuler complet pour poser et desinstaller (aucune commande wsl.exe ni tâche ne s'exécute : « Plan »), commande « simuler » = -Simuler", () => {
    expect(code).toContain("if ($Commande -eq 'simuler') { $Simuler = $true }");
    for (const fonction of ['Set-Tache', 'Set-Pare-Feu', 'Import-Distribution'])
      expect(code, fonction).toMatch(new RegExp(`function ${fonction}[\\s\\S]*?if \\(\\$Simuler\\) \\{ Plan `));
    // dans la branche « poser », la simulation sort (break) avant tout test de WSL2
    expect(code).toMatch(/if \(\$Simuler\) \{[\s\S]*?break\n {4}\}\n {4}Test-Wsl2/);
    expect(code).toMatch(/'desinstaller' \{[\s\S]*?if \(\$Simuler\) \{[\s\S]*?break\n {4}\}\n {4}Test-Wsl2/);
  });
  it('INV-04 : démarrage automatique par tâche planifiée (ouverture de session ; -AuDemarrage au démarrage, administrateur exigé) ; désinstaller retire la tâche et GARDE distribution et données', () => {
    expect(code).toContain('Register-ScheduledTask');
    expect(code).toContain('New-ScheduledTaskTrigger -AtLogOn');
    expect(code).toContain('New-ScheduledTaskTrigger -AtStartup');
    expect(code).toContain('-AuDemarrage exige PowerShell en administrateur');
    expect(code).toContain('--premier-plan');
    expect(code).toContain('Unregister-ScheduledTask');
    expect(code).not.toMatch(/&\s*wsl(\.exe)?\s+--unregister|Remove-Item[^\n]*-Recurse/);
    expect(code).toContain('jamais ici');
    expect(code).toContain('-PurgerDonnees exige -ConfirmerDestruction');
  });
  it('ENG-08 : la lecture de la fiche et les refus de dossier du script ont les MÊMES motifs que le validateur shell (poste-fiche.sh, poste.sh) et que le validateur Python', () => {
    // dossier Windows : même motif que le schéma (partie lettre de disque) ; mêmes dossiers du système que Python et le shell
    expect(code).toContain("'^[A-Za-z]:/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'");
    expect(lire('infra/installation/inventaire.schema.json')).toContain('[A-Za-z]:(/[A-Za-z0-9._-]+)+');
    const py = /DOSSIERS_WINDOWS_ARBRES = \(([^)]*)\)/.exec(lire('infra/installation/lib/inventaire.py'))?.[1] ?? '';
    const pyListe = [...py.matchAll(/"([^"]+)"/g)].map((m) => (m[1] as string).toLowerCase());
    const psListe = /foreach \(\$interdit in ([^)]*?)\) \{/.exec(code)?.[1] ?? '';
    const psDossiers = [...psListe.matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
    expect(pyListe.length).toBeGreaterThan(3);
    expect(psDossiers).toEqual(pyListe);
    const sh = lire('infra/installation/lib/poste.sh');
    for (const d of pyListe) expect(sh.toLowerCase()).toContain(d);
    // fiche : même caractères autorisés que le chargeur shell, même rejet des apostrophes et des lignes illisibles
    expect(code).toContain("'^(INV_[A-Z0-9_]+)=(.*)$'");
    expect(code).toContain("'^[A-Za-z0-9_./:@%+=, |-]*$'");
    expect(lire('infra/installation/lib/android-fiche.sh')).toContain('^(INV_[A-Z0-9_]+)=(.*)$');
    expect(lire('infra/installation/lib/android-fiche.sh')).toContain('^[A-Za-z0-9_./:@%+=,\\ |-]*$');
    // les champs lus par le script sont tous exportés par « fiche »
    for (const champ of [
      'INV_POSTE_DOSSIER',
      'INV_POSTE_CAPACITE',
      'INV_POSTE_PORT_RPC',
      'INV_WINDOWS_DISTRIBUTION',
      'INV_WINDOWS_ARCHIVE_RACINE',
      'INV_WINDOWS_ARCHIVE_SHA256',
    ]) {
      expect(lire('infra/installation/lib/inventaire.py')).toContain(`"${champ}"`);
    }
  });
  it('ENG-08 : les dossiers refusés par le script (Windows système, Linux, racine) le sont aussi par le rôle et par Python (mêmes cas, exécutés)', () => {
    const cas = ['C:/Windows/x', 'c:/windows', 'D:/Program Files/x'.replace(' ', ''), 'D:/x/../y', '/srv/x'];
    const sh = (d: string): string =>
      spawnSync(
        'bash',
        [
          '-c',
          `INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/lib/complements.sh'; poste_dossier_motif windows '${d}'`,
        ],
        {
          encoding: 'utf8',
          env: { PATH: BASE_PATH },
        },
      ).stdout.trim();
    const py = (d: string): string =>
      spawnSync(
        'python3',
        [
          '-I',
          '-c',
          `import sys; sys.path.insert(0, '${INST}/lib'); import inventaire as i; print(i.dossier_poste_refuse('windows', sys.argv[1]) or '')`,
          d,
        ],
        {
          encoding: 'utf8',
        },
      ).stdout.trim();
    for (const d of ['C:/Windows/x', 'c:/windows', 'D:/x/../y', '/srv/x']) {
      expect(sh(d), d).not.toBe('');
      expect(sh(d), d).toBe(py(d));
    }
    expect(sh('D:/SouverainStockage')).toBe('');
    expect(py('D:/SouverainStockage')).toBe('');
    expect(cas.length).toBeGreaterThan(0);
  });
  it('INV-06 : le script ne crée jamais de distribution sans décision du MOA (archive racine ET somme déclarées), et ne choisit aucune distribution', () => {
    expect(code).toMatch(
      /\$F\.ContainsKey\('INV_WINDOWS_ARCHIVE_RACINE'\) -and \$F\['INV_WINDOWS_ARCHIVE_RACINE'\] -ne ''/,
    );
    expect(code).not.toMatch(/Ubuntu|Debian|Alpine|kali|openSUSE/i); // aucune distribution nommée en dur
    expect(code).toContain('windows.distribution : nom de distribution WSL2 exigé (décision du MOA)');
  });
});

// ------------------------------------------------------------------------------------------------------------------
/** Binaire Garage x86_64 de la MÊME version (image figée, manifeste amd64) pour essayer la vraie jonction. */
function garageHote(): string | undefined {
  for (const c of [process.env['SOUVERAIN_GARAGE_HOTE'], '/home/user/SERVEUR-AUTO/build/h49/garage-amd64']) {
    if (c !== undefined && existsSync(c)) return c;
  }
  if (process.arch !== 'x64' || spawnSync('docker', ['info'], { encoding: 'utf8' }).status !== 0) return undefined;
  const empreinte = /^\[garage\]\n(?:(?!\[).*\n)*?empreinte = (sha256:[0-9a-f]{64})$/m.exec(lire('versions.lock'))?.[1];
  if (empreinte === undefined) return undefined;
  const d = tmp('h51-garage-hote-');
  const nom = `h51-garage-hote-${String(process.pid)}`;
  const cr = spawnSync('docker', ['create', '--name', nom, `mirror.gcr.io/dxflrs/garage@${empreinte}`, '/garage'], {
    encoding: 'utf8',
  });
  if (cr.status !== 0) return undefined;
  const cp = spawnSync('docker', ['cp', `${nom}:/garage`, join(d, 'garage')], { encoding: 'utf8' });
  spawnSync('docker', ['rm', '-f', nom]);
  return cp.status === 0 ? join(d, 'garage') : undefined;
}
const HOTE = garageHote();
const IMAGE_CONTENEUR = 'mirror.gcr.io/library/python:3.13-slim';
const CONTENEUR_OK =
  HOTE !== undefined && spawnSync('docker', ['image', 'inspect', IMAGE_CONTENEUR], { encoding: 'utf8' }).status === 0;

/** Trois VRAIES instances Garage (127.0.0.1 à 127.0.0.3) en trois zones, disposition appliquée : la grappe d'essai. */
function grappeReelle(
  hote: string,
  procs: number[],
): {
  secret: string;
  g: (...a: string[]) => ReturnType<typeof spawnSync>;
  s1id: string;
  attendre: (c: () => boolean, s?: number) => void;
} {
  const d = tmp('h51-reel-');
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
  const S = [1, 2, 3].map(serveur) as [
    ReturnType<typeof serveur>,
    ReturnType<typeof serveur>,
    ReturnType<typeof serveur>,
  ];
  const attendre = (cond: () => boolean, s = 30): void => {
    for (let i = 0; i < s * 2 && !cond(); i++) spawnSync('sleep', ['0.5']);
    expect(cond()).toBe(true);
  };
  const [s1, s2, s3] = S;
  attendre(() => g(s1.conf, 'status').status === 0);
  attendre(() => g(s2.conf, 'status').status === 0 && g(s3.conf, 'status').status === 0);
  expect(g(s1.conf, 'node', 'connect', s2.id()).status).toBe(0);
  expect(g(s1.conf, 'node', 'connect', s3.id()).status).toBe(0);
  for (const [i, s] of [s1, s2, s3].entries()) {
    expect(
      g(s1.conf, 'layout', 'assign', s.id().slice(0, 16), '-z', `zone-${String.fromCharCode(97 + i)}`, '-c', '1G')
        .status,
    ).toBe(0);
  }
  expect(g(s1.conf, 'layout', 'apply', '--version', '1').status).toBe(0);
  return { secret, g: (...a) => g(s1.conf, ...a), s1id: s1.id(), attendre };
}
const tuer = (procs: number[]): void => {
  for (const p of procs) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* déjà arrêté */
    }
  }
  procs.length = 0;
  spawnSync('sleep', ['1']);
};

describe.skipIf(HOTE === undefined)(
  'INV-06 : jonction RÉELLE — le même rôle, le même fichier de configuration, de vraies instances Garage v2.6.0 (x86_64)',
  () => {
    const procs: number[] = [];
    afterAll(() => {
      tuer(procs);
    });
    it('INV-06 : trois serveurs en trois zones + un poste Linux : le nœud rejoint la disposition (4 nœuds, zone et capacité déclarées), idempotent, vérifié, retiré proprement ; ELF amd64 contrôlé', () => {
      const hote = HOTE as string;
      const c = grappeReelle(hote, procs);
      const b = bac({
        binaire: readFileSync(hote),
        fiche: {
          INV_ADRESSE: '127.0.0.9',
          INV_POSTE_ZONE: 'zone-d',
          INV_POSTE_CAPACITE: '2G',
          INV_POSTE_GRAPPE: c.s1id,
          INV_POSTE_PORT_S3: '3910',
          INV_POSTE_PORT_ADMIN: '3913',
        },
      });
      deposerSecretRpc(b, c.secret);
      const env = { SOUVERAIN_POSTE_ELF: '', SOUVERAIN_POSTE_ATTENTE: '60' }; // en-tête ELF réel contrôlé (x86_64 : 3e)
      const r = poser(b, env);
      expect(r.code, r.out).toBe(0);
      const st = (): string => String(c.g('status').stdout);
      c.attendre(() => (st().match(/^[0-9a-f]{16} /gm) ?? []).length === 4);
      const lay = String(c.g('layout', 'show').stdout);
      expect(lay).toMatch(/Current cluster layout version: 2/);
      expect(lay).toMatch(/^[0-9a-f]{16} +\[\] +zone-d +1[.0-9]* GiB/m); // 2G déclarés
      const v = lancer(b, 'verifier', [], env);
      expect(v.code, v.out).toBe(0);
      expect(v.out).toMatch(/OK +poste-pairs : 3 pair\(s\)/);
      const e1 = etatArbre(b.racine);
      const r2 = poser(b, env, ['--forcer']);
      expect(r2.code, r2.out).toBe(0);
      expect(etatArbre(b.racine)).toBe(e1);
      expect(String(c.g('layout', 'show').stdout)).toMatch(/Current cluster layout version: 2/);
      const dsi = lancer(b, 'desinstaller', ['--retirer-de-la-grappe'], env);
      expect(dsi.code, dsi.out).toBe(0);
      expect(String(c.g('layout', 'show').stdout)).toMatch(/Current cluster layout version: 3/);
      expect(existsSync(join(b.disque, 'garage/data'))).toBe(true);
      tuer(procs);
    }, 240_000);

    it.skipIf(!CONTENEUR_OK)(
      'INV-06 : le même rôle dans un CONTENEUR Linux amd64, utilisateur sans privilège (service utilisateur, racine $HOME) : pose, vérification, retrait de la grappe',
      () => {
        const hote = HOTE as string;
        const c = grappeReelle(hote, procs);
        const dir = tmp('h51-conteneur-');
        chmodSync(dir, 0o777);
        const home = join(dir, 'home');
        const racine = join(home, '.local/share/souverain');
        mkdirSync(join(racine, 'src'), { recursive: true });
        mkdirSync(join(racine, 'etc/souverain/secrets'), { recursive: true, mode: 0o700 });
        mkdirSync(join(dir, 'disque/souverain'), { recursive: true });
        writeFileSync(join(racine, 'src/garage-x86_64-v2.6.0'), readFileSync(hote));
        writeFileSync(join(racine, 'etc/souverain/secrets/garage-rpc'), `${c.secret}\n`, { mode: 0o600 });
        const lock = lockSansPoste() + sectionPoste(sha(readFileSync(hote)), 'a'.repeat(64));
        writeFileSync(join(dir, 'versions.lock'), lock);
        writeFileSync(
          join(dir, 'fiche.env'),
          fiche(
            {
              INV_ADRESSE: '127.0.0.10',
              INV_POSTE_ZONE: 'zone-d',
              INV_POSTE_CAPACITE: '2G',
              INV_POSTE_GRAPPE: c.s1id,
              INV_POSTE_PORT_S3: '3920',
              INV_POSTE_PORT_ADMIN: '3923',
              INV_SOURCES_LOCALES: '/src',
            },
            '/w/disque/souverain',
          ),
        );
        // propriétaire : l'utilisateur 1000 du conteneur
        spawnSync('chown', ['-R', '1000:1000', dir]);
        const script = [
          'set -u',
          'E=/repo/infra/livraison/installer-noeud-linux.sh',
          'echo "id=$(id -u) racine=$HOME/.local/share/souverain"',
          'bash $E controler /w/fiche.env || exit 11',
          'bash $E poser /w/fiche.env || exit 12',
          'bash $E verifier /w/fiche.env || exit 13',
          'bash $E poser /w/fiche.env || exit 14',
          'bash $E desinstaller /w/fiche.env --retirer-de-la-grappe || exit 15',
          'echo FIN-OK',
        ].join('\n');
        const r = spawnSync(
          'docker',
          [
            'run',
            '--rm',
            '--pull=never',
            '--network=host',
            '--user=1000:1000',
            '-e',
            'HOME=/w/home',
            '-e',
            'SOUVERAIN_VERSIONS_LOCK=/w/versions.lock',
            '-e',
            'SOUVERAIN_POSTE_ATTENTE=60',
            '-v',
            `${R}:/repo:ro`,
            '-v',
            `${dir}:/w`,
            IMAGE_CONTENEUR,
            'bash',
            '-c',
            script,
          ],
          { encoding: 'utf8', timeout: 200_000 },
        );
        const sortie = r.stdout + r.stderr;
        expect(r.status, sortie).toBe(0);
        expect(sortie).toMatch(/id=1000 racine=\/w\/home\/\.local\/share\/souverain/);
        expect(sortie).toMatch(/VERDICT : PRÊT/);
        expect(sortie).toMatch(/OK +poste-pairs : 3 pair\(s\)/);
        expect(sortie).toMatch(/VERDICT : CONFORME/);
        expect(sortie).toMatch(/FIN-OK/);
        expect(sortie).not.toContain(c.secret);
        expect(String(c.g('layout', 'show').stdout)).toMatch(/Current cluster layout version: 3/); // ajout (2) puis retrait (3)
        expect(existsSync(join(dir, 'disque/souverain/garage/data'))).toBe(true); // les données restent
        tuer(procs);
      },
      360_000,
    );
  },
);
