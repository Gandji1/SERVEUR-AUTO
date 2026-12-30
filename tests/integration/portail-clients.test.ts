/**
 * D32 (décision de l'utilisateur, à signer) — PORTAIL DES CLIENTS, INSCRIPTION OUVERTE SANS VALIDATION, essais RÉELS :
 * API NestJS, PostgreSQL, Valkey et Keycloak 26.8.2 (realm « locataires » = infra/identite/realms/locataires.json importé
 * tel quel, flux code + PKCE S256, formulaire d'inscription et de connexion de Keycloak).
 * ADM-05 (session par témoin, CSRF), ADM-01 (aucun droit de plateforme), ADM-08 (suspension), ADM-06 (audit de chaque création),
 * API-05 (jetons inchangés), INV-05 (une source de vérité des quotas), isolation inter-locataires.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { demanderCreation, type Moteur } from '../../apps/api/src/domaine/applications.js';
import type { ObjetKube, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { inscrireOuRetrouver, quotasInscrits } from '../../apps/api/src/domaine/inscription-locataires.js';
import { changerEtatOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { serviceReglages } from '../../apps/api/src/domaine/reglages-plateforme.js';
import { ouvrirSession, validerSession } from '../../apps/api/src/domaine/sessions.js';
import { suspendreApplications, reactiverApplications } from '../../apps/api/src/domaine/suspension-locataire.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, type Banc } from './api-base.js';
import {
  appelerAvecTemoin,
  creerRealmLocataires,
  inscrireChezKeycloak,
  seConnecterChezKeycloak,
} from './portail-clients-banc.js';

const KC = inject('keycloakUrl');
const REALM = `locataires-h55-${randomBytes(4).toString('hex')}`;
const ORIGINE = 'https://portail.essai.invalid';
const RETOUR = `${ORIGINE}/api/v1/connexion/retour`;
const TEMOIN = '__Host-souverain-portail';
const REG = 'registre.souverain.internal:5000';
const D = `sha256:${'a'.repeat(64)}`;
let b: Banc;
let admin = '';
let extension = '';
const mdp = (): string => `Mdp-${randomBytes(10).toString('hex')}`;

const ctx = () => ({ auteur: 'essai:portail', correlation: randomBytes(8).toString('hex') });
const grappe: PorteEspaces = {
  appliquer: (_objets: readonly ObjetKube[]) => Promise.resolve(),
  supprimer: () => Promise.resolve(),
  supprimerEspace: () => Promise.resolve(),
  espaceExiste: () => Promise.resolve(true),
  etatDeploiement: () => Promise.resolve(undefined),
  adresseService: () => Promise.resolve('10.43.0.9'),
};
const moteur = (pool: Moteur['pool']): Moteur => ({
  pool,
  grappe,
  chaine: undefined as never,
  registreInterne: REG,
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace: '',
  delaiPretMs: 1000,
});
const manifeste = (n: string, organisation: string): Record<string, unknown> => ({
  apiVersion: 'souverain/v1',
  kind: 'Application',
  metadata: { name: n, organization: organisation },
  spec: {
    domain: `${n}.${extension}`,
    template: 'web',
    class: 'argent',
    region: 'mere',
    source: { image: `${REG}/${organisation}/site@${D}` },
    port: 8080,
    resources: { limits: { cpu: '100m', memory: '64Mi' } },
    health: { readiness: '/ok', liveness: '/ok' },
    services: { cache: { memory: '64Mi' }, sessions: 'cache' },
  },
});

interface Client {
  readonly login: string;
  readonly motDePasse: string;
  cookie: string;
  organisationId: string;
  identifiant: string;
}
const clients: Record<string, Client> = {};

async function reglage(cle: string, valeur: number): Promise<void> {
  const s = serviceReglages(b.pool);
  const v = await s.consulter(b.pool, cle);
  await transaction(b.pool, (c) =>
    s.ecrire(c, ctx(), { cle, valeur, versionAttendue: v.version, motif: 'essai du portail des clients' }),
  );
  s.invalider();
}
const appel = (methode: 'GET' | 'POST', url: string, o: Parameters<typeof appelerAvecTemoin>[3] = {}) =>
  appelerAvecTemoin(b.serveur, methode, url, o);

/** Parcours complet du navigateur : départ de la connexion, formulaire de Keycloak, retour de l'API. */
async function parcours(
  c: Client,
  mode: 'inscription' | 'connexion',
): Promise<{ statut: number; location: string; cookie: string }> {
  await b.viderDebit();
  const debut = await appel('GET', '/api/v1/connexion', { entetes: { host: 'portail.essai.invalid' } });
  expect(debut.statut).toBe(302);
  const temoinConnexion =
    (debut.temoins.find((t) => t.startsWith('__Host-souverain-connexion=')) ?? '').split(';')[0] ?? '';
  const adresse = String(debut.entetes['location']);
  const retour =
    mode === 'inscription'
      ? await inscrireChezKeycloak(adresse, RETOUR, c.login, `${c.login}@essai.invalid`, c.motDePasse)
      : await seConnecterChezKeycloak(adresse, RETOUR, c.login, c.motDePasse);
  const r = await appel('GET', `/api/v1/connexion/retour${retour.search}`, {
    cookie: temoinConnexion,
    entetes: { host: 'portail.essai.invalid' },
  });
  const session = r.temoins.find((t) => t.startsWith(`${TEMOIN}=`)) ?? '';
  return { statut: r.statut, location: String(r.entetes['location'] ?? ''), cookie: session.split(';')[0] ?? '' };
}

