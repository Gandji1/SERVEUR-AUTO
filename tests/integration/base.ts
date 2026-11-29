import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { creerPool } from '../../apps/api/src/donnees/base.js';
import { migrer } from '../../apps/api/src/donnees/migrations.js';

export const MIGRATIONS = new URL('../../apps/api/migrations', import.meta.url).pathname;

/**
 * Base isolée par fichier de test. `proprietaire` applique les migrations (propriétaire des tables) ;
 * `pool` est le pool applicatif, connecté directement sous le rôle sans privilège souverain_app.
 */
export async function baseDeTest(): Promise<{
  pool: pg.Pool;
  proprietaire: pg.Pool;
  url: string;
  urlApp: string;
  nom: string;
  fermer: () => Promise<void>;
}> {
  const admin = new pg.Client({ connectionString: inject('pgUrl') });
  await admin.connect();
  const nom = `t_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${nom}`);
  const url = inject('pgUrl').replace(/\/postgres$/, `/${nom}`);
  const proprietaire = creerPool(url);
  await migrer(proprietaire, MIGRATIONS);
  // Mot de passe de test seulement ; en production il est posé par le déploiement (secret SOPS).
  await proprietaire.query("ALTER ROLE souverain_app PASSWORD 'essai-app'");
  const urlApp = url.replace('postgres:essai@', 'souverain_app:essai-app@');
  const pool = creerPool(urlApp);
  return {
    pool,
    proprietaire,
    url,
    urlApp,
    nom,
    fermer: async () => {
      await pool.end();
      await proprietaire.end();
      await admin.query(`DROP DATABASE ${nom} WITH (FORCE)`);
      await admin.end();
    },
  };
}
