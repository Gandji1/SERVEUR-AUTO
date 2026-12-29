/**
 * T5-06 — FIN-01 (plans tarifaires versionnés), FIN-02 (relevé → facture, taxes configurables, immuabilité, avoirs),
 * FIN-03 (relances graduées, suspension sans destruction), FIN-04 (paiements saisis à la main, connecteur désactivé),
 * FIN-06 (export comptable). PostgreSQL réel ; aucune valeur de production (devise, taux, prix et délais d'essai).
 */
import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  emettreAvoir,
  emettreFacture,
  listerFactures,
  lireFacture,
  periodeDuMois,
  type VueFacture,
} from '../../apps/api/src/domaine/facturation.js';
import { cellule, exportComptableCsv } from '../../apps/api/src/domaine/facturation-export.js';
import {
  calculerTaxes,
  diviserArrondi,
  formaterMontant,
  montantLigne,
} from '../../apps/api/src/domaine/facturation-montants.js';
import {
  annulerPaiement,
  enregistrerPaiement,
  executerRelances,
  exigerConnecteur,
  suppressionPermise,
  validerPaiement,
} from '../../apps/api/src/domaine/facturation-paiements.js';
import {
  planEnVigueur,
  publierParametres,
  publierPlan,
  validerParametres,
  validerPlan,
} from '../../apps/api/src/domaine/facturation-tarifs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import {
  configurerFacturation,
  ctx,
  debutDe,
  locataireMesure,
  moisPasse,
  PARAMETRES_ESSAI,
  PRIX_ESSAI,
  preparerPlateforme,
  type BancFacturation,
} from './facturation-banc.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let plateforme: BancFacturation['plateforme'];
const x = ctx();
const MOIS = moisPasse(3);
const JOUR = 86_400_000;

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  plateforme = await preparerPlateforme(pool);
  await configurerFacturation(pool);
}, 120_000);
afterAll(async () => {
  await fermer();
});

const code = async (p: Promise<unknown>): Promise<string> => ((await p.catch((e: unknown) => e)) as ErreurMetier).code;
async function facture(mois = MOIS, classe: 'statique' | 'bronze' | 'argent' | 'or' = 'bronze'): Promise<VueFacture> {
  const l = await locataireMesure(pool, plateforme, mois, classe);
  return (await emettreFacture(pool, x, l.organisationId, mois)).facture;
}

describe('FIN-01, FIN-02 — arithmétique monétaire exacte', () => {
  it('FIN-02 : arrondi à la moitié supérieure, ligne par ligne, en entiers (exemples vérifiés à la main)', () => {
    expect(diviserArrondi(5n, 2n)).toBe(3n);
    expect(diviserArrondi(4n, 2n)).toBe(2n);
    expect(diviserArrondi(1n, 3n)).toBe(0n);
    expect(diviserArrondi(2n, 3n)).toBe(1n);
    // 1 Gio de mémoire à 2 000 XOF le Gio-mois, 0 décimale : 2 000 ; 500 millicœurs à 8 000 le cœur-mois : 4 000.
    expect(montantLigne('memoire', 2n ** 30n, 2_000_000_000n, 0)).toBe(2000n);
    expect(montantLigne('processeur', 500n, 8_000_000_000n, 0)).toBe(4000n);
    // Deux décimales : 1,5 Gio de trafic à 0,15 € → 0,225 € arrondi à 0,23 €.
    expect(montantLigne('trafic', 3n * 2n ** 29n, 150_000n, 2)).toBe(23n);
    expect(montantLigne('trafic', 0n, 150_000n, 2)).toBe(0n);
    expect(() => diviserArrondi(-1n, 2n)).toThrow(RangeError);
  });

  it('FIN-02 : taxes configurables, calculées sur le total hors taxes, arrondi à la moitié supérieure', () => {
    const t = calculerTaxes(7650n, [
      { code: 'TVA', libelle: 'Taxe', taux_pb: 1800 },
      { code: 'AUTRE', libelle: 'Autre', taux_pb: 125 },
    ]);
    expect(t.map((l) => [l.code, l.base, l.montant])).toEqual([
      ['TVA', 7650, 1377],
      ['AUTRE', 7650, 96],
    ]);
    expect(calculerTaxes(100n, [])).toEqual([]);
    expect(formaterMontant(-1234, 2)).toBe('-12.34');
    expect(formaterMontant(5, 3)).toBe('0.005');
    expect(formaterMontant(120, 0)).toBe('120');
  });

  it('FIN-02 : propriétés — le montant d’une ligne est monotone en la mesure et en le prix, jamais négatif, et exact à ±1 unité', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.integer({ min: 0, max: 3 }),
        (mesure, prix, dec) => {
          const a = montantLigne('stockage', mesure, prix, dec);
          const b = montantLigne('stockage', mesure + 1n, prix, dec);
          const c = montantLigne('stockage', mesure, prix + 1n, dec);
          const exact = (mesure * prix * 10n ** BigInt(dec)) / (2n ** 30n * 1_000_000n);
          return a >= 0n && b >= a && c >= a && a - exact <= 1n && a >= exact;
        },
      ),
    );
  });
});

