/**
 * D32 (décision de l'utilisateur, à signer) — LES TARIFS DE L'ADMINISTRATEUR S'APPLIQUENT AUX CLIENTS INSCRITS, comme aux autres :
 * INV-05 (une seule source : les plans de FIN-01, aucun tarif par défaut codé), FIN-01 (plan en vigueur au début de la période),
 * FIN-02 (relevé → facture, numérotation SANS trou, tarif 0 = facture à zéro numérotée), FIN-03 (relances et suspension graduée
 * = ADM-08, jamais pour une facture à zéro), ADM-09 (la consommation de l'organisation créée à l'inscription est mesurée).
 * PostgreSQL RÉEL ; l'organisation vient de `inscrireOuRetrouver` (le chemin de l'inscription ouverte), jamais d'un raccourci.
 * Valeurs d'essai : aucune valeur de production.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  collecterMemoireProcesseur,
  lireMesures,
  type PorteMetriques,
} from '../../apps/api/src/domaine/consommation.js';
import { emettreFacture } from '../../apps/api/src/domaine/facturation.js';
import { enregistrerPaiement, executerRelances } from '../../apps/api/src/domaine/facturation-paiements.js';
import {
  creerSerie,
  publierParametres,
  publierPlan,
  verifierSerie,
} from '../../apps/api/src/domaine/facturation-tarifs.js';
import { inscrireOuRetrouver } from '../../apps/api/src/domaine/inscription-locataires.js';
import { serviceReglages } from '../../apps/api/src/domaine/reglages-plateforme.js';
import { ouvrirSession } from '../../apps/api/src/domaine/sessions.js';
import { principalDeSessionLocataire } from '../../apps/api/src/domaine/inscription-locataires.js';
import { tarifsPublics } from '../../apps/api/src/domaine/tarifs-publics.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import {
  ctx,
  debutDe,
  moisPasse,
  nouvelleApplication,
  PARAMETRES_ESSAI,
  PRIX_ESSAI,
  preparerPlateforme,
  sfx,
  type BancFacturation,
} from './facturation-banc.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
let plateforme: BancFacturation['plateforme'];
const x = ctx();
const JOUR = 86_400_000;
const GRATUIT = { processeur: 0, memoire: 0, stockage: 0, trafic: 0, sauvegardes: 0 } as const;
const UN_GIO = 2 ** 30;

beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
  plateforme = await preparerPlateforme(pool);
}, 120_000);
afterAll(async () => {
  await fermer();
});

/** Un client qui s'inscrit PAR LE CHEMIN DE L'INSCRIPTION OUVERTE (sujet Keycloak neuf, adresse neuve). */
async function inscrit(): Promise<{ organisationId: string; sujet: string }> {
  const sujet = `kc-${sfx()}${sfx()}`;
  const adresse = `198.51.100.${String(1 + Math.floor(Math.random() * 250))}`;
  await reglagesAssez();
  const r = await inscrireOuRetrouver(pool, serviceReglages(pool), { sujet, adresse, correlation: `c-${sfx()}` });
  expect(r.creee).toBe(true);
  return { organisationId: r.organisationId, sujet };
}
/** Plafonds d'abus relevés : ces essais inscrivent beaucoup de clients, ils ne testent pas les plafonds (testés ailleurs). */
let relevé = false;
async function reglagesAssez(): Promise<void> {
  if (relevé) return;
  const s = serviceReglages(pool);
  for (const cle of ['inscription.par_adresse_heure', 'inscription.global_jour']) {
    const v = await s.consulter(pool, cle);
    await transaction(pool, (c) =>
      s.ecrire(c, x, { cle, valeur: 1000, versionAttendue: v.version, motif: 'essai des tarifs' }),
    );
  }
  s.invalider();
  relevé = true;
}
/** Une application de la classe donnée, sur le client inscrit, mesurée par le VRAI collecteur (ADM-09) sur le mois donné. */
async function appMesuree(
  organisationId: string,
  classe: 'statique' | 'bronze' | 'argent' | 'or',
  mois: string,
): Promise<string> {
  const nom = await nouvelleApplication(pool, plateforme, organisationId, classe);
  const milieu = new Date(debutDe(mois).getTime() + 14 * JOUR);
  const metriques: PorteMetriques = {
    podsDeLEspace: () =>
      Promise.resolve([{ nom: 'p1', memoireOctets: UN_GIO, processeurCoeurs: 0.5, fenetreS: 15, horodatage: milieu }]),
  };
  const n = await collecterMemoireProcesseur(pool, metriques, () => milieu);
  expect(n).toBeGreaterThanOrEqual(2);
  return nom;
}
const code = async (p: Promise<unknown>): Promise<string> => ((await p.catch((e: unknown) => e)) as ErreurMetier).code;

