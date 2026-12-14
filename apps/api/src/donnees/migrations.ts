import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';

/**
 * ENG-09 : une migration doit rester compatible avec la version précédente pendant une mise à jour
 * progressive (ancien et nouveau code en même temps). Les opérations qui cassent l'ancien code sont refusées,
 * sauf rupture approuvée par un ADR (en-tête « -- souverain: rupture-approuvee ADR-NN »), faite en deux temps.
 */
const RUPTURES: readonly [RegExp, string][] = [
  [/\bDROP\s+(TABLE|COLUMN|VIEW|SCHEMA|FUNCTION|TRIGGER|TYPE|INDEX(?!\s+CONCURRENTLY))\b/i, 'suppression'],
  [
    /\bADD\s+CONSTRAINT\b(?![^;]*\bNOT\s+VALID\b)(?![^;]*\bUSING\s+INDEX\b)/i,
    "contrainte ajoutée sans NOT VALID (verrou et rejet de l'ancien code)",
  ],
  [/\bRENAME\b/i, 'renommage'],
  // Valeur par défaut retirée : l'ancien code, qui n'écrit pas la colonne, ne peut plus insérer.
  [/\bALTER\s+COLUMN\s+\S+\s+DROP\s+DEFAULT\b/i, 'valeur par défaut retirée'],
  // Vidage de table : écritures confirmées perdues (INV-04).
  [/(?:^|;)\s*TRUNCATE\b/i, 'vidage de table'],
  [/\bALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE\b/i, 'changement de type'],
  [/\bALTER\s+COLUMN\s+\S+\s+SET\s+NOT\s+NULL\b/i, 'contrainte NOT NULL sur colonne existante'],
  [
    /\bADD\s+COLUMN\s+(IF\s+NOT\s+EXISTS\s+)?\S+\s+[^,;]*\bNOT\s+NULL\b(?![^,;]*\bDEFAULT\b)/i,
    'colonne NOT NULL sans valeur par défaut',
  ],
];

export function controlerCompatibilite(nom: string, sql: string, adrExistants: ReadonlySet<string>): string[] {
  const sansCommentaires = sql.replace(/--[^\n]*/g, '');
  const rupture = /^--\s*souverain:\s*rupture-approuvee\s+(ADR-\d{2})\b/m.exec(sql)?.[1];
  if (rupture !== undefined)
    return adrExistants.has(rupture) ? [] : [`${nom} : rupture approuvée par ${rupture}, ADR introuvable`];
  return RUPTURES.filter(([motif]) => motif.test(sansCommentaires)).map(
    ([, quoi]) => `${nom} : ${quoi} incompatible avec une mise à jour progressive (ENG-09)`,
  );
}

/**
 * ENG-09 : contrôle de compatibilité de TOUTES les migrations d'un dossier (la première, qui crée le socle, n'a pas
 * de version antérieure à ménager). Renvoie les refus, vide si tout est compatible.
 */
export function controlerMigrations(dossier: string, adrExistants: ReadonlySet<string> = new Set()): string[] {
  return readdirSync(dossier)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .flatMap((nom) =>
      nom === '0001_socle.sql'
        ? []
        : controlerCompatibilite(nom, readFileSync(join(dossier, nom), 'utf8'), adrExistants),
    );
}

/**
 * Migrations versionnées, appliquées dans l'ordre, une seule fois, chacune dans sa transaction (sauf en-tête
 * « -- souverain: hors-transaction », requis par CREATE INDEX CONCURRENTLY). Une migration déjà appliquée
 * dont le contenu a changé est refusée (empreinte SHA-256). Verrou consultatif : un seul migrateur à la fois.
 */
export async function migrer(
  pool: pg.Pool,
  dossier: string,
  adrExistants: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const fichiers = readdirSync(dossier)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  const lus = fichiers.map((nom) => ({ nom, sql: readFileSync(join(dossier, nom), 'utf8') }));
  const refus = controlerMigrations(dossier, adrExistants);
  if (refus.length > 0) throw new Error(refus.join('\n'));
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
    for (const { nom, sql } of lus) {
      const empreinte = createHash('sha256').update(sql).digest('hex');
      const connue = faites.get(nom);
      if (connue !== undefined) {
        if (connue !== empreinte) throw new Error(`migration ${nom} modifiée après application (ENG-09)`);
        continue;
      }
      const horsTransaction = /^--\s*souverain:\s*hors-transaction\b/m.test(sql);
      if (!horsTransaction) await c.query('BEGIN');
      try {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (nom, empreinte) VALUES ($1, $2)', [nom, empreinte]);
        if (!horsTransaction) await c.query('COMMIT');
      } catch (e) {
        if (!horsTransaction) await c.query('ROLLBACK');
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