describe('FIN-01 — plans tarifaires par classe, versionnés', () => {
  it('FIN-01 : une nouvelle version prend effet à sa date ; l’ancienne reste lisible ; les cinq ressources sont obligatoires', async () => {
    const v1 = await planEnVigueur(pool, 'argent', new Date());
    expect(v1).toMatchObject({ classe: 'argent', version: 1 });
    expect(v1?.prix).toEqual(PRIX_ESSAI.argent);
    const effet = new Date(Date.now() + 10 * JOUR);
    await transaction(pool, (c) =>
      publierPlan(
        c,
        x,
        { classe: 'argent', libelle: 'v2', effetLe: effet, prix: { ...PRIX_ESSAI.argent, memoire: 4_000_000_000 } },
        new Date(),
      ),
    );
    expect((await planEnVigueur(pool, 'argent', new Date()))?.version).toBe(1);
    expect((await planEnVigueur(pool, 'argent', new Date(effet.getTime() + 1)))?.version).toBe(2);
    expect((await planEnVigueur(pool, 'argent', new Date(effet.getTime() + 1)))?.prix.memoire).toBe(4_000_000_000);
    expect(() => validerPlan({ classe: 'argent', libelle: 'x', prix: { processeur: 1 } })).toThrow(
      'corps de requête invalide',
    );
    expect(() => validerPlan({ classe: 'platine', libelle: 'x', prix: PRIX_ESSAI.or })).toThrow();
    expect(() => validerPlan({ classe: 'or', libelle: 'x', prix: { ...PRIX_ESSAI.or, memoire: -1 } })).toThrow();
    expect(() => validerPlan({ classe: 'or', libelle: 'x', prix: { ...PRIX_ESSAI.or, extra: 1 } })).toThrow();
  });

  it('FIN-01 : un plan antidaté ou antérieur au précédent est refusé (les périodes facturées ne changent pas de tarif)', async () => {
    const passe = new Date(Date.now() - 20 * JOUR);
    expect(
      await code(
        transaction(pool, (c) =>
          publierPlan(c, x, { classe: 'or', libelle: 'passé', effetLe: passe, prix: PRIX_ESSAI.or }, new Date()),
        ),
      ),
    ).toBe('BILLING_PLAN_BACKDATED');
    expect(
      await code(
        transaction(pool, (c) =>
          publierPlan(
            c,
            x,
            { classe: 'or', libelle: 'avant', effetLe: new Date('2019-01-01T00:00:00Z'), prix: PRIX_ESSAI.or },
            new Date('2019-01-01T00:00:00Z'),
          ),
        ),
      ),
    ).toBe('BILLING_PLAN_ORDER');
  });

  it('FIN-01 : une version publiée ne se modifie pas, ne se supprime pas et ne reçoit pas de prix après coup (même pour le propriétaire)', async () => {
    await expect(
      proprietaire.query("UPDATE plans_tarifaires SET libelle = 'autre' WHERE classe = 'or'"),
    ).rejects.toThrow('immuable');
    await expect(
      proprietaire.query("UPDATE plans_tarifaires_prix SET prix_micro = 1 WHERE ressource = 'memoire'"),
    ).rejects.toThrow('immuable');
    await expect(proprietaire.query('DELETE FROM plans_tarifaires_prix')).rejects.toThrow('immuable');
    await expect(proprietaire.query('TRUNCATE plans_tarifaires CASCADE')).rejects.toThrow('immuable');
    const p = await planEnVigueur(pool, 'or', new Date());
    await expect(
      proprietaire.query(
        "INSERT INTO plans_tarifaires_prix (plan_id, ressource, unite, prix_micro) VALUES ($1, 'trafic', 'gio', 1)",
        [p?.id],
      ),
    ).rejects.toThrow("ne s'ajoute qu'à la création");
    // L'unité est imposée par la ressource.
    await expect(
      proprietaire.query(
        "INSERT INTO plans_tarifaires_prix (plan_id, ressource, unite, prix_micro) VALUES ($1, 'trafic', 'coeur_mois', 1)",
        [p?.id],
      ),
    ).rejects.toThrow();
  });

  it('FIN-02 : paramètres versionnés — devise et décimales figées après la première facture, ordre des délais, taux borné', async () => {
    await facture(moisPasse(4));
    expect(
      await code(
        transaction(pool, (c) =>
          publierParametres(c, x, { ...PARAMETRES_ESSAI, devise: 'EUR', decimales: 2 }, new Date()),
        ),
      ),
    ).toBe('BILLING_CURRENCY_LOCKED');
    expect(() =>
      validerParametres({ ...PARAMETRES_ESSAI, taxes: [{ code: 'TVA', libelle: 'x', taux_pb: 10_001 }] }),
    ).toThrow();
    expect(() => validerParametres({ ...PARAMETRES_ESSAI, devise: 'xof' })).toThrow();
    expect(() =>
      validerParametres({
        ...PARAMETRES_ESSAI,
        taxes: [
          { code: 'T', libelle: 'a', taux_pb: 1 },
          { code: 'T', libelle: 'b', taux_pb: 2 },
        ],
      }),
    ).toThrow();
    expect(
      await code(
        transaction(pool, (c) =>
          publierParametres(c, x, { ...PARAMETRES_ESSAI, rappelJours: 10, preavisJours: 5 }, new Date()),
        ),
      ),
    ).toBe('VALIDATION_FAILED');
    // La base refuse aussi une structure de taxe hors forme, même écrite en SQL direct.
    await expect(
      proprietaire.query(
        `INSERT INTO parametres_facturation (version, devise, decimales, taxes, mentions, echeance_jours, rappel_jours, preavis_jours,
           limitation_jours, suspension_jours, suppression_jours, cree_par, effet_le)
         VALUES (99, 'XOF', 0, '[{"code":"TVA","taux_pb":99999}]', '[]', 1, 0, 0, 0, 0, 1, 'essai', now())`,
      ),
    ).rejects.toThrow();
    const v = await publierParametresVersionSuivante();
    expect(v).toBeGreaterThan(1);
  });
});
async function publierParametresVersionSuivante(): Promise<number> {
  const p = await transaction(pool, (c) =>
    publierParametres(
      c,
      x,
      { ...PARAMETRES_ESSAI, taxes: [{ code: 'TVA', libelle: 'Taxe essai', taux_pb: 1800 }] },
      new Date(),
    ),
  );
  return p.version;
}

