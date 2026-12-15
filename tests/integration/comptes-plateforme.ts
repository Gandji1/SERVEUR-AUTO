/**
 * Comptes de la plateforme pour les essais (EXP-06, ENG-10) : un compte réel en base, avec ses rôles actuels, comme le
 * provisionne la production ; l'approbation d'un changement en désigne l'identifiant (migration 0046).
 */
import type pg from 'pg';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';

export const INCONNU = '00000000-0000-7000-8000-000000000000';

/** Crée (ou retrouve) le compte du sujet et lui donne les rôles de plateforme demandés ; renvoie son identifiant. */
export async function provisionnerCompte(
  pool: pg.Pool,
  sujet: string,
  roles: readonly string[],
  o: { realm?: 'plateforme' | 'locataires'; etat?: 'ACTIF' | 'SUSPENDU' } = {},
): Promise<string> {
  return transaction(pool, async (c) => {
    const u = await c.query<{ id: string }>(
      'INSERT INTO utilisateurs (sujet_oidc, realm, etat) VALUES ($1, $2, $3) RETURNING id',
      [sujet, o.realm ?? 'plateforme', o.etat ?? 'ACTIF'],
    );
    const id = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    for (const r of roles) await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [id, r]);
    return id;
  });
}
