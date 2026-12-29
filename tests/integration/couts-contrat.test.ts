/**
 * T5-07 — FIN-05 (modèle de coûts publié, coût par locataire, seuil de rentabilité, rapprochement avec les coûts réels),
 * JUR-07 (gabarit de contrat : engagements générés depuis le §8.5 du TDR, champs du MOA sans valeur par défaut),
 * JUR-12 (taxes, mentions et conservation : paramètres du MOA, jamais de valeur inventée).
 * PostgreSQL réel. Les montants sont des valeurs d'essai : aucun chiffre de production.
 */
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CATEGORIES,
  listerModeles,
  modeleEnVigueur,
  publierModele,
  rapportEnCsv,
  rapportRentabilite,
  repartir,
  saisirCoutReel,
  validerCoutReel,
  validerModele,
  type NouveauModele,
} from '../../apps/api/src/domaine/couts.js';
import {
  champsAFournir,
  champsDuGabarit,
  ENGAGEMENTS_CLASSE,
  rendreContrat,
  tableauEngagements,
} from '../../apps/api/src/domaine/contrat.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { emettreAvoir, emettreFacture } from '../../apps/api/src/domaine/facturation.js';
import { validerParametres } from '../../apps/api/src/domaine/facturation-tarifs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import {
  configurerFacturation,
  ctx,
  moisPasse,
  nouvelleApplication,
  nouvelleOrganisation,
  PARAMETRES_ESSAI,
  poserMesures,
  preparerPlateforme,
  type BancFacturation,
} from './facturation-banc.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let plateforme: BancFacturation['plateforme'];
const x = ctx();
const MOIS = moisPasse(4);
const GIO = 2 ** 30;
const MAINTENANT = new Date('2026-06-15T00:00:00Z');
const CLEF = ['-----BEGIN', 'PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC'].join(' ');

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  plateforme = await preparerPlateforme(pool);
  await configurerFacturation(pool);
}, 120_000);
afterAll(async () => {
  await fermer();
});

const code = async (p: Promise<unknown>): Promise<string> => ((await p.catch((e: unknown) => e)) as ErreurMetier).code;
const MODELE: NouveauModele = {
  effetMois: '2020-01',
  devise: 'XOF',
  libelle: 'Modèle d’essai',
  lignes: [
    {
      categorie: 'energie',
      libelle: 'Électricité',
      montantMensuel: 6000,
      nature: 'variable',
      cleRepartition: 'memoire',
    },
    { categorie: 'liaisons', libelle: 'Liaison', montantMensuel: 1000, nature: 'fixe', cleRepartition: 'egale' },
    { categorie: 'personnel', libelle: 'Exploitation', montantMensuel: 2000, nature: 'fixe', cleRepartition: 'egale' },
  ],
};
const publier = (m: NouveauModele): ReturnType<typeof publierModele> =>
  transaction(pool, (c) => publierModele(c, x, m, MAINTENANT));

describe('FIN-05 — répartition exacte (plus fort reste)', () => {
  it('FIN-05 : propriété — la somme des parts égale le coût, aucune part négative, un poids plus grand ne reçoit jamais moins', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.array(fc.bigInt({ min: 0n, max: 10n ** 9n }), { minLength: 1, maxLength: 12 }),
        (total, poids) => {
          fc.pre(poids.some((p) => p > 0n));
          const parts = repartir(total, poids);
          expect(parts.reduce((s, p) => s + p, 0n)).toBe(total);
          expect(parts.every((p) => p >= 0n)).toBe(true);
          poids.forEach((p, i) => {
            if (p === 0n) expect(parts[i]).toBe(0n);
            poids.forEach((q, j) => {
              if (p > q) expect(parts[i] as bigint).toBeGreaterThanOrEqual(parts[j] as bigint);
            });
          });
        },
      ),
      { numRuns: 300 },
    );
  });
  it('FIN-05 : 1 000 sur trois parts égales → 334 / 333 / 333 ; 6 000 sur 1:2:3 → 1 000 / 2 000 / 3 000 ; poids tous nuls → refus', () => {
    expect(repartir(1000n, [1n, 1n, 1n]).sort()).toEqual([333n, 333n, 334n]);
    expect(repartir(6000n, [1n, 2n, 3n])).toEqual([1000n, 2000n, 3000n]);
    expect(() => repartir(10n, [0n, 0n])).toThrow(RangeError);
  });
});

