/**
 * T0-02 — « Un changement volontairement fautif est rejeté par chaque contrôle » (plan §7.1).
 * Chaque contrôle de la porte reçoit une entrée fautive construite ici ; il doit la refuser.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const RACINE = new URL('../..', import.meta.url).pathname;
const OUTILS = join(RACINE, '.outils/bin');
const temporaires: string[] = [];
afterAll(() => {
  for (const d of temporaires) rmSync(d, { recursive: true, force: true });
});

function dossier(): string {
  const d = mkdtempSync(join(tmpdir(), 'porte-'));
  temporaires.push(d);
  return d;
}

function lancer(cmd: string, args: string[], cwd = RACINE): SpawnSyncReturns<string> {
  return spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 120_000 });
}

function npx(args: string[], cwd = RACINE): SpawnSyncReturns<string> {
  return lancer('npx', ['--no-install', ...args], cwd);
}

/** Copie minimale du dépôt pour exécuter un outil protégé sur un état volontairement corrompu. */
function copieDuDepot(parties: string[]): string {
  const d = dossier();
  for (const p of parties) cpSync(join(RACINE, p), join(d, p), { recursive: true });
  return d;
}

describe('ENG-06 — chaque porte rejette un changement fautif', () => {
  it('ENG-06 : formatage — un fichier mal formaté est refusé', () => {
    const d = dossier();
    writeFileSync(join(d, 'faux.ts'), 'export const   x={a:1,b:2}\n');
    expect(npx(['prettier', '--check', join(d, 'faux.ts')]).status).not.toBe(0);
  });

  it('ENG-06 : analyse statique — comparaison lâche et promesse flottante refusées', () => {
    const f = join(RACINE, 'tests/depot/__faux_lint__.ts');
    try {
      writeFileSync(
        f,
        'export function f(a: number): boolean {\n  void 0;\n  return a == 1;\n}\nPromise.resolve(1);\n',
      );
      const r = npx(['eslint', '--max-warnings', '0', f]);
      expect(r.status).not.toBe(0);
      expect(r.stdout).toContain('eqeqeq');
      expect(r.stdout).toContain('no-floating-promises');
    } finally {
      rmSync(f, { force: true });
    }
  });

  it('ENG-06 : types stricts — une erreur de type est refusée', () => {
    const d = dossier();
    writeFileSync(
      join(d, 'tsconfig.json'),
      JSON.stringify({
        extends: join(RACINE, 'tsconfig.base.json'),
        compilerOptions: { noEmit: true, composite: false, types: [] },
        files: ['faux.ts'],
      }),
    );
    writeFileSync(join(d, 'faux.ts'), 'const n: number = "texte";\nexport const t = [1][0] + 1;\n');
    const r = npx(['tsc', '-p', join(d, 'tsconfig.json')]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('TS2322');
    expect(r.stdout).toContain('TS2532');
  });

  it('ENG-06 : la couverture minimale des branches est de 80 % sur les règles métier', () => {
    const config = readFileSync(join(RACINE, 'vitest.config.ts'), 'utf8');
    expect(config).toMatch(/branches: 80/);
  });

  it('ENG-06 : construction reproductible — dépendances directes figées, fichier de verrouillage présent', () => {
    const pkg = JSON.parse(readFileSync(join(RACINE, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    const sousPaquets = ['contracts/package.json'].map(
      (p) => JSON.parse(readFileSync(join(RACINE, p), 'utf8')) as { dependencies?: Record<string, string> },
    );
    const versions = [
      ...Object.values(pkg.devDependencies),
      ...sousPaquets.flatMap((p) => Object.values(p.dependencies ?? {})),
    ];
    expect(versions.every((v) => /^\d+\.\d+\.\d+$/.test(v))).toBe(true);
    expect(existsSync(join(RACINE, 'package-lock.json'))).toBe(true);
  });
});

describe('ENG-10 — aucun secret dans le dépôt', () => {
  it('ENG-10 : la recherche de secrets refuse un jeton', () => {
    const d = dossier();
    const jeton = 'ghp_' + randomBytes(27).toString('base64url').replace(/[-_]/g, 'a').slice(0, 36);
    writeFileSync(join(d, 'config.ts'), `export const jeton = '${jeton}';\n`);
    const r = lancer(join(OUTILS, 'gitleaks'), ['dir', d, '--no-banner', '--redact', '--log-level', 'error']);
    expect(r.status).toBe(1);
  });

  it('ENG-10 : la recherche de secrets accepte un dossier sain', () => {
    const d = dossier();
    writeFileSync(join(d, 'config.ts'), 'export const port = 8080;\n');
    expect(lancer(join(OUTILS, 'gitleaks'), ['dir', d, '--no-banner', '--log-level', 'error']).status).toBe(0);
  });

  it('ENG-10 : fichiers de secrets ignorés par Git et illisibles par l’agent', () => {
    const ignores = readFileSync(join(RACINE, '.gitignore'), 'utf8');
    for (const motif of ['.env', '.env.*', 'secrets/']) expect(ignores.split('\n')).toContain(motif);
    const reglages = JSON.parse(readFileSync(join(RACINE, '.claude/settings.json'), 'utf8')) as {
      permissions: { deny: string[] };
    };
    expect(reglages.permissions.deny).toEqual(expect.arrayContaining(['Read(./.env)', 'Read(./secrets/**)']));
  });
});

describe('SEC-05 — dépendances analysées à chaque construction', () => {
  const verrou = (nom: string, version: string): string =>
    JSON.stringify({
      name: 'essai',
      lockfileVersion: 3,
      requires: true,
      packages: { '': { name: 'essai', dependencies: { [nom]: version } }, [`node_modules/${nom}`]: { version } },
    });

  it('SEC-05 : une dépendance à faille connue bloque la porte', () => {
    const d = dossier();
    writeFileSync(join(d, 'package-lock.json'), verrou('lodash', '4.17.20'));
    const r = lancer(join(OUTILS, 'osv-scanner'), ['scan', 'source', '--lockfile', join(d, 'package-lock.json')]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(/GHSA-/);
  });

  it('SEC-05 : une dérogation expirée ne masque pas la faille', () => {
    const d = dossier();
    writeFileSync(join(d, 'package-lock.json'), verrou('lodash', '4.17.20'));
    writeFileSync(
      join(d, 'osv-scanner.toml'),
      '[[IgnoredVulns]]\nid = "GHSA-35jh-r3h4-6jhm"\nignoreUntil = 2020-01-01T00:00:00Z\nreason = "expirée"\n',
    );
    const r = lancer(join(OUTILS, 'osv-scanner'), [
      'scan',
      'source',
      '--config',
      join(d, 'osv-scanner.toml'),
      '--lockfile',
      join(d, 'package-lock.json'),
    ]);
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('GHSA-35jh-r3h4-6jhm');
  });

  it('SEC-05 : l’inventaire logiciel (SBOM) est produit et liste les paquets', () => {
    const d = dossier();
    writeFileSync(join(d, 'package-lock.json'), verrou('lodash', '4.17.21'));
    const sortie = join(d, 'sbom.json');
    const r = lancer(join(OUTILS, 'syft'), [
      'scan',
      `file:${join(d, 'package-lock.json')}`,
      '-o',
      `spdx-json=${sortie}`,
      '-q',
    ]);
    expect(r.status).toBe(0);
    const sbom = JSON.parse(readFileSync(sortie, 'utf8')) as { packages: { name: string; versionInfo?: string }[] };
    expect(sbom.packages.some((p) => p.name === 'lodash' && p.versionInfo === '4.17.21')).toBe(true);
  });
});

describe('ENG-01 et ENG-05 — traçabilité et ADR', () => {
  it('ENG-01 : un composant de versions.lock sans ADR fait échouer la porte', () => {
    const d = copieDuDepot(['infra/versions', 'docs/tdr', 'docs/adr', 'versions.lock']);
    const verrouille = readFileSync(join(d, 'versions.lock'), 'utf8');
    expect(lancer('python3', ['-I', join(d, 'infra/versions/controler_adr.py')]).status).toBe(0);
    writeFileSync(join(d, 'versions.lock'), verrouille + '\n[inconnu]\nadr = ADR-99\nversion = 1.0.0\n');
    const r = lancer('python3', ['-I', join(d, 'infra/versions/controler_adr.py')]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('inconnu : ADR-99');
  });

  it('ENG-01 : un ADR remplacé ne peut plus être cité', () => {
    const d = copieDuDepot(['infra/versions', 'docs/tdr', 'docs/adr', 'versions.lock']);
    writeFileSync(join(d, 'versions.lock'), '[webpush]\nadr = ADR-22\nversion = 1.0.0\n');
    expect(lancer('python3', ['-I', join(d, 'infra/versions/controler_adr.py')]).stdout).toContain(
      'ADR-22 inconnu ou remplacé',
    );
  });

  it('ENG-05 : une exigence déclarée faite sans test qui la cite fait échouer la traçabilité', () => {
    const d = copieDuDepot(['tools', 'plan', 'docs/tdr']);
    mkdirSync(join(d, 'tests'));
    expect(lancer('python3', ['-B', join(d, 'tools/trace.py')]).status).toBe(0);
    const statut = readFileSync(join(d, 'plan/statut.csv'), 'utf8').replace('ADM-01,a_faire', 'ADM-01,fait');
    writeFileSync(join(d, 'plan/statut.csv'), statut);
    const r = lancer('python3', ['-B', join(d, 'tools/trace.py')]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('ADM-01 : déclarée faite sans test qui la cite');
  });

  it('ENG-05 : un test ignoré ou exclusif fait échouer la traçabilité', () => {
    const d = copieDuDepot(['tools', 'plan', 'docs/tdr']);
    mkdirSync(join(d, 'tests'));
    // Assemblée à l'exécution : la source de ce fichier ne doit pas contenir elle-même le motif interdit.
    const ignore = ['it', 'skip'].join('.');
    writeFileSync(join(d, 'tests/x.test.ts'), `${ignore}('ADM-01', () => {});\n`);
    expect(lancer('python3', ['-B', join(d, 'tools/trace.py')]).stdout).toContain('test ignoré ou exclusif interdit');
  });

  it('ENG-05 : la matrice exigence → test est générée pour les 287 exigences', () => {
    const d = dossier();
    const sortie = join(d, 'matrice.csv');
    expect(lancer('python3', ['-I', join(RACINE, 'infra/trace/publier_matrice.py'), '--sortie', sortie]).status).toBe(
      0,
    );
    const lignes = readFileSync(sortie, 'utf8').trim().split('\n');
    expect(lignes).toHaveLength(288);
    expect(lignes.find((l) => l.startsWith('APP-16,'))).toContain('tests/contracts/manifeste.test.ts');
  });
});

describe('ENG-02, ENG-03, ENG-04 — méthode de travail outillée', () => {
  it('ENG-02 : les contrats existent avant le code (API, manifeste, machines à états)', () => {
    for (const f of [
      'openapi.yaml',
      'souverain.schema.json',
      'machines/nom.json',
      'machines/application.json',
      'machines/noeud.json',
      'machines/tache.json',
    ]) {
      expect(existsSync(join(RACINE, 'contracts', f)), f).toBe(true);
    }
  });

  it('ENG-03 : chaque exigence appartient à un seul ticket existant ; les dépendances sont acycliques', () => {
    const lignes = (f: string): string[][] =>
      readFileSync(join(RACINE, 'plan', f), 'utf8')
        .trim()
        .split('\n')
        .slice(1)
        .map((l) => l.split(','));
    const tickets = new Map<string, string[]>();
    for (const champs of readFileSync(join(RACINE, 'plan/tickets.csv'), 'utf8').trim().split('\n').slice(1)) {
      const id = champs.split(',')[0] ?? '';
      const dep = /,(T\d-\d\d(?: T\d-\d\d)*)?,[A-Z ]*[\w -]*$/.exec(champs)?.[1];
      tickets.set(id, dep ? dep.split(' ') : []);
    }
    for (const [, ticket] of lignes('exigences.csv').map((c) => [c[0], c[2]] as const)) {
      expect(tickets.has(ticket ?? ''), ticket).toBe(true);
    }
    const visite = new Map<string, 'en_cours' | 'fini'>();
    const sansCycle = (t: string): boolean => {
      if (visite.get(t) === 'fini') return true;
      if (visite.get(t) === 'en_cours') return false;
      visite.set(t, 'en_cours');
      const ok = (tickets.get(t) ?? []).every((d) => tickets.has(d) && sansCycle(d));
      visite.set(t, 'fini');
      return ok;
    };
    expect([...tickets.keys()].every(sansCycle)).toBe(true);
  });

  it('ENG-04 : le cycle lire, planifier, tester, coder, vérifier, prouver est imposé par l’outillage', () => {
    const procedure = readFileSync(join(RACINE, '.claude/skills/ticket/SKILL.md'), 'utf8');
    for (const etape of [
      'Passe en mode plan',
      "Écris les tests d'abord",
      'make verifier',
      'verificateur',
      'dossier de preuve',
    ]) {
      expect(procedure).toContain(etape);
    }
    const reglages = JSON.parse(readFileSync(join(RACINE, '.claude/settings.json'), 'utf8')) as {
      hooks: { Stop: { hooks: { command: string }[] }[] };
    };
    expect(reglages.hooks.Stop[0]?.hooks[0]?.command).toContain('gate.py');
  });
});
