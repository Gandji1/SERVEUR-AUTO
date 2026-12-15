/**
 * T2-15 — ADM-09 : consommation mesurée par locataire, inscrite en ajout seul (migration 0037), exportable,
 * exposée à la facturation (FIN-02). Ici : la logique de collecte, d'attribution, d'export et de cloisonnement sur la
 * VRAIE base, avec des sources injectées. La mesure rapprochée des sources RÉELLES (metrics-server, Garage,
 * journal de Caddy) est jugée par tests/grappe/locataire-suspension.test.ts.
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changerEtatApplication, demanderCreation } from '../../apps/api/src/domaine/applications.js';
import {
  analyserLigneAcces,
  collecterMemoireProcesseur,
  collecterStockage,
  collecterTrafic,
  exporterCsv,
  exporterJson,
  lireMesures,
  releveConsommation,
  type PodMetrique,
  type PorteMetriques,
} from '../../apps/api/src/domaine/consommation.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { RegistreUsagePg } from '../../apps/api/src/donnees/usage-stockage.js';
import { fenetreSecondes, quantite } from '../../apps/api/src/infra/metriques-k8s.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let appPool: pg.Pool;
let fermer: () => Promise<void>;
let extension = '';
const REG = 'registre-c3.interne:5000';
const sfx = (): string => randomBytes(3).toString('hex');
const ctx = (): Contexte => ({ auteur: 'essai:t215', correlation: randomBytes(8).toString('hex') });
const quotas = { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 };

beforeAll(async () => {
  const b = await baseDeTest();
  ({ pool, fermer } = b);
  appPool = b.pool;
  extension = `c3m${sfx()}`;
  await transaction(pool, async (c) => {
    const ident = `essai-${sfx()}`;
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const uid = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: uid,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      extension,
      uid,
    ]);
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
  });
}, 120_000);
afterAll(async () => {
  await fermer();
});

// APP-03 : l'organisation du manifeste et le premier segment du dépôt sont l'identifiant de l'organisation.
const manifeste = (nom: string, ident: string): Manifeste =>
  ({
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: nom, organization: ident },
    spec: {
      domain: `${nom}.${extension}`,
      template: 'web',
      class: 'bronze',
      region: 'mere',
      source: { image: `${REG}/${ident}/app@sha256:${'b'.repeat(64)}` },
      port: 8080,
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
      health: { readiness: '/ok', liveness: '/ok' },
      subdomains: ['www'],
    },
  }) as unknown as Manifeste;

interface App {
  org: string;
  id: string;
  nom: string;
  domaine: string;
  espace: string;
}
async function locataire(): Promise<{ org: string; app: App }> {
  const ident = `org-c3m-${sfx()}`;
  const org = await transaction(pool, (c) => creerOrganisation(c, ctx(), ident, 'org c3'));
  const nom = `c3m${sfx()}`;
  const id = await transaction(pool, async (c) => {
    const d = await demanderCreation(c, ctx(), { quotas, registreInterne: REG }, org, manifeste(nom, ident));
    await changerEtatApplication(c, ctx(), d.applicationId, 'terminer');
    for (const n of [`${nom}.${extension}`, `www.${nom}.${extension}`])
      await c.query(
        `INSERT INTO routes_application (application_id, nom_complet, espace, service, port, actif)
         SELECT id, $2, 't-' || identifiant_technique, 'app', 8080, true FROM applications WHERE id = $1`,
        [d.applicationId, n],
      );
    return d.applicationId;
  });
  const t = (
    await pool.query<{ identifiant_technique: string }>(
      'SELECT identifiant_technique FROM applications WHERE id = $1',
      [id],
    )
  ).rows[0]?.identifiant_technique;
  return { org, app: { org, id, nom, domaine: `${nom}.${extension}`, espace: `t-${t ?? ''}` } };
}

const pod = (nom: string, memoire: number, coeurs: number, t: Date, fenetreS = 15): PodMetrique => ({
  nom,
  horodatage: t,
  fenetreS,
  memoireOctets: memoire,
  processeurCoeurs: coeurs,
});
const metriquesDe = (parEspace: Record<string, PodMetrique[]>): PorteMetriques => ({
  podsDeLEspace: (e) => Promise.resolve(parEspace[e] ?? []),
});

describe('ADM-09 — lecture des quantités de la grappe', () => {
  it('ADM-09 : les quantités Kubernetes sont converties sans perte (nanocœurs, millicœurs, Ki, Mi, Gi)', () => {
    expect(quantite('1500000n')).toBeCloseTo(0.0015, 9);
    expect(quantite('12m')).toBeCloseTo(0.012, 9);
    expect(quantite('3')).toBe(3);
    expect(quantite('5632Ki')).toBe(5_767_168);
    expect(quantite('64Mi')).toBe(67_108_864);
    expect(quantite('1Gi')).toBe(1_073_741_824);
    expect(() => quantite('douze')).toThrow(/illisible/);
    expect(fenetreSecondes('15s')).toBe(15);
    expect(fenetreSecondes('1m30s')).toBe(90);
    expect(() => fenetreSecondes('')).toThrow(/illisible/);
  });
});

describe('ADM-09 — mémoire et processeur (metrics.k8s.io)', () => {
  it('ADM-09 : somme des pods de chaque application, par locataire, période = fenêtre de la source, unités explicites', async () => {
    const a = await locataire();
    const b = await locataire();
    const t = new Date('2026-12-10T10:00:15.000Z');
    const n = await collecterMemoireProcesseur(
      pool,
      metriquesDe({
        [a.app.espace]: [pod('p1', 10_000_000, 0.0125, t), pod('p2', 20_000_000, 0.0075, t)],
        [b.app.espace]: [pod('p1', 5_000_000, 0.001, t)],
      }),
    );
    expect(n).toBeGreaterThanOrEqual(4);
    const m = await lireMesures(pool, a.org, new Date(0), new Date('2030-01-01'));
    const memoire = m.find((x) => x.grandeur === 'memoire');
    const cpu = m.find((x) => x.grandeur === 'processeur');
    expect(memoire).toMatchObject({
      valeur: 30_000_000,
      unite: 'octet',
      source: 'metrics.k8s.io',
      application: a.app.nom,
    });
    expect(cpu).toMatchObject({ valeur: 20, unite: 'millicoeur' });
    expect(memoire?.periodeFin.toISOString()).toBe('2026-12-10T10:00:15.000Z');
    expect(memoire?.periodeDebut.toISOString()).toBe('2026-12-10T10:00:00.000Z');
    expect(memoire?.detail).toEqual({ pods: 2 });
    // Cloisonnement : l'autre locataire n'a que ses propres mesures.
    const mb = await lireMesures(pool, b.org, new Date(0), new Date('2030-01-01'));
    expect(mb.find((x) => x.grandeur === 'memoire')?.valeur).toBe(5_000_000);
    expect(mb.every((x) => x.application === b.app.nom)).toBe(true);
  });

  it('ADM-09 : recollecter la même fenêtre ne double rien (INV-07) ; une application sans pod consomme 0', async () => {
    const a = await locataire();
    const t = new Date('2026-12-10T11:00:15.000Z');
    const porte = metriquesDe({ [a.app.espace]: [pod('p1', 7_000_000, 0.005, t)] });
    const fige = (): Date => new Date('2026-12-10T11:00:20.000Z');
    await collecterMemoireProcesseur(pool, porte, fige);
    expect(await collecterMemoireProcesseur(pool, porte, fige)).toBe(0);
    expect((await lireMesures(pool, a.org, new Date(0), new Date('2030-01-01'))).length).toBe(2);
    const maintenant = (): Date => new Date('2026-12-10T12:00:00.000Z');
    await collecterMemoireProcesseur(pool, metriquesDe({}), maintenant);
    const m = await lireMesures(pool, a.org, new Date('2026-12-10T11:30:00Z'), new Date('2030-01-01'));
    expect(m.map((x) => [x.grandeur, x.valeur])).toEqual([
      ['memoire', 0],
      ['processeur', 0],
    ]);
  });

  it('ADM-09 : une source en panne n’inscrit RIEN pour la collecte (jamais de zéro inventé)', async () => {
    const a = await locataire();
    const panne: PorteMetriques = { podsDeLEspace: () => Promise.reject(new Error('metrics.k8s.io indisponible')) };
    await expect(collecterMemoireProcesseur(pool, panne)).rejects.toThrow(/indisponible/);
    expect((await lireMesures(pool, a.org, new Date(0), new Date('2030-01-01'))).length).toBe(0);
  });
});

describe('ADM-09 — stockage (registre d’usage, DAT-12)', () => {
  it('ADM-09 : seules les réservations CONFIRMÉES comptent, par application ; une libérée ne compte plus', async () => {
    const a = await locataire();
    const reg = new RegistreUsagePg(appPool);
    const plafonds = { application: 10 ** 9, locataire: 10 ** 9 };
    const reserver = async (cle: string, octets: number): Promise<string> => {
      const r = await reg.reserver(a.org, a.app.nom, cle, octets, plafonds);
      if (!('reservation' in r)) throw new Error('réservation refusée');
      return r.reservation;
    };
    const r1 = await reserver('o/1', 1000);
    const r2 = await reserver('o/2', 5000);
    await reserver('o/3', 7777); // reste RESERVEE : objet pas encore déposé
    const r4 = await reserver('o/4', 300);
    await reg.confirmer(r1, 1000);
    await reg.confirmer(r2, 4096); // taille réelle ≤ réservée
    await reg.confirmer(r4, 300);
    await reg.liberer(r4, true); // objet supprimé : seule cette forme libère une réservation CONFIRMEE
    await collecterStockage(pool);
    const m = (await lireMesures(pool, a.org, new Date(0), new Date('2100-01-01'))).filter(
      (x) => x.grandeur === 'stockage',
    );
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ valeur: 5096, unite: 'octet', source: 'registre-usage', application: a.app.nom });
    expect(m[0]?.detail).toEqual({ objets: 2 });
  });
});

describe('ADM-09 — trafic (journal d’accès des passerelles)', () => {
  const ligne = (ts: number, host: string, size: number, lus = 0): string =>
    JSON.stringify({
      level: 'info',
      ts,
      logger: 'http.log.access.log0',
      msg: 'handled request',
      request: { host, uri: '/', method: 'GET' },
      bytes_read: lus,
      size,
      status: 200,
    });

  it('ADM-09 : une ligne d’accès illisible ou sans taille est écartée ; l’hôte perd son port et sa casse', () => {
    expect(analyserLigneAcces('pas du json')).toBeNull();
    expect(analyserLigneAcces('{"ts":1}')).toBeNull();
    expect(analyserLigneAcces(ligne(5, 'Site.BNI:8443', 10, 3))).toEqual({
      ts: 5,
      hote: 'site.bni',
      octetsEntrants: 3,
      octetsSortants: 10,
    });
  });

  it('ADM-09 : octets de corps par locataire et par application sur [début, fin) ; hôte inconnu non attribué ; rejouable', async () => {
    const a = await locataire();
    const b = await locataire();
    const debut = new Date('2026-12-11T00:00:00Z');
    const fin = new Date('2026-12-11T01:00:00Z');
    const t0 = debut.getTime() / 1000;
    const lignes = [
      ligne(t0 + 1, a.app.domaine, 1000, 100),
      ligne(t0 + 2, `www.${a.app.domaine}`, 2000),
      ligne(t0 + 3, b.app.domaine, 500),
      ligne(t0 - 1, a.app.domaine, 99_999), // avant la fenêtre
      ligne(fin.getTime() / 1000, a.app.domaine, 99_999), // borne de fin exclue
      ligne(t0 + 4, 'inconnu.example', 777),
      'ligne corrompue',
    ];
    const bilan = await collecterTrafic(pool, lignes, debut, fin);
    expect(bilan).toMatchObject({ lignes: 4, illisibles: 1, nonAttribuees: 1 });
    const ma = (await lireMesures(pool, a.org, debut, fin)).find((x) => x.grandeur === 'trafic');
    expect(ma).toMatchObject({ valeur: 3100, unite: 'octet', source: 'journal-passerelle' });
    expect(ma?.detail).toMatchObject({ requetes: 2, octets_entrants: 100, octets_sortants: 3000 });
    const mb = (await lireMesures(pool, b.org, debut, fin)).find((x) => x.grandeur === 'trafic');
    expect(mb?.valeur).toBe(500);
    expect((await collecterTrafic(pool, lignes, debut, fin)).ecrites).toBe(0);
  });
});

describe('ADM-09 — export et relevé pour la facturation', () => {
  it('ADM-09 : export CSV et JSON d’UN locataire — mêmes valeurs, rien d’un autre locataire', async () => {
    const a = await locataire();
    const b = await locataire();
    const t = new Date('2026-12-12T10:00:15.000Z');
    await collecterMemoireProcesseur(
      pool,
      metriquesDe({ [a.app.espace]: [pod('p', 1_000_000, 0.01, t)], [b.app.espace]: [pod('p', 9_000_000, 0.09, t)] }),
    );
    const debut = new Date('2026-12-12T00:00:00Z');
    const fin = new Date('2026-12-13T00:00:00Z');
    const mesures = await lireMesures(pool, a.org, debut, fin);
    const csv = exporterCsv(mesures);
    const lignes = csv.trimEnd().split('\r\n');
    expect(lignes[0]).toBe('periode_debut,periode_fin,application,grandeur,unite,valeur,source');
    expect(lignes).toHaveLength(3);
    expect(lignes).toContain(
      `2026-12-12T10:00:00.000Z,2026-12-12T10:00:15.000Z,${a.app.nom},memoire,octet,1000000,metrics.k8s.io`,
    );
    expect(csv).not.toContain(b.app.nom);
    const json = JSON.parse(exporterJson(a.org, mesures)) as {
      organisation: string;
      mesures: { grandeur: string; valeur: number }[];
    };
    expect(json.organisation).toBe(a.org);
    expect(json.mesures.map((m) => [m.grandeur, m.valeur])).toEqual([
      ['memoire', 1_000_000],
      ['processeur', 10],
    ]);
  });

  it('ADM-09 : le CSV protège virgule, guillemet et saut de ligne (RFC 4180)', () => {
    const csv = exporterCsv([
      {
        application: 'a"b,c',
        grandeur: 'trafic',
        unite: 'octet',
        valeur: 1,
        periodeDebut: new Date(0),
        periodeFin: new Date(0),
        source: 'x\ny',
        detail: {},
      },
    ]);
    expect(csv).toContain('"a""b,c"');
    expect(csv).toContain('"x\ny"');
  });

  it('FIN-02 et ADM-09 : le relevé d’usage agrège le registre (somme du trafic, moyenne et maximum des gauges)', async () => {
    const a = await locataire();
    for (const [i, v] of [100, 300, 200].entries())
      await collecterMemoireProcesseur(
        pool,
        metriquesDe({
          [a.app.espace]: [pod('p', v * 1_000_000, 0.01 * (i + 1), new Date(`2026-12-14T0${String(i)}:00:15Z`))],
        }),
      );
    const debut = new Date('2026-12-01T00:00:00Z');
    const fin = new Date('2027-01-01T00:00:00Z');
    const t0 = new Date('2026-12-14T05:00:00Z');
    await collecterTrafic(
      pool,
      [JSON.stringify({ ts: t0.getTime() / 1000, request: { host: a.app.domaine }, size: 40, bytes_read: 2 })],
      new Date('2026-12-14T05:00:00Z'),
      new Date('2026-12-14T06:00:00Z'),
    );
    const r = await releveConsommation(pool, a.org, debut, fin);
    const memoire = r.find((x) => x.grandeur === 'memoire');
    expect(memoire).toMatchObject({
      echantillons: 3,
      moyenne: 200_000_000,
      maximum: 300_000_000,
      application: a.app.nom,
    });
    expect(r.find((x) => x.grandeur === 'trafic')).toMatchObject({ somme: 42, echantillons: 1 });
    expect(r.find((x) => x.grandeur === 'processeur')).toMatchObject({ unite: 'millicoeur', maximum: 30 });
  });

  it('ADM-09 : le registre est en ajout seul — l’application ne modifie ni ne supprime une mesure', async () => {
    const a = await locataire();
    await collecterMemoireProcesseur(
      pool,
      metriquesDe({ [a.app.espace]: [pod('p', 1, 0.001, new Date('2026-12-15T00:00:15Z'))] }),
    );
    await expect(
      appPool.query('UPDATE mesures_consommation SET valeur = 0 WHERE organisation_id = $1', [a.org]),
    ).rejects.toThrow(/permission denied/);
    await expect(appPool.query('DELETE FROM mesures_consommation WHERE organisation_id = $1', [a.org])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      appPool.query(
        "INSERT INTO mesures_consommation (organisation_id, grandeur, unite, valeur, periode_debut, periode_fin, source) VALUES ($1, 'memoire', 'millicoeur', 1, now(), now(), 'x')",
        [a.org],
      ),
    ).rejects.toThrow(/mesures_unite/);
  });
});