describe('FIN-02 — relevé clos → facture', () => {
  it('FIN-02 : le relevé du mois est tarifé ligne par ligne avec le plan de la classe : 7 650 hors taxes, 1 377 de taxe, 9 027 toutes taxes comprises', async () => {
    const f = await facture();
    expect(f.lignes.map((l) => [l.ressource, l.classe, l.planVersion, l.mesure, l.prixMicro, l.montantHt])).toEqual([
      ['memoire', 'bronze', 1, 2 ** 30, 2_000_000_000, 2000],
      ['processeur', 'bronze', 1, 500, 8_000_000_000, 4000],
      ['stockage', 'bronze', 1, 2 * 2 ** 30, 600_000_000, 1200],
      ['trafic', 'bronze', 1, 3 * 2 ** 30, 150_000_000, 450],
    ]);
    expect([f.totalHt, f.totalTaxes, f.totalTtc]).toEqual([7650, 1377, 9027]);
    expect(f.taxes).toEqual([{ code: 'TVA', libelle: 'Taxe essai', taux_pb: 1800, base: 7650, montant: 1377 }]);
    expect(f.mentions).toEqual(['Mention légale d’essai']);
    expect(f.devise).toBe('XOF');
    expect(f.numero).toMatch(/^FAC-MERE-\d{6}$/);
    expect(f.statut).toBe('impayee');
    expect(f.solde).toBe(9027);
    const { debut, fin } = periodeDuMois(MOIS);
    expect([f.periodeDebut.getTime(), f.periodeFin.getTime()]).toEqual([debut.getTime(), fin.getTime()]);
    expect(f.echeanceLe.getTime() - f.emiseLe.getTime()).toBeGreaterThan(29 * JOUR);
    // Le relevé d'usage est conservé avec la facture (une ligne par application et grandeur).
    const rel = await pool.query(
      'SELECT count(*)::int AS n FROM releves_usage_lignes l JOIN factures f ON f.releve_id = l.releve_id WHERE f.id = $1',
      [f.id],
    );
    expect(rel.rows[0]).toEqual({ n: 4 });
  });

  it('FIN-02 : la facture est une copie — republier les paramètres ou un plan ne change pas une facture émise', async () => {
    const f = await facture(moisPasse(5));
    await transaction(pool, (c) =>
      publierParametres(
        c,
        x,
        { ...PARAMETRES_ESSAI, taxes: [{ code: 'TVA', libelle: 'Nouveau', taux_pb: 500 }], mentions: ['autre'] },
        new Date(),
      ),
    );
    const relue = await lireFacture(pool, f.id);
    expect(relue?.taxes).toEqual(f.taxes);
    expect(relue?.mentions).toEqual(f.mentions);
    expect(relue?.totalTtc).toBe(f.totalTtc);
    // Une émission postérieure applique la version courante des paramètres.
    const g = await facture(moisPasse(6));
    expect(g.parametresVersion).toBeGreaterThan(f.parametresVersion);
    expect(g.taxes[0]).toMatchObject({ taux_pb: 500, montant: 383 });
    // Retour aux paramètres d'essai pour la suite (la facture d'essai type fait 7 650 + 18 %).
    await publierParametresVersionSuivante();
  });

  it('FIN-01 : le plan en vigueur au DÉBUT du mois s’applique ; une version publiée plus tard ne retarife pas le mois', async () => {
    const m2 = moisPasse(8);
    const m1 = moisPasse(9);
    await transaction(pool, (c) =>
      publierPlan(
        c,
        x,
        {
          classe: 'bronze',
          libelle: 'v2',
          effetLe: debutDe(m2),
          prix: { ...PRIX_ESSAI.bronze, memoire: 4_000_000_000 },
        },
        debutDe(m2),
      ),
    );
    const avant = await facture(m1);
    const apres = await facture(m2);
    expect(avant.lignes.find((l) => l.ressource === 'memoire')).toMatchObject({ planVersion: 1, montantHt: 2000 });
    expect(apres.lignes.find((l) => l.ressource === 'memoire')).toMatchObject({ planVersion: 2, montantHt: 4000 });
  });

  it('FIN-02 : le trafic est CUMULÉ sur le mois ; mémoire, processeur et stockage sont des MOYENNES des échantillons', async () => {
    const l = await locataireMesure(pool, plateforme, moisPasse(10));
    for (const v of [3 * 2 ** 30, 2 ** 30]) {
      await pool.query(
        `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source)
         VALUES ($1, $2, 'memoire', 'octet', $3, $4, $4, 'essai-bis'), ($1, $2, 'trafic', 'octet', $3, $4, $4, 'essai-bis')`,
        [
          l.organisationId,
          l.application,
          v,
          new Date(debutDe(moisPasse(10)).getTime() + (v === 2 ** 30 ? 5 : 6) * JOUR),
        ],
      );
    }
    const f = (await emettreFacture(pool, x, l.organisationId, moisPasse(10))).facture;
    // mémoire : (1 + 3 + 1) / 3 Gio = 1,666… → 1 Gio × 2 000 arrondi sur l'octet moyen entier ; trafic : 3 + 3 + 1 = 7 Gio × 150.
    expect(f.lignes.find((g) => g.ressource === 'trafic')).toMatchObject({ mesure: 7 * 2 ** 30, montantHt: 1050 });
    expect(f.lignes.find((g) => g.ressource === 'memoire')?.mesure).toBe(Math.round((5 * 2 ** 30) / 3));
  });

  it('FIN-02 : une facture émise est IMMUABLE — modification, suppression, vidage, ligne ajoutée après coup : refusés, même au propriétaire', async () => {
    const f = await facture(moisPasse(11));
    for (const sql of [
      `UPDATE factures SET total_ht = 1 WHERE id = '${f.id}'`,
      `UPDATE factures_lignes SET montant_ht = 0 WHERE facture_id = '${f.id}'`,
      `DELETE FROM factures WHERE id = '${f.id}'`,
      `DELETE FROM factures_lignes WHERE facture_id = '${f.id}'`,
      'TRUNCATE factures CASCADE',
      `UPDATE releves_usage_lignes SET moyenne = 0 WHERE releve_id = (SELECT releve_id FROM factures WHERE id = '${f.id}')`,
    ]) {
      await expect(proprietaire.query(sql), sql).rejects.toThrow('immuable');
      await expect(pool.query(sql), sql).rejects.toThrow(/immuable|permission denied/);
    }
    await expect(
      proprietaire.query(
        "INSERT INTO factures_lignes (facture_id, rang, application, classe, ressource, plan_version, unite, mesure, prix_micro, montant_ht, libelle) VALUES ($1, 99, 'a', 'bronze', 'trafic', 1, 'gio', 1, 1, 1, 'ajout')",
        [f.id],
      ),
    ).rejects.toThrow("ne s'ajoute qu'à la création");
    expect((await lireFacture(pool, f.id))?.totalHt).toBe(f.totalHt);
  });

  it('FIN-02 : le déséquilibre d’une facture (lignes ≠ total, taxes détaillées ≠ total des taxes) est refusé à la validation par la base', async () => {
    const l = await locataireMesure(pool, plateforme, moisPasse(12));
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const rel = await c.query<{ id: string }>(
        "INSERT INTO releves_usage (organisation_id, periode_debut, periode_fin) VALUES ($1, $2::timestamptz, $2::timestamptz + interval '1 month') RETURNING id",
        [l.organisationId, `${moisPasse(12)}-01T00:00:00Z`],
      );
      const fa = await c.query<{ id: string }>(
        `INSERT INTO factures (organisation_id, releve_id, serie, periode_debut, periode_fin, devise, decimales, parametres_version, taxes, mentions,
           total_ht, total_taxes, total_ttc, echeance_le, emise_par)
         VALUES ($1, $2, 'f-mere', $3::timestamptz, $3::timestamptz + interval '1 month', 'XOF', 0, 1, '[]', '[]', 100, 0, 100, now(), 'essai') RETURNING id`,
        [l.organisationId, rel.rows[0]?.id, `${moisPasse(12)}-01T00:00:00Z`],
      );
      await c.query(
        "INSERT INTO factures_lignes (facture_id, rang, application, classe, ressource, plan_version, unite, mesure, prix_micro, montant_ht, libelle) VALUES ($1, 1, 'a', 'bronze', 'trafic', 1, 'gio', 1, 1, 99, 'lignes 99 pour un total de 100')",
        [fa.rows[0]?.id],
      );
      await expect(c.query('COMMIT')).rejects.toThrow('déséquilibrée');
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  });
});