describe('FIN-01, FIN-02 — aucun plan : comportement actuel conservé, aucun montant inventé', () => {
  it('FIN-02 : classe sans plan → 409 BILLING_UNPRICEABLE « aucun plan tarifaire en vigueur », rien d’écrit, aucun numéro pris', async () => {
    await transaction(pool, async (c) => {
      await publierParametres(c, x, PARAMETRES_ESSAI, new Date());
      await creerSerie(c, x, { code: 'f-mere', type: 'facture', region: 'mere', prefixe: 'FAC-MERE', largeur: 6 });
    });
    const mois = moisPasse(2);
    const { organisationId } = await inscrit();
    await appMesuree(organisationId, 'argent', mois);
    const e = await emettreFacture(pool, x, organisationId, mois).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ErreurMetier);
    expect((e as ErreurMetier).code).toBe('BILLING_UNPRICEABLE');
    expect((e as ErreurMetier).erreurs?.[0]?.message).toMatch(/aucun plan tarifaire « argent » en vigueur/);
    expect((await verifierSerie(pool, 'f-mere')).dernier).toBe(0);
    expect((await pool.query('SELECT 1 FROM factures')).rowCount).toBe(0);
  });
  it('FIN-01 : /tarifs sans plan dit « aucun tarif en vigueur » pour chaque classe : ni montant ni tarif par défaut (INV-05)', async () => {
    const t = await tarifsPublics(pool, new Date());
    expect(t.classes.every((c) => !c.enVigueur)).toBe(true);
    expect(JSON.stringify(t)).not.toMatch(/prix|lignes|gratuit/);
  });
});

