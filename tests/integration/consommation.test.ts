/**
 * T2-15 — ADM-09 : consommation mesurée par locataire, inscrite en ajout seul (migration 0037), exportable,
 * exposée à la facturation (FIN-02). Ici : la logique de collecte, d'attribution, d'export et de cloisonnement sur la
 * VRAIE base, avec des sources injectées. La mesure rapprochée des sources RÉELLES (metrics-server, Garage,
 * journal de Caddy) est jugée par tests/grappe/locataire-suspension.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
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
  lignesDuJournal,
  lireMesures,
  releveConsommation,
  type PodMetrique,
  type PorteMetriques,
} from '../../apps/api/src/domaine/consommation.js';
import {
  demarrerConsommation,
  tourConsommation,
  VERROU_CONSOMMATION,
  type ConfigConsommation,
} from '../../apps/api/src/domaine/consommation-fond.js';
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

/** Écrit une mesure telle que le registre la porte (les bornes de lecture se jugent sur ce que la base contient). */
async function inserer(
  org: string,
  application: string,
  grandeur: 'memoire' | 'trafic',
  valeur: number,
  debut: string,
  fin: string,
  source: string,
): Promise<void> {
  await appPool.query(
    `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source)
     VALUES ($1, $2, $3, 'octet', $4, $5, $6, $7)`,
    [org, application, grandeur, valeur, debut, fin, source],
  );
}

describe('ADM-09 — une seule règle de bornes pour la lecture, l’export et le relevé', () => {
  it('ADM-09 : une mesure appartient à ]début, fin] par la FIN de sa période ; lecture et relevé disent la même chose', async () => {
    const a = await locataire();
    const T = (h: number): string => `2027-03-01T${String(h).padStart(2, '0')}:00:00Z`;
    // Trois mesures de gauge qui s'achèvent pile aux bornes 01:00, 02:00, 03:00 ; une quatrième dans ]01:00, 02:00].
    await inserer(a.org, a.app.nom, 'memoire', 1, T(0), T(1), 'src');
    await inserer(a.org, a.app.nom, 'memoire', 10, T(1), T(2), 'src');
    await inserer(a.org, a.app.nom, 'memoire', 100, T(2), T(3), 'src');
    await inserer(a.org, a.app.nom, 'memoire', 1000, '2027-03-01T01:10:00Z', '2027-03-01T01:20:00Z', 'src');
    const d = (h: number): Date => new Date(T(h));
    const lues = async (x: number, y: number): Promise<number[]> =>
      (await lireMesures(pool, a.org, d(x), d(y))).map((m) => m.valeur);
    const relevees = async (x: number, y: number): Promise<number> =>
      (await releveConsommation(pool, a.org, d(x), d(y))).reduce((n, l) => n + l.echantillons, 0);
    // Début exclu, fin incluse.
    expect(await lues(1, 2)).toEqual([1000, 10]);
    expect(await lues(2, 3)).toEqual([100]);
    expect(await lues(0, 1)).toEqual([1]);
    // Intervalles contigus : chaque mesure est comptée UNE fois (ni perdue, ni doublée), par l'une et l'autre lecture.
    for (const [x, y] of [
      [0, 1],
      [1, 2],
      [2, 3],
      [1, 3],
      [0, 3],
    ] as const)
      expect(await relevees(x, y), `relevé ]${String(x)}, ${String(y)}]`).toBe((await lues(x, y)).length);
    expect((await lues(0, 1)).length + (await lues(1, 2)).length + (await lues(2, 3)).length).toBe(
      (await lues(0, 3)).length,
    );
    // Le relevé de ]1, 2] porte la mesure qui s'achève à 02:00 (l'ancienne borne « < fin » l'excluait).
    const r = await releveConsommation(pool, a.org, d(1), d(2));
    expect(r.find((l) => l.grandeur === 'memoire')).toMatchObject({ echantillons: 2, maximum: 1000 });
  });

  it('ADM-09 : la limite d’un export rend limite + 1 lignes pour que l’appelant détecte le dépassement', async () => {
    const a = await locataire();
    for (let i = 0; i < 5; i++)
      await inserer(a.org, a.app.nom, 'memoire', i, '2027-03-02T00:00:00Z', `2027-03-02T00:0${String(i + 1)}:00Z`, 's');
    const debut = new Date('2027-03-01T00:00:00Z');
    const fin = new Date('2027-03-03T00:00:00Z');
    expect(await lireMesures(pool, a.org, debut, fin, 10)).toHaveLength(5);
    expect(await lireMesures(pool, a.org, debut, fin, 5)).toHaveLength(5);
    expect(await lireMesures(pool, a.org, debut, fin, 4)).toHaveLength(5);
    expect(await lireMesures(pool, a.org, debut, fin, 2)).toHaveLength(3);
  });
});

