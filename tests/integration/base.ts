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
  // Plusieurs fichiers de test créent leur base en même temps : PostgreSQL refuse alors la copie de template1
  // encore ouverte par une autre création (55006). Reprise bornée, jamais silencieuse au-delà.
  for (let essai = 1; ; essai++) {
    try {
      await admin.query(`CREATE DATABASE ${nom}`);
      break;
    } catch (e) {
      if ((e as { code?: string }).code !== '55006' || essai >= 20) throw e;
      await new Promise((ok) => setTimeout(ok, 100 * essai));
    }
  }
  const url = inject('pgUrl').replace(/\/postgres$/, `/${nom}`);
  const proprietaire = creerPool(url);
  // Le rôle souverain_app est commun à toutes les bases : migrations (GRANT) et mot de passe sont sérialisés
  // entre fichiers de test par un verrou pris sur la base d'administration (« tuple concurrently updated »).
  await admin.query('SELECT pg_advisory_lock(7260002)');
  try {
    await migrer(proprietaire, MIGRATIONS);
    // Mot de passe de test seulement ; en production il est posé par le déploiement (secret SOPS).
    await proprietaire.query("ALTER ROLE souverain_app PASSWORD 'essai-app'");
    // CLU-02 : l'instance d'essai est inscrite dans la région d'écriture (en production : au déploiement,
    // infra/grappe/registre-region.md). Sans inscription, le registre refuse toute écriture.
    await proprietaire.query(
      "INSERT INTO grappes_region (grappe, region) SELECT current_setting('cluster_name'), 'mere' ON CONFLICT DO NOTHING",
    );
  } finally {
    await admin.query('SELECT pg_advisory_unlock(7260002)');
  }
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
