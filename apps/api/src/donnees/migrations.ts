import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';

/**
 * ENG-09 : migrations versionnées, appliquées dans l'ordre, une seule fois, chacune dans sa transaction.
 * Une migration déjà appliquée dont le contenu a changé est refusée (empreinte SHA-256).
 */
export async function migrer(pool: pg.Pool, dossier: string): Promise<string[]> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(7260001)');
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      nom text PRIMARY KEY, empreinte text NOT NULL, appliquee_le timestamptz NOT NULL DEFAULT now())`);
    const faites = new Map(
      (await c.query<{ nom: string; empreinte: string }>('SELECT nom, empreinte FROM schema_migrations')).rows.map(
        (r) => [r.nom, r.empreinte],
      ),
    );
    const appliquees: string[] = [];
    for (const nom of readdirSync(dossier)
      .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
      .sort()) {
      const sql = readFileSync(join(dossier, nom), 'utf8');
      const empreinte = createHash('sha256').update(sql).digest('hex');
      const connue = faites.get(nom);
      if (connue !== undefined) {
        if (connue !== empreinte) throw new Error(`migration ${nom} modifiée après application (ENG-09)`);
        continue;
      }
      await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (nom, empreinte) VALUES ($1, $2)', [nom, empreinte]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw e;
      }
      appliquees.push(nom);
    }
    return appliquees;
  } finally {
    await c.query('SELECT pg_advisory_unlock(7260001)').catch(() => undefined);
    c.release();
  }
}