describe('FIN-02 — avoirs : la correction d’une facture émise', () => {
  it('FIN-02 : un avoir TOTAL rend exactement la facture (hors taxes, taxe, toutes taxes comprises) ; la facture reste intacte ; un second avoir est refusé', async () => {
    const f = await facture(moisPasse(13));
    const a = await transaction(pool, (c) => emettreAvoir(c, x, f.id, { motif: 'erreur de relevé', total: true }));
    expect([a.totalHt, a.totalTaxes, a.totalTtc]).toEqual([f.totalHt, f.totalTaxes, f.totalTtc]);
    expect(a.numero).toMatch(/^AVO-MERE-\d{6}$/);
    const relue = await lireFacture(pool, f.id);
    expect(relue).toMatchObject({ totalTtc: f.totalTtc, credite: f.totalTtc, solde: 0, statut: 'creditee' });
    expect(await code(transaction(pool, (c) => emettreAvoir(c, x, f.id, { motif: 'encore', total: true })))).toBe(
      'BILLING_ALREADY_CREDITED',
    );
    expect(
      await code(
        transaction(pool, (c) =>
          emettreAvoir(c, x, f.id, { motif: 'encore', lignes: [{ libelle: 'x', montantHt: 1 }] }),
        ),
      ),
    ).toBe('CREDIT_EXCEEDS_INVOICE');
  });

  it('FIN-02 : avoirs partiels aux taux de la facture, plafonnés ; l’avoir « total » rend le reliquat exact après un partiel', async () => {
    const f = await facture(moisPasse(14));
    const p = await transaction(pool, (c) =>
      emettreAvoir(c, x, f.id, { motif: 'geste commercial', lignes: [{ libelle: 'remise', montantHt: 1000 }] }),
    );
    expect([p.totalHt, p.totalTaxes, p.totalTtc]).toEqual([1000, 180, 1180]);
    expect(
      await code(
        transaction(pool, (c) =>
          emettreAvoir(c, x, f.id, { motif: 'trop', lignes: [{ libelle: 'x', montantHt: 6651 }] }),
        ),
      ),
    ).toBe('CREDIT_EXCEEDS_INVOICE');
    const reste = await transaction(pool, (c) => emettreAvoir(c, x, f.id, { motif: 'solde', total: true }));
    expect([reste.totalHt, reste.totalTaxes, reste.totalTtc]).toEqual([6650, 1197, 7847]);
    expect(await lireFacture(pool, f.id)).toMatchObject({ credite: f.totalTtc, solde: 0, statut: 'creditee' });
  });

  it('FIN-02 : un locataire n’émet ni ne lit d’avoir sur la facture d’un autre (404) ; un secret dans le motif est refusé par la base (ADM-12)', async () => {
    const f = await facture(moisPasse(15));
    const autre = await locataireMesure(pool, plateforme, moisPasse(15));
    expect(
      await code(transaction(pool, (c) => emettreAvoir(c, x, f.id, { motif: 'x', total: true }, autre.organisationId))),
    ).toBe('INVOICE_NOT_FOUND');
    expect(await lireFacture(pool, f.id, autre.organisationId)).toBeNull();
    await expect(
      transaction(pool, (c) =>
        emettreAvoir(c, x, f.id, {
          motif: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
          total: true,
        }),
      ),
    ).rejects.toThrow('avoirs_sans_secret');
  });
});

