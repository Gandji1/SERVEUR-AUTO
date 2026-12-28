/**
 * ADM-09, FIN-02 — UNE seule clé d'application dans le registre de consommation. Le stockage arrive par la VRAIE
 * route POST /media/uploads (puis promotion), la collecte par collecterStockage, et il est comparé aux autres
 * grandeurs (mémoire, processeur) de la MÊME application : le relevé par application (FIN-02) ne sépare pas le
 * stockage du reste. Un test qui réserve directement avec une clé choisie ne verrait pas la clé que la route inscrit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  collecterMemoireProcesseur,
  collecterStockage,
  lireMesures,
  releveConsommation,
  type PorteMetriques,
} from '../../apps/api/src/domaine/consommation.js';
import type { DepotQuarantaine, PortesApplication } from '../../apps/api/src/domaine/envoi-presigne.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { RegistreUsagePg } from '../../apps/api/src/donnees/usage-stockage.js';
import { banc, requete, type Banc } from './api-base.js';
import { creerApplication } from './application-essai.js';

const PNG = (n: number): Uint8Array => {
  const o = new Uint8Array(n).fill(7);
  o.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return o;
};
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

let b: Banc;
const depots = new Map<string, { quarantaine: ReturnType<typeof depot>; servi: ReturnType<typeof depot> }>();
const depotsDe = (application: string) => {
  let d = depots.get(application);
  if (d === undefined) {
    d = { quarantaine: depot(), servi: depot() };
    depots.set(application, d);
  }
  return d;
};

beforeAll(async () => {
  let registre: RegistreUsagePg | undefined;
  const get = (): RegistreUsagePg => (registre ??= new RegistreUsagePg(b.pool));
  b = await banc({
    config: {
      medias: {
        registre: {
          reserver: (...a) => get().reserver(...a),
          lire: (r) => get().lire(r),
          lireConfirmee: (...a) => get().lireConfirmee(...a),
          confirmer: (...a) => get().confirmer(...a),
          lierUpload: (...a) => get().lierUpload(...a),
          liberer: (...a) => get().liberer(...a),
          purgerExpirees: (...a) => get().purgerExpirees(...a),
          publierSousVerrou: (...a) => get().publierSousVerrou(...a),
          marquerPubliee: (...a) => get().marquerPubliee(...a),
          publicationsEnAttente: (...a) => get().publicationsEnAttente(...a),
          signalerEchecPublication: (...a) => get().signalerEchecPublication(...a),
          autrePublicationEnCours: (...a) => get().autrePublicationEnCours(...a),
        },
        portes: ({ application }): PortesApplication => ({
          acces: {
            base: 'http://127.0.0.1:1',
            region: 'souverain',
            compartimentQuarantaine: `q-${application}`,
            cleQuarantaine: { id: 'GK1', secret: 's'.repeat(64) },
          },
          ...depotsDe(application),
        }),
        analyseur: { analyser: () => Promise.resolve({ etat: 'sain' }) },
        plafonds: { application: 100_000, locataire: 100_000 },
        fichierOctets: 50_000,
        purgeMs: 100,
      },
    },
  });
}, 180_000);
afterAll(async () => {
  await b.fermer();
});

describe('ADM-09, FIN-02 — clé d’application unique dans le registre de consommation', () => {
  it('ADM-09, FIN-02 : stockage (route /media/uploads réelle), mémoire et processeur d’une même application portent la MÊME clé ; le relevé les regroupe', async () => {
    const l = await b.locataire();
    const a = await creerApplication(b, l);
    const nom = (await b.pool.query<{ nom: string }>('SELECT nom FROM applications WHERE id = $1', [a.id])).rows[0]
      ?.nom;
    expect(nom).toBeDefined();
    expect(nom).not.toBe(a.technique); // sinon le test ne distinguerait pas les deux clés
    // L'application est en service (son espace est mesuré par metrics-server).
    await transaction(b.proprietaire, async (c) => {
      await c.query("UPDATE applications SET etat = 'EN_SERVICE', version = version + 1 WHERE id = $1", [a.id]);
      await enregistrerEvenement(c, {
        agregatType: 'application',
        agregatId: a.id,
        version: 2,
        type: 'application.en_service',
        donnees: {},
        correlation: `essai-${a.id}`,
        organisationId: l.organisationId,
      });
    });

    // Stockage : par la vraie route, puis promotion.
    const e = await requete(b.serveur, 'POST', `/api/v1/applications/${a.id}/media/uploads`, {
      jeton: l.jeton,
      corps: { cle: 'media/photo.png', type: 'image/png', taille: 1000 },
    });
    expect(e.statut, JSON.stringify(e.corps)).toBe(201);
    const reservation = String(e.corps['reservation']);
    depotsDe(a.technique).quarantaine.m.set(`q/${reservation}`, PNG(1000));
    const p = await requete(
      b.serveur,
      'POST',
      `/api/v1/applications/${a.id}/media/uploads/${reservation}/actions/promouvoir`,
      { jeton: l.jeton },
    );
    expect(p.statut, JSON.stringify(p.corps)).toBe(200);

    // Collectes : stockage, puis mémoire et processeur de la même application.
    expect(await collecterStockage(b.pool)).toBeGreaterThanOrEqual(1);
    const t = new Date();
    const metriques: PorteMetriques = {
      podsDeLEspace: (espace) =>
        Promise.resolve(
          espace === `t-${a.technique}`
            ? [{ nom: 'p1', memoireOctets: 5_000_000, processeurCoeurs: 0.01, fenetreS: 15, horodatage: t }]
            : [],
        ),
    };
    await collecterMemoireProcesseur(b.pool, metriques);

    const debut = new Date(0);
    const fin = new Date(Date.now() + 86_400_000);
    const mesures = await lireMesures(b.pool, l.organisationId, debut, fin);
    const parGrandeur = new Map(mesures.map((m) => [m.grandeur, m]));
    expect(parGrandeur.get('stockage')).toMatchObject({ valeur: 1000, source: 'registre-usage' });
    expect(parGrandeur.get('memoire')?.valeur).toBe(5_000_000);
    expect(parGrandeur.get('processeur')?.valeur).toBe(10);
    // Une seule application dans les mesures : la même clé pour les trois grandeurs.
    expect([...new Set(mesures.map((m) => m.application))]).toEqual([nom]);

    const releve = await releveConsommation(b.pool, l.organisationId, debut, fin);
    expect(releve.map((x) => [x.application, x.grandeur]).sort()).toEqual([
      [nom, 'memoire'],
      [nom, 'processeur'],
      [nom, 'stockage'],
    ]);
  });
});
