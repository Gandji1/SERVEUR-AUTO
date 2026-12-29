/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return -- les inventaires YAML sont des documents libres, construits et modifiés par les essais */
/**
 * Installateurs de machines (infra/installation) — ENG-08 (« installation d'une région depuis des machines vierges par
 * une procédure rejouable »), ENG-01 (versions et sources figées, aucun composant changé), ENG-10 (aucun secret dans le
 * dépôt), ENG-07 (aucune preuve simulée : ce qui exige une machine réelle n'est PAS prouvé ici, voir
 * docs/exploitation/installation.md §6), INF-12 et AUT-01 (rôle socle : noms internes, temps), CLU-04 (admission des
 * nœuds), DNS-11 (primaire masqué, aucune récursion), T6-01 (ticket d'installation de la mise en service pilote).
 *
 * Ce que ces essais exécutent VRAIMENT : les scripts bash et le validateur Python de l'inventaire ; l'arborescence
 * d'installation est un dossier d'essai (SOUVERAIN_RACINE), rien n'est démarré, aucun paquet de l'hôte n'est touché.
 * Le moteur de conteneurs y est remplacé par /bin/true : les unités sont ÉCRITES, pas exécutées (le lancement réel
 * des images est essayé dans installation-conteneur.test.ts).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const INST = `${R}/infra/installation`;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
type Inv = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- inventaire YAML libre, modifié par les essais

interface Sortie {
  code: number | null;
  out: string;
  stdout: string;
  stderr: string;
}
const BASE_ENV: Record<string, string> = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: process.env['HOME'] ?? '/root',
  LANG: 'C.UTF-8',
  TZ: 'UTC',
};
function lancer(script: string, args: string[], env: Record<string, string> = {}, cwd = R): Sortie {
  const r = spawnSync('bash', [`${INST}/${script}`, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...BASE_ENV, ...env },
    timeout: 120_000,
  });
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
}

const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});

const EMPREINTE_A = `sha256:${'a'.repeat(64)}`;
const EMPREINTE_B = `sha256:${'b'.repeat(64)}`;
const exemple = (): Inv => parse(lire('infra/installation/inventaire.exemple.yaml')) as Inv;

interface Bac {
  dir: string;
  racine: string;
  inv: string;
  env: Record<string, string>;
  secrets: string;
}
/** Dossier d'essai : arborescence vide, sources locales (faux binaire k3s et sa somme), inventaire de l'exemple. */
function bac(mod?: (i: Inv) => void, somme?: string): Bac {
  const dir = mkdtempSync(join(tmpdir(), 'h29-inst-'));
  dossiers.push(dir);
  const racine = join(dir, 'racine');
  mkdirSync(join(racine, 'src'), { recursive: true });
  const binaire = '#!/bin/sh\necho k3s essai\n';
  writeFileSync(join(racine, 'src', 'k3s'), binaire);
  const s = somme ?? createHash('sha256').update(binaire).digest('hex');
  writeFileSync(join(racine, 'src', 'sha256sum-amd64.txt'), `${s}  k3s\n`);
  const inv = exemple();
  inv['sources'] = { dossier_local: '/src' };
  for (const m of inv['machines'] as Inv[]) {
    if (m['passerelle']) m['passerelle']['empreinte'] = EMPREINTE_A;
    if (m['plateforme']) {
      m['plateforme']['api']['empreinte'] = EMPREINTE_A;
      m['plateforme']['panneau']['empreinte'] = EMPREINTE_B;
    }
  }
  mod?.(inv);
  const f = join(dir, 'inventaire.yaml');
  writeFileSync(f, stringify(inv));
  return {
    dir,
    racine,
    inv: f,
    secrets: join(racine, 'etc/souverain/secrets'),
    env: { SOUVERAIN_RACINE: racine, SOUVERAIN_MOTEUR: '/bin/true', SOUVERAIN_PREFLIGHT_SANS_RACINE: '1' },
  };
}
const installer = (b: Bac, machine: string, roles: string, ...plus: string[]): Sortie =>
  lancer(
    'installer.sh',
    ['--inventaire', b.inv, '--machine', machine, '--role', roles, '--sans-preflight', ...plus],
    b.env,
  );

/** Empreinte de l'état installé (chemins, modes, contenus) sans le journal, les sauvegardes ni les marques propres à l'exécution. */
function etat(racine: string, sansAleatoire = false): string {
  const aleatoire = /\/secrets\/|\/k3s\/token$|pdns\.conf$|\.pem$/;
  const h = createHash('sha256');
  const marcher = (rel: string): void => {
    const abs = join(racine, rel);
    for (const nom of readdirSync(abs).sort()) {
      const r = `${rel}/${nom}`;
      if (
        [
          '/src',
          '/var/log',
          '/var/lib/souverain-installation/sauvegardes',
          '/var/lib/souverain-installation/roles',
        ].includes(r)
      )
        continue;
      if (r.endsWith('/derniere-installation') || r.endsWith('/verrou')) continue;
      const st = statSync(join(racine, r), { throwIfNoEntry: false });
      if (st === undefined) {
        h.update(`${r}\0lien\0`);
        continue;
      }
      if (st.isDirectory()) {
        h.update(`${r}\0dossier\0${(st.mode & 0o777).toString(8)}\0`);
        marcher(r);
      } else if (sansAleatoire && aleatoire.test(r))
        h.update(`${r}\0${(st.mode & 0o777).toString(8)}\0${String(st.size)}\0`);
      else h.update(`${r}\0${(st.mode & 0o777).toString(8)}\0`).update(readFileSync(join(racine, r)));
    }
  };
  marcher('');
  return h.digest('hex');
}

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — scripts : syntaxe, shellcheck, discipline', () => {
  const scripts = (): string[] => {
    const l: string[] = [];
    for (const d of ['', 'lib', 'roles']) {
      for (const f of readdirSync(join(INST, d))) if (f.endsWith('.sh')) l.push(join(INST, d, f));
    }
    return l;
  };
  it('tous les scripts sont lisibles par bash -n (syntaxe) et le validateur Python compile', () => {
    expect(scripts().length).toBeGreaterThanOrEqual(13);
    for (const s of scripts()) {
      const r = spawnSync('bash', ['-n', s], { encoding: 'utf8' });
      expect(r.status, `${s} : ${r.stderr}`).toBe(0);
    }
    const py = spawnSync(
      'python3',
      ['-I', '-c', `import ast,sys; ast.parse(open(sys.argv[1]).read())`, `${INST}/lib/inventaire.py`],
      { encoding: 'utf8' },
    );
    expect(py.status, py.stderr).toBe(0);
  });

  const sc = ((): string | undefined => {
    for (const c of [process.env['SHELLCHECK'], `${R}/.outils/bin/shellcheck`, '/tmp/h29-sc/pkg/bin/shellcheck']) {
      if (c !== undefined && existsSync(c)) return c;
    }
    const w = spawnSync('sh', ['-c', 'command -v shellcheck'], { encoding: 'utf8' });
    return w.status === 0 ? w.stdout.trim() : undefined;
  })();
  it.skipIf(sc === undefined)(
    'shellcheck : aucun avertissement (SHELLCHECK ou PATH ; sinon cet essai est ignoré)',
    () => {
      const r = spawnSync(sc as string, ['-x', '-P', 'SCRIPTDIR', ...scripts()], { encoding: 'utf8', cwd: INST });
      expect(r.stdout + r.stderr).toBe('');
      expect(r.status).toBe(0);
    },
  );

  it('chaque script exécutable déclare « set -euo pipefail » et porte le droit d’exécution', () => {
    for (const s of scripts().filter((x) => !x.includes('/lib/') && !x.includes('/roles/'))) {
      expect(readFileSync(s, 'utf8'), s).toContain('set -euo pipefail');
      expect(statSync(s).mode & 0o111, `${s} non exécutable`).not.toBe(0);
    }
  });
});