describe('FIN-04 — paiements saisis à la main, jamais de connecteur par défaut', () => {
  const pay = (id: string, montant: number, reference: string, mode: 'virement' | 'paiement_mobile' = 'virement') =>
    transaction(pool, (c) => enregistrerPaiement(c, x, id, { montant, mode, reference, recuLe: '2026-12-01' }));

  it('FIN-04 : paiement partiel puis solde ; un dépassement et un doublon (mode + référence) sont refusés ; le statut suit', async () => {
    const f = await facture(moisPasse(16));
    expect((await pay(f.id, 4000, 'VIR-1')).solde).toBe(5027);
    expect((await lireFacture(pool, f.id))?.statut).toBe('partiellement_payee');
    expect(await code(pay(f.id, 4000, 'VIR-1'))).toBe('PAYMENT_DUPLICATE');
    expect(await code(pay(f.id, 5028, 'VIR-2'))).toBe('PAYMENT_EXCEEDS_BALANCE');
    expect((await pay(f.id, 5027, 'MOMO-9', 'paiement_mobile')).solde).toBe(0);
    expect(await lireFacture(pool, f.id)).toMatchObject({ statut: 'payee', paye: 9027, solde: 0 });
    expect(await code(pay(f.id, 1, 'VIR-3'))).toBe('PAYMENT_EXCEEDS_BALANCE');
  });

  it('FIN-04 : l’annulation d’une saisie erronée rend le solde, se fait une fois, et la saisie reste dans l’historique', async () => {
    const f = await facture(moisPasse(17));
    const { id } = await pay(f.id, 9027, 'ERREUR');
    expect((await lireFacture(pool, f.id))?.solde).toBe(0);
    await transaction(pool, (c) => annulerPaiement(c, x, id, 'saisie sur la mauvaise facture'));
    const relue = await lireFacture(pool, f.id);
    expect(relue).toMatchObject({ solde: 9027, paye: 0, statut: 'impayee' });
    expect(relue?.paiements[0]?.annulation?.motif).toBe('saisie sur la mauvaise facture');
    expect(await code(transaction(pool, (c) => annulerPaiement(c, x, id, 'bis')))).toBe('PAYMENT_ALREADY_CANCELLED');
    expect(
      await code(transaction(pool, (c) => annulerPaiement(c, x, '019e0000-0000-7000-8000-000000000000', 'x'))),
    ).toBe('PAYMENT_NOT_FOUND');
    await expect(proprietaire.query('UPDATE paiements SET montant = 1 WHERE id = $1', [id])).rejects.toThrow(
      'immuable',
    );
    await expect(proprietaire.query('DELETE FROM paiements_annulations')).rejects.toThrow('immuable');
  });

  it('FIN-04 : 8 paiements simultanés du solde entier → un seul est accepté (jamais de surpaiement)', async () => {
    const f = await facture(moisPasse(18));
    const r = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => pay(f.id, 9027, `SIM-${String(i)}`)));
    expect(r.filter((e) => e.status === 'fulfilled')).toHaveLength(1);
    expect(await lireFacture(pool, f.id)).toMatchObject({ paye: 9027, solde: 0 });
  });

  it('FIN-04 : un avoir réduit le solde payable ; le paiement est plafonné au solde après avoir', async () => {
    const f = await facture(moisPasse(19));
    await transaction(pool, (c) =>
      emettreAvoir(c, x, f.id, { motif: 'remise', lignes: [{ libelle: 'remise', montantHt: 1000 }] }),
    );
    expect(await code(pay(f.id, 9027, 'TROP'))).toBe('PAYMENT_EXCEEDS_BALANCE');
    expect((await pay(f.id, 7847, 'OK')).solde).toBe(0);
  });

  it('FIN-04 : la saisie est validée (montant entier ≥ 1, mode connu, date réelle) ; le connecteur de paiement en ligne est DÉSACTIVÉ par défaut (501)', () => {
    expect(() => validerPaiement({ montant: 0, mode: 'virement', reference: 'a', recuLe: '2026-01-01' })).toThrow();
    expect(() => validerPaiement({ montant: 1.5, mode: 'virement', reference: 'a', recuLe: '2026-01-01' })).toThrow();
    expect(() => validerPaiement({ montant: 1, mode: 'carte', reference: 'a', recuLe: '2026-01-01' })).toThrow();
    expect(() => validerPaiement({ montant: 1, mode: 'virement', reference: 'a', recuLe: '2026-02-30' })).toThrow();
    expect(() => validerPaiement({ montant: 1, mode: 'virement', reference: '', recuLe: '2026-01-01' })).toThrow();
    expect(() =>
      validerPaiement({ montant: 1, mode: 'virement', reference: 'a', recuLe: '2026-01-01', carte: '4111' }),
    ).toThrow();
    try {
      exigerConnecteur(undefined);
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ code: 'PAYMENT_CONNECTOR_DISABLED', statut: 501 });
    }
  });
});