describe('ADM-09 — trafic : aucune ligne du journal n’est comptée deux fois', () => {
  const ligne = (ts: number, host: string, size: number): string =>
    JSON.stringify({ ts, request: { host }, size, bytes_read: 0 });

  it('ADM-09 : une fenêtre qui en recoupe une autre déjà mesurée est refusée ; le rejeu exact et la fenêtre contiguë sont admis', async () => {
    const a = await locataire();
    const debut = new Date('2027-03-10T00:00:00Z');
    const fin = new Date('2027-03-10T01:00:00Z');
    const t0 = debut.getTime() / 1000;
    const lignes = [ligne(t0 + 10, a.app.domaine, 100), ligne(t0 + 2000, a.app.domaine, 200)];
    expect((await collecterTrafic(pool, lignes, debut, fin)).ecrites).toBe(1);
    // Rejeu exact : sans effet (INV-07), pas d'erreur.
    expect((await collecterTrafic(pool, lignes, debut, fin)).ecrites).toBe(0);
    // Chevauchements de toute forme : refusés, rien n'est écrit.
    const decale = (x: number, y: number): [Date, Date] => [new Date(debut.getTime() + x), new Date(fin.getTime() + y)];
    for (const [x, y] of [
      [1_800_000, 1_800_000], // décalée d'une demi-fenêtre
      [-1_800_000, -1_800_000],
      [60_000, -60_000], // incluse
      [-60_000, 60_000], // englobante
      [0, 60_000], // même début, fin différente
      [-60_000, 0], // même fin, début différent
    ] as const) {
      const [d2, f2] = decale(x, y);
      await expect(collecterTrafic(pool, lignes, d2, f2), `${String(x)}/${String(y)}`).rejects.toThrow(
        /double comptage/,
      );
    }
    // Fenêtre inversée ou vide : refusée.
    await expect(collecterTrafic(pool, lignes, fin, debut)).rejects.toThrow(/vide ou inversée/);
    await expect(collecterTrafic(pool, lignes, debut, debut)).rejects.toThrow(/vide ou inversée/);
    // Fenêtre contiguë (début = fin de la précédente) : admise, et la ligne de la borne n'est comptée qu'une fois.
    const suivante = new Date(fin.getTime() + 3_600_000);
    const aLaBorne = ligne(fin.getTime() / 1000, a.app.domaine, 50);
    expect((await collecterTrafic(pool, [...lignes, aLaBorne], fin, suivante)).ecrites).toBe(1);
    const total = (await lireMesures(pool, a.org, debut, suivante))
      .filter((m) => m.grandeur === 'trafic')
      .reduce((n, m) => n + m.valeur, 0);
    expect(total).toBe(100 + 200 + 50);
  });
});

describe('ADM-09 — journal des passerelles : fichiers en clair, compressés, anciens', () => {
  const l = (ts: number): string => JSON.stringify({ ts, request: { host: 'x.example' }, size: 1 });
  const lire = async (dossier: string, depuis?: Date): Promise<string[]> => {
    const sortie: string[] = [];
    for await (const x of lignesDuJournal(dossier, depuis)) sortie.push(x);
    return sortie;
  };

  it('ADM-09 : acces.log et les archives .log.gz de rotation sont lus ; un fichier plus ancien que la fenêtre ne l’est pas', async () => {
    const dossier = mkdtempSync(join(tmpdir(), 'c6-journal-'));
    const actif = join(dossier, 'acces.log');
    const archive = join(dossier, 'acces-2027-03-10T00-00-00.000.log.gz');
    const vieille = join(dossier, 'acces-2027-01-01T00-00-00.000.log.gz');
    const autre = join(dossier, 'autre.txt');
    writeFileSync(actif, `${l(300)}\n\n${l(301)}\n`);
    writeFileSync(archive, gzipSync(`${l(200)}\n${l(201)}\n`));
    writeFileSync(vieille, gzipSync(`${l(1)}\n`));
    writeFileSync(autre, `${l(999)}\n`);
    utimesSync(actif, new Date('2027-03-10T01:00:00Z'), new Date('2027-03-10T01:00:00Z'));
    utimesSync(vieille, new Date('2027-01-01T00:00:00Z'), new Date('2027-01-01T00:00:00Z'));
    utimesSync(archive, new Date('2027-03-10T00:00:00Z'), new Date('2027-03-10T00:00:00Z'));
    // Sans borne : tout le journal, jamais un fichier étranger.
    const toutes = (await lire(dossier)).map((x) => (JSON.parse(x) as { ts: number }).ts).sort((x, y) => x - y);
    expect(toutes).toEqual([1, 200, 201, 300, 301]);
    // Avec la fenêtre : la vieille archive (rotation en janvier) est ignorée, l'archive récente est lue.
    const depuis = new Date('2027-03-09T00:00:00Z');
    const recentes = (await lire(dossier, depuis))
      .map((x) => (JSON.parse(x) as { ts: number }).ts)
      .sort((x, y) => x - y);
    expect(recentes).toEqual([200, 201, 300, 301]);
  });

  it('ADM-09 : une archive corrompue lève l’erreur (la collecte alerte), elle n’est jamais lue à moitié en silence', async () => {
    const dossier = mkdtempSync(join(tmpdir(), 'c6-journal-'));
    writeFileSync(join(dossier, 'acces-x.log.gz'), Buffer.from('ceci n’est pas du gzip'));
    await expect(lire(dossier)).rejects.toThrow();
  });
});