describe('FIN-05 — publication du modèle : validation, versions, immuabilité', () => {
  it('FIN-05 : les corps invalides sont refusés (champ inconnu, catégorie, montant négatif ou décimal, devise, mois, clé)', () => {
    const refus = (m: unknown): string => {
      try {
        validerModele(m);
        return 'accepté';
      } catch (e) {
        return (e as ErreurMetier).code;
      }
    };
    expect(refus(MODELE)).toBe('accepté');
    expect(refus(null)).toBe('VALIDATION_FAILED');
    expect(refus({ ...MODELE, extra: 1 })).toBe('VALIDATION_FAILED');
    expect(refus({ ...MODELE, effetMois: '2020-13' })).toBe('VALIDATION_FAILED');
    expect(refus({ ...MODELE, devise: 'xof' })).toBe('VALIDATION_FAILED');
    expect(refus({ ...MODELE, lignes: [] })).toBe('VALIDATION_FAILED');
    const l = MODELE.lignes[0];
    for (const mauvaise of [
      { ...l, categorie: 'loyer' },
      { ...l, montantMensuel: -1 },
      { ...l, montantMensuel: 1.5 },
      { ...l, nature: 'mixte' },
      { ...l, cleRepartition: 'couleur' },
      { ...l, secret: 1 },
    ])
      expect(refus({ ...MODELE, lignes: [mauvaise] }), JSON.stringify(mauvaise)).toBe('VALIDATION_FAILED');
    expect(CATEGORIES).toEqual(['energie', 'amortissement_materiel', 'liaisons', 'personnel', 'pieces', 'audits']);
  });

  it('FIN-05 : sans modèle, le rapport est refusé (échec fermé) ; la première version est la 1 ; les suivantes doivent suivre dans le temps', async () => {
    expect(await modeleEnVigueur(pool, MOIS)).toBeNull();
    expect(await code(rapportRentabilite(pool, MOIS))).toBe('COST_MODEL_MISSING');
    expect((await publier(MODELE)).version).toBe(1);
    // Antidater est refusé : l'historique ne se réécrit pas ; le même mois d'effet ou un mois antérieur aussi.
    expect(await code(publier({ ...MODELE, effetMois: '2026-05' }))).toBe('COST_MODEL_BACKDATED');
    expect(await code(publier({ ...MODELE, effetMois: '2020-01' }))).toBe('COST_MODEL_BACKDATED');
    const v2 = await publier({ ...MODELE, effetMois: '2090-01', libelle: 'Futur' });
    expect(v2.version).toBe(2);
    expect(await code(publier({ ...MODELE, effetMois: '2089-12' }))).toBe('COST_MODEL_ORDER');
    expect(await code(publier({ ...MODELE, effetMois: '2090-01' }))).toBe('COST_MODEL_ORDER');
    expect((await listerModeles(pool)).map((m) => m.version)).toEqual([2, 1]);
    // Le modèle en vigueur d'un mois est celui dont l'effet est le plus récent sans le dépasser.
    expect((await modeleEnVigueur(pool, MOIS))?.version).toBe(1);
    expect((await modeleEnVigueur(pool, '2090-02'))?.version).toBe(2);
    expect(await modeleEnVigueur(pool, '2019-12')).toBeNull();
  });

  it('FIN-05 : une version publiée est figée (UPDATE, DELETE, TRUNCATE refusés, même au propriétaire) ; la publication simultanée garde des versions consécutives', async () => {
    await transaction(pool, (c) =>
      saisirCoutReel(c, x, { mois: moisPasse(40), categorie: 'audits', montant: 1, devise: 'XOF', source: 'figement' }),
    );
    for (const sql of [
      "UPDATE modeles_couts SET libelle = 'x'",
      'DELETE FROM modeles_couts',
      'TRUNCATE modeles_couts CASCADE',
      'UPDATE modeles_couts_lignes SET montant_mensuel = 0',
      'DELETE FROM modeles_couts_lignes',
      "UPDATE couts_reels SET source = 'x'",
      'DELETE FROM couts_reels',
    ]) {
      // Le rôle applicatif n'a même pas le privilège ; le propriétaire est arrêté par le déclencheur (FIN-02).
      await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
      await expect(proprietaire.query(sql), sql).rejects.toThrow(/enregistrement comptable immuable/);
    }
    const avant = (await listerModeles(pool)).length;
    const rs = await Promise.allSettled(
      [1, 2, 3, 4].map((i) => publier({ ...MODELE, effetMois: `209${String(i + 1)}-01`, libelle: `v${String(i)}` })),
    );
    const ok = rs.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBeGreaterThanOrEqual(1);
    const versions = (await listerModeles(pool)).map((m) => m.version).sort((a, b) => a - b);
    expect(versions).toEqual(Array.from({ length: avant + ok }, (_, i) => i + 1));
  });

  it('ADM-12 : un secret dans le libellé ou la source est refusé par la base (CHECK sans_secret)', async () => {
    await expect(publier({ ...MODELE, effetMois: '2099-01', libelle: CLEF })).rejects.toThrow(
      'modeles_couts_sans_secret',
    );
    await expect(
      transaction(pool, (c) =>
        saisirCoutReel(c, x, { mois: MOIS, categorie: 'energie', montant: 1, devise: 'XOF', source: CLEF }),
      ),
    ).rejects.toThrow('couts_reels_sans_secret');
  });
});

