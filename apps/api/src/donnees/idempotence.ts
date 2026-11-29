import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { transaction, type Client } from './base.js';
import { canonique, masquerSecrets } from './json.js';

export class ErreurIdempotence extends Error {
  constructor(
    readonly code:
      'IDEMPOTENCY_KEY_REUSED' | 'IDEMPOTENCY_IN_PROGRESS' | 'IDEMPOTENCY_KEY_INVALID' | 'IDEMPOTENCY_RESERVATION_LOST',
    readonly statut: 400 | 409 | 422,
  ) {
    super(code);
  }
}

export interface Portee {
  readonly organisation: string;
  readonly principal: string;
  readonly operation: string;
}

const empreinte = (v: unknown): Buffer => createHash('sha256').update(canonique(v)).digest();

/**
 * INV-07 et E-22 — en deux temps :
 *  1. réservation de la clé, validée aussitôt : une requête concurrente reçoit 409 sans attendre ;
 *  2. l'opération et sa réponse sont validées ensemble ; en cas d'échec, la réservation est retirée.
 * Même clé et même corps (forme canonique) : réponse conservée ; autre corps : 422. Une réservation dont le
 * serveur est tombé expire et peut être reprise. La réponse conservée est purgée de tout secret (ADM-12).
 */
export async function executerUneFois<T>(
  pool: pg.Pool,
  portee: Portee,
  cle: string,
  corps: unknown,
  operation: (c: Client) => Promise<{ statut: number; reponse: T }>,
  reservationS = 300,
): Promise<{ statut: number; reponse: T; rejoue: boolean }> {
  if (!/^[\x21-\x7e]{8,200}$/.test(cle)) throw new ErreurIdempotence('IDEMPOTENCY_KEY_INVALID', 400);
  const p = empreinte([portee.organisation, portee.principal, portee.operation]);
  const corpsE = empreinte(corps);
  const detenteur = randomUUID();
  const deja = await transaction(pool, async (c) => {
    const ins = await c.query(
      `INSERT INTO idempotence (portee_empreinte, cle, corps_empreinte, etat, reserve_jusqu_a, detenteur)
       VALUES ($1, $2, $3, 'EN_COURS', now() + make_interval(secs => $4), $5)
       ON CONFLICT (portee_empreinte, cle) DO UPDATE SET corps_empreinte = EXCLUDED.corps_empreinte,
         reserve_jusqu_a = EXCLUDED.reserve_jusqu_a, detenteur = EXCLUDED.detenteur
       WHERE idempotence.etat = 'EN_COURS' AND idempotence.reserve_jusqu_a < now()
       RETURNING cle`,
      [p, cle, corpsE, reservationS, detenteur],
    );
    if (ins.rowCount === 1) return undefined;
    const r = await c.query<{ corps_empreinte: Buffer; etat: string; statut: number; reponse: T }>(
      'SELECT corps_empreinte, etat, statut, reponse FROM idempotence WHERE portee_empreinte = $1 AND cle = $2',
      [p, cle],
    );
    return r.rows[0];
  });
  if (deja !== undefined) {
    if (!deja.corps_empreinte.equals(corpsE)) throw new ErreurIdempotence('IDEMPOTENCY_KEY_REUSED', 422);
    if (deja.etat !== 'TERMINEE') throw new ErreurIdempotence('IDEMPOTENCY_IN_PROGRESS', 409);
    return { statut: deja.statut, reponse: deja.reponse, rejoue: true };
  }
  try {
    return await transaction(pool, async (c) => {
      const resultat = await operation(c);
      // La réservation doit toujours être la nôtre : si elle a expiré et a été reprise par une autre requête,
      // l'effet de cette transaction est annulé (un seul effet, INV-07).
      const fin = await c.query(
        `UPDATE idempotence SET etat = 'TERMINEE', statut = $3, reponse = $4
          WHERE portee_empreinte = $1 AND cle = $2 AND etat = 'EN_COURS' AND detenteur = $5`,
        [p, cle, resultat.statut, JSON.stringify(masquerSecrets(resultat.reponse)), detenteur],
      );
      if (fin.rowCount !== 1) throw new ErreurIdempotence('IDEMPOTENCY_RESERVATION_LOST', 409);
      return { ...resultat, rejoue: false };
    });
  } catch (e) {
    await pool
      .query(
        `DELETE FROM idempotence WHERE portee_empreinte = $1 AND cle = $2 AND etat = 'EN_COURS' AND detenteur = $3`,
        [p, cle, detenteur],
      )
      .catch(() => undefined);
    throw e;
  }
}
