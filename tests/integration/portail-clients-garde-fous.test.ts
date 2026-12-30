/**
 * D32 (décision de l'utilisateur, à signer) — garde-fous de l'inscription ouverte, PostgreSQL réel (sans Keycloak) :
 * ADM-08 (un compte suspendu n'ouvre rien et n'obtient pas d'organisation de plus), INV-07 (idempotence : un client déjà inscrit
 * retrouve son organisation même quand son adresse a atteint le plafond d'inscriptions ; cette reconnexion ne compte pas).
 * Ces essais gardent deux mutations qui avaient survécu aux essais avec Keycloak (compte suspendu ignoré, retour anticipé retiré).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { ACTION_INSCRIPTION, inscrireOuRetrouver } from '../../apps/api/src/domaine/inscription-locataires.js';
import { serviceReglages } from '../../apps/api/src/domaine/reglages-plateforme.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { baseDeTest } from './base.js';
import { ctx, sfx } from './facturation-banc.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
const x = ctx();

beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
});

async function reglage(cle: string, valeur: number): Promise<void> {
  const s = serviceReglages(pool);
  const v = await s.consulter(pool, cle);
  await transaction(pool, (c) =>
    s.ecrire(c, x, { cle, valeur, versionAttendue: v.version, motif: 'essai des garde-fous' }),
  );
  s.invalider();
}
const code = async (p: Promise<unknown>): Promise<string> => ((await p.catch((e: unknown) => e)) as ErreurMetier).code;
const compter = async (): Promise<number> =>
  (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM organisations WHERE nom LIKE 'Mon organisation%'"))
    .rows[0]?.n ?? 0;

describe('ADM-08, INV-07 — compte suspendu et reconnexion', () => {
  it('ADM-08 : un compte suspendu du realm locataires est refusé (403 ACCOUNT_SUSPENDED), sans organisation de plus ni création', async () => {
    const sujet = `kc-${sfx()}${sfx()}`;
    const r = await inscrireOuRetrouver(pool, serviceReglages(pool), {
      sujet,
      adresse: '203.0.113.7',
      correlation: `c-${sfx()}`,
    });
    expect(r.creee).toBe(true);
    await transaction(pool, async (c) => {
      const u = await c.query<{ version: string }>(
        "UPDATE utilisateurs SET etat = 'SUSPENDU', version = version + 1 WHERE id = $1 RETURNING version",
        [r.utilisateurId],
      );
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: r.utilisateurId,
        version: Number(u.rows[0]?.version),
        type: 'utilisateur.suspendu',
        donnees: {},
        correlation: 'essai',
      });
    });
    const avant = await compter();
    expect(
      await code(inscrireOuRetrouver(pool, serviceReglages(pool), { sujet, adresse: '203.0.113.7', correlation: 'c' })),
    ).toBe('ACCOUNT_SUSPENDED');
    expect(await compter()).toBe(avant);
  });

  it('INV-07 : un client déjà inscrit retrouve SON organisation même quand son adresse a atteint le plafond ; la reconnexion ne compte pas', async () => {
    const adresse = '203.0.113.99';
    await reglage('inscription.par_adresse_heure', 2);
    const un = await inscrireOuRetrouver(pool, serviceReglages(pool), {
      sujet: `kc-${sfx()}${sfx()}`,
      adresse,
      correlation: 'c1',
    });
    await inscrireOuRetrouver(pool, serviceReglages(pool), {
      sujet: `kc-${sfx()}${sfx()}`,
      adresse,
      correlation: 'c2',
    });
    // Plafond atteint pour cette adresse : une troisième inscription est refusée, avant toute écriture.
    expect(
      await code(
        inscrireOuRetrouver(pool, serviceReglages(pool), { sujet: `kc-${sfx()}${sfx()}`, adresse, correlation: 'c3' }),
      ),
    ).toBe('SIGNUP_RATE_LIMITED');
    // Le premier client revient de la même adresse : il retrouve son organisation, il n'est ni refusé ni compté.
    const sujet = (
      await pool.query<{ sujet_oidc: string }>('SELECT sujet_oidc FROM utilisateurs WHERE id = $1', [un.utilisateurId])
    ).rows[0]?.sujet_oidc as string;
    const avant = (
      await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM journal_audit WHERE action = $1', [
        ACTION_INSCRIPTION,
      ])
    ).rows[0]?.n;
    const retour = await inscrireOuRetrouver(pool, serviceReglages(pool), { sujet, adresse, correlation: 'c4' });
    expect([retour.creee, retour.organisationId]).toEqual([false, un.organisationId]);
    expect(
      (
        await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM journal_audit WHERE action = $1', [
          ACTION_INSCRIPTION,
        ])
      ).rows[0]?.n,
    ).toBe(avant);
  });
});
