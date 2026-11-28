import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { creerPool } from '../../apps/api/src/donnees/base.js';
import { migrer } from '../../apps/api/src/donnees/migrations.js';

export const MIGRATIONS = new URL('../../apps/api/migrations', import.meta.url).pathname;

/** Base isolée par fichier de test, migrée ; renvoie le pool et la fonction de nettoyage. */
export async function baseDeTest(): Promise<{ pool: pg.Pool; url: string; fermer: () => Promise<void> }> {
  const admin = new pg.Client({ connectionString: inject('pgUrl') });
  await admin.connect();
  const nom = `t_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${nom}`);
  const url = inject('pgUrl').replace(/\/postgres$/, `/${nom}`);
  const pool = creerPool(url);
  await migrer(pool, MIGRATIONS);
  return {
    pool,
    url,
    fermer: async () => {
      await pool.end();
      await admin.query(`DROP DATABASE ${nom} WITH (FORCE)`);
      await admin.end();
    },
  };
}
