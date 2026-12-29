#!/usr/bin/env node
/**
 * Régénère les captures d'écran des guides d'utilisation (docs/guides/utilisateur/captures/*.png).
 *
 * Rejouable après tout changement de l'interface : `node docs/guides/utilisateur/captures/generer.mjs`
 * (depuis la racine du dépôt ou d'un worktree). Il lance le scénario `tests/guides/captures-scenario.ts` avec vitest :
 * API RÉELLE sur PostgreSQL et Valkey réels (conteneurs d'essai de la suite), panneau de production construit par Vite,
 * Chromium réel (Playwright), définition double (deviceScaleFactor 2). Les données sont fictives et neutres ; aucun secret.
 * Keycloak n'est pas utilisé (injoignable ici) : jetons d'essai, comme tests/e2e.
 *
 * Variables : CAPTURES_SORTIE (dossier de sortie, défaut : le dossier de ce script), SOUVERAIN_AGENT (préfixe des conteneurs).
 * Sortie : les PNG et `captures.json` (captures prises, captures omises avec la raison : ce qui n'existe pas encore dans
 * l'interface, comme l'interrupteur « hors connexion au déploiement », n'est jamais simulé).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ici = dirname(fileURLToPath(import.meta.url));
const racine = resolve(ici, '../../../..');
const travail = join(racine, 'build', 'guides');
mkdirSync(travail, { recursive: true });

// Configuration vitest dérivée de celle du dépôt : seul le scénario est lancé, Keycloak (injoignable ici) n'est pas démarré.
const config = join(travail, 'vitest.captures.mjs');
writeFileSync(
  config,
  `import base from ${JSON.stringify(join(racine, 'vitest.config.ts'))};
const t = base.test ?? {};
export default {
  ...base,
  root: ${JSON.stringify(racine)},
  test: {
    ...t,
    include: ['tests/guides/captures-scenario.ts'],
    globalSetup: (t.globalSetup ?? []).filter((f) => !f.includes('keycloak')),
    testTimeout: 300000,
  },
};
`,
);

const sortie = process.env['CAPTURES_SORTIE'] ?? ici;
const r = spawnSync('npx', ['--no-install', 'vitest', 'run', '-c', config, 'tests/guides/captures-scenario.ts'], {
  cwd: racine,
  stdio: 'inherit',
  env: { ...process.env, CAPTURES_SORTIE: sortie, SOUVERAIN_AGENT: process.env['SOUVERAIN_AGENT'] ?? 'guides' },
});
if (r.status !== 0) {
  process.stderr.write(`Échec de la génération des captures (code ${String(r.status)}).\n`);
  process.exit(r.status ?? 1);
}
const bilan = JSON.parse(readFileSync(join(sortie, 'captures.json'), 'utf8'));
process.stdout.write(`${String(bilan.prises.length)} capture(s) prise(s) dans ${sortie}\n`);
for (const o of bilan.omises) process.stdout.write(`OMISE : ${o}\n`);
