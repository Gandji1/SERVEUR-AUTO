import type pg from 'pg';
import type { Client } from './base.js';

export interface NouvelEvenement {
  readonly agregatType: string;
  readonly agregatId: string;
  readonly type: string;
  readonly donnees: Readonly<Record<string, unknown>>;
  readonly correlation: string;
}

/**
 * ADM-13 : enregistre l'événement dans la transaction de l'appelant, celle qui modifie l'état désiré.
 * La séquence par agrégat est la suivante de la dernière : deux écritures concurrentes d'un même agrégat
 * se heurtent à la contrainte d'unicité, et la transaction sérialisable est reprise.
 */
export async function enregistrerEvenement(c: Client, e: NouvelEvenement): Promise<{ id: string; sequence: number }> {
  const r = await c.query<{ id: string; sequence: string }>(
    `INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation)
     SELECT $1, $2, coalesce(max(sequence), 0) + 1, $3, $4, $5 FROM evenements_sortants
      WHERE agregat_type = $1 AND agregat_id = $2
     RETURNING id, sequence`,
    [e.agregatType, e.agregatId, e.type, JSON.stringify(e.donnees), e.correlation],
  );
  const ligne = r.rows[0];
  if (!ligne) throw new Error('événement non enregistré');
  return { id: ligne.id, sequence: Number(ligne.sequence) };
}

export interface EvenementPublie {
  readonly id: string;
  readonly agregat: { readonly type: string; readonly id: string };
  readonly sequence: number;
  readonly type: string;
  readonly donnees: Record<string, unknown>;
}

/**
 * Publieur « au moins une fois » (modèle M3) : lit les événements non publiés sans bloquer les autres
 * publieurs (SKIP LOCKED), les remet au puits, puis les marque. Une panne entre la remise et le marquage
 * provoque une nouvelle remise : les consommateurs sont idempotents par identifiant (INV-07).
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
    }>(
      `SELECT id, agregat_type, agregat_id, sequence, type, donnees FROM evenements_sortants
        WHERE publie_le IS NULL ORDER BY survenu_le, sequence LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [lot],
    );
    for (const l of r.rows) {
      await puits({
        id: l.id,
        agregat: { type: l.agregat_type, id: l.agregat_id },
        sequence: Number(l.sequence),
        type: l.type,
        donnees: l.donnees,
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
