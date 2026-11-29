import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Les tests exercent les SOURCES des contrats, jamais une compilation (dist) qui pourrait être périmée ;
  // la couverture leur est donc attribuée.
  resolve: {
    alias: { '@souverainnet/contracts': new URL('./contracts/src/index.ts', import.meta.url).pathname },
  },
  // ADR-12 : NestJS utilise les décorateurs historiques de TypeScript et leurs métadonnées d'injection.
  oxc: { decorator: { legacy: true, emitDecoratorMetadata: true } },
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: [
      'tests/integration/pg-global.ts',
      'tests/integration/valkey-global.ts',
      'tests/integration/keycloak-global.ts',
    ],
    exclude: ['tests/kit/**', 'node_modules/**'],
    environment: 'node',
    // Les tests de porte (tests/depot) appellent de vrais outils (tsc, eslint, gitleaks, osv-scanner, syft).
    testTimeout: 120_000,
    // Graine fixe et publiée pour les tests de propriétés : contre-exemples rejouables (plan §6, V2).
    env: { FC_SEED: process.env['FC_SEED'] ?? '20261128' },
    coverage: {
      provider: 'v8',
      // ENG-06 : seuil sur les règles métier (contrats, plan de contrôle). L'interface (apps/web) est vérifiée
      // en navigateur réel par tests/e2e, que la couverture de Node ne mesure pas.
      include: ['contracts/src/**/*.ts', 'apps/api/src/**/*.ts'],
      reporter: ['text-summary', 'json-summary'],
      // ENG-06 : au moins 80 % des branches sur les règles métier.
      thresholds: { branches: 80, lines: 80, functions: 80, statements: 80 },
    },
  },
});