describe('FIN-01, FIN-02, ADM-09 — le tarif de l’administrateur s’applique aux clients inscrits', () => {
  const M = moisPasse(4);
  beforeAll(async () => {
    await transaction(pool, async (c) => {
      for (const [classe, prix] of [
        ['statique', GRATUIT],
        ['bronze', PRIX_ESSAI.bronze],
        ['or', PRIX_ESSAI.or],
      ] as const)
        await publierPlan(
          c,
          x,
          { classe, libelle: `Plan ${classe}`, effetLe: new Date('2020-01-01T00:00:00Z'), prix },
          new Date(),
        );
    });
  });

  it('ADM-09 : la consommation de l’organisation créée à l’inscription est mesurée ; celle d’un autre client ne s’y mêle pas', async () => {
    const a = await inscrit();
    const b = await inscrit();
    await appMesuree(a.organisationId, 'bronze', M);
    const mesures = await lireMesures(pool, a.organisationId, debutDe(M), new Date(debutDe(M).getTime() + 31 * JOUR));
    expect(mesures.map((m) => m.grandeur).sort()).toEqual(['memoire', 'processeur']);
    expect(mesures.every((m) => m.valeur > 0)).toBe(true);
    expect(await lireMesures(pool, b.organisationId, debutDe(M), new Date(debutDe(M).getTime() + 31 * JOUR))).toEqual(
      [],
    );
  });

  it('FIN-02 : tarif NON NUL → facture du montant exact (1 Gio × 2 000 + 500 millicœurs × 8 000 = 6 000 ; taxe 18 % = 1 080)', async () => {
    const { organisationId } = await inscrit();
    await appMesuree(organisationId, 'bronze', M);
    const f = (await emettreFacture(pool, x, organisationId, M)).facture;
    expect(f.lignes.find((l) => l.ressource === 'memoire')).toMatchObject({ planVersion: 1, montantHt: 2000 });
    expect(f.lignes.find((l) => l.ressource === 'processeur')).toMatchObject({ montantHt: 4000 });
    expect([f.totalHt, f.totalTaxes, f.totalTtc]).toEqual([6000, 1080, 7080]);
    expect(f.solde).toBe(7080);
  });

  it('FIN-02 : tarif 0 → facture à ZÉRO émise et numérotée, sans trou entre une facture à zéro et les autres', async () => {
    const libre1 = await inscrit();
    const payant = await inscrit();
    const libre2 = await inscrit();
    await appMesuree(libre1.organisationId, 'statique', M);
    await appMesuree(payant.organisationId, 'bronze', M);
    await appMesuree(libre2.organisationId, 'statique', M);
    const avant = (await verifierSerie(pool, 'f-mere')).dernier;
    const f1 = (await emettreFacture(pool, x, libre1.organisationId, M)).facture;
    const f2 = (await emettreFacture(pool, x, payant.organisationId, M)).facture;
    const f3 = (await emettreFacture(pool, x, libre2.organisationId, M)).facture;
    expect([f1.totalHt, f1.totalTaxes, f1.totalTtc, f1.solde]).toEqual([0, 0, 0, 0]);
    expect(f1.lignes.length).toBeGreaterThan(0);
    expect(f1.lignes.every((l) => l.montantHt === 0)).toBe(true);
    expect(f2.totalTtc).toBeGreaterThan(0);
    expect(f3.totalTtc).toBe(0);
    const n = (numero: string): number => Number(numero.slice(numero.lastIndexOf('-') + 1));
    expect([n(f1.numero), n(f2.numero), n(f3.numero)]).toEqual([avant + 1, avant + 2, avant + 3]);
    expect(await verifierSerie(pool, 'f-mere')).toMatchObject({ dernier: avant + 3, sansTrou: true });
    // Rejouable : l'émission du même mois rend la même facture, aucun numéro de plus.
    const rejeu = await emettreFacture(pool, x, libre1.organisationId, M);
    expect([rejeu.creee, rejeu.facture.numero]).toEqual([false, f1.numero]);
    expect((await verifierSerie(pool, 'f-mere')).dernier).toBe(avant + 3);
  });

  it('FIN-01 : changement de plan EN COURS DE MOIS → chaque période a la version en vigueur à son début ; le mois passé n’est jamais retarifé', async () => {
    const m1 = moisPasse(7);
    const m2 = moisPasse(6);
    const milieuM1 = new Date(debutDe(m1).getTime() + 14 * JOUR);
    await transaction(pool, (c) =>
      publierPlan(
        c,
        x,
        { classe: 'or', libelle: 'Plan or v2', effetLe: milieuM1, prix: { ...PRIX_ESSAI.or, memoire: 9_000_000_000 } },
        milieuM1,
      ),
    );
    const { organisationId } = await inscrit();
    await appMesuree(organisationId, 'or', m1);
    await appMesuree(organisationId, 'or', m2);
    const un = (await emettreFacture(pool, x, organisationId, m1)).facture;
    const deux = (await emettreFacture(pool, x, organisationId, m2)).facture;
    const mem = (f: typeof un) => f.lignes.find((l) => l.ressource === 'memoire');
    // m1 commence AVANT le changement (milieu de m1) : version 1 (5 000 par Gio) ; m2 commence après : version 2 (9 000).
    expect(mem(un)).toMatchObject({ planVersion: 1, montantHt: 5000 });
    expect(mem(deux)).toMatchObject({ planVersion: 2, montantHt: 9000 });
  });

  it('FIN-01 : le plan d’une AUTRE classe ne s’applique pas (une application « statique » n’est jamais facturée au tarif « or »)', async () => {
    const { organisationId } = await inscrit();
    await appMesuree(organisationId, 'statique', moisPasse(3));
    const f = (await emettreFacture(pool, x, organisationId, moisPasse(3))).facture;
    expect(new Set(f.lignes.map((l) => l.classe))).toEqual(new Set(['statique']));
    expect(f.totalTtc).toBe(0);
  });
});