describe('ADM-09 — collecte de fond (tâche démarrée par le point d’entrée)', () => {
  const ligne = (ts: number, host: string, size: number): string =>
    JSON.stringify({ ts, request: { host }, size, bytes_read: 0 });
  /** Journal d'essai ; sa dernière écriture est datée de l'horloge injectée (comme celle d'un journal vivant). */
  const dossierJournal = (lignes: string[], ecritA: Date): string => {
    const d = mkdtempSync(join(tmpdir(), 'c6-journal-'));
    writeFileSync(join(d, 'acces.log'), `${lignes.join('\n')}\n`);
    utimesSync(join(d, 'acces.log'), ecritA, ecritA);
    return d;
  };
  const T0 = new Date('2027-04-01T00:00:00Z');
  const a0 = (s: number): Date => new Date(T0.getTime() + s * 1000);
  const trafic = async (org: string): Promise<number> =>
    (await lireMesures(pool, org, new Date(0), new Date('2100-01-01')))
      .filter((m) => m.grandeur === 'trafic')
      .reduce((n, m) => n + m.valeur, 0);

  it('ADM-09 : des tours successifs comptent chaque ligne du journal exactement une fois (fenêtres contiguës), sans trou', async () => {
    const a = await locataire();
    const t0 = T0.getTime() / 1000;
    const dossier = dossierJournal(
      [
        ligne(t0 + 10, a.app.domaine, 1),
        ligne(t0 + 290, a.app.domaine, 10),
        ligne(t0 + 297, a.app.domaine, 100), // dans le délai de grâce du tour 1 : repris par le tour 2, pas perdu
        ligne(t0 + 400, a.app.domaine, 1000),
        ligne(t0 + 1000, a.app.domaine, 99_999), // après le tour 2 : pas encore mesuré
      ],
      a0(700),
    );
    let maintenant = a0(300);
    const c: ConfigConsommation = { pool, dossierJournal: dossier, intervalleMs: 300_000, horloge: () => maintenant };
    const alertes: string[] = [];
    const alerter = (m: string): void => {
      alertes.push(m);
    };
    expect((await tourConsommation(c, alerter))?.ecrites['trafic']).toBe(1);
    expect(await trafic(a.org)).toBe(1 + 10);
    // Le tour suivant a lieu en retard (tour manqué, verrou tenu ailleurs) : la fenêtre reprend où la précédente s'est
    // arrêtée, elle n'est pas limitée à un intervalle (la ligne de t0 + 400 ne serait sinon jamais comptée).
    maintenant = a0(900);
    expect((await tourConsommation(c, alerter))?.ecrites['trafic']).toBe(1);
    expect(await trafic(a.org)).toBe(1 + 10 + 100 + 1000);
    // Rejouer le même instant ne change rien (fenêtre vide : rien n'est écrit, rien n'est compté deux fois).
    expect((await tourConsommation(c, alerter))?.ecrites['trafic']).toBe(0);
    expect(await trafic(a.org)).toBe(1111);
    expect(alertes).toEqual([]);
    // Les mesures de trafic de ce locataire sont contiguës : la fin de l'une est le début de la suivante.
    const m = (await lireMesures(pool, a.org, new Date(0), new Date('2100-01-01'))).filter(
      (x) => x.grandeur === 'trafic',
    );
    expect(m).toHaveLength(2);
    expect(m[1]?.periodeDebut.toISOString()).toBe(m[0]?.periodeFin.toISOString());
  });

  it('ADM-09 : la panne d’une source est ALERTÉE sans arrêter les autres ; une source non configurée n’écrit AUCUN zéro', async () => {
    const a = await locataire();
    const dossier = dossierJournal(
      [ligne(T0.getTime() / 1000 + 86_400 * 30 + 10, a.app.domaine, 5)],
      new Date(T0.getTime() + 86_400_000 * 30 + 60_000),
    );
    const alertes: { message: string; champs: Record<string, unknown> }[] = [];
    const alerter = (message: string, champs: Record<string, unknown>): void => {
      alertes.push({ message, champs });
    };
    const maintenant = new Date(T0.getTime() + 86_400_000 * 30 + 60_000);
    const panne: PorteMetriques = { podsDeLEspace: () => Promise.reject(new Error('metrics.k8s.io 10.0.0.1 refuse')) };
    const bilan = await tourConsommation(
      { pool, metriques: panne, dossierJournal: dossier, intervalleMs: 120_000, horloge: () => maintenant },
      alerter,
    );
    expect(bilan?.ecrites).toMatchObject({ memoire_processeur: null, trafic: 1 });
    expect(alertes).toHaveLength(1);
    expect(alertes[0]?.message).toMatch(/metrics\.k8s\.io.*ADM-09/);
    expect(JSON.stringify(alertes[0]?.champs)).not.toContain('10.0.0.1');
    expect(await trafic(a.org)).toBe(5);
    // Sans journal ni grappe configurés : ni trafic, ni mémoire, ni processeur — aucune ligne, jamais un zéro inventé.
    const b = await locataire();
    const sans = await tourConsommation({ pool, intervalleMs: 120_000, horloge: () => maintenant }, alerter);
    expect(sans?.ecrites).toEqual({ memoire_processeur: null, stockage: expect.any(Number) as number, trafic: null });
    expect(
      (await lireMesures(pool, b.org, new Date(0), new Date('2100-01-01'))).filter((m) => m.grandeur !== 'stockage'),
    ).toEqual([]);
  });

  it('ADM-09 : un journal illisible (dossier absent) est ALERTÉ et ne produit aucune mesure de trafic', async () => {
    const alertes: string[] = [];
    const bilan = await tourConsommation(
      {
        pool,
        dossierJournal: join(tmpdir(), `c6-absent-${sfx()}`),
        intervalleMs: 120_000,
        horloge: () => new Date('2027-06-01T00:00:00Z'),
      },
      (m) => alertes.push(m),
    );
    expect(bilan?.ecrites['trafic']).toBeNull();
    expect(alertes).toHaveLength(1);
    expect(alertes[0]).toContain('journal-passerelle');
  });

  it('ADM-09 : un seul tour à la fois dans la plateforme (verrou tenu ailleurs : le tour saute, rien n’est écrit)', async () => {
    const a = await locataire();
    const dossier = dossierJournal(
      [ligne(new Date('2027-07-01T00:00:10Z').getTime() / 1000, a.app.domaine, 7)],
      new Date('2027-07-01T00:05:00Z'),
    );
    const c: ConfigConsommation = {
      pool,
      dossierJournal: dossier,
      intervalleMs: 300_000,
      horloge: () => new Date('2027-07-01T00:05:00Z'),
    };
    const autre = await pool.connect();
    try {
      await autre.query('SELECT pg_advisory_lock($1)', [VERROU_CONSOMMATION]);
      expect(await tourConsommation(c, () => undefined)).toBeNull();
      expect(await trafic(a.org)).toBe(0);
    } finally {
      await autre.query('SELECT pg_advisory_unlock($1)', [VERROU_CONSOMMATION]);
      autre.release();
    }
    expect(await tourConsommation(c, () => undefined)).not.toBeNull();
    expect(await trafic(a.org)).toBe(7);
  });

  it('ADM-09 : la minuterie collecte d’elle-même, un tour à la fois, et l’arrêt attend le tour en cours', async () => {
    await locataire();
    let premier: string | undefined;
    let tours = 0;
    let enVol = 0;
    let maxEnVol = 0;
    const metriques: PorteMetriques = {
      podsDeLEspace: async (espace) => {
        premier ??= espace;
        if (espace === premier) tours++;
        enVol++;
        maxEnVol = Math.max(maxEnVol, enVol);
        // Le premier tour dure plus que l'intervalle de la minuterie : un second tour ne doit PAS le doubler.
        if (espace === premier && tours === 1) await new Promise((r) => setTimeout(r, 1500));
        enVol--;
        return [];
      },
    };
    const arreter = demarrerConsommation({ pool, metriques, intervalleMs: 1000 }, () => undefined);
    const debut = Date.now();
    while (tours < 2 && Date.now() - debut < 20_000) await new Promise((r) => setTimeout(r, 50));
    expect(tours).toBeGreaterThanOrEqual(2);
    await arreter();
    expect(enVol).toBe(0); // le tour en cours a été attendu
    const apres = tours;
    await new Promise((r) => setTimeout(r, 1500));
    expect(tours).toBe(apres);
    expect(maxEnVol).toBe(1);
  });

  it('ADM-09 : un intervalle hors bornes est refusé au démarrage (échec fermé)', () => {
    for (const ms of [0, 999, Number.NaN, 86_400_001])
      expect(() => demarrerConsommation({ pool, intervalleMs: ms }, () => undefined)).toThrow(/intervalle invalide/);
  });
});
