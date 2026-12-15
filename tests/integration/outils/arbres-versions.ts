/**
 * ENG-09 (T3-14) — outillage de l'essai « ancienne et nouvelle version simultanées » : fabrique une arborescence
 * compilée de l'API (apps/api + contracts) pour une révision Git donnée (version N-1) ou pour l'état courant du
 * dépôt (version N), puis lance le vrai point d'entrée du plan de contrôle (principal.js) comme processus séparé.
 * Rien n'est simulé : deux processus Node, deux codes différents, une même base PostgreSQL réelle.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RACINE = new URL('../../../', import.meta.url).pathname;
const MIGRATIONS = 'apps/api/migrations';

const git = (...args: string[]): string =>
  execFileSync('git', ['-C', RACINE, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

const fichiersMigrations = (ref: string): string[] =>
  git('ls-tree', '--name-only', ref, `${MIGRATIONS}/`)
    .split('\n')
    .filter((f) => f.endsWith('.sql'))
    .sort();

/** Migrations du répertoire de travail (y compris celles qui ne sont pas encore commitées). */
export function migrationsCourantes(): string[] {
  return readdirSync(join(RACINE, MIGRATIONS))
    .filter((f) => f.endsWith('.sql'))
    .map((f) => `${MIGRATIONS}/${f}`)
    .sort();
}

/**
 * Version N-1 : la révision la plus récente dont le jeu de migrations est strictement antérieur à l'état courant.
 * Si le répertoire de travail porte une migration non commitée, N-1 est HEAD ; sinon c'est le parent du commit qui
 * a ajouté la dernière migration. Un historique tronqué (clone superficiel) fait échouer l'essai, jamais le passer.
 */
export function revisionN1(): { ref: string; migrations: string[] } {
  const courantes = migrationsCourantes();
  const tete = git('rev-parse', 'HEAD');
  if (fichiersMigrations(tete).join() !== courantes.join()) return { ref: tete, migrations: fichiersMigrations(tete) };
  const dernier = git('log', '-1', '--format=%H', '--diff-filter=A', '--', MIGRATIONS);
  if (dernier === '') throw new Error('historique Git sans ajout de migration : version N-1 introuvable');
  const parent = git('rev-parse', `${dernier}^`);
  return { ref: parent, migrations: fichiersMigrations(parent) };
}

export interface Arbre {
  readonly dossier: string;
  /** Dossier des migrations de CETTE version (celles qu'elle applique à son démarrage). */
  readonly migrations: string;
  readonly principal: string;
  detruire(): void;
}

function lierNodeModules(dossier: string): void {
  const source = realpathSync(join(RACINE, 'node_modules'));
  const cible = join(dossier, 'node_modules');
  mkdirSync(join(cible, '@souverainnet'), { recursive: true });
  for (const e of readdirSync(source)) {
    if (e !== '@souverainnet') symlinkSync(join(source, e), join(cible, e));
  }
  // Les paquets du dépôt pointent vers CETTE arborescence, jamais vers une autre version.
  for (const p of ['api', 'contracts'] as const) {
    symlinkSync(join(dossier, p === 'api' ? 'apps/api' : 'contracts'), join(cible, '@souverainnet', p));
  }
}

/** Compile l'API d'une révision (ref) ou de l'état courant (ref absent) dans un dossier temporaire. */
export function preparerArbre(ref?: string): Arbre {
  const dossier = mkdtempSync(join(tmpdir(), 'arbre-api-'));
  if (ref !== undefined) {
    execFileSync('sh', [
      '-c',
      `git -C "${RACINE}" archive ${ref} apps/api contracts tsconfig.base.json | tar -x -C "${dossier}"`,
    ]);
  } else {
    for (const p of ['apps/api', 'contracts']) {
      cpSync(join(RACINE, p), join(dossier, p), {
        recursive: true,
        filter: (s) => !/\/(node_modules|dist)(\/|$)/.test(s),
      });
    }
    cpSync(join(RACINE, 'tsconfig.base.json'), join(dossier, 'tsconfig.base.json'));
  }
  lierNodeModules(dossier);
  const tsc = join(realpathSync(join(RACINE, 'node_modules')), 'typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-b', join(dossier, 'apps/api')], { cwd: dossier, stdio: 'pipe' });
  const principal = join(dossier, 'apps/api/dist/principal.js');
  if (!existsSync(principal)) throw new Error(`compilation sans principal.js : ${dossier}`);
  return {
    dossier,
    migrations: join(dossier, 'apps/api/migrations'),
    principal,
    detruire: () => {
      rmSync(dossier, { recursive: true, force: true });
    },
  };
}

/** Copie d'une arborescence compilée, pour y ajouter une migration d'essai sans toucher au dépôt. */
export function copierArbre(a: Arbre): Arbre {
  const dossier = mkdtempSync(join(tmpdir(), 'arbre-api-'));
  cpSync(a.dossier, dossier, { recursive: true, verbatimSymlinks: true, filter: (s) => !s.endsWith('/node_modules') });
  lierNodeModules(dossier);
  return {
    dossier,
    migrations: join(dossier, 'apps/api/migrations'),
    principal: join(dossier, 'apps/api/dist/principal.js'),
    detruire: () => {
      rmSync(dossier, { recursive: true, force: true });
    },
  };
}

export interface Processus {
  readonly adresse: string;
  /** Organisation et jeton de démonstration semés par ce processus (profil dev, SOUVERAIN_APERCU_DEMO=oui). */
  readonly organisationId: string;
  readonly jeton: string;
  readonly sortieErreur: () => string;
  arreter(): Promise<void>;
}

/** Lance principal.js (profil dev, port éphémère, jeton de démonstration) et attend l'adresse annoncée. */
export function lancer(arbre: Arbre, env: Record<string, string>): Promise<Processus> {
  const enfant: ChildProcess = spawn(process.execPath, [arbre.principal], {
    cwd: arbre.dossier,
    env: {
      PATH: process.env['PATH'] ?? '',
      ...env,
      SOUVERAIN_APERCU_DEMO: 'oui',
      SOUVERAIN_PROFIL: 'dev',
      SOUVERAIN_ECOUTE: '127.0.0.1:0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let erreur = '';
  enfant.stderr?.on('data', (d: Buffer) => {
    erreur += d.toString();
  });
  const arreter = (): Promise<void> =>
    new Promise((ok) => {
      if (enfant.exitCode !== null) {
        ok();
        return;
      }
      enfant.once('exit', () => {
        ok();
      });
      enfant.kill('SIGTERM');
      setTimeout(() => enfant.kill('SIGKILL'), 10_000).unref();
    });
  return new Promise((resoudre, rejeter) => {
    let sortie = '';
    const delai = setTimeout(() => {
      void arreter();
      rejeter(new Error(`démarrage trop long : ${erreur}`));
    }, 60_000);
    enfant.stdout?.on('data', (d: Buffer) => {
      sortie += d.toString();
      const m = /API du plan de contrôle : (\S+)\/api\/v1/.exec(sortie);
      const o = /organisation ([0-9a-f-]{36})/.exec(sortie);
      const j = /(snk_[0-9a-f]{72})/.exec(sortie);
      if (m?.[1] !== undefined && o?.[1] !== undefined && j?.[1] !== undefined) {
        clearTimeout(delai);
        resoudre({ adresse: m[1], organisationId: o[1], jeton: j[1], sortieErreur: () => erreur, arreter });
      }
    });
    enfant.once('exit', (code) => {
      clearTimeout(delai);
      rejeter(new Error(`processus arrêté (code ${String(code)}) : ${erreur}`));
    });
  });
}