describe('FIN-03 — impayés : rappel, préavis, limitation, suspension SANS destruction', () => {
  it('FIN-03 : les étapes suivent les délais paramétrés, une par une ; la suspension est celle d’ADM-08 et ne détruit rien', async () => {
    const l = await locataireMesure(pool, plateforme, moisPasse(20));
    const f = (await emettreFacture(pool, x, l.organisationId, moisPasse(20))).facture;
    const ech = f.echeanceLe.getTime();
    const run = async (jours: number) =>
      (await executerRelances(pool, x, new Date(ech + jours * JOUR))).enregistrees.filter((r) => r.factureId === f.id);
    expect(await run(-1)).toEqual([]);
    expect((await run(0)).map((r) => r.etape)).toEqual(['rappel']);
    expect(await run(0)).toEqual([]);
    expect((await run(7)).map((r) => [r.etape, r.effet])).toEqual([['preavis', 'enregistree']]);
    // Traitement interrompu 30 jours : on ne saute pas à la suspension ; la limitation est due et permise, pas la suspension.
    expect((await run(30)).map((r) => [r.etape, r.effet])).toEqual([['limitation', 'limitation_non_disponible']]);
    const avant = await pool.query(
      'SELECT (SELECT count(*) FROM applications WHERE organisation_id = $1)::int AS apps, (SELECT count(*) FROM mesures_consommation WHERE organisation_id = $1)::int AS mesures',
      [l.organisationId],
    );
    expect((await pool.query('SELECT etat FROM organisations WHERE id = $1', [l.organisationId])).rows[0]).toEqual({
      etat: 'ACTIVE',
    });
    expect(await run(36)).toEqual([]);
    expect((await run(37)).map((r) => [r.etape, r.effet])).toEqual([['suspension', 'suspension_appliquee']]);
    expect((await pool.query('SELECT etat FROM organisations WHERE id = $1', [l.organisationId])).rows[0]).toEqual({
      etat: 'SUSPENDUE',
    });
    expect(
      (await pool.query('SELECT etat FROM applications WHERE organisation_id = $1', [l.organisationId])).rows,
    ).toEqual([{ etat: 'SUSPENDUE' }]);
    // ADM-08 : rien n'est détruit (applications, mesures, factures) ; la suspension est enregistrée avec son motif.
    expect(
      await pool.query(
        'SELECT (SELECT count(*) FROM applications WHERE organisation_id = $1)::int AS apps, (SELECT count(*) FROM mesures_consommation WHERE organisation_id = $1)::int AS mesures',
        [l.organisationId],
      ),
    ).toMatchObject({ rows: [avant.rows[0]] });
    expect(
      (
        await pool.query<{ motif: string }>('SELECT motif FROM suspensions_locataire WHERE organisation_id = $1', [
          l.organisationId,
        ])
      ).rows[0]?.motif,
    ).toContain(f.numero);
    // Rejouable : plus rien à faire ; l'ordre des étapes est conservé.
    expect(await run(200)).toEqual([]);
    const etapes = await pool.query<{ etape: string }>('SELECT etape FROM relances WHERE facture_id = $1 ORDER BY id', [
      f.id,
    ]);
    expect(etapes.rows.map((r) => r.etape)).toEqual(['rappel', 'preavis', 'limitation', 'suspension']);
  });

  it('FIN-03 : une facture soldée n’est jamais relancée ; un paiement entre deux étapes arrête la suite', async () => {
    const f = await facture(moisPasse(21));
    const ech = f.echeanceLe.getTime();
    await executerRelances(pool, x, new Date(ech));
    await transaction(pool, (c) =>
      enregistrerPaiement(c, x, f.id, { montant: 9027, mode: 'virement', reference: 'SOLDE', recuLe: '2026-12-01' }),
    );
    const r = await executerRelances(pool, x, new Date(ech + 300 * JOUR));
    expect(r.enregistrees.filter((e) => e.factureId === f.id)).toEqual([]);
    expect((await pool.query('SELECT etape FROM relances WHERE facture_id = $1', [f.id])).rows).toEqual([
      { etape: 'rappel' },
    ]);
  });

  it('FIN-03 : une première évaluation très tardive n’enregistre que le rappel (aucun saut à la suspension)', async () => {
    const f = await facture(moisPasse(22));
    const r = await executerRelances(pool, x, new Date(f.echeanceLe.getTime() + 400 * JOUR));
    expect(r.enregistrees.filter((e) => e.factureId === f.id).map((e) => e.etape)).toEqual(['rappel']);
    expect((await pool.query('SELECT etat FROM organisations WHERE id = $1', [f.organisationId])).rows[0]).toEqual({
      etat: 'ACTIVE',
    });
  });

  it('FIN-03 : jamais de suppression avant le délai contractuel — la garde refuse tant que le locataire n’est pas suspendu depuis assez longtemps', async () => {
    const l = await locataireMesure(pool, plateforme, moisPasse(23));
    const f = (await emettreFacture(pool, x, l.organisationId, moisPasse(23))).facture;
    const ech = f.echeanceLe.getTime();
    expect(await suppressionPermise(pool, l.organisationId, new Date(ech + 1000 * JOUR))).toBe(false);
    for (const j of [0, 7, 14, 21]) await executerRelances(pool, x, new Date(ech + j * JOUR));
    expect((await pool.query('SELECT etat FROM organisations WHERE id = $1', [l.organisationId])).rows[0]).toEqual({
      etat: 'SUSPENDUE',
    });
    const dejaSuspendu = Date.now();
    expect(await suppressionPermise(pool, l.organisationId, new Date(dejaSuspendu + 89 * JOUR))).toBe(false);
    expect(await suppressionPermise(pool, l.organisationId, new Date(dejaSuspendu + 91 * JOUR))).toBe(true);
    await transaction(pool, (c) =>
      enregistrerPaiement(c, x, f.id, { montant: 9027, mode: 'virement', reference: 'SOLDE', recuLe: '2026-12-01' }),
    );
    expect(await suppressionPermise(pool, l.organisationId, new Date(dejaSuspendu + 500 * JOUR))).toBe(false);
  });
});