/** Relève les quotas d'UNE organisation (intervention du propriétaire de la base : aucune route d'édition n'existe, NON FAIT). */
async function releverQuotas(organisationId: string, quotas: Record<string, number>): Promise<void> {
  await transaction(b.pool, async (c) => {
    const r = await c.query<{ version: string }>(
      'UPDATE organisations SET quotas = quotas || $2::jsonb, version = version + 1 WHERE id = $1 RETURNING version',
      [organisationId, JSON.stringify(quotas)],
    );
    await enregistrerEvenement(c, {
      agregatType: 'organisation',
      agregatId: organisationId,
      version: Number(r.rows[0]?.version),
      type: 'organisation.quotas_modifies',
      donnees: { quotas },
      correlation: 'essai',
      organisationId,
    });
  });
}

const nouveau = (nom: string): Client => {
  const login = `${nom}${randomBytes(3).toString('hex')}`;
  const c: Client = { login, motDePasse: mdp(), cookie: '', organisationId: '', identifiant: '' };
  clients[nom] = c;
  return c;
};

beforeAll(async () => {
  const t = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: inject('keycloakAdmin'),
    }),
  });
  admin = ((await t.json()) as { access_token: string }).access_token;
  await creerRealmLocataires(KC, admin, REALM, 'essai.invalid');
  const issuer = `${KC}/realms/${REALM}`;
  b = await banc({
    config: {
      oidc: new VerificateurOidc([
        { issuer, realm: 'locataires', audience: 'souverain-api', clients: ['souverain-portail'] },
      ]),
      connexionLocataires: { issuer, client: 'souverain-portail', redirection: RETOUR, origine: ORIGINE },
    },
  });
  // Extension d'essai pour les noms de domaine des applications.
  extension = `p1x${randomBytes(3).toString('hex')}`;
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
  (b.config as { moteur?: Moteur }).moteur = moteur(b.pool);
  // Les essais enchaînent des inscriptions depuis une seule adresse : plafonds relevés (la limite elle-même est éprouvée plus bas).
  await reglage('inscription.par_adresse_heure', 1000);
  await reglage('inscription.global_jour', 100_000);
}, 240_000);
afterAll(async () => {
  await b.fermer();
  await fetch(`${KC}/admin/realms/${REALM}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } }).catch(
    () => undefined,
  );
}, 60_000);

describe('D32 — inscription, première connexion, organisation créée en une transaction', () => {
  it('D32 : le départ sur l’hôte du portail ouvre le realm « locataires » avec PKCE S256 et l’adresse de retour du client souverain-portail', async () => {
    const d = await appel('GET', '/api/v1/connexion', { entetes: { host: 'portail.essai.invalid' } });
    const a = new URL(String(d.entetes['location']));
    expect(a.origin + a.pathname).toBe(`${KC}/realms/${REALM}/protocol/openid-connect/auth`);
    expect(a.searchParams.get('client_id')).toBe('souverain-portail');
    expect(a.searchParams.get('redirect_uri')).toBe(RETOUR);
    expect(a.searchParams.get('code_challenge_method')).toBe('S256');
    // Sans l'hôte du portail ni ?realm=locataires, le départ garde son comportement d'avant (panneau : ici non configuré → 404).
    expect((await appel('GET', '/api/v1/connexion')).statut).toBe(404);
  });

  it('D32 : le client s’inscrit chez Keycloak, revient sur l’API : organisation, propriétaire, quotas minimaux, état ACTIVE, session de portail', async () => {
    const a = nouveau('alice');
    const r = await parcours(a, 'inscription');
    expect(r.statut).toBe(302);
    expect(r.location).toBe(`${ORIGINE}/`);
    expect(r.cookie).toMatch(/^__Host-souverain-portail=[A-Za-z0-9_-]{43}$/);
    a.cookie = r.cookie;
    const moi = await appel('GET', '/api/v1/moi', { cookie: a.cookie });
    expect(moi.statut).toBe(200);
    const org = moi.corps['organisation'] as {
      id: string;
      nom: string;
      identifiant: string;
      etat: string;
      quotas: Record<string, number>;
    };
    a.organisationId = org.id;
    a.identifiant = org.identifiant;
    expect(org.etat).toBe('ACTIVE');
    expect(org.nom).toContain(org.identifiant);
    // Quotas minimaux par défaut : réglages de plateforme (une seule source), jamais des prix.
    expect(org.quotas).toEqual({ applications: 3, domaines: 3, disqueOctets: 1_073_741_824, deploiementsHeure: 6 });
    const q = await quotasInscrits(serviceReglages(b.pool));
    expect(org.quotas).toEqual({ ...q });
    // Propriétaire de SON organisation seulement, jamais un rôle de plateforme.
    const ap = await b.pool.query<{ role: string; organisation_id: string | null }>(
      `SELECT a.role, a.organisation_id FROM appartenances a JOIN utilisateurs u ON u.id = a.utilisateur_id
        WHERE u.realm = 'locataires' AND u.sujet_oidc IN (SELECT sujet_oidc FROM utilisateurs WHERE realm = 'locataires') AND a.organisation_id = $1`,
      [a.organisationId],
    );
    expect(ap.rows).toEqual([{ role: 'proprietaire', organisation_id: a.organisationId }]);
    expect(
      (
        await b.pool.query(
          "SELECT count(*)::int AS n FROM appartenances WHERE organisation_id IS NULL AND utilisateur_id IN (SELECT id FROM utilisateurs WHERE realm = 'locataires')",
        )
      ).rows[0],
    ).toEqual({ n: 0 });
    // Portées du propriétaire, sans `jetons:gerer` (un jeton d'API a pour parent un jeton, jamais une session).
    const portees = moi.corps['portees'] as string[];
    expect(portees).toContain('applications:ecrire');
    expect(portees).not.toContain('jetons:gerer');
    expect(moi.corps['parSession']).toBe(true);
    // Audit de la création (ADM-06) : action, adresse source, quotas, organisation.
    const au = await b.pool.query<{ ressource: string; adresse: string }>(
      "SELECT ressource, host(adresse) AS adresse FROM journal_audit WHERE action = 'organisation.inscription' AND ressource = $1",
      [`organisation/${a.organisationId}`],
    );
    expect(au.rows).toEqual([{ ressource: `organisation/${a.organisationId}`, adresse: '127.0.0.1' }]);
  });

  it('D32 : le nom proposé se modifie (propriétaire), jamais celui d’une autre organisation (404)', async () => {
    const a = clients['alice'] as Client;
    const r = await appel('POST', `/api/v1/organizations/${a.organisationId}/actions/renommer`, {
      cookie: a.cookie,
      corps: { nom: 'Atelier Alice' },
    });
    expect([r.statut, r.corps['nom']]).toEqual([200, 'Atelier Alice']);
    expect((await appel('GET', '/api/v1/moi', { cookie: a.cookie })).corps['organisation']).toMatchObject({
      nom: 'Atelier Alice',
    });
    const ou = await appel('POST', `/api/v1/organizations/${randomUUID()}/actions/renommer`, {
      cookie: a.cookie,
      corps: { nom: 'Pirate' },
    });
    expect(ou.statut).toBe(404);
  });

  it('D32 : IDEMPOTENCE — une seconde connexion retrouve la même organisation, rien n’est recréé (ni organisation, ni audit d’inscription)', async () => {
    const a = clients['alice'] as Client;
    const avant = await b.pool.query<{ orgs: number; insc: number; users: number }>(
      `SELECT (SELECT count(*)::int FROM organisations) AS orgs,
              (SELECT count(*)::int FROM journal_audit WHERE action = 'organisation.inscription') AS insc,
              (SELECT count(*)::int FROM utilisateurs WHERE realm = 'locataires') AS users`,
    );
    const r = await parcours(a, 'connexion');
    expect(r.location).toBe(`${ORIGINE}/`);
    const moi = await appel('GET', '/api/v1/moi', { cookie: r.cookie });
    expect((moi.corps['organisation'] as { id: string }).id).toBe(a.organisationId);
    const apres = await b.pool.query(
      `SELECT (SELECT count(*)::int FROM organisations) AS orgs,
              (SELECT count(*)::int FROM journal_audit WHERE action = 'organisation.inscription') AS insc,
              (SELECT count(*)::int FROM utilisateurs WHERE realm = 'locataires') AS users`,
    );
    expect(apres.rows[0]).toEqual(avant.rows[0]);
  });

  it('D32 : deux inscriptions SIMULTANÉES du même sujet ne créent qu’une organisation', async () => {
    const sujet = `essai-concurrent-${randomBytes(4).toString('hex')}`;
    const reg = serviceReglages(b.pool);
    const lancer = () =>
      inscrireOuRetrouver(b.pool, reg, { sujet, adresse: '10.9.9.9', correlation: randomBytes(8).toString('hex') });
    const rs = await Promise.all([lancer(), lancer(), lancer()]);
    expect(new Set(rs.map((r) => r.organisationId)).size).toBe(1);
    expect(rs.filter((r) => r.creee)).toHaveLength(1);
    const n = await b.pool.query(
      'SELECT count(*)::int AS n FROM appartenances a JOIN utilisateurs u ON u.id = a.utilisateur_id WHERE u.sujet_oidc = $1',
      [sujet],
    );
    expect(n.rows[0]).toEqual({ n: 1 });
  });
});

describe('D32 — isolation inter-locataires et absence de droit de plateforme', () => {
  it('D32 : un second client ne lit, ne liste, ne modifie et ne crée rien dans l’organisation du premier ; ses propres ressources lui restent', async () => {
    const a = clients['alice'] as Client;
    const bob = nouveau('bob');
    const r = await parcours(bob, 'inscription');
    bob.cookie = r.cookie;
    const mb = (await appel('GET', '/api/v1/moi', { cookie: bob.cookie })).corps['organisation'] as {
      id: string;
      identifiant: string;
    };
    bob.organisationId = mb.id;
    bob.identifiant = mb.identifiant;
    expect(bob.organisationId).not.toBe(a.organisationId);
    // Alice crée une application (session seule : aucun jeton d'API) ; Bob ne la voit pas.
    const n = `p1s${randomBytes(3).toString('hex')}`;
    const cree = await appel('POST', '/api/v1/applications', {
      cookie: a.cookie,
      corps: { organisationId: a.organisationId, manifeste: manifeste(n, a.identifiant) },
    });
    expect(cree.statut).toBe(202);
    const idApp = String(cree.corps['ressourceId']);
    expect(
      ((await appel('GET', '/api/v1/applications', { cookie: a.cookie })).corps['elements'] as { id: string }[]).map(
        (e) => e.id,
      ),
    ).toContain(idApp);
    expect((await appel('GET', '/api/v1/applications', { cookie: bob.cookie })).corps['elements']).toEqual([]);
    expect((await appel('GET', `/api/v1/applications/${idApp}`, { cookie: bob.cookie })).statut).toBe(404);
    expect((await appel('GET', `/api/v1/organizations/${a.organisationId}`, { cookie: bob.cookie })).statut).toBe(404);
    expect(
      (
        await appel(
          'GET',
          `/api/v1/organizations/${a.organisationId}/consumption?depuis=2026-01-01T00:00:00Z&jusqua=2026-02-01T00:00:00Z`,
          { cookie: bob.cookie },
        )
      ).statut,
    ).toBe(404);
    // Bob ne crée pas d'application pour le compte d'Alice, ni avec son manifeste.
    const vole = await appel('POST', '/api/v1/applications', {
      cookie: bob.cookie,
      corps: {
        organisationId: a.organisationId,
        manifeste: manifeste(`p1v${randomBytes(3).toString('hex')}`, a.identifiant),
      },
    });
    expect(vole.statut).toBe(404);
    const manifesteVole = await appel('POST', '/api/v1/applications', {
      cookie: bob.cookie,
      corps: {
        organisationId: bob.organisationId,
        manifeste: manifeste(`p1w${randomBytes(3).toString('hex')}`, a.identifiant),
      },
    });
    expect(manifesteVole.statut).toBe(422);
    expect(
      await appel('POST', `/api/v1/applications/${idApp}/actions/arreter`, { cookie: bob.cookie, corps: {} }).then(
        (x) => x.statut,
      ),
    ).toBe(404);
  });

  it('ADM-01 : une session de client n’ouvre AUCUNE route de plateforme (clients, audit, réglages, suspension, sessions) ni sous le témoin du panneau', async () => {
    const a = clients['alice'] as Client;
    for (const [m, u] of [
      ['GET', '/api/v1/organizations'],
      ['GET', '/api/v1/audit'],
      ['GET', '/api/v1/settings'],
      ['GET', '/api/v1/sessions'],
      ['GET', '/api/v1/nodes'],
    ] as const) {
      const r = await appel(m, u, { cookie: a.cookie });
      expect([401, 403], `${m} ${u}`).toContain(r.statut);
    }
    const suspendre = await appel('POST', `/api/v1/organizations/${a.organisationId}/actions/suspendre`, {
      cookie: a.cookie,
      corps: { motif: 'je me suspends moi-même' },
    });
    expect([401, 403]).toContain(suspendre.statut);
    // Le témoin d'un client, présenté sous le nom du témoin du panneau, n'est pas une session de plateforme (realm vérifié).
    const valeur = a.cookie.split('=')[1] ?? '';
    await expect(validerSession(b.pool, valeur, new Date(), 'plateforme')).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
    // Cette tentative a révoqué la session (une session refusée ne revit jamais) : le client se reconnecte.
    a.cookie = (await parcours(a, 'connexion')).cookie;
    expect((await appel('GET', '/api/v1/moi', { cookie: a.cookie })).statut).toBe(200);
  });

  it('ADM-05 : écriture par témoin refusée hors de l’origine du portail (CSRF) ; sans Idempotency-Key, 400 ; témoin altéré, 401', async () => {
    const a = clients['alice'] as Client;
    const corps = { nom: 'Autre nom' };
    const csrf = await appel('POST', `/api/v1/organizations/${a.organisationId}/actions/renommer`, {
      cookie: a.cookie,
      corps,
      origine: 'https://pirate.invalid',
    });
    expect([csrf.statut, csrf.corps['code']]).toEqual([403, 'CSRF_REFUSED']);
    const sansOrigine = await appel('POST', `/api/v1/organizations/${a.organisationId}/actions/renommer`, {
      cookie: a.cookie,
      corps,
      origine: null,
    });
    expect(sansOrigine.statut).toBe(403);
    const sansCle = await appel('POST', `/api/v1/organizations/${a.organisationId}/actions/renommer`, {
      cookie: a.cookie,
      corps,
      cle: false,
    });
    expect(sansCle.statut).toBe(400);
    const altere = await appel('GET', '/api/v1/moi', { cookie: `${TEMOIN}=${'A'.repeat(43)}` });
    expect(altere.statut).toBe(401);
    expect((await appel('GET', '/api/v1/moi')).statut).toBe(401);
    expect((await appel('GET', '/api/v1/moi', { cookie: a.cookie })).corps['organisation']).toMatchObject({
      nom: 'Atelier Alice',
    });
  });

  it('API-05 : le jeton d’API reste valable pour l’automatisation, à côté de la session', async () => {
    const a = clients['alice'] as Client;
    const jeton = await b.jetonDe(
      { organisationId: a.organisationId, utilisateurId: await utilisateurDe(a), jeton: '' },
      ['organisations:lire'],
    );
    const r = await b.serveur.app
      .getHttpAdapter()
      .getInstance()
      .inject({
        method: 'GET',
        url: '/api/v1/moi',
        headers: { authorization: `Bearer ${jeton}` },
      });
    expect(r.statusCode).toBe(200);
    expect(r.json<{ parSession: boolean }>().parSession).toBe(false);
  });
});

async function utilisateurDe(c: Client): Promise<string> {
  const r = await b.pool.query<{ utilisateur_id: string }>(
    "SELECT utilisateur_id FROM appartenances WHERE organisation_id = $1 AND role = 'proprietaire'",
    [c.organisationId],
  );
  return r.rows[0]?.utilisateur_id ?? '';
}

describe('D32 — quotas minimaux (plafonds de protection, distincts des prix)', () => {
  it('D32 : au-delà du quota d’applications, la création est refusée (422 QUOTA_EXCEEDED) ; le super-administrateur relève le quota de CETTE organisation', async () => {
    const bob = clients['bob'] as Client;
    const creer = (): ReturnType<typeof appel> =>
      appel('POST', '/api/v1/applications', {
        cookie: bob.cookie,
        corps: {
          organisationId: bob.organisationId,
          manifeste: manifeste(`p1q${randomBytes(3).toString('hex')}`, bob.identifiant),
        },
      });
    for (let i = 0; i < 3; i++) expect((await creer()).statut, `application ${String(i + 1)}`).toBe(202);
    const refus = await creer();
    expect([refus.statut, refus.corps['code']]).toEqual([422, 'QUOTA_EXCEEDED']);
    // Relèvement par organisation (colonne `quotas`, la même que celle du contrat) : la 4e application passe.
    await releverQuotas(bob.organisationId, { applications: 10, deploiementsHeure: 100 });
    expect((await creer()).statut).toBe(202);
    // L'autre organisation garde son quota.
    expect(
      (
        (await appel('GET', '/api/v1/moi', { cookie: (clients['alice'] as Client).cookie })).corps['organisation'] as {
          quotas: { applications: number };
        }
      ).quotas.applications,
    ).toBe(3);
  });

  it('D32 : au-delà du quota de déploiements par heure, la demande est refusée (429 DEPLOYMENT_RATE_LIMITED)', async () => {
    const bob = clients['bob'] as Client;
    await releverQuotas(bob.organisationId, { applications: 100, deploiementsHeure: 1 });
    const r = await appel('POST', '/api/v1/applications', {
      cookie: bob.cookie,
      corps: {
        organisationId: bob.organisationId,
        manifeste: manifeste(`p1h${randomBytes(3).toString('hex')}`, bob.identifiant),
      },
    });
    expect([r.statut, r.corps['code']]).toEqual([429, 'DEPLOYMENT_RATE_LIMITED']);
  });

  it('D32 : le quota de la création vient du réglage de plateforme à chaud (une seule source), pas d’une valeur codée en dur', async () => {
    await reglage('inscription.quota_applications', 7);
    const q = await quotasInscrits(serviceReglages(b.pool));
    expect(q.applications).toBe(7);
    expect(q.domaines).toBe(7);
    await reglage('inscription.quota_applications', 3);
  });
});

describe('D32 — garde-fous d’abus de l’inscription ouverte', () => {
  it('D32 : par adresse et par heure — au-delà du plafond, aucune organisation, aucun compte, aucune session ; retour au portail avec un code d’erreur', async () => {
    const avant = await b.pool.query<{ orgs: number; users: number }>(
      "SELECT (SELECT count(*)::int FROM organisations) AS orgs, (SELECT count(*)::int FROM utilisateurs WHERE realm = 'locataires') AS users",
    );
    const dejaDepuisCetteAdresse = (
      await b.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM journal_audit WHERE action = 'organisation.inscription' AND adresse = '127.0.0.1'",
      )
    ).rows[0]?.n;
    await reglage('inscription.par_adresse_heure', dejaDepuisCetteAdresse ?? 0);
    const c = nouveau('carole');
    const r = await parcours(c, 'inscription');
    expect(r.statut).toBe(302);
    expect(r.location).toBe(`${ORIGINE}/?erreur=SIGNUP_RATE_LIMITED`);
    expect(r.cookie).toBe('');
    const apres = await b.pool.query(
      "SELECT (SELECT count(*)::int FROM organisations) AS orgs, (SELECT count(*)::int FROM utilisateurs WHERE realm = 'locataires') AS users",
    );
    expect(apres.rows[0]).toEqual(avant.rows[0]);
    // Une autre adresse source n'est pas touchée par la limite de la première.
    const ailleurs = await inscrireOuRetrouver(b.pool, serviceReglages(b.pool), {
      sujet: `essai-autre-adresse-${randomBytes(3).toString('hex')}`,
      adresse: '10.8.8.8',
      correlation: 'essai',
    });
    expect(ailleurs.creee).toBe(true);
    // Plafond relevé : la même personne s'inscrit (elle n'avait aucune organisation, son compte Keycloak existait déjà).
    await reglage('inscription.par_adresse_heure', 1000);
    const encore = await parcours(c, 'connexion');
    expect(encore.location).toBe(`${ORIGINE}/`);
    expect(encore.cookie).toMatch(/^__Host-souverain-portail=/);
  });

  it('D32 : plafond GLOBAL par jour — atteint, plus aucune inscription, quelle que soit l’adresse ; 0 ferme l’inscription', async () => {
    const jour = (
      await b.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM journal_audit WHERE action = 'organisation.inscription' AND date > now() - interval '24 hours'",
      )
    ).rows[0]?.n;
    await reglage('inscription.global_jour', jour ?? 0);
    const e = await inscrireOuRetrouver(b.pool, serviceReglages(b.pool), {
      sujet: 'essai-global-1',
      adresse: '10.7.7.7',
      correlation: 'essai',
    }).catch((x: unknown) => x as ErreurMetier);
    expect(e).toMatchObject({ code: 'SIGNUP_CAPACITY_REACHED', statut: 503 });
    const d = nouveau('denis');
    const r = await parcours(d, 'inscription');
    expect(r.location).toBe(`${ORIGINE}/?erreur=SIGNUP_CAPACITY_REACHED`);
    expect(r.cookie).toBe('');
    // Un client DÉJÀ inscrit se connecte toujours : le plafond ne vise que les nouvelles organisations.
    const a = clients['alice'] as Client;
    expect((await parcours(a, 'connexion')).location).toBe(`${ORIGINE}/`);
    await reglage('inscription.global_jour', 0);
    await reglage('inscription.par_adresse_heure', 0);
    await expect(
      inscrireOuRetrouver(b.pool, serviceReglages(b.pool), {
        sujet: 'essai-global-2',
        adresse: '10.6.6.6',
        correlation: 'essai',
      }),
    ).rejects.toMatchObject({ code: 'SIGNUP_RATE_LIMITED' });
    await reglage('inscription.global_jour', 100_000);
    await reglage('inscription.par_adresse_heure', 1000);
  });

  it('ADM-08 : la SUSPENSION par le super-administrateur coupe l’accès du client (session ouverte et nouvelle connexion) ; la réactivation le rétablit', async () => {
    const bob = clients['bob'] as Client;
    expect((await appel('GET', '/api/v1/moi', { cookie: bob.cookie })).statut).toBe(200);
    await transaction(b.pool, async (c) => {
      const x = { auteur: 'oidc:essai-super-admin', correlation: 'essai' };
      await changerEtatOrganisation(c, x, bob.organisationId, 'SUSPENDUE');
      await suspendreApplications(c, x, bob.organisationId, 'abus constaté (essai)');
    });
    const coupe = await appel('GET', '/api/v1/applications', { cookie: bob.cookie });
    expect([coupe.statut, coupe.corps['code']]).toEqual([403, 'ORGANIZATION_SUSPENDED']);
    const ecriture = await appel('POST', '/api/v1/applications', {
      cookie: bob.cookie,
      corps: {
        organisationId: bob.organisationId,
        manifeste: manifeste(`p1z${randomBytes(3).toString('hex')}`, bob.identifiant),
      },
    });
    expect(ecriture.statut).toBe(403);
    const r = await parcours(bob, 'connexion');
    expect(r.location).toBe(`${ORIGINE}/?erreur=ORGANIZATION_SUSPENDED`);
    expect(r.cookie).toBe('');
    // Rien n'est détruit : la suspension est celle d'ADM-08, non destructive, et se lève en un clic.
    await transaction(b.pool, async (c) => {
      const x = { auteur: 'oidc:essai-super-admin', correlation: 'essai' };
      await changerEtatOrganisation(c, x, bob.organisationId, 'ACTIVE');
      await reactiverApplications(c, x, bob.organisationId);
    });
    const retour = await parcours(bob, 'connexion');
    expect(retour.location).toBe(`${ORIGINE}/`);
    bob.cookie = retour.cookie;
    expect((await appel('GET', '/api/v1/applications', { cookie: bob.cookie })).statut).toBe(200);
  });

  it('D32 : la déconnexion révoque la session (définitivement) et efface le témoin ; la fin de session Keycloak est proposée', async () => {
    const bob = clients['bob'] as Client;
    const r = await appel('POST', '/api/v1/portail/deconnexion', { cookie: bob.cookie, corps: {} });
    expect(r.statut).toBe(200);
    expect(String(r.corps['finSession'])).toContain('/protocol/openid-connect/logout');
    expect(r.temoins.join(';')).toContain(`${TEMOIN}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
    expect((await appel('GET', '/api/v1/moi', { cookie: bob.cookie })).statut).toBe(401);
  });

  it('D32 : une session expirée (inactivité 15 min, 12 h au plus) n’ouvre plus rien', async () => {
    const a = clients['alice'] as Client;
    const uid = await utilisateurDe(a);
    const maintenant = new Date();
    const temoin = await ouvrirSession(
      b.pool,
      uid,
      `x-${randomBytes(3).toString('hex')}`,
      '127.0.0.1',
      'essai',
      maintenant,
      'locataires',
    );
    expect((await appel('GET', '/api/v1/moi', { cookie: `${TEMOIN}=${temoin}` })).statut).toBe(200);
    await b.proprietaire.query(
      "UPDATE sessions SET derniere_activite = now() - interval '16 minutes' WHERE realm = 'locataires' AND utilisateur_id = $1 AND revoque_le IS NULL",
      [uid],
    );
    const r = await appel('GET', '/api/v1/moi', { cookie: `${TEMOIN}=${temoin}` });
    expect([r.statut, r.corps['code']]).toEqual([401, 'SESSION_EXPIRED']);
  });
});

describe('D32 — tarifs en vigueur, lecture seule, publics', () => {
  it('FIN-01 : sans plan publié, la liste dit « aucun tarif en vigueur » par classe, sans montant inventé ni coût interne', async () => {
    const r = await appel('GET', '/api/v1/tarifs');
    expect(r.statut).toBe(200);
    const corps = r.corps as { devise: string | null; classes: { classe: string; enVigueur: boolean }[] };
    if (corps.devise === null) expect(corps.classes.every((c) => !c.enVigueur)).toBe(true);
    expect(JSON.stringify(r.corps)).not.toMatch(/cout|cost|marge|profit/i);
  });
});