/** Trois locataires facturés sur `mois` : mémoire 1, 2 et 3 Gio ; la recette est lue sur la facture, jamais recalculée ici. */
async function troisLocataires(mois: string): Promise<{ ids: string[]; revenus: bigint[] }> {
  const ids: string[] = [];
  const revenus: bigint[] = [];
  for (const m of [1, 2, 3]) {
    const org = await nouvelleOrganisation(pool);
    const app = await nouvelleApplication(pool, plateforme, org, 'bronze');
    await poserMesures(pool, org, app, mois, { memoire: m * GIO, processeur: 500, stockage: GIO, trafic: GIO });
    const f = (await emettreFacture(pool, x, org, mois)).facture;
    ids.push(org);
    revenus.push(BigInt(f.totalHt));
  }
  return { ids, revenus };
}

/**
 * Chaque ligne est répartie séparément au plus fort reste : énergie 6 000 sur 1:2:3 → 1 000 / 2 000 / 3 000 ;
 * liaisons 1 000 à parts égales → 334 / 333 / 333 ; personnel 2 000 → 667 / 667 / 666 (le reliquat va aux premiers).
 */
const COUTS = [1000 + 334 + 667, 2000 + 333 + 667, 3000 + 333 + 666];

describe('FIN-05 — coût par locataire, seuil de rentabilité, rapprochement avec des mesures réelles', () => {
  let ids: string[] = [];
  let revenus: bigint[] = [];
  beforeAll(async () => {
    ({ ids, revenus } = await troisLocataires(MOIS));
  }, 60_000);

  it('FIN-05 : le coût par locataire suit sa part (mémoire 1:2:3, liaisons et personnel à parts égales) et la somme des coûts égale celle du modèle', async () => {
    const r = await rapportRentabilite(pool, MOIS);
    expect(r).toMatchObject({
      mois: MOIS,
      devise: 'XOF',
      locatairesFactures: 3,
      coutsModele: 9000,
      coutsFixes: 3000,
      coutsVariables: 6000,
      nonReparti: 0,
      modele: { version: 1 },
    });
    const parOrg = new Map(r.parLocataire.map((t) => [t.organisationId, t]));
    expect(ids.map((i) => parOrg.get(i)?.cout)).toEqual(COUTS);
    expect(r.parLocataire.reduce((s, t) => s + t.cout, 0)).toBe(r.coutsModele);
    expect(ids.map((i) => parOrg.get(i)?.revenuHt)).toEqual(revenus.map(Number));
    expect(r.revenuHt).toBe(Number(revenus.reduce((s, v) => s + v, 0n)));
    expect(r.marge).toBe(r.revenuHt - 9000);
    expect(ids.map((i) => parOrg.get(i)?.marge)).toEqual(revenus.map((v, k) => Number(v) - (COUTS[k] as number)));
  });

  it('FIN-05 : le seuil de rentabilité est F × n / (R − V), arrondi au locataire supérieur (calcul indépendant en entiers)', async () => {
    const r = await rapportRentabilite(pool, MOIS);
    const marge = revenus.reduce((s, v) => s + v, 0n) - 6000n;
    expect(marge).toBeGreaterThan(0n);
    expect(r.seuilRentabilite).toBe(Number((3000n * 3n + marge - 1n) / marge));
    expect(r.seuilRentabilite).toBeGreaterThanOrEqual(1);
  });

  it('FIN-05 : un coût réel saisi est rapproché de la catégorie ; une catégorie sans saisie est « non saisie », jamais zéro ; la même pièce ne se saisit pas deux fois', async () => {
    const avant = await rapportRentabilite(pool, MOIS);
    for (const c of avant.parCategorie) expect(c.reel, c.categorie).toBeNull();
    const k = {
      mois: MOIS,
      categorie: 'energie' as const,
      montant: 6500,
      devise: 'XOF',
      source: 'facture-electricite-1',
    };
    await transaction(pool, (c) => saisirCoutReel(c, x, k));
    await transaction(pool, (c) => saisirCoutReel(c, x, { ...k, montant: 100, source: 'facture-electricite-2' }));
    expect(await code(transaction(pool, (c) => saisirCoutReel(c, x, k)))).toBe('ACTUAL_COST_DUPLICATE');
    const r = await rapportRentabilite(pool, MOIS);
    const par = new Map(r.parCategorie.map((c) => [c.categorie, c]));
    expect(par.get('energie')).toEqual({ categorie: 'energie', modele: 6000, reel: 6600, ecart: 600 });
    expect(par.get('liaisons')).toEqual({ categorie: 'liaisons', modele: 1000, reel: null, ecart: null });
    expect(r.coutsModele).toBe(9000); // les coûts réels n'altèrent pas le calcul du modèle
    const csv = rapportEnCsv(r);
    expect(csv).toContain('categorie,liaisons,,1000,,non_saisi,XOF');
    expect(csv).toContain('categorie,energie,,6000,600,6600,XOF');
    expect(csv.split('\r\n')[0]).toBe('section,cle,revenu_ht,cout_modele,marge_ou_ecart,cout_reel,devise');
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('FIN-05 : les saisies invalides sont refusées (montant nul ou décimal, catégorie, devise, mois, pièce vide, champ inconnu)', () => {
    const ok = { mois: MOIS, categorie: 'energie', montant: 5, devise: 'XOF', source: 'p' };
    expect(validerCoutReel(ok).montant).toBe(5);
    for (const m of [
      { ...ok, montant: 0 },
      { ...ok, montant: 1.2 },
      { ...ok, categorie: 'loyer' },
      { ...ok, devise: 'EURO' },
      { ...ok, mois: '2026-00' },
      { ...ok, source: '' },
      { ...ok, extra: 1 },
      null,
    ])
      expect(() => validerCoutReel(m), JSON.stringify(m)).toThrow(ErreurMetier);
  });

  it('FIN-05 : un avoir réduit la recette du mois ; un mois sans locataire facturé laisse les coûts non répartis et un seuil null (pas de division par zéro)', async () => {
    const org = ids[0] as string;
    const f = await pool.query<{ id: string }>('SELECT id FROM factures WHERE organisation_id = $1', [org]);
    await transaction(pool, (c) => emettreAvoir(c, x, f.rows[0]?.id ?? '', { motif: 'erreur de relevé', total: true }));
    const r = await rapportRentabilite(pool, MOIS);
    expect(r.parLocataire.find((t) => t.organisationId === org)?.revenuHt).toBe(0);
    expect(r.revenuHt).toBe(Number((revenus[1] as bigint) + (revenus[2] as bigint)));
    const vide = await rapportRentabilite(pool, moisPasse(30));
    expect(vide).toMatchObject({
      locatairesFactures: 0,
      revenuHt: 0,
      nonReparti: 9000,
      seuilRentabilite: null,
      marge: -9000,
      parLocataire: [],
    });
  });

  it('FIN-05 : mois mal formé → 400 ; mois sans modèle en vigueur → 409', async () => {
    expect(await code(rapportRentabilite(pool, 'pas-un-mois'))).toBe('VALIDATION_FAILED');
    expect(await code(rapportRentabilite(pool, '2019-01'))).toBe('COST_MODEL_MISSING');
  });
});

describe('FIN-05 — devise et clé de répartition sans mesure', () => {
  it('FIN-05 : devise du modèle ≠ devise de facturation → refus', async () => {
    const ba = await baseDeTest();
    try {
      const pf = await preparerPlateforme(ba.pool);
      await configurerFacturation(ba.pool);
      const mois = moisPasse(6);
      const org = await nouvelleOrganisation(ba.pool);
      const app = await nouvelleApplication(ba.pool, pf, org, 'bronze');
      await poserMesures(ba.pool, org, app, mois, { memoire: GIO, processeur: 500 });
      await emettreFacture(ba.pool, x, org, mois);
      const ligne = (cle: 'egale' | 'trafic', montant: number): NouveauModele['lignes'][number] => ({
        categorie: 'liaisons',
        libelle: 'Liaison',
        montantMensuel: montant,
        nature: 'variable',
        cleRepartition: cle,
      });
      await transaction(ba.pool, (c) =>
        publierModele(
          c,
          x,
          { effetMois: '2020-01', devise: 'EUR', libelle: 'Autre devise', lignes: [ligne('egale', 10)] },
          MAINTENANT,
        ),
      );
      expect(await code(rapportRentabilite(ba.pool, mois))).toBe('COST_MODEL_CURRENCY_MISMATCH');
    } finally {
      await ba.fermer();
    }
  }, 120_000);
});

describe('FIN-05 — clé de répartition sans mesure', () => {
  it('FIN-05 : une clé « trafic » sans aucune mesure de trafic laisse le coût non réparti (jamais perdu, jamais réparti au hasard)', async () => {
    const bb = await baseDeTest();
    try {
      const pf = await preparerPlateforme(bb.pool);
      await configurerFacturation(bb.pool);
      const mois = moisPasse(6);
      for (const m of [1, 2]) {
        const org = await nouvelleOrganisation(bb.pool);
        const app = await nouvelleApplication(bb.pool, pf, org, 'bronze');
        await poserMesures(bb.pool, org, app, mois, { memoire: m * GIO, processeur: 500 });
        await emettreFacture(bb.pool, x, org, mois);
      }
      await transaction(bb.pool, (c) =>
        publierModele(
          c,
          x,
          {
            effetMois: '2020-01',
            devise: 'XOF',
            libelle: 'Trafic',
            lignes: [
              {
                categorie: 'liaisons',
                libelle: 'Liaison',
                montantMensuel: 500,
                nature: 'variable',
                cleRepartition: 'trafic',
              },
              { categorie: 'audits', libelle: 'Audit', montantMensuel: 100, nature: 'fixe', cleRepartition: 'egale' },
            ],
          },
          MAINTENANT,
        ),
      );
      const r = await rapportRentabilite(bb.pool, mois);
      expect(r).toMatchObject({ locatairesFactures: 2, coutsModele: 600, nonReparti: 500 });
      expect(r.parLocataire.map((t) => t.cout)).toEqual([50, 50]);
      expect(r.parLocataire.reduce((s, t) => s + t.cout, 0) + r.nonReparti).toBe(r.coutsModele);
    } finally {
      await bb.fermer();
    }
  }, 120_000);
});

describe('JUR-07 — gabarit du contrat : le §8.5 du TDR fait foi, aucun champ du MOA n’a de valeur par défaut', () => {
  const GABARIT = readFileSync(new URL('../../docs/juridique/gabarit-contrat-hebergement.md', import.meta.url), 'utf8');
  const TDR = readFileSync(new URL('../../docs/tdr/SouverainNet_TDR_v2.1.md', import.meta.url), 'utf8');
  const normaliser = (s: string): string => s.replace(/’/g, "'").replace(/\s+/g, ' ').trim();
  const cellules = (l: string): string[] => l.split('|').slice(1, -1).map(normaliser);

  it('JUR-07 : la table des engagements du code est la recopie exacte du tableau « Classes de service » du TDR (§8.5)', () => {
    const debut = TDR.indexOf('### 8.5 Classes de service');
    expect(debut).toBeGreaterThan(0);
    const tableau = TDR.slice(debut)
      .split('\n')
      .filter((l) => l.startsWith('|'))
      .slice(0, 9)
      .map(cellules);
    expect(tableau[0]).toEqual(['Propriété', 'Statique', 'Bronze', 'Argent', 'Or']);
    const attendu = tableau.slice(2);
    expect(attendu).toHaveLength(7);
    const produit = tableauEngagements().split('\n').slice(2).map(cellules);
    expect(produit).toEqual(attendu);
    expect(Object.keys(ENGAGEMENTS_CLASSE)).toEqual(['statique', 'bronze', 'argent', 'or']);
  });

  it('JUR-07 : un contrat n’est produit que si TOUS les champs sont fournis ; vide, manquant, inconnu ou injecté → 409', () => {
    const champs = champsAFournir(GABARIT);
    expect(champs.length).toBeGreaterThan(15);
    expect(champsDuGabarit(GABARIT)).toContain('ENGAGEMENTS_DE_SERVICE');
    expect(champs).not.toContain('ENGAGEMENTS_DE_SERVICE');
    const tout = Object.fromEntries(champs.map((c) => [c, `valeur-${c}`]));
    const contrat = rendreContrat(GABARIT, tout);
    expect(contrat).not.toMatch(/\{\{/);
    expect(contrat).toContain(tableauEngagements());
    for (const c of champs) expect(contrat, c).toContain(`valeur-${c}`);
    const essai = (v: Record<string, string>): string => {
      try {
        rendreContrat(GABARIT, v);
        return 'rendu';
      } catch (e) {
        return (e as ErreurMetier).code;
      }
    };
    expect(essai({})).toBe('CONTRACT_FIELDS_INVALID');
    for (const c of champs) {
      const sans = Object.fromEntries(Object.entries(tout).filter(([k]) => k !== c));
      expect(essai(sans), `manquant ${c}`).toBe('CONTRACT_FIELDS_INVALID');
      expect(essai({ ...tout, [c]: '   ' }), `vide ${c}`).toBe('CONTRACT_FIELDS_INVALID');
    }
    expect(essai({ ...tout, FAUTE_DE_FRAPPE: 'x' })).toBe('CONTRACT_FIELDS_INVALID');
    expect(essai({ ...tout, ENGAGEMENTS_DE_SERVICE: 'promesse libre' })).toBe('CONTRACT_FIELDS_INVALID');
    expect(essai({ ...tout, [champs[0] as string]: 'a {{PIRATE}} b' })).toBe('CONTRACT_FIELDS_INVALID');
  });

  it('JUR-07 : le gabarit couvre contrat, engagement §8.5, confidentialité, export, fin de contrat ; il se déclare non validé et sans avis juridique', () => {
    for (const t of [
      "contrat d'hébergement SouverainNet",
      "## Contrat d'hébergement n°",
      'Annexe A — Engagement de service',
      'Annexe B — Politique de confidentialité',
      'Annexe C — Export des données et fin de contrat',
      'Gabarit non validé',
      'pas un avis juridique',
      'sans détruire ses données',
    ])
      expect(GABARIT.replace(/\s+/g, ' '), t).toContain(t);
  });
});

describe('JUR-12 — taxes, mentions, conservation : aucune valeur par défaut, tout vient du MOA', () => {
  it('JUR-12 : sans paramètres publiés l’émission est refusée (échec fermé) ; chaque paramètre fiscal est obligatoire', async () => {
    const ba = await baseDeTest();
    try {
      const pf = await preparerPlateforme(ba.pool);
      const mois = moisPasse(7);
      const org = await nouvelleOrganisation(ba.pool);
      const app = await nouvelleApplication(ba.pool, pf, org, 'bronze');
      await poserMesures(ba.pool, org, app, mois, { memoire: GIO });
      expect(await code(emettreFacture(ba.pool, x, org, mois))).toBe('BILLING_NOT_CONFIGURED');
    } finally {
      await ba.fermer();
    }
    for (const champ of Object.keys(PARAMETRES_ESSAI)) {
      const copie = Object.fromEntries(Object.entries(PARAMETRES_ESSAI).filter(([k]) => k !== champ));
      expect(() => validerParametres(copie), `champ ${champ} manquant`).toThrow(ErreurMetier);
    }
  });
});
