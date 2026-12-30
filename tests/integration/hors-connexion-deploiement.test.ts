/**
 * APP-17, CLI-30, CLI-23 — le CHOIX « hors connexion » au déploiement (décision du MOA du 2026-12-29), sur PostgreSQL et
 * serveur NestJS RÉELS : le choix traverse chaque route (création, mise à jour, déploiement du dépôt de code, route
 * dédiée de la console) et arrive dans `spec.offline` ; une valeur invalide est refusée ; `desactive` ne sert aucun
 * service worker ; le choix explicite prime sur souverain.yaml ; journal d'audit ; cloisonnement et droits.
 * Navigateur : tests/e2e/hors-connexion-deploiement-navigateur.test.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyseurFlux } from '../../apps/api/src/domaine/analyse-flux.js';
import type { Moteur } from '../../apps/api/src/domaine/applications.js';
import { REGLAGES_DEPOT_DEFAUT } from '../../apps/api/src/domaine/limites-depot.js';
import type { ConfigDepotsSources } from '../../apps/api/src/http/depots-sources.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { StockageMemoire } from '../sources/outils-stockage.js';
import { banc, requete, type Banc, type Locataire } from './api-base.js';
import { creerSite } from './hors-connexion-banc.js';

const REG = 'registre.souverain.internal:5000';
const D = `sha256:${'a'.repeat(64)}`;
const SDK = 'souverain-sync/v1';
let b: Banc;
let A: Locataire;
let B: Locataire;
let identA = '';
let extension = '';

const saine: AnalyseurFlux = {
  ouvrir: () => ({
    ecrire: () => Promise.resolve(),
    terminer: () => Promise.resolve({ etat: 'sain' as const }),
    annuler: () => undefined,
  }),
};

beforeAll(async () => {
  b = await banc();
  A = await b.locataire();
  B = await b.locataire();
  identA =
    (
      await b.pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [
        A.organisationId,
      ])
    ).rows[0]?.identifiant ?? '';
  extension = `hcx${randomBytes(3).toString('hex')}`;
  await transaction(b.pool, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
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
  (b.config as { moteur?: Moteur }).moteur = {
    pool: b.pool,
    grappe: undefined as never,
    chaine: undefined as never,
    registreInterne: REG,
    quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
    modeleEspace: '',
    delaiPretMs: 1000,
  };
  (b.config as { depotsSources?: ConfigDepotsSources }).depotsSources = {
    depots: { stockage: new StockageMemoire(), reglages: { ...REGLAGES_DEPOT_DEFAUT }, analyseur: saine },
  };
}, 120_000);
afterAll(async () => b.fermer(), 60_000);

const H = '/api/v1/hors-connexion';
const put = async (l: Locataire, id: string, corps: unknown, cle: string = crypto.randomUUID()) => {
  await b.viderDebit();
  const r = await b.serveur.app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: 'PUT',
      url: `/api/v1/applications/${id}/hors-connexion`,
      headers: { authorization: `Bearer ${l.jeton}`, 'content-type': 'application/json', 'idempotency-key': cle },
      payload: JSON.stringify(corps),
    });
  return { statut: r.statusCode, corps: r.json<Record<string, unknown>>() };
};
const lireChoix = async (l: Locataire, id: string) => {
  await b.viderDebit();
  return requete(b.serveur, 'GET', `/api/v1/applications/${id}/hors-connexion`, { jeton: l.jeton });
};
const manifesteDe = async (id: string): Promise<{ spec: Record<string, unknown> }> =>
  (
    await b.pool.query<{ manifeste: { spec: Record<string, unknown> } }>(
      'SELECT manifeste FROM applications WHERE id = $1',
      [id],
    )
  ).rows[0]?.manifeste ?? { spec: {} };
const offlineDe = async (id: string): Promise<unknown> => (await manifesteDe(id)).spec['offline'];
const brut = async (url: string): Promise<{ statut: number; corps: string }> => {
  await b.viderDebit();
  const r = await b.serveur.app.getHttpAdapter().getInstance().inject({ method: 'GET', url });
  return { statut: r.statusCode, corps: r.body };
};

describe('APP-17 CLI-30 : le choix traverse la route dédiée (console) et arrive dans spec.offline', () => {
  it('APP-17 : par défaut le choix est « desactive » et le site n’a aucun service worker (404)', async () => {
    const s = await creerSite(b, A, undefined);
    expect((await lireChoix(A, s.applicationId)).corps).toEqual({ mode: 'desactive' });
    expect((await brut(`${H}/sites/${s.nom}/sw.js`)).statut).toBe(404);
  });

  it('CLI-30 : lecture → niveau L (routes données, quota donné) ; le service worker est servi', async () => {
    const s = await creerSite(b, A, undefined);
    const r = await put(A, s.applicationId, { mode: 'lecture', routes: ['/', '/a/*'], quotaMb: 5 });
    expect(r.statut, JSON.stringify(r.corps)).toBe(200);
    expect(await offlineDe(s.applicationId)).toEqual({ level: 'L', routes: ['/', '/a/*'], quotaMb: 5 });
    expect((await lireChoix(A, s.applicationId)).corps).toEqual({ mode: 'lecture', routes: ['/', '/a/*'], quotaMb: 5 });
    expect((await brut(`${H}/sites/${s.nom}/sw.js`)).statut).toBe(200);
    expect(JSON.parse((await brut(`${H}/sites/${s.nom}/politique`)).corps)).toMatchObject({
      niveau: 'L',
      ecritures: false,
      quotaOctets: 5 * 1024 * 1024,
    });
  });

  it('CLI-30 : lecture_ecriture_differee → niveau A avec le SDK de synchronisation (écritures déclarées)', async () => {
    const s = await creerSite(b, A, undefined);
    expect((await put(A, s.applicationId, { mode: 'lecture_ecriture_differee', routes: ['/'] })).statut).toBe(200);
    expect(await offlineDe(s.applicationId)).toEqual({ level: 'A', routes: ['/'], syncSdk: SDK });
    expect(JSON.parse((await brut(`${H}/sites/${s.nom}/politique`)).corps)).toMatchObject({
      niveau: 'A',
      ecritures: true,
    });
  });

  it('APP-17 : desactive retire le bloc : plus de service worker (404) ; le quota par défaut reste 100 Mo (CLI-22)', async () => {
    const s = await creerSite(b, A, { level: 'L', routes: ['/'] });
    expect((await brut(`${H}/sites/${s.nom}/sw.js`)).statut).toBe(200);
    expect((await put(A, s.applicationId, { mode: 'desactive' })).statut).toBe(200);
    expect(await offlineDe(s.applicationId)).toBeUndefined();
    expect((await brut(`${H}/sites/${s.nom}/sw.js`)).statut).toBe(404);
    const t = await creerSite(b, A, undefined);
    await put(A, t.applicationId, { mode: 'lecture', routes: ['/'] });
    expect(
      (JSON.parse((await brut(`${H}/sites/${t.nom}/politique`)).corps) as { quotaOctets: number }).quotaOctets,
    ).toBe(100 * 1024 * 1024);
  });

  it('APP-17 : un site qui n’est pas statique doit lister ses pages (422) ; le choix explicite garde les routes du fichier', async () => {
    const s = await creerSite(b, A, undefined);
    const r = await put(A, s.applicationId, { mode: 'lecture' });
    expect(r.statut).toBe(422);
    expect(r.corps['code']).toBe('OFFLINE_ROUTES_REQUIRED');
    expect(await offlineDe(s.applicationId)).toBeUndefined();
    // souverain.yaml avait déjà des routes et le niveau A : le choix « lecture » prime sur le niveau, garde les routes.
    const t = await creerSite(b, A, { level: 'A', routes: ['/x'], syncSdk: SDK, quotaMb: 9 });
    expect((await put(A, t.applicationId, { mode: 'lecture' })).statut).toBe(200);
    expect(await offlineDe(t.applicationId)).toEqual({ level: 'L', routes: ['/x'], quotaMb: 9 });
  });

  it('APP-17 : valeurs invalides refusées (400), incohérence (422), îlot local non livré (501) ; rien n’est écrit', async () => {
    const s = await creerSite(b, A, undefined);
    for (const corps of [
      { mode: 'toujours' },
      { mode: 'lecture', routes: ['relatif'] },
      { mode: 'lecture', routes: [], quotaMb: 5 },
      { mode: 'lecture', routes: ['/'], quotaMb: 0 },
      { mode: 'lecture', routes: ['/'], quotaMb: 2000 },
      { mode: 'lecture', routes: ['/'], quotaMb: 1.5 },
      { mode: 'lecture', routes: ['/'], autre: 1 },
      {},
    ])
      expect((await put(A, s.applicationId, corps)).statut, JSON.stringify(corps)).toBe(400);
    const inco = await put(A, s.applicationId, { mode: 'desactive', routes: ['/'] });
    expect(inco.statut).toBe(422);
    expect(inco.corps['code']).toBe('OFFLINE_CHOICE_INCOHERENT');
    const ilot = await put(A, s.applicationId, { mode: 'ilot_local', routes: ['/'] });
    expect(ilot.statut).toBe(501);
    expect(ilot.corps['code']).toBe('OFFLINE_ISLAND_NOT_DELIVERED');
    expect(await offlineDe(s.applicationId)).toBeUndefined();
  });

  it('ADM-06 : le changement est journalisé (avant et après) ; la même clé d’idempotence rejoue sans second effet', async () => {
    const s = await creerSite(b, A, undefined);
    const cle = crypto.randomUUID();
    const corps = { mode: 'lecture', routes: ['/'] };
    expect((await put(A, s.applicationId, corps, cle)).statut).toBe(200);
    expect((await put(A, s.applicationId, corps, cle)).statut).toBe(200);
    const j = await b.pool.query<{ avant: { mode: string }; apres: { mode: string } }>(
      "SELECT avant, apres FROM journal_audit WHERE action = 'application.hors_connexion_modifie' AND ressource = $1",
      [`application/${s.applicationId}`],
    );
    expect(j.rowCount).toBe(1);
    expect(j.rows[0]?.avant).toEqual({ mode: 'desactive' });
    expect(j.rows[0]?.apres).toMatchObject({ mode: 'lecture' });
  });

  it('ADM-12 : une autre organisation ne voit ni ne change rien (404) ; applications:lire ne suffit pas pour écrire (403)', async () => {
    const s = await creerSite(b, A, undefined);
    expect((await put(B, s.applicationId, { mode: 'lecture', routes: ['/'] })).statut).toBe(404);
    expect((await lireChoix(B, s.applicationId)).statut).toBe(404);
    const lecteur = { ...A, jeton: await b.jetonDe(A, ['applications:lire']) };
    expect((await put(lecteur, s.applicationId, { mode: 'lecture', routes: ['/'] })).statut).toBe(403);
    expect((await lireChoix(lecteur, s.applicationId)).statut).toBe(200);
    expect(await offlineDe(s.applicationId)).toBeUndefined();
  });
});

const manifeste = (n: string, offline?: unknown): Record<string, unknown> => ({
  apiVersion: 'souverain/v1',
  kind: 'Application',
  metadata: { name: n, organization: identA },
  spec: {
    domain: `${n}.${extension}`,
    template: 'web',
    class: 'argent',
    region: 'mere',
    source: { image: `${REG}/${identA}/site@${D}` },
    port: 8080,
    resources: { limits: { cpu: '100m', memory: '64Mi' } },
    health: { readiness: '/ok', liveness: '/ok' },
    services: { cache: { memory: '64Mi' }, sessions: 'cache' },
    ...(offline !== undefined ? { offline } : {}),
  },
});

describe('APP-17 : le choix traverse la création, la mise à jour et le déploiement du dépôt de code', () => {
  it('APP-01 : POST /applications avec horsConnexion — le choix explicite prime sur le bloc du manifeste', async () => {
    const n = `hc${randomBytes(3).toString('hex')}`;
    const r = await requete(b.serveur, 'POST', '/api/v1/applications', {
      jeton: A.jeton,
      corps: {
        organisationId: A.organisationId,
        manifeste: manifeste(n, { level: 'A', routes: ['/x'], syncSdk: SDK }),
        horsConnexion: { mode: 'lecture', routes: ['/y'], quotaMb: 3 },
      },
    });
    expect(r.statut, JSON.stringify(r.corps)).toBe(202);
    const id = String(r.corps['ressourceId']);
    expect(await offlineDe(id)).toEqual({ level: 'L', routes: ['/y'], quotaMb: 3 });
    // Sans le choix, le manifeste reste tel qu'écrit (rien n'est ajouté en silence).
    const m = `hc${randomBytes(3).toString('hex')}`;
    const r2 = await requete(b.serveur, 'POST', '/api/v1/applications', {
      jeton: A.jeton,
      corps: { organisationId: A.organisationId, manifeste: manifeste(m) },
    });
    expect(r2.statut, JSON.stringify(r2.corps)).toBe(202);
    expect(await offlineDe(String(r2.corps['ressourceId']))).toBeUndefined();
    // Choix invalide : refus avant toute mise en file.
    const r3 = await requete(b.serveur, 'POST', '/api/v1/applications', {
      jeton: A.jeton,
      corps: {
        organisationId: A.organisationId,
        manifeste: manifeste(`hc${randomBytes(3).toString('hex')}`),
        horsConnexion: { mode: 'ilot_local', routes: ['/'] },
      },
    });
    expect(r3.statut).toBe(501);
  });

  it('APP-06 : mettre_a_jour avec horsConnexion fusionne le choix dans le manifeste ; un choix refusé n’ouvre aucune tâche', async () => {
    const s = await creerSite(b, A, undefined);
    const image = { image: `${REG}/${identA}/site@${D}` };
    const refus = await requete(b.serveur, 'POST', `/api/v1/applications/${s.applicationId}/actions/mettre_a_jour`, {
      jeton: A.jeton,
      corps: { source: image, horsConnexion: { mode: 'lecture' } },
    });
    expect(refus.statut).toBe(422);
    expect((await b.pool.query('SELECT 1 FROM taches WHERE ressource_id = $1', [s.applicationId])).rowCount).toBe(0);
    const ok = await requete(b.serveur, 'POST', `/api/v1/applications/${s.applicationId}/actions/mettre_a_jour`, {
      jeton: A.jeton,
      corps: { source: image, horsConnexion: { mode: 'lecture', routes: ['/'] } },
    });
    expect(ok.statut, JSON.stringify(ok.corps)).toBe(202);
    expect(await offlineDe(s.applicationId)).toEqual({ level: 'L', routes: ['/'] });
  });

  it('APP-06 : deployer (dépôt de code) avec horsConnexion fusionne le choix, qui prime sur souverain.yaml', async () => {
    const s = await creerSite(b, A, { level: 'A', routes: ['/old'], syncSdk: SDK });
    const x = Buffer.from('x'.repeat(2000));
    const d = await requete(b.serveur, 'POST', '/api/v1/depots-sources', {
      jeton: A.jeton,
      corps: {
        organisationId: A.organisationId,
        nature: 'code',
        format: 'tar.gz',
        sha256: createHash('sha256').update(x).digest('hex'),
        taille: x.length,
      },
    });
    expect(d.statut, JSON.stringify(d.corps)).toBe(201);
    const depot = String(d.corps['id']);
    // L'image construite : la construction elle-même est éprouvée par tests/sources/construction-sources.test.ts.
    await b.pool.query('UPDATE depots_sources SET image_depot = $2, image_empreinte = $3 WHERE id = $1', [
      depot,
      `${identA}/site`,
      D,
    ]);
    const dep = (corps: unknown) =>
      requete(b.serveur, 'POST', `/api/v1/depots-sources/${depot}/actions/deployer`, { jeton: A.jeton, corps });
    expect((await dep({ applicationId: s.applicationId, horsConnexion: { mode: 'toujours' } })).statut).toBe(400);
    expect(await offlineDe(s.applicationId)).toEqual({ level: 'A', routes: ['/old'], syncSdk: SDK });
    const ok = await dep({ applicationId: s.applicationId, horsConnexion: { mode: 'desactive' } });
    expect(ok.statut, JSON.stringify(ok.corps)).toBe(202);
    expect(await offlineDe(s.applicationId)).toBeUndefined();
  });
});
