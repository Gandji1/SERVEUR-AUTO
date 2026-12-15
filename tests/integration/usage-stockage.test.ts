/**
 * T2-08 / DAT-12 — usage du stockage tenu par le serveur et réservé de façon atomique, sur la VRAIE base
 * (migration 0030). Aucune valeur d'usage n'est fournie par l'appelant ; le plafond du locataire couvre toutes
 * ses applications (donc tous ses compartiments).
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegistreUsagePg } from '../../apps/api/src/donnees/usage-stockage.js';
import {
  cleQuarantaineDe,
  demanderEnvoi,
  promouvoir,
  purgerReservationsAbandonnees,
  tourPurgeReservations,
  type DepotQuarantaine,
} from '../../apps/api/src/domaine/envoi-presigne.js';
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
    // Une réservation CONFIRMEE désigne un objet servi : sans suppression réelle de l'objet, elle ne se libère pas.
    expect(await registre.liberer(a.reservation)).toBe(false);
    expect(await usage(t)).toBe(400);
    expect(await registre.liberer(a.reservation, true)).toBe(true);
    expect(await registre.liberer(a.reservation, true)).toBe(false);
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

describe('DAT-11 et DAT-12 — promotion liée à la réservation, idempotente, purgée (registre PostgreSQL réel)', () => {
  const depot = (): DepotQuarantaine & { m: Map<string, Uint8Array> } => {
    const m = new Map<string, Uint8Array>();
    return {
      m,
      deposer: (c, o) => {
        m.set(c, o);
        return Promise.resolve();
      },
      lire: (c) => Promise.resolve(m.get(c) ?? null),
      taille: (c) => Promise.resolve(m.get(c)?.length ?? null),
      supprimer: (c) => {
        m.delete(c);
        return Promise.resolve();
      },
    };
  };
  const PNG = (n: number, remplissage = 0): Uint8Array => {
    const o = new Uint8Array(n).fill(remplissage);
    o.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return o;
  };
  const sain = { analyser: () => Promise.resolve({ etat: 'sain' as const }) };
  const acces = {
    base: 'http://127.0.0.1:1',
    region: 'souverain',
    compartimentQuarantaine: 'q-x',
    cleQuarantaine: { id: 'GK1', secret: 's'.repeat(64) },
  };
  const envoi = async (t: string, cle: string, taille: number, o: object = {}) => {
    const e = await demanderEnvoi({
      registre,
      acces,
      locataire: t,
      application: 'app',
      cle,
      typeDeclare: 'image/png',
      taille,
      fichierOctets: 1_000_000,
      plafonds: { application: 1_000_000, locataire: 1_000_000 },
      ...o,
    });
    if ('refus' in e) throw new Error(JSON.stringify(e));
    return e;
  };
  const promo = (t: string, reservation: string, q: DepotQuarantaine, s: DepotQuarantaine) =>
    promouvoir({
      registre,
      quarantaine: q,
      servi: s,
      analyseur: sain,
      locataire: t,
      application: 'app',
      reservation,
      fichierOctets: 1_000_000,
    });

  it('DAT-11 : promotion IDEMPOTENTE — rejouée après confirmation (même avec un dépôt rejoué en quarantaine), elle ne supprime pas l’objet servi et ne rend pas le quota', async () => {
    const t = await locataire();
    const q = depot();
    const s = depot();
    const e = await envoi(t, 'm/a.png', 1000);
    q.m.set(e.cleQuarantaine, PNG(1000, 1));
    expect(await promo(t, e.reservation, q, s)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/a.png')?.[9]).toBe(1);
    expect(await usage(t)).toBe(1000);
    // Rejeu : l'URL PUT (300 s) sert encore, le client redépose d'autres octets, puis rappelle la promotion.
    q.m.set(e.cleQuarantaine, PNG(1000, 2));
    expect(await promo(t, e.reservation, q, s)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/a.png')?.[9], 'l’objet servi a été remplacé ou supprimé').toBe(1);
    expect(q.m.size, 'le dépôt rejoué est resté en quarantaine').toBe(0);
    expect(await usage(t), 'le quota a été rendu').toBe(1000);
    // Conséquence : un second envoi de 1000 sous un plafond de 1500 reste refusé (1000 sont servis).
    expect(
      await demanderEnvoi({
        registre,
        acces,
        locataire: t,
        application: 'app',
        cle: 'm/b.png',
        typeDeclare: 'image/png',
        taille: 1000,
        fichierOctets: 4096,
        plafonds: { application: 1500, locataire: 1500 },
      }),
    ).toMatchObject({ refus: { code: 'QUOTA_LOCATAIRE' } });
  });

  it('DAT-11 : la clé servie vient de la RÉSERVATION — une promotion ne peut pas écraser un autre objet, ni sous une autre clé fournie, ni sous le compte d’un autre locataire', async () => {
    const t = await locataire();
    const autre = await locataire();
    const q = depot();
    const s = depot();
    s.m.set('m/victime.png', PNG(500, 7));
    const e = await envoi(t, 'm/mien.png', 1000);
    q.m.set(e.cleQuarantaine, PNG(1000, 3));
    // Un appelant qui ajoute cle / type / taille à la demande (champs supprimés de l'interface) n'y change rien.
    const demande = {
      registre,
      quarantaine: q,
      servi: s,
      analyseur: sain,
      locataire: t,
      application: 'app',
      reservation: e.reservation,
      fichierOctets: 1_000_000,
      cle: 'm/victime.png',
      typeDeclare: 'text/plain',
      tailleReservee: 1,
    };
    expect(await promouvoir(demande)).toEqual({ type: 'image/png', chiffre: false });
    expect(s.m.get('m/victime.png')?.[9], 'la victime a été écrasée').toBe(7);
    expect(s.m.get('m/mien.png')?.[9]).toBe(3);
    // Réservation d'un autre locataire : inconnue, rien n'est touché.
    const e2 = await envoi(t, 'm/deux.png', 1000);
    q.m.set(e2.cleQuarantaine, PNG(1000, 4));
    expect(await promo(autre, e2.reservation, q, s)).toMatchObject({ refus: { code: 'RESERVATION_INCONNUE' } });
    expect(q.m.has(e2.cleQuarantaine)).toBe(true);
    expect(await usage(t)).toBe(2000);
  });

  it('DAT-12 : une réservation CONFIRMEE ne rend son quota que si l’objet est réellement supprimé ; un refus après coup ne libère rien', async () => {
    const t = await locataire();
    const q = depot();
    const s = depot();
    const e = await envoi(t, 'm/c.png', 1000);
    q.m.set(e.cleQuarantaine, PNG(1000));
    await promo(t, e.reservation, q, s);
    expect(await registre.liberer(e.reservation)).toBe(false);
    expect(await usage(t)).toBe(1000);
    s.m.delete('m/c.png');
    expect(await registre.liberer(e.reservation, true)).toBe(true);
    expect(await usage(t)).toBe(0);
  });

  it('DAT-12 : purge des réservations abandonnées à horloge injectée — quota rendu, quarantaine vidée, confirmées intactes', async () => {
    const t = await locataire();
    const q = depot();
    const s = depot();
    const t0 = new Date('2026-12-14T10:00:00Z');
    const abandonnee = await envoi(t, 'm/abandon.png', 400, { maintenant: t0, echeanceMs: 3_600_000 });
    const recente = await envoi(t, 'm/recente.png', 300, {
      maintenant: new Date(t0.getTime() + 1_800_000),
      echeanceMs: 3_600_000,
    });
    const confirmee = await envoi(t, 'm/ok.png', 200, { maintenant: t0, echeanceMs: 3_600_000 });
    q.m.set(abandonnee.cleQuarantaine, PNG(400));
    q.m.set(confirmee.cleQuarantaine, PNG(200));
    await promo(t, confirmee.reservation, q, s);
    expect(await usage(t)).toBe(900);
    const dep = (): DepotQuarantaine => q;
    // Avant l'échéance : rien n'est purgé.
    expect(await purgerReservationsAbandonnees(registre, dep, new Date(t0.getTime() + 3_599_000))).toEqual([]);
    expect(await usage(t)).toBe(900);
    // Après l'échéance de la première seulement.
    const evts: string[] = [];
    const p = await purgerReservationsAbandonnees(registre, dep, new Date(t0.getTime() + 3_600_000), (x) =>
      evts.push(x.evenement),
    );
    expect(p).toEqual([{ reservation: abandonnee.reservation, cle: 'm/abandon.png' }]);
    expect(evts).toEqual(['ENVOI_ABANDONNE']);
    expect(await usage(t), 'le quota de la réservation abandonnée n’est pas rendu').toBe(500);
    expect(q.m.has(abandonnee.cleQuarantaine), 'la quarantaine n’a pas été vidée').toBe(false);
    expect(s.m.has('m/ok.png')).toBe(true);
    // Idempotent ; la promotion d'une réservation purgée est refusée et ne sert rien.
    expect(await purgerReservationsAbandonnees(registre, dep, new Date(t0.getTime() + 3_600_000))).toEqual([]);
    q.m.set(abandonnee.cleQuarantaine, PNG(400));
    expect(await promo(t, abandonnee.reservation, q, s)).toMatchObject({ refus: { code: 'RESERVATION_CLOSE' } });
    expect(s.m.has('m/abandon.png')).toBe(false);
    expect(await usage(t)).toBe(500);
    // Une réservation récente n'est purgée qu'à son échéance.
    expect(await purgerReservationsAbandonnees(registre, dep, new Date(t0.getTime() + 5_400_000))).toHaveLength(1);
    expect(await usage(t)).toBe(200);
    expect(cleQuarantaineDe(recente.reservation)).toBe(recente.cleQuarantaine);
  });

  it('DAT-12 : le tour de purge ne lève jamais — une panne du registre part en alerte, le tour suivant réessaie', async () => {
    const alertes: string[] = [];
    const casse = Object.create(registre, {
      purgerExpirees: { value: () => Promise.reject(new Error('base injoignable')) },
    }) as RegistreUsagePg;
    const r = await tourPurgeReservations(
      casse,
      () => depot(),
      () => new Date(),
      (m) => alertes.push(m),
    );
    expect(r).toBeNull();
    expect(alertes).toEqual(['stockage : purge des réservations en échec']);
  });
});