describe('FIN-06 — export comptable CSV', () => {
  it('FIN-06 : une ligne par pièce (facture, avoir négatif, paiement, annulation), montants décimaux, CRLF, onze colonnes', async () => {
    const f = await facture(moisPasse(24));
    await transaction(pool, (c) =>
      emettreAvoir(c, x, f.id, { motif: 'remise', lignes: [{ libelle: 'remise', montantHt: 1000 }] }),
    );
    const p = await transaction(pool, (c) =>
      enregistrerPaiement(c, x, f.id, {
        montant: 100,
        mode: 'virement',
        reference: 'V1',
        recuLe: new Date().toISOString().slice(0, 10),
      }),
    );
    await transaction(pool, (c) => annulerPaiement(c, x, p.id, 'erreur'));
    const csv = await exportComptableCsv(
      pool,
      new Date(Date.now() - JOUR),
      new Date(Date.now() + 2 * JOUR),
      f.organisationId,
    );
    const lignes = csv.split('\r\n').filter((l) => l !== '');
    expect(lignes[0]).toBe(
      'date,journal,type,piece,reference,organisation,libelle,montant_ht,montant_taxes,montant_ttc,devise',
    );
    expect(
      lignes
        .slice(1)
        .map((l) => l.split(',').slice(1, 3).join('/') + '/' + l.split(',').slice(7).join('|'))
        .sort(),
    ).toEqual([
      'BANQUE/ANNULATION_PAIEMENT/||-100|XOF',
      'BANQUE/PAIEMENT/||100|XOF',
      'VENTES/AVOIR/-1000|-180|-1180|XOF',
      'VENTES/FACTURE/7650|1377|9027|XOF',
    ]);
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('FIN-06 : une cellule de texte venue d’un tiers ne peut pas déclencher une formule de tableur (= + - @ tabulation)', async () => {
    for (const v of ['=HYPERLINK("http://x")', '+1', '-1+2', '@SUM(A1)', '\tx', '\rx'])
      expect(cellule(v).replace(/^"/, '').startsWith("'"), v).toBe(true);
    expect(cellule('normal')).toBe('normal');
    expect(cellule('a,b')).toBe('"a,b"');
    expect(cellule('dit "oui"')).toBe('"dit ""oui"""');
    const f = await facture(moisPasse(25));
    await transaction(pool, (c) =>
      emettreAvoir(c, x, f.id, { motif: "=cmd|' /C calc'!A0", lignes: [{ libelle: 'x', montantHt: 10 }] }),
    );
    const csv = await exportComptableCsv(
      pool,
      new Date(Date.now() - JOUR),
      new Date(Date.now() + 2 * JOUR),
      f.organisationId,
    );
    expect(csv).toContain("'=cmd|");
    expect(csv).not.toMatch(/,=cmd/);
    expect(await code(exportComptableCsv(pool, new Date(), new Date(Date.now() - JOUR)))).toBe('VALIDATION_FAILED');
  });
});

describe('FIN-02 — cloisonnement des locataires dans la liste', () => {
  it('FIN-02 : la liste d’un locataire ne contient que ses factures ; une facture d’un autre est introuvable', async () => {
    const a = await facture(moisPasse(26));
    const b = await facture(moisPasse(26));
    const listeA = await listerFactures(pool, { organisationId: a.organisationId, apres: null, limite: 50 });
    expect(listeA.map((l) => l.id)).toEqual([a.id]);
    expect(await lireFacture(pool, a.id, b.organisationId)).toBeNull();
    const impayees = await listerFactures(pool, {
      organisationId: null,
      apres: null,
      limite: 500,
      impayeesSeulement: true,
    });
    expect(impayees.every((l) => l.solde > 0)).toBe(true);
  });
});
