/**
 * CNT-01, E-32 §4, SEC-07 — au moins deux super-administrateurs nominatifs, imposé par la base : retrait de
 * rôle ou suspension refusés en dessous de 2 (le compte de secours ne compte pas) ; retraits concurrents
 * sérialisés.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => fermer(), 60_000);

async function titulaire(sujet = `sa-${randomBytes(4).toString('hex')}`): Promise<string> {
  return transaction(pool, async (c) => {
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [sujet],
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
    await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [id]);
    return id;
  });
}

/** Retrait de rôle (ADM-11 : suppression logique), comme le ferait l'application. */
const retirer = (id: string, version: number): Promise<unknown> =>
  transaction(pool, async (c) => {
    await c.query('UPDATE utilisateurs SET version = $2 WHERE id = $1', [id, version]);
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version,
      type: 'utilisateur.role_retire',
      donnees: {},
      correlation: 'essai',
    });
    await c.query(
      "UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1 AND role = 'super_administrateur'",
      [id],
    );
  });

describe('CNT-01 et E-32 — au moins deux super-administrateurs', () => {
  it('CNT-01 : avec 2 titulaires, aucun retrait ni suspension ; le compte de secours ne compte pas', async () => {
    const a = await titulaire();
    await titulaire();
    await titulaire('secours:compte-de-secours');
    await expect(retirer(a, 2)).rejects.toThrow('au moins deux super-administrateurs');
    await expect(
      transaction(pool, async (c) => {
        await enregistrerEvenement(c, {
          agregatType: 'utilisateur',
          agregatId: a,
          version: 2,
          type: 'utilisateur.suspendu',
          donnees: {},
          correlation: 'essai',
        });
        await c.query("UPDATE utilisateurs SET etat = 'SUSPENDU', version = 2 WHERE id = $1", [a]);
      }),
    ).rejects.toThrow('au moins deux super-administrateurs');
  });

  it('CNT-01 : avec 3 titulaires, deux retraits simultanés — un seul passe, il en reste 2', async () => {
    // Après le test précédent : 2 titulaires nominatifs (a, b). On en ajoute un : 3.
    const avant = await pool.query<{ id: string }>(
      "SELECT u.id FROM utilisateurs u JOIN appartenances a ON a.utilisateur_id = u.id AND a.role = 'super_administrateur' AND a.supprime_le IS NULL WHERE u.sujet_oidc <> 'secours:compte-de-secours'",
    );
    const c = await titulaire();
    const [x, y] = avant.rows.map((r) => r.id);
    const r = await Promise.allSettled([retirer(x ?? '', 2), retirer(c, 2), retirer(y ?? '', 2)]);
    expect(r.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
    const fin = await pool.query<{ n: string }>('SELECT super_administrateurs_restants(NULL) AS n');
    expect(fin.rows[0]?.n).toBe('2');
  });

  it('CNT-01 (S3) : un compte du realm « locataires » ne reçoit aucun rôle de la plateforme', async () => {
    await expect(
      transaction(pool, async (c) => {
        const u = await c.query<{ id: string }>(
          "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
          [`loc-${randomBytes(4).toString('hex')}`],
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
        await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [id]);
      }),
    ).rejects.toThrow('refusé pour un compte du realm locataires');
  });

  it('CNT-01 : le verrou sérialise deux retraits en READ COMMITTED entrelacés — le second est refusé', async () => {
    // Remet 3 titulaires : les retraits entrelacés de deux d'entre eux ne peuvent pas passer tous les deux.
    const x = await titulaire();
    const y = await titulaire();
    const avant = Number(
      (await pool.query<{ n: string }>('SELECT super_administrateurs_restants(NULL) AS n')).rows[0]?.n,
    );
    expect(avant).toBeGreaterThanOrEqual(3);
    // Ramène à exactement 3 si besoin (retraits séquentiels, toujours permis au-dessus de 3).
    const autres = (
      await pool.query<{ id: string }>(
        "SELECT u.id FROM utilisateurs u JOIN appartenances a ON a.utilisateur_id = u.id AND a.role = 'super_administrateur' AND a.supprime_le IS NULL AND a.organisation_id IS NULL WHERE u.realm = 'plateforme' AND u.sujet_oidc <> 'secours:compte-de-secours' AND u.id NOT IN ($1, $2)",
        [x, y],
      )
    ).rows.map((l) => l.id);
    for (const id of autres.slice(1)) await retirer(id, 2);
    const retrait = async (c: pg.PoolClient, id: string): Promise<void> => {
      await c.query('UPDATE utilisateurs SET version = 2 WHERE id = $1', [id]);
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: id,
        version: 2,
        type: 'utilisateur.role_retire',
        donnees: {},
        correlation: 'essai',
      });
      await c.query(
        "UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1 AND role = 'super_administrateur'",
        [id],
      );
    };
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    try {
      await c1.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await c2.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await retrait(c1, x); // tient le verrou jusqu'à sa validation
      const second = retrait(c2, y).then(
        () => 'passe',
        (e: unknown) => (e instanceof Error ? e.message : 'refus'),
      );
      await new Promise((ok) => setTimeout(ok, 300));
      await c1.query('COMMIT');
      expect(await second).toContain('au moins deux super-administrateurs');
    } finally {
      await c2.query('ROLLBACK').catch(() => undefined);
      c1.release();
      c2.release();
    }
    expect((await pool.query<{ n: string }>('SELECT super_administrateurs_restants(NULL) AS n')).rows[0]?.n).toBe('2');
  });
});