describe('FIN-03 — impayés des clients inscrits : relances et suspension graduée (ADM-08)', () => {
  const M = moisPasse(5);
  it('FIN-03 : facture à ZÉRO → jamais de relance ni de suspension ; facture non nulle impayée → relances puis suspension d’ADM-08', async () => {
    const libre = await inscrit();
    const payant = await inscrit();
    await appMesuree(libre.organisationId, 'statique', M);
    await appMesuree(payant.organisationId, 'bronze', M);
    const fl = (await emettreFacture(pool, x, libre.organisationId, M)).facture;
    const fp = (await emettreFacture(pool, x, payant.organisationId, M)).facture;
    const ech = fp.echeanceLe.getTime();
    for (const j of [0, 7, 14, 21, 200]) await executerRelances(pool, x, new Date(ech + j * JOUR));
    expect((await pool.query('SELECT 1 FROM relances WHERE facture_id = $1', [fl.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT etat FROM organisations WHERE id = $1', [libre.organisationId])).rows[0]).toEqual({
      etat: 'ACTIVE',
    });
    const etapes = await pool.query<{ etape: string }>('SELECT etape FROM relances WHERE facture_id = $1 ORDER BY id', [
      fp.id,
    ]);
    expect(etapes.rows.map((r) => r.etape)).toEqual(['rappel', 'preavis', 'limitation', 'suspension']);
    expect((await pool.query('SELECT etat FROM organisations WHERE id = $1', [payant.organisationId])).rows[0]).toEqual(
      {
        etat: 'SUSPENDUE',
      },
    );
    // La suspension coupe l'accès du client à son portail, sans rien détruire (ADM-08).
    const uid = (
      await pool.query<{ id: string }>(
        'SELECT utilisateur_id AS id FROM appartenances WHERE organisation_id = $1 LIMIT 1',
        [payant.organisationId],
      )
    ).rows[0]?.id as string;
    const temoin = await ouvrirSession(pool, uid, `x-${sfx()}`, '127.0.0.1', 'essai', new Date(), 'locataires');
    expect(await code(principalDeSessionLocataire(pool, temoin, new Date()))).toBe('ORGANIZATION_SUSPENDED');
    expect(
      (await pool.query('SELECT 1 FROM applications WHERE organisation_id = $1', [payant.organisationId])).rowCount,
    ).toBe(1);
  });

  it('FIN-03 : un client qui paie sa facture n’est ni relancé ni suspendu', async () => {
    const { organisationId } = await inscrit();
    const mois = moisPasse(9);
    await appMesuree(organisationId, 'bronze', mois);
    const f = (await emettreFacture(pool, x, organisationId, mois)).facture;
    await transaction(pool, (c) =>
      enregistrerPaiement(c, x, f.id, {
        montant: f.totalTtc,
        mode: 'virement',
        reference: 'SOLDE',
        recuLe: '2026-12-01',
      }),
    );
    await executerRelances(pool, x, new Date(f.echeanceLe.getTime() + 300 * JOUR));
    expect((await pool.query('SELECT 1 FROM relances WHERE facture_id = $1', [f.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT etat FROM organisations WHERE id = $1', [organisationId])).rows[0]).toEqual({
      etat: 'ACTIVE',
    });
  });
});

describe('FIN-01 — /tarifs : ce que le client voit avant de s’inscrire est le plan de l’administrateur, rien d’autre', () => {
  it('FIN-01 : tarif 0 → « gratuit » ; tarif non nul → prix exacts en décimal ; le plan futur n’est pas affiché avant son effet', async () => {
    const t = await tarifsPublics(pool, new Date());
    expect(t.devise).toBe('XOF');
    const par = new Map(t.classes.map((c) => [c.classe, c]));
    expect(par.get('statique')).toMatchObject({ enVigueur: true, gratuit: true });
    expect(par.get('bronze')).toMatchObject({ enVigueur: true, gratuit: false });
    expect(par.get('argent')).toEqual({ classe: 'argent', enVigueur: false });
    const memoire = (par.get('bronze') as unknown as { lignes: { ressource: string; prix: string }[] }).lignes.find(
      (l) => l.ressource === 'memoire',
    );
    expect(memoire?.prix).toBe('2000');
    // La classe « or » a une v2 depuis le milieu d'un mois passé : c'est elle qui est en vigueur maintenant, pas la v1.
    const or = par.get('or') as unknown as { libelle: string; lignes: { ressource: string; prix: string }[] };
    expect(or.libelle).toBe('Plan or v2');
    expect(or.lignes.find((l) => l.ressource === 'memoire')?.prix).toBe('9000');
    // À une date antérieure à la v2, la v1 s'affiche.
    const avant = await tarifsPublics(pool, new Date(debutDe(moisPasse(8)).getTime()));
    expect((avant.classes.find((c) => c.classe === 'or') as { libelle: string }).libelle).toBe('Plan or');
    expect(JSON.stringify(t)).not.toMatch(/cout|cost|marge|profit|cree_par/i);
  });
});
