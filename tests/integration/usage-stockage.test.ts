/**
 * T2-08 / DAT-12 — usage du stockage tenu par le serveur et réservé de façon atomique, sur la VRAIE base
 * (migration 0030). Aucune valeur d'usage n'est fournie par l'appelant ; le plafond du locataire couvre toutes
 * ses applications (donc tous ses compartiments).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegistreUsagePg } from '../../apps/api/src/donnees/usage-stockage.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let registre: RegistreUsagePg;
let n = 0;

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  registre = new RegistreUsagePg(pool);
}, 120_000);
afterAll(async () => {
  await fermer();
});

const locataire = async (): Promise<string> => {
  n++;
  // ADM-13 : l'organisation et son événement s'écrivent dans la même transaction.
  const c = await proprietaire.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<{ id: string }>(
      "INSERT INTO organisations (identifiant, nom) VALUES ($1, 'Essai usage') RETURNING id",
      [`usage-${String(n)}`],
    );
    const id = r.rows[0]?.id ?? '';
    await c.query(
      "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', $1, 1, 'organisation.creee', '{}', 'essai')",
      [id],
    );
    await c.query('COMMIT');
    return id;
  } finally {
    c.release();
  }
};
const usage = async (t: string): Promise<number> =>
  Number(
    (await proprietaire.query<{ octets: string }>('SELECT octets FROM usage_locataire WHERE organisation_id = $1', [t]))
      .rows[0]?.octets ?? 0,
  );

describe('DAT-12 — réservation atomique du quota', () => {
  it('DAT-12 : 20 réservations simultanées de 100 octets sous un plafond locataire de 550 — exactement 5 passent', async () => {
    const t = await locataire();
    const r = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        registre.reserver(t, 'app-a', `k${String(i)}`, 100, { application: 100_000, locataire: 550 }),
      ),
    );
    expect(r.filter((x) => 'reservation' in x)).toHaveLength(5);
    expect(r.filter((x) => 'refus' in x).every((x) => 'refus' in x && x.refus === 'QUOTA_LOCATAIRE')).toBe(true);
    expect(await usage(t)).toBe(500);
  }, 60_000);

  it('DAT-12 : le plafond du locataire couvre toutes ses applications ; celui de l’application borne la sienne, sans fuite de compteur', async () => {
    const t = await locataire();
    const p = { application: 300, locataire: 500 };
    expect(await registre.reserver(t, 'a', 'x', 300, p)).toHaveProperty('reservation');
    expect(await registre.reserver(t, 'a', 'y', 1, p)).toEqual({ refus: 'QUOTA_APPLICATION' });
    // Le refus d'application n'a pas laissé les octets du locataire incrémentés.
    expect(await usage(t)).toBe(300);
    expect(await registre.reserver(t, 'b', 'z', 200, p)).toHaveProperty('reservation');
    expect(await registre.reserver(t, 'c', 'w', 1, p)).toEqual({ refus: 'QUOTA_LOCATAIRE' });
    expect(await usage(t)).toBe(500);
  });

  it('DAT-12 : libération idempotente ; confirmation à la taille réelle ; un autre locataire n’est pas touché', async () => {
    const t = await locataire();
    const autre = await locataire();
    const p = { application: 1000, locataire: 1000 };
    const a = await registre.reserver(t, 'a', 'x', 400, p);
    const b = await registre.reserver(autre, 'a', 'x', 400, p);
    if (!('reservation' in a) || !('reservation' in b)) throw new Error('refus');
    expect(await registre.confirmer(a.reservation, 401)).toBe(false); // plus que réservé
    expect(await registre.confirmer(a.reservation, 400)).toBe(true);
    expect(await registre.confirmer(a.reservation, 400)).toBe(false); // déjà confirmée
    await registre.liberer(a.reservation);
    await registre.liberer(a.reservation);
    expect(await usage(t)).toBe(0);
    expect(await usage(autre)).toBe(400);
    expect(await registre.confirmer(a.reservation, 10)).toBe(false);
  });

  it('DAT-12 : l’application ne peut pas écrire un usage arbitraire hors réservation (droits de la table)', async () => {
    const t = await locataire();
    await expect(pool.query('DELETE FROM reservations_stockage WHERE organisation_id = $1', [t])).rejects.toThrow(
      /permission/,
    );
    await expect(
      pool.query("UPDATE reservations_stockage SET cle = 'autre' WHERE organisation_id = $1", [t]),
    ).rejects.toThrow(/permission/);
  });
});
