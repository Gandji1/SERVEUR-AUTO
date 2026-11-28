import { createHash } from 'node:crypto';
import type pg from 'pg';
import { transaction, type Client } from './base.js';

export class ErreurIdempotence extends Error {
  constructor(
    readonly code: 'IDEMPOTENCY_KEY_REUSED' | 'IDEMPOTENCY_IN_PROGRESS',
    readonly statut: 409 | 422,
  ) {
    super(code);
  }
}

/**
 * INV-07 et E-22 : exécute une opération au plus une fois par (portée, clé). Même clé et même corps : la
 * réponse conservée est rendue ; même clé et autre corps : 422 ; même clé encore en cours : 409.
 * La portée est « organisation|principal|opération ». L'effet et la réponse sont validés dans la même
 * transaction que la réservation de la clé : une panne ne laisse ni effet sans réponse ni l'inverse.
 */
export async function executerUneFois<T>(
  pool: pg.Pool,
  portee: string,
  cle: string,
  corps: unknown,
  operation: (c: Client) => Promise<{ statut: number; reponse: T }>,
): Promise<{ statut: number; reponse: T; rejoue: boolean }> {
  const empreinte = createHash('sha256').update(JSON.stringify(corps)).digest();
  return transaction(pool, async (c) => {
    const insere = await c.query(
      `INSERT INTO idempotence (portee, cle, corps_empreinte, etat) VALUES ($1, $2, $3, 'EN_COURS')
       ON CONFLICT (portee, cle) DO NOTHING RETURNING cle`,
      [portee, cle, empreinte],
    );
    if (insere.rowCount === 0) {
      const r = await c.query<{ corps_empreinte: Buffer; etat: string; statut: number; reponse: T }>(
        'SELECT corps_empreinte, etat, statut, reponse FROM idempotence WHERE portee = $1 AND cle = $2',
        [portee, cle],
      );
      const l = r.rows[0];
      if (!l) throw new Error('clé disparue');
      if (!l.corps_empreinte.equals(empreinte)) throw new ErreurIdempotence('IDEMPOTENCY_KEY_REUSED', 422);
      if (l.etat !== 'TERMINEE') throw new ErreurIdempotence('IDEMPOTENCY_IN_PROGRESS', 409);
      return { statut: l.statut, reponse: l.reponse, rejoue: true };
    }
    const resultat = await operation(c);
    await c.query(
      `UPDATE idempotence SET etat = 'TERMINEE', statut = $3, reponse = $4 WHERE portee = $1 AND cle = $2`,
      [portee, cle, resultat.statut, JSON.stringify(resultat.reponse)],
    );
    return { ...resultat, rejoue: false };
  });
}
