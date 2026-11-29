import type pg from 'pg';
import type { Client } from './base.js';
import { masquerSecrets } from './json.js';

export interface NouvelEvenement {
  readonly agregatType: string;
  readonly agregatId: string;
  /** Version de l'agrégat que produit ce changement : la séquence de l'événement (ADM-13). */
  readonly version: number;
  readonly type: string;
  readonly donnees: Readonly<Record<string, unknown>>;
  readonly correlation: string;
  /** API-06 : organisation concernée ; absente pour un événement de la plateforme (jamais diffusé). */
  readonly organisationId?: string;
}

/**
 * ADM-13 : enregistre l'événement de la version produite par la transaction de l'appelant. La version vient
 * de la ligne de l'agrégat, verrouillée par sa mise à jour : deux écritures d'un même agrégat sont sérialisées
 * à tout niveau d'isolation. Une contrainte différée refuse la validation d'une version sans événement.
 */
export async function enregistrerEvenement(c: Client, e: NouvelEvenement): Promise<string> {
  const r = await c.query<{ id: string }>(
    `INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation, organisation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      e.agregatType,
      e.agregatId,
      e.version,
      e.type,
      JSON.stringify(masquerSecrets(e.donnees)),
      e.correlation,
      e.organisationId ?? null,
    ],
  );
  return r.rows[0]?.id ?? '';
}

export interface EvenementPublie {
  readonly id: string;
  readonly agregat: { readonly type: string; readonly id: string };
  readonly sequence: number;
  readonly type: string;
  readonly donnees: Record<string, unknown>;
  /** API-06 : null pour un événement de la plateforme. */
  readonly organisationId: string | null;
  readonly survenuLe: string;
}

/**
 * Publieur « au moins une fois » (modèle M3). Ne prend que la tête non publiée de chaque agrégat : la
 * séquence n n'est jamais remise avant n−1, même avec plusieurs publieurs (SKIP LOCKED). Une panne entre
 * la remise et le marquage provoque une nouvelle remise ; les consommateurs sont idempotents (INV-07).
 * Verrou « FOR NO KEY UPDATE » : seul publie_le change, et un puits peut référencer l'événement (clé
 * étrangère, verrou KEY SHARE) sans attendre la fin de la publication.
 */
export async function publier(pool: pg.Pool, puits: (e: EvenementPublie) => Promise<void>, lot = 100): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<{
      id: string;
      agregat_type: string;
      agregat_id: string;
      sequence: string;
      type: string;
      donnees: Record<string, unknown>;
      organisation_id: string | null;
      survenu_le: Date;
    }>(
      `SELECT e.id, e.agregat_type, e.agregat_id, e.sequence, e.type, e.donnees, e.organisation_id, e.survenu_le FROM evenements_sortants e
        WHERE e.publie_le IS NULL
          AND NOT EXISTS (SELECT 1 FROM evenements_sortants p WHERE p.agregat_type = e.agregat_type
                           AND p.agregat_id = e.agregat_id AND p.sequence < e.sequence AND p.publie_le IS NULL)
        ORDER BY e.survenu_le LIMIT $1 FOR NO KEY UPDATE OF e SKIP LOCKED`,
      [lot],
    );
    for (const l of r.rows) {
      await puits({
        id: l.id,
        agregat: { type: l.agregat_type, id: l.agregat_id },
        sequence: Number(l.sequence),
        type: l.type,
        donnees: l.donnees,
        organisationId: l.organisation_id,
        survenuLe: l.survenu_le.toISOString(),
      });
      await c.query('UPDATE evenements_sortants SET publie_le = now() WHERE id = $1', [l.id]);
    }
    await c.query('COMMIT');
    return r.rows.length;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