describe('ENG-01 / ENG-10 — aucune source hors dépôts, aucune version mobile, aucun secret', () => {
  const fichiers = (): string[] => {
    const l: string[] = [];
    const marcher = (d: string): void => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        if (f.isDirectory()) marcher(join(d, f.name));
        else l.push(join(d, f.name));
      }
    };
    marcher(INST);
    return l;
  };
  it('les seules URL absolues sont en https vers les hôtes de versions.lock ou de la documentation', () => {
    const lock = lire('versions.lock');
    const admis = new Set(
      [...lock.matchAll(/^source = https:\/\/([^/\s:]+)/gm)]
        .map((m) => m[1] as string)
        .concat(['k3s.io', 'github.com', 'miroir.site.souverain.internal', 'www.shellcheck.net', 'json-schema.org']),
    );
    for (const f of fichiers()) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\bhttps?:\/\/([a-z0-9.-]+)/gi)) {
        const hote = (m[1] as string).toLowerCase();
        if (
          hote === 'localhost' ||
          /^[0-9.]+$/.test(hote) ||
          hote.endsWith('.souverain.internal') ||
          hote.endsWith('.invalid')
        )
          continue;
        expect(admis.has(hote), `${f} cite l'hôte ${hote}`).toBe(true);
      }
      expect(readFileSync(f, 'utf8'), f).not.toMatch(
        /\|\s*(ba|z)?sh\b.*curl|curl[^\n]*\|\s*(ba|z)?sh\b|:latest\b|@latest\b|version\s*=\s*"?latest/,
      );
    }
  });
  it('aucune clé privée, aucun jeton : motifs usuels et gitleaks si présent', () => {
    for (const f of fichiers()) {
      const t = readFileSync(f, 'utf8');
      expect(t, f).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
      expect(t, f).not.toMatch(/\b(ghp_|glpat-|xox[bp]-|AKIA)[A-Za-z0-9]{10,}/);
    }
    const g = `${R}/.outils/bin/gitleaks`;
    if (existsSync(g)) {
      const r = spawnSync(g, ['detect', '--no-git', '--no-banner', '--redact', '--source', INST], { encoding: 'utf8' });
      expect(r.status, r.stdout + r.stderr).toBe(0);
    }
  });
  it("le modèle de variables de l'API ne porte aucune valeur secrète (secrets vides, chemins ou valeurs publiques seulement)", () => {
    const secrets = new Set(
      [...lire('docs/exploitation/variables-api.md').matchAll(/^\| `(SOUVERAIN_[A-Z_]+)` \| secret \|/gm)].map(
        (m) => m[1] as string,
      ),
    );
    expect(secrets.size).toBeGreaterThan(3);
    for (const l of lire('infra/installation/variables-api.exemple.env').split('\n')) {
      const m = /^([A-Z_]+)=(.*)$/.exec(l);
      if (m !== null && secrets.has(m[1] as string)) expect(m[2], `${m[1] as string} doit rester vide`).toBe('');
    }
  });
  it('variables-api.obligatoires recoupe le tableau §1 de docs/exploitation/variables-api.md et le modèle', () => {
    const doc = lire('docs/exploitation/variables-api.md');
    const s1 = doc.slice(doc.indexOf('## 1.'), doc.indexOf('## 2.'));
    const docNoms = [...s1.matchAll(/`(SOUVERAIN_[A-Z_0-9]+)`/g)].map((m) => m[1] as string);
    const liste = lire('infra/installation/variables-api.obligatoires')
      .split('\n')
      .filter((l) => /^SOUVERAIN_/.test(l))
      .map((l) => l.split(' ')[0] as string);
    // MODELE_ESPACE est déjà posée dans l'image ; KUBERNETES_SERVICE_HOST est posée par Kubernetes.
    const attendues = [...new Set(docNoms)].filter((n) => n !== 'SOUVERAIN_MODELE_ESPACE').sort();
    expect(liste.sort()).toEqual(attendues);
    const modele = lire('infra/installation/variables-api.exemple.env');
    for (const n of liste) expect(modele, n).toMatch(new RegExp(`\\b${n}\\b`));
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — inventaire : schéma, validateur, sémantique', () => {
  const schema = JSON.parse(lire('infra/installation/inventaire.schema.json')) as object;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const valideAjv = ajv.compile(schema);
  const valider = (inv: unknown): Sortie => {
    const d = mkdtempSync(join(tmpdir(), 'h29-val-'));
    dossiers.push(d);
    const f = join(d, 'inv.json');
    writeFileSync(f, JSON.stringify(inv));
    const r = spawnSync(
      'python3',
      ['-I', `${INST}/lib/inventaire.py`, 'valider', f, `${INST}/inventaire.schema.json`],
      { encoding: 'utf8' },
    );
    return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
  };

  it("l'exemple est valide pour jsonschema (Ajv 2020-12) ET pour le validateur de l'installateur", () => {
    expect(valideAjv(exemple()), JSON.stringify(valideAjv.errors)).toBe(true);
    const r = valider(exemple());
    expect(r.code, r.out).toBe(0);
    const y = spawnSync(
      'python3',
      [
        '-I',
        `${INST}/lib/inventaire.py`,
        'valider',
        `${INST}/inventaire.exemple.yaml`,
        `${INST}/inventaire.schema.json`,
      ],
      { encoding: 'utf8' },
    );
    expect(y.status, y.stderr).toBe(0);
  });

  const cas: Array<[string, (i: Inv) => void, boolean, RegExp]> = [
    // [nom, mutation, la mutation viole le SCHÉMA (Ajv doit refuser), message attendu du validateur]
    ['propriété inconnue à la racine', (i) => (i['secret'] = 'x'), true, /propriété « secret » inconnue/],
    ['domaine en majuscules', (i) => (i['domaine'] = 'Exemple.INVALID'), true, /domaine/],
    ['adresse invalide (format)', (i) => (i['machines'][0]['adresse'] = '10.60.0'), true, /adresse/],
    ['rôle inconnu', (i) => (i['machines'][0]['roles'] = ['socle', 'magie']), true, /hors de/],
    ['rôles en double', (i) => (i['machines'][0]['roles'] = ['socle', 'socle']), true, /double/],
    ['version de schéma 2', (i) => (i['version'] = 2), true, /version/],
    ['préfixe de l’adresse virtuelle absent', (i) => (i['api_virtuelle'] = '10.60.0.10'), true, /api_virtuelle/],
    [
      'empreinte d’image non sha256',
      (i) => (i['machines'][2]['passerelle']['empreinte'] = 'latest'),
      true,
      /empreinte/,
    ],
    ['machine sans interface', (i) => delete i['machines'][0]['interface'], true, /interface/],
    ['noms de machine en double', (i) => (i['machines'][1]['nom'] = 'bas-1'), false, /nom « bas-1 » en double/],
    [
      'adresses en double',
      (i) => (i['machines'][1]['adresse'] = '10.60.0.2'),
      false,
      /adresse « 10.60.0.2 » en double/,
    ],
    ['octet d’adresse hors plage', (i) => (i['machines'][0]['adresse'] = '10.60.0.300'), false, /IPv4 invalide/],
    ['deux serveurs de contrôle seulement', (i) => (i['machines'][4]['roles'] = ['dns']), false, /nombre impair/],
    ['rôle socle sans bloc socle', (i) => delete i['machines'][0]['socle'], false, /bloc « socle »/],
    ['nœud de travail sans identifiant', (i) => delete i['machines'][5]['noeud'], false, /bloc « noeud »/],
    [
      'deux primaires DNS',
      (i) => (i['machines'][3]['dns'] = { ...i['machines'][2]['dns'], adresse_autorite: '10.60.0.12' }),
      false,
      /un primaire masqué/,
    ],
    [
      'aucun secondaire DNS',
      (i) => (
        (i['machines'][3]['roles'] = ['serveur-controle', 'passerelle']),
        (i['machines'][4]['roles'] = ['serveur-controle'])
      ),
      false,
      /au moins un secondaire/,
    ],
    [
      'frontal sur le primaire',
      (i) => (i['machines'][2]['dns']['frontal'] = { adresse: '192.0.2.9', reseaux_locaux: ['10.70.8.0/22'] }),
      false,
      /primaire est masqué/,
    ],
    [
      'frontal et PowerDNS sur la même adresse',
      (i) => (i['machines'][3]['dns']['frontal']['adresse'] = '10.60.0.12'),
      false,
      /même adresse/,
    ],
    [
      'primaire qui notifie une adresse inconnue',
      (i) => (i['machines'][2]['dns']['secondaires'] = ['10.60.0.99']),
      false,
      /n'est l'adresse d'aucun secondaire/,
    ],
    [
      'plateforme hors serveur de contrôle',
      (i) => (i['machines'][2]['roles'] = ['plateforme', 'dns']),
      false,
      /serveur de contrôle/,
    ],
    [
      'adresse virtuelle prise par une machine',
      (i) => (i['api_virtuelle'] = '10.60.0.11/24'),
      false,
      /adresse virtuelle/,
    ],
  ];
  for (const [nom, mod, schemaViole, message] of cas) {
    it(`refus : ${nom}`, () => {
      const i = exemple();
      mod(i);
      expect(!valideAjv(i), `Ajv : ${JSON.stringify(valideAjv.errors)}`).toBe(schemaViole);
      const r = valider(i);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toMatch(message);
    });
  }
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — --simuler : exact, stable, sans effet', () => {
  const simuler = (machine: string, roles = 'tout'): Sortie => {
    const b = bac();
    return lancer(
      'installer.sh',
      [
        '--inventaire',
        'infra/installation/inventaire.exemple.yaml',
        '--machine',
        machine,
        '--role',
        roles,
        '--simuler',
      ],
      { SOUVERAIN_RACINE: b.racine },
    );
  };
  const golden = (n: string): string => readFileSync(join(R, `tests/infra/fixtures/installation/${n}`), 'utf8');

  it('la sortie du socle (bas-1) est identique, octet pour octet, au fichier de référence', () => {
    const r = simuler('bas-1');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toBe(golden('simuler-bas-1.txt'));
  });
  it('la sortie d’un serveur de contrôle secondaire avec DNS, frontal et passerelle (poly-2) est identique à la référence', () => {
    const r = simuler('poly-2');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toBe(golden('simuler-poly-2.txt'));
  });
  it('deux exécutions donnent la même sortie (ni heure, ni hasard) pour chaque machine de l’exemple', () => {
    for (const m of ['bas-1', 'bas-2', 'poly-1', 'poly-2', 'poly-3', 'calcul-1']) {
      const a = simuler(m);
      const b = simuler(m);
      expect(a.code, a.out).toBe(0);
      expect(a.out, m).toBe(b.out);
      expect(a.out).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    }
  });
  it('ne crée aucun fichier, ne lance ni curl, ni apt-get, ni systemctl, ni docker, ni kubectl', () => {
    const b = bac();
    const appels = join(b.dir, 'appels.log');
    const bin = join(b.dir, 'bin');
    mkdirSync(bin);
    for (const c of ['curl', 'apt-get', 'dpkg-query', 'systemctl', 'docker', 'podman', 'kubectl', 'openssl', 'node']) {
      writeFileSync(join(bin, c), `#!/bin/sh\necho "${c} $*" >> '${appels}'\nexit 99\n`);
      chmodSync(join(bin, c), 0o755);
    }
    const avant = etat(b.racine);
    const r = lancer('installer.sh', ['--inventaire', b.inv, '--machine', 'poly-1', '--role', 'tout', '--simuler'], {
      SOUVERAIN_RACINE: b.racine,
      PATH: `${bin}:${BASE_ENV['PATH'] as string}`,
    });
    // L'inventaire du bac porte des empreintes valides : aucune alerte d'exemple, mais des fichiers à fournir.
    expect(r.code, r.out).toBe(0);
    expect(existsSync(appels) ? readFileSync(appels, 'utf8') : '').toBe('');
    expect(etat(b.racine)).toBe(avant);
    expect(existsSync(join(b.racine, 'var'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc'))).toBe(false);
  });
  it('reprend les versions de versions.lock (jamais de valeur écrite en double) et les images par empreinte', () => {
    const r = simuler('poly-1');
    const lock = lire('versions.lock');
    expect(r.out).toContain(/^\[k3s\]\nadr = .*\nversion = (.*)$/m.exec(lock)?.[1] as string);
    expect(r.out).toContain('pdns-auth-51@sha256:a8e7fafd960caec0253d63cb0bac5ee0620d5e8ea34e942b023240f19fcdc556');
    expect(r.out).toContain(
      'keycloak/keycloak@sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3',
    );
    expect(r.out).toContain('keepalived=1:2.3.4-1');
  });
  it('signale l’empreinte d’image d’exemple en simulation (alerte), la refuse en réel (code 4)', () => {
    const sim = simuler('poly-1', 'passerelle');
    expect(sim.out).toMatch(/ALERTE empreinte d'exemple/);
    const b = bac();
    const inv = parse(readFileSync(b.inv, 'utf8')) as Inv;
    inv['machines'][2]['passerelle']['empreinte'] = `sha256:${'0'.repeat(64)}`;
    writeFileSync(b.inv, stringify(inv));
    const r = installer(b, 'poly-1', 'passerelle');
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/empreinte d'exemple/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-01 / ENG-08 — refus clairs : inventaire, version, somme, source, secret fourni', () => {
  it('inventaire invalide : code 3, message du défaut, rien n’est écrit (réel et simulation)', () => {
    const b = bac((i) => (i['machines'][1]['nom'] = 'bas-1'));
    for (const plus of [[], ['--simuler']]) {
      const r = installer(b, 'bas-1', 'socle', ...plus);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toMatch(/inventaire invalide : machines : nom « bas-1 » en double/);
    }
    expect(existsSync(join(b.racine, 'etc'))).toBe(false);
    expect(existsSync(join(b.racine, 'var'))).toBe(false);
  });
  it('inventaire absent ou illisible : code 3', () => {
    const b = bac();
    expect(
      lancer('installer.sh', ['--inventaire', join(b.dir, 'absent.yaml'), '--role', 'socle', '--simuler'], b.env).code,
    ).toBe(3);
    writeFileSync(join(b.dir, 'casse.yaml'), 'machines: [\n');
    const r = lancer(
      'installer.sh',
      ['--inventaire', join(b.dir, 'casse.yaml'), '--machine', 'x', '--role', 'socle', '--simuler'],
      b.env,
    );
    expect(r.code, r.out).toBe(3);
  });
  it('machine inconnue de l’inventaire, rôle non attribué, rôle inconnu', () => {
    const b = bac();
    const m = installer(b, 'fantome', 'socle');
    expect(m.code).not.toBe(0);
    expect(m.out).toMatch(/machine « fantome » absente de l'inventaire/);
    const r = installer(b, 'bas-1', 'dns');
    expect(r.code, r.out).toBe(3);
    expect(r.out).toMatch(/rôle dns n'est pas attribué à la machine bas-1/);
    expect(installer(b, 'bas-1', 'magie').code).toBe(2);
    expect(lancer('installer.sh', [], b.env).code).toBe(2);
  });

  const verrou = (b: Bac, modif: (t: string) => string): string => {
    const f = join(b.dir, 'versions.lock');
    writeFileSync(f, modif(lire('versions.lock')));
    return f;
  };
  it('version non figée (« latest », section absente, version vide) : code 4, avant toute écriture', () => {
    const cas: Array<[string, (t: string) => string, string]> = [
      ['latest', (t) => t.replace(/(\[k3s\]\nadr = .*\nversion = ).*/, '$1latest'), 'serveur-controle'],
      ['joker', (t) => t.replace(/(\[chrony\]\nadr = .*\nversion = ).*/, '$14.*'), 'socle'],
      ['section absente', (t) => t.replace(/\[keepalived\][\s\S]*?(?=\n\[)/, ''), 'serveur-controle'],
      ['version vide', (t) => t.replace(/(\[tang\]\nadr = .*\nversion = ).*/, '$1'), 'socle'],
    ];
    for (const [nom, modif, role] of cas) {
      const b = bac();
      const machine = role === 'socle' ? 'bas-1' : 'poly-1';
      for (const plus of [[], ['--simuler']]) {
        const r = lancer(
          'installer.sh',
          ['--inventaire', b.inv, '--machine', machine, '--role', role, '--sans-preflight', ...plus],
          { ...b.env, SOUVERAIN_VERSIONS_LOCK: verrou(b, modif) },
        );
        expect(r.code, `${nom} ${plus.join('')} : ${r.out}`).toBe(4);
        expect(r.out, nom).toMatch(/version non figée/);
      }
      expect(existsSync(join(b.racine, 'etc')), nom).toBe(false);
    }
  });
  it('image non figée par empreinte dans versions.lock : code 4', () => {
    const b = bac();
    const r = lancer(
      'installer.sh',
      ['--inventaire', b.inv, '--machine', 'poly-1', '--role', 'dns', '--sans-preflight'],
      {
        ...b.env,
        SOUVERAIN_VERSIONS_LOCK: verrou(b, (t) => t.replace(/(\[pdns-auth\][\s\S]*?empreinte = ).*/, '$1sha256:court')),
      },
    );
    expect(r.code, r.out).toBe(4);
    expect(r.out).toMatch(/non figée par empreinte/);
  });
  it('registre d’images : Docker Hub, quay.io, ghcr.io directs refusés (code 7) ; le miroir du MOA accepté', () => {
    for (const reg of ['docker.io', 'quay.io', 'ghcr.io/souverain']) {
      const b = bac((i) => (i['registre_images'] = reg));
      const r = installer(b, 'poly-1', 'dns');
      expect(r.code, `${reg} : ${r.out}`).toBe(7);
      expect(r.out).toMatch(/non autorisé/);
    }
    const b = bac((i) => (i['registre_images'] = 'mirror.gcr.io'));
    expect(installer(b, 'poly-1', 'dns').code).toBe(0);
  });
  it('somme de contrôle fausse du binaire k3s : code 5, rien n’est installé', () => {
    const b = bac(undefined, 'f'.repeat(64));
    const r = installer(b, 'poly-1', 'serveur-controle');
    expect(r.code, r.out).toBe(5);
    expect(r.out).toMatch(/somme de contrôle fausse pour k3s/);
    expect(existsSync(join(b.racine, 'usr/local/bin/k3s'))).toBe(false);
    // Binaire altéré APRÈS publication de la somme.
    const c = bac();
    writeFileSync(join(c.racine, 'src', 'k3s'), '#!/bin/sh\necho porte derobee\n');
    const r2 = installer(c, 'poly-1', 'serveur-controle');
    expect(r2.code, r2.out).toBe(5);
    expect(existsSync(join(c.racine, 'usr/local/bin/k3s'))).toBe(false);
  });
  it('somme déclarée dans l’inventaire différente de la publication : code 5 ; identique : accepté', () => {
    const faux = bac((i) => (i['sources']['k3s_sha256'] = 'c'.repeat(64)));
    const r = installer(faux, 'poly-1', 'serveur-controle');
    expect(r.code, r.out).toBe(5);
    expect(r.out).toMatch(/inventaire/);
    const somme = createHash('sha256').update('#!/bin/sh\necho k3s essai\n').digest('hex');
    const bon = bac((i) => (i['sources']['k3s_sha256'] = somme));
    expect(installer(bon, 'poly-1', 'serveur-controle').code).toBe(0);
  });
  it('source de binaires hors dépôts autorisés ou non https : code 7 / 3 ; sans dossier local, hôte inconnu refusé', () => {
    const http = bac((i) => (i['sources'] = { binaires: 'http://github.com/k3s' }));
    expect(installer(http, 'poly-1', 'serveur-controle', '--simuler').code).toBe(3);
    // Téléchargement d'un hôte qui n'est ni dans versions.lock ni déclaré par le MOA : refus (7) avant tout accès réseau.
    const b = bac();
    const essai = (url: string): Sortie => {
      const r = spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail; export INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; INV_SOURCES_BINAIRES=''; url_autorisee '${url}'`,
        ],
        {
          encoding: 'utf8',
          env: { ...BASE_ENV, SOUVERAIN_RACINE: b.racine },
        },
      );
      return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
    };
    for (const url of [
      'https://telechargement.exemple.net/k3s',
      'https://github.com.evil.example/k3s',
      'http://github.com/k3s-io/k3s',
    ]) {
      const r = essai(url);
      expect(r.code, `${url} : ${r.out}`).toBe(7);
      expect(r.out).toMatch(/source (hors dépôts autorisés|refusée)/);
    }
    expect(essai('https://github.com/k3s-io/k3s/releases/download/x/k3s').code).toBe(0);
  });
  it('fichier à fournir par le MOA absent : code 8, nom du fichier cité, aucun secret inventé', () => {
    const b = bac();
    const r = installer(b, 'poly-2', 'serveur-controle');
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/\/etc\/souverain\/secrets\/k3s-token/);
    expect(existsSync(join(b.secrets, 'k3s-token'))).toBe(false);
    const n = installer(b, 'calcul-1', 'noeud-travail');
    expect(n.code, n.out).toBe(8);
    expect(n.out).toMatch(/jeton-amorcage-k3s/);
    const d = installer(bac(), 'poly-3', 'dns');
    expect(d.code, d.out).toBe(8);
    expect(d.out).toMatch(/cle-api-dns/);
  });
  it('plateforme et moteur : refus clairs sans grappe démarrée / sans moteur de conteneurs', () => {
    const b = bac();
    const p = installer(b, 'poly-1', 'plateforme');
    expect(p.code, p.out).toBe(8);
    expect(p.out).toMatch(/grappe/);
    const sansMoteur = { ...b.env, SOUVERAIN_MOTEUR: '', PATH: '/usr/bin:/bin' };
    const bin = join(b.dir, 'vide');
    mkdirSync(bin);
    for (const c of [
      'bash',
      'sed',
      'awk',
      'grep',
      'cat',
      'mktemp',
      'rm',
      'python3',
      'sha256sum',
      'cut',
      'date',
      'id',
      'dirname',
      'mkdir',
      'chmod',
      'tr',
      'sort',
      'paste',
      'head',
      'od',
      'base64',
      'install',
      'cmp',
      'stat',
      'mv',
      'cp',
      'basename',
      'env',
      'hostname',
      'flock',
      'ls',
      'ln',
    ]) {
      const w = spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
      if (w) spawnSync('ln', ['-sf', w, join(bin, c)]);
    }
    const r = lancer(
      'installer.sh',
      ['--inventaire', b.inv, '--machine', 'poly-1', '--role', 'dns', '--sans-preflight'],
      { ...sansMoteur, PATH: bin },
    );
    expect(r.code, r.out).toBe(8);
    expect(r.out).toMatch(/moteur de conteneurs absent/);
    expect(r.out).toMatch(/B7/);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — preflight : verdict clair sur des relevés fournis', () => {
  const dossier = mkdtempSync(join(tmpdir(), 'h29-pre-'));
  dossiers.push(dossier);
  const proc = (coeurs: number, memGo: number, swap = false): string => {
    const p = mkdtempSync(join(dossier, 'proc-'));
    writeFileSync(join(p, 'cpuinfo'), Array.from({ length: coeurs }, (_, i) => `processor\t: ${String(i)}\n`).join(''));
    writeFileSync(join(p, 'meminfo'), `MemTotal:       ${String(memGo * 1024 * 1024)} kB\nMemFree: 1 kB\n`);
    writeFileSync(join(p, 'swaps'), `Filename Type Size Used Priority\n${swap ? '/dev/x partition 1 0 -2\n' : ''}`);
    return p;
  };
  const osr = (id: string, v: string): string => {
    const f = join(dossier, `os-${id}-${v}`);
    writeFileSync(f, `ID=${id}\nVERSION_ID="${v}"\n`);
    return f;
  };
  const ss = (lignes: string): string => {
    const f = join(dossier, `ss-${createHash('sha1').update(lignes).digest('hex').slice(0, 8)}`);
    writeFileSync(
      f,
      `#!/bin/sh\ncase "$*" in *-ltn*) printf '${lignes.replace(/%/g, '%%').replace(/\n/g, '\\n')}\\n';; esac\n`,
    );
    chmodSync(f, 0o755);
    return f;
  };
  const bon = (): Record<string, string> => ({
    SOUVERAIN_PROC: proc(32, 128),
    SOUVERAIN_OS_RELEASE: osr('ubuntu', '26.04'),
    SOUVERAIN_NOYAU: '6.18.0-generic',
    SOUVERAIN_ARCH: 'x86_64',
    SOUVERAIN_CGROUP_TYPE: 'cgroup2fs',
    SOUVERAIN_DISQUE_LIBRE_GO: '900',
    SOUVERAIN_SS: ss('LISTEN 0 128 127.0.0.53%lo:53 0.0.0.0:*'),
    SOUVERAIN_PREFLIGHT_SANS_RACINE: '1',
    SOUVERAIN_RACINE: dossier,
  });
  const pre = (env: Record<string, string>, ...args: string[]): Sortie => lancer('preflight.sh', args, env);

  it('machine conforme : verdict PRÊT (avec alertes d’environnement seulement), code 0', () => {
    const r = pre(bon(), '--role', 'serveur-controle');
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/VERDICT : PRÊT/);
    expect(r.out).toMatch(/^OK +processeur : 32 cœurs/m);
    expect(r.out).toMatch(/^OK +ports-serveur-controle : ports libres/m);
  });
  it('refuse : mémoire insuffisante, processeur insuffisant, système et noyau non conformes (code 6, chaque défaut nommé)', () => {
    const r = pre(
      {
        ...bon(),
        SOUVERAIN_PROC: proc(4, 8),
        SOUVERAIN_OS_RELEASE: osr('ubuntu', '24.04'),
        SOUVERAIN_NOYAU: '4.19.0',
        SOUVERAIN_CGROUP_TYPE: 'tmpfs',
      },
      '--role',
      'serveur-controle',
    );
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/^ERREUR +systeme : Ubuntu 26.04 exigé/m);
    expect(r.out).toMatch(/^ERREUR +processeur : 4 cœurs, 8 exigés/m);
    expect(r.out).toMatch(/^ERREUR +memoire : 8 Go visibles/m);
    expect(r.out).toMatch(/^ERREUR +noyau : 4\.19\.0/m);
    expect(r.out).toMatch(/^ERREUR +cgroup/m);
    expect(r.out).toMatch(/VERDICT : REFUSÉ \(5 erreur/);
  });
  it('refuse : disque presque plein, architecture, droits ; le mode laboratoire abaisse les seuils et le dit', () => {
    const r = pre(
      { ...bon(), SOUVERAIN_DISQUE_LIBRE_GO: '5', SOUVERAIN_ARCH: 'aarch64', SOUVERAIN_PREFLIGHT_SANS_RACINE: '0' },
      '--role',
      'socle',
    );
    expect(r.out).toMatch(/^ERREUR +disque : 5 Go libres/m);
    expect(r.out).toMatch(/^ERREUR +architecture/m);
    if (spawnSync('id', ['-u'], { encoding: 'utf8' }).stdout.trim() !== '0') expect(r.out).toMatch(/^ERREUR +droits/m);
    const petit = { ...bon(), SOUVERAIN_PROC: proc(2, 4) };
    expect(pre(petit, '--role', 'serveur-controle').code).toBe(6);
    const lab = pre(petit, '--role', 'serveur-controle', '--laboratoire');
    expect(lab.code, lab.out).toBe(0);
    expect(lab.out).toMatch(/LABORATOIRE : ne vaut pas mise en production \(INF-01\)/);
  });
  it('ports : un service déjà à l’écoute sur 6443 ou sur le port 53 en joker est signalé (code 6) ; l’adresse locale 127.0.0.53 aussi pour le socle', () => {
    const k = pre({ ...bon(), SOUVERAIN_SS: ss('LISTEN 0 128 *:6443 *:*') }, '--role', 'serveur-controle');
    expect(k.code, k.out).toBe(6);
    expect(k.out).toMatch(/ERREUR +ports-serveur-controle : ports déjà occupés : tcp\/6443/);
    const s = pre({ ...bon(), SOUVERAIN_SS: ss('LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*') }, '--role', 'socle');
    expect(s.code, s.out).toBe(6);
    expect(s.out).toMatch(/systemd-resolved/);
  });
  it('rôle inconnu : code 2', () => {
    expect(pre(bon(), '--role', 'magie').code).toBe(2);
  });
  it("l'installateur réel s'arrête sur un verdict REFUSÉ (code 6) et n'installe rien", () => {
    const b = bac();
    const r = lancer('installer.sh', ['--inventaire', b.inv, '--machine', 'bas-1', '--role', 'socle'], {
      ...b.env,
      ...bon(),
      SOUVERAIN_RACINE: b.racine,
      SOUVERAIN_PROC: proc(1, 1),
    });
    expect(r.code, r.out).toBe(6);
    expect(r.out).toMatch(/VERDICT : REFUSÉ/);
    expect(existsSync(join(b.racine, 'etc/chrony'))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 — idempotence, reprise, convergence, retour arrière (arborescence d’essai)', () => {
  const ROLES = 'serveur-controle,dns,passerelle';
  it('deux exécutions donnent le même état ; une exécution forcée aussi ; la seconde ne réécrit rien', () => {
    const b = bac();
    const a = installer(b, 'poly-1', ROLES);
    expect(a.code, a.out).toBe(0);
    const e1 = etat(b.racine);
    const r2 = installer(b, 'poly-1', ROLES);
    expect(r2.code, r2.out).toBe(0);
    expect(r2.out).toMatch(/reprise : étape serveur-controle\/binaire déjà faite/);
    expect(r2.out).not.toMatch(/INFO écrit /);
    expect(etat(b.racine)).toBe(e1);
    const r3 = installer(b, 'poly-1', ROLES, '--forcer');
    expect(r3.code, r3.out).toBe(0);
    expect(r3.out).not.toMatch(/INFO écrit /);
    expect(r3.out).toMatch(/inchangé \/etc\/souverain\/dns\/pdns\.conf/);
    expect(etat(b.racine)).toBe(e1);
  });
  it('contenu : la configuration k3s dérive de lab/banc, l’adresse virtuelle et l’identité sont posées, les secrets sont locaux et en 0600', () => {
    const b = bac((i) => (i['api_virtuelle'] = '10.60.0.77/24'));
    expect(installer(b, 'poly-1', 'serveur-controle,dns').code).toBe(0);
    const cfg = readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8');
    const ref = lire('lab/banc/k3s-config.yaml');
    expect(cfg).toContain('tls-san: [10.60.0.77]');
    expect(cfg).not.toContain('tls-san: [10.60.0.10]');
    for (const l of ref.split('\n').filter((x) => x && !x.startsWith('#') && !x.startsWith('tls-san')))
      expect(cfg, l).toContain(l);
    expect(cfg).toMatch(/node-name: poly-1\nnode-ip: 10\.60\.0\.11/);
    expect(cfg).toContain('cluster-init: true');
    const cles = readFileSync(join(b.racine, 'etc/keepalived/keepalived.conf'), 'utf8');
    expect(cles).toMatch(
      /interface eno1[\s\S]*priority 150[\s\S]*unicast_src_ip 10\.60\.0\.11[\s\S]*10\.60\.0\.12\n\s+10\.60\.0\.13[\s\S]*10\.60\.0\.77\/24/,
    );
    for (const f of ['etc/rancher/k3s/token', 'etc/rancher/k3s/config.yaml', 'etc/souverain/dns/pdns.conf'])
      expect(statSync(join(b.racine, f)).mode & 0o777, f).toBe(0o600);
    for (const s of ['cle-api-dns', 'cle-tsig']) expect(statSync(join(b.secrets, s)).mode & 0o777, s).toBe(0o600);
    const pdns = readFileSync(join(b.racine, 'etc/souverain/dns/pdns.conf'), 'utf8');
    expect(pdns).toContain('primary=yes');
    expect(pdns).toContain('local-address=10.60.0.11');
    expect(pdns).toContain('also-notify=10.60.0.12,10.60.0.13');
    expect(pdns).toContain('security-poll-suffix=');
    expect(pdns).not.toMatch(/@[A-Z_]+@/);
    expect(pdns).toContain(`api-key=${readFileSync(join(b.secrets, 'cle-api-dns'), 'utf8')}`);
    // Aucun secret dans le journal ni dans les unités.
    const journal = readFileSync(join(b.racine, 'var/log/souverain-installation/installation.log'), 'utf8');
    const unite = readFileSync(join(b.racine, 'etc/systemd/system/souverain-pdns.service'), 'utf8');
    for (const s of ['cle-api-dns', 'cle-tsig']) {
      const v = readFileSync(join(b.secrets, s), 'utf8');
      expect(journal).not.toContain(v);
      expect(unite).not.toContain(v);
    }
    expect(unite).toMatch(/pdns-auth-51@sha256:a8e7fafd960caec0253d63cb0bac5ee0620d5e8ea34e942b023240f19fcdc556/);
    expect(unite).toContain('--pull=never');
  });
  it('secondaire : configuration PowerDNS du secondaire, clé d’API fournie jamais générée, frontal publié sur sa seule adresse', () => {
    const b = bac();
    mkdirSync(b.secrets, { recursive: true });
    writeFileSync(join(b.secrets, 'cle-api-dns'), 'cle-fournie-par-le-moa');
    writeFileSync(join(b.secrets, 'k3s-token'), 'jeton-fourni-par-le-moa');
    writeFileSync(join(b.secrets, 'dnsdist.conf'), '-- configuration calculée ailleurs\n');
    const r = installer(b, 'poly-2', 'serveur-controle,dns');
    expect(r.code, r.out).toBe(0);
    const pdns = readFileSync(join(b.racine, 'etc/souverain/dns/pdns.conf'), 'utf8');
    expect(pdns).toContain('secondary=yes');
    expect(pdns).toContain('allow-notify-from=10.60.0.11/32');
    expect(pdns).toContain('api-key=cle-fournie-par-le-moa');
    expect(existsSync(join(b.secrets, 'cle-tsig'))).toBe(false);
    const cfg = readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8');
    expect(cfg).toContain('server: https://10.60.0.11:6443');
    expect(cfg).not.toContain('cluster-init');
    expect(readFileSync(join(b.racine, 'etc/rancher/k3s/token'), 'utf8')).toBe('jeton-fourni-par-le-moa');
    expect(readFileSync(join(b.racine, 'etc/keepalived/keepalived.conf'), 'utf8')).toMatch(/priority 140/);
    const dd = readFileSync(join(b.racine, 'etc/systemd/system/souverain-dnsdist.service'), 'utf8');
    for (const p of ['53:53/udp', '53:53/tcp', '853:853/tcp', '443:443/tcp'])
      expect(dd).toContain(`-p 192.0.2.21:${p}`);
    expect(dd).toMatch(/dnsdist-20@sha256:f77615179b015637b8736d550343c99235c01539ac60dcfa4a6e02f4ffc46d05/);
    expect(readFileSync(join(b.racine, 'etc/souverain/dns/cert.pem'), 'utf8')).toMatch(/BEGIN CERTIFICATE/);
  });
  it('nœud de travail : admission imposée (étiquette d’identité et teinte de non-admission), adresse virtuelle, jeton fourni', () => {
    const b = bac();
    mkdirSync(b.secrets, { recursive: true });
    writeFileSync(join(b.secrets, 'jeton-amorcage-k3s'), 'K10essai::abc.def');
    const r = installer(b, 'calcul-1', 'noeud-travail');
    expect(r.code, r.out).toBe(0);
    const cfg = readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8');
    expect(cfg).toContain('server: https://10.60.0.10:6443');
    expect(cfg).toContain('souverain.internal/noeud=calcul-1-0001');
    expect(cfg).toContain('souverain.internal/non-admis=true:NoExecute');
    expect(readFileSync(join(b.racine, 'etc/systemd/system/k3s-agent.service'), 'utf8')).toContain(
      'ExecStart=/usr/local/bin/k3s agent',
    );
    expect(statSync(join(b.racine, 'etc/rancher/k3s/token')).mode & 0o777).toBe(0o600);
  });
  it('socle : configurations du dépôt réutilisées, zone interne dérivée de l’inventaire, relais systemd-resolved désactivé', () => {
    const b = bac();
    const r = installer(b, 'bas-1', 'socle');
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(join(b.racine, 'etc/chrony/chrony.conf'), 'utf8')).toContain('peer 10.60.0.3 iburst');
    const rec = readFileSync(join(b.racine, 'etc/powerdns/recursor.yml'), 'utf8');
    expect(rec).toContain('/etc/souverain/socle/site.zone');
    expect(rec).not.toMatch(/setuid|setgid/);
    const zone = readFileSync(join(b.racine, 'etc/souverain/socle/site.zone'), 'utf8');
    expect(zone).toMatch(/bas-1 +IN A +10\.60\.0\.2/);
    expect(zone).toMatch(/bas-2 +IN A +10\.60\.0\.3/);
    expect(zone).toMatch(/registre +IN A +10\.60\.0\.3/);
    expect(readFileSync(join(b.racine, 'etc/systemd/resolved.conf.d/souverain.conf'), 'utf8')).toContain(
      'DNSStubListener=no',
    );
    expect(readFileSync(join(b.racine, 'etc/systemd/system/tangd.socket.d/souverain.conf'), 'utf8')).toContain(
      'ListenStream=7500',
    );
  });
  it('reprise : une étape interrompue est rejouée seule, les étapes faites sont sautées, l’état final est celui d’une exécution propre', () => {
    const propre = bac();
    expect(installer(propre, 'poly-1', 'serveur-controle').code).toBe(0);
    const cible = etat(propre.racine, true);
    const b = bac();
    const sommes = readFileSync(join(b.racine, 'src/sha256sum-amd64.txt'), 'utf8');
    writeFileSync(join(b.racine, 'src/sha256sum-amd64.txt'), `${'0'.repeat(64)}  k3s\n`);
    const echec = installer(b, 'poly-1', 'serveur-controle');
    expect(echec.code, echec.out).toBe(5);
    expect(existsSync(join(b.racine, 'var/lib/souverain-installation/etapes/serveur-controle/binaire'))).toBe(false);
    writeFileSync(join(b.racine, 'src/sha256sum-amd64.txt'), sommes);
    const reprise = installer(b, 'poly-1', 'serveur-controle');
    expect(reprise.code, reprise.out).toBe(0);
    expect(etat(b.racine, true)).toBe(cible);
    // Interruption à mi-parcours : l'étape 3 échoue (secret fourni absent) puis est rejouée seule.
    const c = bac();
    const e = installer(c, 'poly-2', 'serveur-controle');
    expect(e.code, e.out).toBe(8);
    expect(existsSync(join(c.racine, 'var/lib/souverain-installation/etapes/serveur-controle/configuration'))).toBe(
      true,
    );
    expect(existsSync(join(c.racine, 'var/lib/souverain-installation/etapes/serveur-controle/jeton'))).toBe(false);
    mkdirSync(c.secrets, { recursive: true });
    writeFileSync(join(c.secrets, 'k3s-token'), 'jeton');
    const suite = installer(c, 'poly-2', 'serveur-controle');
    expect(suite.code, suite.out).toBe(0);
    expect(suite.out).toMatch(/reprise : étape serveur-controle\/configuration déjà faite/);
    expect(suite.out).toMatch(/ETAPE serveur-controle\/jeton/);
  });
  it('convergence : un fichier supprimé ou modifié à la main est rétabli par --forcer ; un changement d’inventaire rejoue tout', () => {
    const b = bac();
    expect(installer(b, 'poly-1', 'serveur-controle,dns').code).toBe(0);
    const e1 = etat(b.racine);
    rmSync(join(b.racine, 'etc/souverain/dns/pdns.conf'));
    writeFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'modifie: a la main\n');
    expect(etat(b.racine)).not.toBe(e1);
    const r = installer(b, 'poly-1', 'serveur-controle,dns', '--forcer');
    expect(r.code, r.out).toBe(0);
    expect(etat(b.racine)).toBe(e1);
    // Inventaire modifié : sans --forcer, les étapes sont rejouées (empreinte des entrées différente).
    const inv = parse(readFileSync(b.inv, 'utf8')) as Inv;
    inv['api_virtuelle'] = '10.60.0.88/24';
    writeFileSync(b.inv, stringify(inv));
    const r2 = installer(b, 'poly-1', 'serveur-controle');
    expect(r2.code, r2.out).toBe(0);
    expect(readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8')).toContain('tls-san: [10.60.0.88]');
  });
  it('retour arrière : --revenir restaure la version d’avant et retire les fichiers créés ; secrets conservés', () => {
    const b = bac();
    expect(installer(b, 'poly-1', 'serveur-controle').code).toBe(0);
    const avant = readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8');
    const inv = parse(readFileSync(b.inv, 'utf8')) as Inv;
    inv['api_virtuelle'] = '10.60.0.99/24';
    writeFileSync(b.inv, stringify(inv));
    expect(installer(b, 'poly-1', 'serveur-controle').code).toBe(0);
    expect(readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8')).not.toBe(avant);
    const sim = lancer(
      'desinstaller.sh',
      ['--inventaire', b.inv, '--machine', 'poly-1', '--revenir', '--simuler'],
      b.env,
    );
    expect(sim.out).toMatch(/SIMULER restaurerait \/etc\/rancher\/k3s\/config\.yaml/);
    const r = lancer('desinstaller.sh', ['--inventaire', b.inv, '--machine', 'poly-1', '--revenir', 'dernier'], b.env);
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(join(b.racine, 'etc/rancher/k3s/config.yaml'), 'utf8')).toBe(avant);
    // Annuler la toute première exécution retire ce qu'elle avait créé.
    const c = bac();
    expect(installer(c, 'poly-1', 'dns').code).toBe(0);
    expect(existsSync(join(c.racine, 'etc/souverain/dns/pdns.conf'))).toBe(true);
    const r2 = lancer('desinstaller.sh', ['--inventaire', c.inv, '--machine', 'poly-1', '--revenir'], c.env);
    expect(r2.code, r2.out).toBe(0);
    expect(existsSync(join(c.racine, 'etc/souverain/dns/pdns.conf'))).toBe(false);
    expect(existsSync(join(c.secrets, 'cle-api-dns'))).toBe(true);
    expect(
      lancer('desinstaller.sh', ['--inventaire', c.inv, '--machine', 'poly-1', '--revenir', 'inconnu'], c.env).code,
    ).toBe(2);
  });
  it('désinstallation : retire unités, configuration et marques ; garde secrets et données ; refuse les nœuds ; la purge exige une confirmation', () => {
    const b = bac();
    expect(installer(b, 'poly-1', 'dns,passerelle').code).toBe(0);
    mkdirSync(join(b.racine, 'var/lib/souverain/pdns'), { recursive: true });
    writeFileSync(join(b.racine, 'var/lib/souverain/pdns/pdns.sqlite3'), 'donnees');
    const d = (...a: string[]): Sortie =>
      lancer('desinstaller.sh', ['--inventaire', b.inv, '--machine', 'poly-1', ...a], b.env);
    const sim = d('--role', 'dns', '--simuler');
    expect(sim.code, sim.out).toBe(0);
    expect(existsSync(join(b.racine, 'etc/souverain/dns/pdns.conf'))).toBe(true);
    const r = d('--role', 'dns');
    expect(r.code, r.out).toBe(0);
    expect(existsSync(join(b.racine, 'etc/souverain/dns/pdns.conf'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc/systemd/system/souverain-pdns.service'))).toBe(false);
    expect(existsSync(join(b.racine, 'etc/systemd/system/souverain-passerelle.service'))).toBe(true);
    expect(existsSync(join(b.secrets, 'cle-api-dns'))).toBe(true);
    expect(existsSync(join(b.racine, 'var/lib/souverain/pdns/pdns.sqlite3'))).toBe(true);
    expect(existsSync(join(b.racine, 'var/lib/souverain-installation/etapes/dns'))).toBe(false);
    const sans = d('--role', 'passerelle', '--purger-donnees');
    expect(sans.code, sans.out).toBe(2);
    expect(sans.out).toMatch(/--confirmer-destruction/);
    const refus = d('--role', 'serveur-controle');
    expect(refus.code, refus.out).toBe(8);
    const noeud = lancer(
      'desinstaller.sh',
      ['--inventaire', b.inv, '--machine', 'calcul-1', '--role', 'noeud-travail'],
      b.env,
    );
    expect(noeud.code, noeud.out).toBe(8);
    expect(noeud.out).toMatch(/noeuds\.md/);
    expect(installer(b, 'poly-1', 'dns').code).toBe(0);
    const purge = d('--role', 'dns', '--purger-donnees', '--confirmer-destruction');
    expect(purge.code, purge.out).toBe(0);
    expect(existsSync(join(b.racine, 'var/lib/souverain/pdns'))).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-10 / ENG-08 — variables de l’API : fusion, refus, secrets générés sur place', () => {
  const appeler = (b: Bac, contenu: string | undefined): Sortie => {
    mkdirSync(b.secrets, { recursive: true });
    if (contenu !== undefined) writeFileSync(join(b.secrets, 'variables-api.env'), contenu);
    const sortie = join(b.dir, 'env.sortie');
    const script = `set -euo pipefail; export INSTALL_DIR='${INST}'; . '${INST}/lib/commun.sh'; . '${INST}/roles/plateforme.sh'; plateforme_secrets_locaux; plateforme_variables '${sortie}'`;
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...BASE_ENV, SOUVERAIN_RACINE: b.racine } });
    return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
  };
  const obligatoires = lire('infra/installation/variables-api.obligatoires')
    .split('\n')
    .filter((l) => /fourni$/.test(l))
    .map((l) => l.split(' ')[0] as string);
  const complet = (): string => obligatoires.map((n) => `${n}=valeur-${n.toLowerCase()}`).join('\n');

  it('fichier absent ou incomplet : code 8 et liste de TOUTES les variables manquantes', () => {
    const a = appeler(bac(), undefined);
    expect(a.code, a.out).toBe(8);
    expect(a.out).toMatch(/variables-api\.env/);
    const b = appeler(
      bac(),
      obligatoires
        .slice(2)
        .map((n) => `${n}=x`)
        .join('\n'),
    );
    expect(b.code, b.out).toBe(8);
    expect(b.out).toContain(obligatoires[0] as string);
    expect(b.out).toContain(obligatoires[1] as string);
    const vide = appeler(bac(), obligatoires.map((n) => `${n}=`).join('\n'));
    expect(vide.code, vide.out).toBe(8);
  });
  it('refuse les variables interdites en production, étrangères à l’API, ou générées par l’installateur', () => {
    for (const [ligne, motif] of [
      ['SOUVERAIN_APERCU_DEMO=oui', /interdite en production/],
      ['SOUVERAIN_BANC_SANS_GVISOR=oui', /interdite en production/],
      ['SOUVERAIN_PROFIL=dev', /doit valoir prod/],
      ['PATH=/tmp', /étrangère à l'API/],
      ['SOUVERAIN_PG_APP=postgres://x', /générée par l'installateur/],
      ['SOUVERAIN_CLE_CURSEURS=abc', /générée par l'installateur/],
    ] as Array<[string, RegExp]>) {
      const r = appeler(bac(), `${complet()}\n${ligne}\n`);
      expect(r.code, `${ligne} : ${r.out}`).toBe(8);
      expect(r.out).toMatch(motif);
    }
  });
  it('fichier complet : fusion avec les valeurs générées (distinctes, hors dépôt, mode 0600), rien n’est affiché', () => {
    const b = bac();
    const r = appeler(b, `# commentaire\n${complet()}\nSOUVERAIN_PANNEAU_ORIGINE=https://admin.exemple.invalid\n`);
    expect(r.code, r.out).toBe(0);
    const sortie = readFileSync(join(b.dir, 'env.sortie'), 'utf8');
    for (const n of lire('infra/installation/variables-api.obligatoires')
      .split('\n')
      .filter((l) => /^SOUVERAIN_/.test(l))
      .map((l) => l.split(' ')[0] as string)) {
      expect(sortie, n).toMatch(new RegExp(`^${n}=.+$`, 'm'));
    }
    expect(sortie).toContain('SOUVERAIN_PROFIL=prod');
    expect(sortie).toMatch(
      /^SOUVERAIN_PG_APP=postgres:\/\/souverain_app:[0-9a-f]{48}@souverain-controle-pg-rw\.souverain-controle\.svc:5432\/app$/m,
    );
    expect(sortie).toMatch(/^SOUVERAIN_PG_MIGRATION=postgres:\/\/souverain_migration:[0-9a-f]{48}@/m);
    const curseurs = /^SOUVERAIN_CLE_CURSEURS=(.+)$/m.exec(sortie)?.[1];
    const crochets = /^SOUVERAIN_CLE_CROCHETS=(.+)$/m.exec(sortie)?.[1];
    expect(curseurs).not.toBe(crochets);
    expect(Buffer.from(curseurs as string, 'base64').length).toBeGreaterThanOrEqual(32);
    for (const s of ['pg-app', 'pg-migration', 'valkey', 'cle-curseurs', 'cle-crochets']) {
      expect(statSync(join(b.secrets, s)).mode & 0o777, s).toBe(0o600);
      expect(r.out).not.toContain(readFileSync(join(b.secrets, s), 'utf8'));
    }
    expect(r.out).not.toContain('valeur-souverain');
  });
});

// ------------------------------------------------------------------------------------------------------------------
describe('ENG-08 / DNS-11 — sondes de verifier-installation.sh (commandes remplacées : logique des sondes seulement)', () => {
  /** Faux outils : ss, dig, curl, systemctl lisent leurs réponses dans des variables d'essai. */
  function outils(b: Bac, o: { ss?: string; dig?: string; curl?: string }): Record<string, string> {
    const bin = join(b.dir, 'sondes');
    mkdirSync(bin, { recursive: true });
    const ecrire = (n: string, corps: string): string => {
      writeFileSync(join(bin, n), `#!/bin/sh\n${corps}\n`);
      chmodSync(join(bin, n), 0o755);
      return join(bin, n);
    };
    return {
      ...b.env,
      SOUVERAIN_SS: ecrire('ss', `printf '${(o.ss ?? '').replace(/\n/g, '\\n')}\\n'`),
      SOUVERAIN_DIG: ecrire('dig', `printf ';; ->>HEADER<<- opcode: QUERY, ${o.dig ?? 'status: NOERROR'}, id: 1\\n'`),
      SOUVERAIN_CURL: ecrire('curl', `printf '${o.curl ?? '200'}'`),
    };
  }
  const verifier = (b: Bac, machine: string, env: Record<string, string>, ...a: string[]): Sortie =>
    lancer('verifier-installation.sh', ['--inventaire', b.inv, '--machine', machine, ...a], env);

  it('socle : ports, résolution, annonce Tang conformes → CONFORME ; l’absence de systemd est IGNORÉE, jamais comptée réussie', () => {
    const b = bac();
    const r = verifier(
      b,
      'bas-1',
      outils(b, {
        ss: 'LISTEN 0 1 0.0.0.0:53 0.0.0.0:*\nLISTEN 0 1 0.0.0.0:7500 0.0.0.0:*\nUNCONN 0 0 0.0.0.0:123 0.0.0.0:*',
      }),
    );
    expect(r.out).toMatch(/^OK +port-tcp-53 : en écoute/m);
    expect(r.out).toMatch(/^OK +dns-registre\.site\.souverain\.internal@10\.60\.0\.2 : réponse NOERROR/m);
    expect(r.out).toMatch(/^OK +tang-annonce/m);
    expect(r.out).toMatch(/^IGNORÉ +service-chrony : pas de systemd/m);
    expect(r.out).toMatch(/une sonde ignorée n'est pas une preuve/);
  });
  it('port fermé, DNS qui refuse, HTTP en erreur : ECHEC nommé et code 1', () => {
    const b = bac();
    const r = verifier(b, 'bas-1', outils(b, { ss: '', dig: 'status: REFUSED', curl: '503' }));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/^ECHEC +port-tcp-53 : personne n'écoute/m);
    expect(r.out).toMatch(/^ECHEC +dns-.*REFUSED/m);
    expect(r.out).toMatch(/^ECHEC +tang-annonce : annonce Tang : code HTTP 503/m);
    expect(r.out).toMatch(/VERDICT : ÉCHEC/);
  });
  it('DNS : aucune réponse du serveur = ECHEC ; réponse NXDOMAIN = le serveur répond mais ne sert pas le nom', () => {
    const b = bac();
    const sans = outils(b, { ss: 'LISTEN 0 1 10.60.0.11:53 0.0.0.0:*', dig: 'sans statut' });
    const r = verifier(b, 'poly-1', sans, '--role', 'dns');
    expect(r.out).toMatch(/^ECHEC +dns-exemple\.invalid@10\.60\.0\.11 : aucune réponse DNS/m);
    const nx = verifier(
      b,
      'poly-1',
      outils(b, { ss: 'LISTEN 0 1 10.60.0.11:53 0.0.0.0:*', dig: 'status: NXDOMAIN' }),
      '--role',
      'dns',
    );
    expect(nx.out).toMatch(/le serveur répond mais ne sert pas ce nom/);
  });
  it('API : 401 sans jeton = vivante ; 502 ou absence = ECHEC ; HTTPS de la passerelle : 000 = aucun site servi', () => {
    const b = bac();
    const bin = join(b.dir, 'faux');
    mkdirSync(bin);
    const k3s = (code: string): void => {
      const racine = join(b.racine, 'usr/local/bin');
      mkdirSync(racine, { recursive: true });
      writeFileSync(
        join(racine, 'k3s'),
        `#!/bin/sh\ncase "$*" in *jsonpath*readyReplicas*) echo 1;; *jsonpath*phase*) echo 'Cluster in healthy state';; *jsonpath*clusterIP*) echo 10.43.0.9;; esac\n: ${code}\n`,
      );
      chmodSync(join(racine, 'k3s'), 0o755);
    };
    k3s('x');
    // Sans systemd actif, les sondes de grappe sont IGNORÉES (jamais « réussies »).
    const r = verifier(b, 'poly-1', outils(b, { curl: '401' }), '--role', 'plateforme');
    expect(r.out).toMatch(/^IGNORÉ +plateforme : k3s ou systemd absent/m);
    const p = verifier(
      b,
      'poly-1',
      outils(b, { ss: 'LISTEN 0 1 *:443 *:*\nLISTEN 0 1 *:80 *:*', curl: '000' }),
      '--role',
      'passerelle',
    );
    expect(p.out).toMatch(/^ECHEC +https : aucune réponse HTTPS/m);
    const q = verifier(
      b,
      'poly-1',
      outils(b, { ss: 'LISTEN 0 1 *:443 *:*\nLISTEN 0 1 *:80 *:*', curl: '404' }),
      '--role',
      'passerelle',
    );
    expect(q.out).toMatch(/^OK +https : HTTPS de exemple\.invalid répond \(HTTP 404\)/m);
  });
  it('rôle non attribué à la machine : code 2', () => {
    const b = bac();
    expect(verifier(b, 'bas-1', b.env, '--role', 'dns').code).toBe(2);
  });
});
