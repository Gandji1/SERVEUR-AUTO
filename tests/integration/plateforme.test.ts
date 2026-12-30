/**
 * T1-09 (début) et ADM-01, E-31 : routes de la plateforme authentifiées par un VRAI Keycloak (jetons signés
 * par Keycloak, clés publiques récupérées par l'API), droits évalués par la table contracts/droits.yaml sur les
 * rôles en base. Opérations : extensions (DNS-02, D1), clients (création, liste, actions 202 — ADM-08).
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { recontrolerExtensions } from '../../apps/api/src/domaine/extensions.js';
import { executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { creerServeur, executantsOrganisation, routesPlateforme } from '../../apps/api/src/http/serveur.js';
import { autoriser, type Role } from '../../contracts/src/droits.js';
import { banc, requete, type Banc } from './api-base.js';
import { chaineEssai } from '../securite/pki-outils.js';
import { autoriserExtensions, listeExtensions, signataire } from './liste-signee.js';

const KC = inject('keycloakUrl');
const suffixe = randomBytes(4).toString('hex');
// DNS-01 (D34) : signataire de la liste des extensions de cet essai ; ses noms sont seuls autorisés à la création.
const LISTE = signataire();
const AUTORISEES = [`bni${suffixe}`, `recheck${suffixe}`, `audit${suffixe}`, `pki06${suffixe}`];
// PKI-06 : chaîne publiée d'essai (éphémère) dont la contrainte de noms couvre les extensions créées ici, y compris
// celles que DNS-02 doit refuser pour une autre raison (collision publique) : ces refus restent exercés.
const CHAINE = chaineEssai([...AUTORISEES, `d34${suffixe}`, 'com', 'africa', 'localhost', 'internal']);
const REALM = `plateforme-${suffixe}`;
const AUTRE = `locataires-${suffixe}`;
const AUDIENCE = 'souverain-api';
let admin = '';
let b: Banc;

async function adminJson(chemin: string, methode = 'GET', corps?: unknown): Promise<unknown> {
  const r = await fetch(`${KC}/admin/realms${chemin}`, {
    method: methode,
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    ...(corps !== undefined ? { body: JSON.stringify(corps) } : {}),
  });
  if (!r.ok) throw new Error(`${methode} ${chemin} : ${String(r.status)} ${await r.text()}`);
  const t = await r.text();
  return t === '' ? undefined : (JSON.parse(t) as unknown);
}

const client = (clientId: string, audience: boolean) => ({
  clientId,
  publicClient: true,
  directAccessGrantsEnabled: true, // essai seulement : la production n'admet que le flux avec PKCE (T1-10)
  standardFlowEnabled: false,
  protocolMappers: audience
    ? [
        {
          name: 'audience',
          protocol: 'openid-connect',
          protocolMapper: 'oidc-audience-mapper',
          config: { 'included.custom.audience': AUDIENCE, 'access.token.claim': 'true' },
        },
      ]
    : [],
});

async function creerRealm(nom: string, dureeS = 300): Promise<void> {
  await adminJson('', 'POST', {
    realm: nom,
    enabled: true,
    accessTokenLifespan: dureeS,
    clients: [client('panneau-essai', true), client('sans-audience', false)],
  });
}

/** Utilisateur Keycloak avec mot de passe aléatoire ; renvoie son sujet (sub). */
async function creerCompte(realm: string, login: string): Promise<{ sujet: string; mdp: string }> {
  const mdp = randomBytes(12).toString('hex');
  await adminJson(`/${realm}/users`, 'POST', {
    username: login,
    enabled: true,
    emailVerified: true,
    email: `${login}@essai.invalid`,
    firstName: 'Essai',
    lastName: login,
    credentials: [{ type: 'password', value: mdp, temporary: false }],
  });
  const u = (await adminJson(`/${realm}/users?username=${login}&exact=true`)) as { id: string }[];
  return { sujet: u[0]?.id ?? '', mdp };
}

async function jetonDe(realm: string, login: string, mdp: string, clientId = 'panneau-essai'): Promise<string> {
  const r = await fetch(`${KC}/realms/${realm}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: clientId,
      username: login,
      password: mdp,
      scope: 'openid',
    }),
  });
  const j = (await r.json()) as { access_token?: string; error_description?: string };
  if (j.access_token === undefined) throw new Error(`jeton refusé : ${j.error_description ?? ''}`);
  return j.access_token;
}

/** Compte de la plateforme en base (sujet OIDC) avec ses rôles plateforme. */
async function provisionner(sujet: string, roles: string[]): Promise<void> {
  await transaction(b.pool, async (c) => {
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [sujet],
    );
    const id = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    for (const r of roles) await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [id, r]);
  });
}

const comptes: Record<string, { jeton: string; sujet: string; renouveler: () => Promise<string> }> = {};
// E-31 : un jeton vit 5 min au plus. Sous la charge de la porte complète, ce fichier dure plus longtemps : les
// jetons (et celui d'administration) sont donc renouvelés avant un cas s'ils ont plus de 3 min.
let obtenusLe = 0;
async function jetonAdmin(): Promise<void> {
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
}
beforeEach(async () => {
  if (Date.now() - obtenusLe < 180_000) return;
  await jetonAdmin();
  for (const c of Object.values(comptes)) c.jeton = await c.renouveler();
  obtenusLe = Date.now();
}, 60_000);

beforeAll(async () => {
  await jetonAdmin();
  await creerRealm(REALM);
  await creerRealm(AUTRE);
  const oidc = new VerificateurOidc([
    { issuer: `${KC}/realms/${REALM}`, realm: 'plateforme', audience: AUDIENCE },
    { issuer: `${KC}/realms/${AUTRE}`, realm: 'locataires', audience: AUDIENCE },
  ]);
  b = await banc({ config: { oidc, clesConfiguration: LISTE.cles, chainePubliee: CHAINE.chaine } });
  await autoriserExtensions(b.pool, AUTORISEES, LISTE);
  for (const [login, roles] of [
    ['sa1', ['super_administrateur']],
    ['op1', ['operateur']],
    ['aud1', ['auditeur']],
    ['sup1', ['support']],
    ['sansrole', []],
  ] as const) {
    const c = await creerCompte(REALM, login);
    await provisionner(c.sujet, [...roles]);
    const renouveler = (): Promise<string> => jetonDe(REALM, login, c.mdp);
    comptes[login] = { jeton: await renouveler(), sujet: c.sujet, renouveler };
  }
  const inconnu = await creerCompte(REALM, 'inconnu');
  const nouveau = async (nom: string, renouveler: () => Promise<string>, sujet: string): Promise<void> => {
    comptes[nom] = { jeton: await renouveler(), sujet, renouveler };
  };
  await nouveau('inconnu', () => jetonDe(REALM, 'inconnu', inconnu.mdp), inconnu.sujet);
  const loc = await creerCompte(AUTRE, 'loc1');
  await nouveau('autreRealm', () => jetonDe(AUTRE, 'loc1', loc.mdp), loc.sujet);
  const sa = await creerCompte(REALM, 'sa-sans-aud');
  await nouveau('sansAudience', () => jetonDe(REALM, 'sa-sans-aud', sa.mdp, 'sans-audience'), sa.sujet);
  obtenusLe = Date.now();
}, 180_000);
afterAll(async () => {
  CHAINE.nettoyer();
  await b.fermer();
  await jetonAdmin();
  for (const r of [REALM, AUTRE]) await adminJson(`/${r}`, 'DELETE').catch(() => undefined);
}, 60_000);

const j = (n: string): string => comptes[n]?.jeton ?? '';

describe('E-31 — jetons Keycloak validés par l’API', () => {
  it('E-31 : un jeton Keycloak valide d’un compte provisionné ouvre la route ; durée de vie ≤ 5 min', async () => {
    const r = await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: j('sa1') });
    expect(r.statut).toBe(200);
    const charge = JSON.parse(Buffer.from(j('sa1').split('.')[1] ?? '', 'base64url').toString()) as {
      exp: number;
      iat: number;
    };
    expect(charge.exp - charge.iat).toBeLessThanOrEqual(300);
  });

  it('E-31 : autre realm, autre audience, signature altérée, algorithme none ou HMAC — refusés', async () => {
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: j('autreRealm') })).corps['code']).toBe(
      'FORBIDDEN',
    );
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: j('sansAudience') })).corps['code']).toBe(
      'OIDC_TOKEN_INVALID',
    );
    const [t, c, s] = j('sa1').split('.') as [string, string, string];
    const altere = `${t}.${c}.${s.slice(0, -4)}${s.slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA'}`;
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: altere })).corps['code']).toBe(
      'OIDC_TOKEN_INVALID',
    );
    const charge = JSON.parse(Buffer.from(c, 'base64url').toString()) as Record<string, unknown>;
    const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ ...charge, sub: comptes['sa1']?.sujet })}.`;
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: `${none}x` })).statut).toBe(401);
    const tete = enc({
      alg: 'HS256',
      typ: 'JWT',
      kid: (JSON.parse(Buffer.from(t, 'base64url').toString()) as { kid: string }).kid,
    });
    const hs = `${tete}.${c}.${createHmac('sha256', 'cle-publique-detournee').update(`${tete}.${c}`).digest('base64url')}`;
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: hs })).corps['code']).toBe(
      'OIDC_TOKEN_INVALID',
    );
    // Charge modifiée (sujet d'un autre compte) sous la signature d'origine : refusée.
    const usurpe = `${t}.${enc({ ...charge, sub: comptes['op1']?.sujet })}.${s}`;
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: usurpe })).corps['code']).toBe(
      'OIDC_TOKEN_INVALID',
    );
  });

  it('E-31 : jeton expiré (horloge avancée de 6 min) et jeton à durée de vie de 10 min — refusés', async () => {
    const decale = new VerificateurOidc(
      [{ issuer: `${KC}/realms/${REALM}`, realm: 'plateforme', audience: AUDIENCE }],
      () => Date.now() + 360_000,
    );
    await expect(decale.verifier(j('sa1'))).rejects.toMatchObject({ motif: 'expiré', code: 'OIDC_TOKEN_INVALID' });
    const long = `plateforme-long-${suffixe}`;
    await creerRealm(long, 600);
    try {
      const c = await creerCompte(long, 'compte-long');
      const v = new VerificateurOidc([{ issuer: `${KC}/realms/${long}`, realm: 'plateforme', audience: AUDIENCE }]);
      await expect(v.verifier(await jetonDe(long, 'compte-long', c.mdp))).rejects.toMatchObject({
        motif: 'durée de vie supérieure à 5 min (E-31)',
      });
    } finally {
      await adminJson(`/${long}`, 'DELETE');
    }
  });

  it('ADM-01 : compte inconnu de la base 403 ; jeton d’API de locataire refusé sur une route de plateforme', async () => {
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: j('inconnu') })).corps['code']).toBe(
      'ACCOUNT_NOT_PROVISIONED',
    );
    const l = await b.locataire();
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: l.jeton })).statut).toBe(401);
    expect((await requete(b.serveur, 'GET', '/api/v1/extensions')).statut).toBe(401);
  });
});

describe('E-31 — client émetteur et niveau d’authentification exigés', () => {
  it('E-31 : un jeton d’un client non admis, ou d’un niveau d’authentification insuffisant, est refusé', async () => {
    const charge = JSON.parse(Buffer.from(j('sa1').split('.')[1] ?? '', 'base64url').toString()) as {
      acr: string;
      azp: string;
    };
    const base = { issuer: `${KC}/realms/${REALM}`, realm: 'plateforme' as const, audience: AUDIENCE };
    await expect(
      new VerificateurOidc([{ ...base, clients: ['autre-client'] }]).verifier(j('sa1')),
    ).rejects.toMatchObject({ motif: 'client émetteur' });
    // Mot de passe seul : l'acr de Keycloak vaut « 1 » ; le second facteur (WebAuthn) est exigé en production.
    expect(charge.acr).toBe('1');
    await expect(new VerificateurOidc([{ ...base, acr: ['2'] }]).verifier(j('sa1'))).rejects.toMatchObject({
      motif: 'niveau d’authentification insuffisant',
    });
    await expect(
      new VerificateurOidc([{ ...base, clients: [charge.azp], acr: [charge.acr] }]).verifier(j('sa1')),
    ).resolves.toMatchObject({ sujet: comptes['sa1']?.sujet });
  });
});

describe('ADM-01 et E-32 — droits de la plateforme', () => {
  it('ADM-01 : matrice — lire et créer une extension, créer et lister les clients, selon le rôle', async () => {
    const cas: [string, 'GET' | 'POST', string, unknown, number][] = [
      ['sa1', 'GET', '/api/v1/extensions', undefined, 200],
      ['op1', 'GET', '/api/v1/extensions', undefined, 200],
      ['aud1', 'GET', '/api/v1/extensions', undefined, 200],
      ['sansrole', 'GET', '/api/v1/extensions', undefined, 403],
      ['op1', 'POST', '/api/v1/extensions', { nom: `op${suffixe}` }, 403],
      ['aud1', 'POST', '/api/v1/extensions', { nom: `aud${suffixe}` }, 403],
      ['aud1', 'POST', '/api/v1/organizations', { nom: 'Refus auditeur', identifiant: `aud-${suffixe}` }, 403],
      ['op1', 'POST', '/api/v1/organizations', { nom: 'Client opérateur', identifiant: `op-${suffixe}` }, 201],
      ['aud1', 'GET', '/api/v1/organizations', undefined, 200],
    ];
    for (const [qui, m, url, corps, statut] of cas) {
      const r = await requete(b.serveur, m, url, { jeton: j(qui), ...(corps !== undefined ? { corps } : {}) });
      expect({ qui, m, url, statut: r.statut }).toEqual({ qui, m, url, statut });
    }
  });

  it('PKI-06 : la création d’une extension vérifie la contrainte de noms de la chaîne publiée (422 EXTENSION_CHAIN_REQUIRED)', async () => {
    const creer = (serveur: Banc['serveur'], nom: string) =>
      requete(serveur, 'POST', '/api/v1/extensions', { jeton: j('sa1'), corps: { nom } });
    await b.viderDebit(); // seau de débit propre à cet essai (plusieurs requêtes du même principal)
    const existe = async (nom: string): Promise<boolean> =>
      (await b.pool.query('SELECT 1 FROM extensions WHERE nom = $1', [nom])).rowCount === 1;
    // Extension couverte par la racine et l'intermédiaire de la chaîne publiée : créée.
    const couverte = `pki06${suffixe}`;
    expect(await creer(b.serveur, couverte)).toMatchObject({ statut: 201, corps: { nom: couverte, etat: 'ACTIVE' } });
    // Hors contrainte : refusée, avec une raison par autorité fautive, et rien n'est créé.
    const hors = `horscontrainte${suffixe}`;
    const refus = await creer(b.serveur, hors);
    expect(refus.statut).toBe(422);
    expect(refus.corps['code']).toBe('EXTENSION_CHAIN_REQUIRED');
    const details = refus.corps['erreurs'] as { code: string }[];
    expect(details.length).toBeGreaterThanOrEqual(2);
    expect(details.every((d) => d.code === 'NAME_CONSTRAINT')).toBe(true);
    expect(await existe(hors)).toBe(false);
    // Sans chaîne publiée configurée (absente ou vide) : refus, jamais de contournement.
    const { chainePubliee, ...sansChaine } = b.config;
    expect(chainePubliee).toBeDefined();
    for (const config of [sansChaine, { ...sansChaine, chainePubliee: [] }]) {
      const s = await creerServeur(config);
      try {
        const r = await creer(s, `bni${suffixe}`);
        expect({ statut: r.statut, code: r.corps['code'] }).toEqual({ statut: 422, code: 'EXTENSION_CHAIN_REQUIRED' });
      } finally {
        await s.fermer();
      }
    }
    await b.viderDebit();
  });

  it('DNS-01 (D34) : seule la dernière liste signée chargée autorise la création d’une extension', async () => {
    const nom = `d34${suffixe}`;
    const creer = async (): Promise<{ statut: number; code: unknown }> => {
      const r = await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton: j('sa1'), corps: { nom } });
      return { statut: r.statut, code: r.corps['code'] };
    };
    // Absente de la liste chargée : refusée, même pour le super-administrateur.
    expect(await creer()).toEqual({ statut: 422, code: 'EXTENSION_NOT_AUTHORIZED' });
    const contenu = listeExtensions([...AUTORISEES, nom]);
    const charger = (qui: string, signature: string, corps = contenu) =>
      requete(b.serveur, 'POST', '/api/v1/extensions/configuration', {
        jeton: j(qui),
        corps: { contenu: corps.toString('base64'), signature },
      });
    // Réservé au super-administrateur ; signature d'une autre clé ou liste altérée : refusées, rien ne change.
    expect((await charger('op1', LISTE.signer(contenu))).statut).toBe(403);
    expect((await charger('sa1', signataire().signer(contenu))).corps['code']).toBe('CONFIG_SIGNATURE_INVALID');
    const alteree = listeExtensions([...AUTORISEES, nom, 'pirate']);
    expect((await charger('sa1', LISTE.signer(contenu), alteree)).corps['code']).toBe('CONFIG_SIGNATURE_INVALID');
    expect(await creer()).toEqual({ statut: 422, code: 'EXTENSION_NOT_AUTHORIZED' });
    // Bien signée : chargée (empreinte recalculée), sans créer d'extension ; rechargée : idempotent.
    const ok = await charger('sa1', LISTE.signer(contenu));
    expect(ok.statut).toBe(200);
    expect(ok.corps['extensions']).toEqual([...AUTORISEES, nom]);
    expect((await b.pool.query('SELECT 1 FROM extensions WHERE nom = $1', [nom])).rowCount).toBe(0);
    expect((await charger('sa1', LISTE.signer(contenu))).corps['empreinte']).toBe(ok.corps['empreinte']);
    const audits = await b.pool.query(
      "SELECT 1 FROM journal_audit WHERE action = 'extension.liste_chargee' AND apres->>'empreinte' = $1",
      [ok.corps['empreinte']],
    );
    expect(audits.rowCount).toBe(1);
    expect((await creer()).statut).toBe(201);
  });

  it('DNS-02 et D1 : le super-administrateur crée une extension ; collision publique 422, doublon 409', async () => {
    const nom = `bni${suffixe}`;
    const r = await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton: j('sa1'), corps: { nom } });
    expect(r).toMatchObject({ statut: 201, corps: { nom, etat: 'ACTIVE' } });
    expect(
      (await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton: j('sa1'), corps: { nom } })).corps['code'],
    ).toBe('EXTENSION_EXISTS');
    for (const refusee of ['com', 'africa', 'localhost', 'internal', '-x'])
      expect(
        (await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton: j('sa1'), corps: { nom: refusee } })).statut,
        refusee,
      ).toBe(refusee === '-x' ? 400 : 422);
    const liste = await requete(b.serveur, 'GET', '/api/v1/extensions', { jeton: j('aud1') });
    expect((liste.corps['elements'] as { nom: string }[]).map((e) => e.nom)).toContain(nom);
    const ev = await b.pool.query(
      "SELECT 1 FROM evenements_sortants WHERE type = 'extension.creee' AND donnees->>'nom' = $1",
      [nom],
    );
    expect(ev.rowCount).toBe(1);
    const a = await b.pool.query(
      "SELECT auteur FROM journal_audit WHERE action = 'extension.creer' AND apres->>'nom' = $1",
      [nom],
    );
    expect(a.rows[0]).toEqual({ auteur: `oidc:${comptes['sa1']?.sujet ?? ''}` });
  });

  it('ADM-08 et API-04 : suspendre un client — 202, tâche exécutée, organisation suspendue ; suppression à double approbation', async () => {
    const cree = await requete(b.serveur, 'POST', '/api/v1/organizations', {
      jeton: j('sa1'),
      corps: { nom: 'Client à suspendre', identifiant: `susp-${suffixe}` },
    });
    expect(cree.statut).toBe(201);
    const id = String(cree.corps['id']);
    const r = await requete(b.serveur, 'POST', `/api/v1/organizations/${id}/actions/suspendre`, {
      jeton: j('op1'),
      corps: { motif: 'impayé' },
    });
    expect(r.statut).toBe(202);
    expect(r.entetes['location']).toMatch(/^\/api\/v1\/jobs\//);
    // La tâche se suit avec le jeton de la plateforme ; un jeton de locataire ne la voit pas.
    expect((await requete(b.serveur, 'GET', String(r.entetes['location']), { jeton: j('op1') })).corps['etat']).toBe(
      'EN_FILE',
    );
    const l = await b.locataire();
    expect((await requete(b.serveur, 'GET', String(r.entetes['location']), { jeton: l.jeton })).statut).toBe(404);
    await executerSuivante(b.pool, executantsOrganisation);
    const o = await b.pool.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1', [id]);
    expect(o.rows[0]?.etat).toBe('SUSPENDUE');
    expect((await requete(b.serveur, 'GET', String(r.entetes['location']), { jeton: j('op1') })).corps['etat']).toBe(
      'REUSSIE',
    );
    // ADM-06 : la demande et son exécution sont attribuées à l'opérateur, avec le motif.
    const op = comptes['op1']?.sujet ?? '';
    const demande = await b.pool.query<{ auteur: string; motif: string }>(
      "SELECT auteur, apres->>'motif' AS motif FROM journal_audit WHERE action = 'organisation.demande_suspendre' AND ressource = $1",
      [`organisation/${id}`],
    );
    expect(demande.rows).toEqual([{ auteur: `oidc:${op}`, motif: 'impayé' }]);
    const execution = await b.pool.query<{ auteur: string }>(
      "SELECT auteur FROM journal_audit WHERE action = 'organisation.suspendue' AND ressource = $1",
      [`organisation/${id}`],
    );
    expect(execution.rows[0]?.auteur).toMatch(new RegExp(`^oidc:${op} \\(tâche [0-9a-f-]{36}\\)$`));
    expect(
      (await requete(b.serveur, 'POST', `/api/v1/organizations/${id}/actions/supprimer`, { jeton: j('sa1') })).corps[
        'code'
      ],
    ).toBe('APPROVAL_REQUIRED');
    expect(
      (await requete(b.serveur, 'POST', `/api/v1/organizations/${id}/actions/supprimer`, { jeton: j('op1') })).corps[
        'code'
      ],
    ).toBe('FORBIDDEN');
    expect(
      (
        await requete(b.serveur, 'POST', `/api/v1/organizations/${id}/actions/reactiver`, {
          jeton: j('aud1'),
          corps: {},
        })
      ).statut,
    ).toBe(403);
  });

  it('API-03 et API-04 : liste des clients paginée et filtrée ; création idempotente', async () => {
    const cle = randomUUID();
    const corps = { nom: 'Client idempotent', identifiant: `idem-${suffixe}` };
    const r1 = await requete(b.serveur, 'POST', '/api/v1/organizations', { jeton: j('sa1'), corps, cle });
    const r2 = await requete(b.serveur, 'POST', '/api/v1/organizations', { jeton: j('sa1'), corps, cle });
    expect(r2.entetes['idempotent-replayed']).toBe('true');
    expect(r2.corps['id']).toBe(r1.corps['id']);
    const p = await requete(b.serveur, 'GET', '/api/v1/organizations?limite=1&etat=ACTIVE', { jeton: j('sa1') });
    expect((p.corps['elements'] as unknown[]).length).toBe(1);
    const suite = await requete(
      b.serveur,
      'GET',
      `/api/v1/organizations?limite=1&etat=ACTIVE&curseur=${String(p.corps['suivant'])}`,
      { jeton: j('sa1') },
    );
    expect(suite.statut).toBe(200);
    expect(
      (
        await requete(b.serveur, 'GET', `/api/v1/organizations?limite=1&curseur=${String(p.corps['suivant'])}`, {
          jeton: j('sa1'),
        })
      ).corps['code'],
    ).toBe('CURSOR_INVALID');
  });
});

describe('INV-02 — recontrôle des extensions existantes', () => {
  it('INV-02 : une extension devenue publique est signalée (audit et alerte), jamais retirée d’office', async () => {
    const nom = `recheck${suffixe}`;
    expect((await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton: j('sa1'), corps: { nom } })).statut).toBe(
      201,
    );
    const alertes: string[] = [];
    expect(await recontrolerExtensions(b.pool, new Set(['com', nom]), (n) => alertes.push(n))).toEqual([nom]);
    expect(alertes).toEqual([nom]);
    const a = await b.pool.query(
      "SELECT 1 FROM journal_audit WHERE action = 'extension.collision_publique' AND ressource = $1",
      [`extension/${nom}`],
    );
    expect(a.rowCount).toBe(1);
    const e = await b.pool.query<{ etat: string }>('SELECT etat FROM extensions WHERE nom = $1', [nom]);
    expect(e.rows[0]?.etat).toBe('ACTIVE');
    expect(await recontrolerExtensions(b.pool, new Set(['com']))).toEqual([]);
  });
});

describe('ADM-06 — journal d’audit consultable et exportable', () => {
  it('ADM-06 : l’auditeur consulte le journal scellé, paginé ; l’opérateur ne voit pas les actes des super-administrateurs', async () => {
    const { sceller } = await import('../../apps/api/src/donnees/audit.js');
    const nom = `audit${suffixe}`;
    expect((await requete(b.serveur, 'POST', '/api/v1/extensions', { jeton: j('sa1'), corps: { nom } })).statut).toBe(
      201,
    );
    await requete(b.serveur, 'POST', '/api/v1/organizations', {
      jeton: j('op1'),
      corps: { nom: 'Audit opérateur', identifiant: `audop-${suffixe}` },
    });
    await sceller(b.pool);
    const tout: { auteur: string; action: string; empreinte: string }[] = [];
    let curseur: string | null = null;
    do {
      const r = await requete(
        b.serveur,
        'GET',
        `/api/v1/audit?limite=5${curseur === null ? '' : `&curseur=${curseur}`}`,
        { jeton: j('aud1') },
      );
      expect(r.statut).toBe(200);
      tout.push(...(r.corps['elements'] as typeof tout));
      curseur = r.corps['suivant'] as string | null;
    } while (curseur !== null);
    const sa = `oidc:${comptes['sa1']?.sujet ?? ''}`;
    const op = `oidc:${comptes['op1']?.sujet ?? ''}`;
    expect(tout.some((e) => e.auteur === sa && e.action === 'extension.creer')).toBe(true);
    for (const e of tout) expect(e.empreinte).toMatch(/^[0-9a-f]{64}$/);
    const vuParOp = await requete(b.serveur, 'GET', '/api/v1/audit?limite=200', { jeton: j('op1') });
    const auteurs = (vuParOp.corps['elements'] as { auteur: string }[]).map((e) => e.auteur);
    expect(auteurs).toContain(op);
    expect(auteurs.some((a) => a === sa || a.startsWith(`${sa} (`))).toBe(false);
    expect((await requete(b.serveur, 'GET', '/api/v1/audit', { jeton: j('sansrole') })).statut).toBe(403);
  });

  it('ADM-06 : l’export NDJSON se vérifie hors ligne (chaîne SHA-256) ; il est lui-même audité ; refusé à l’opérateur', async () => {
    const { createHash } = await import('node:crypto');
    const { sceller } = await import('../../apps/api/src/donnees/audit.js');
    await sceller(b.pool);
    const r = await b.serveur.app
      .getHttpAdapter()
      .getInstance()
      .inject({ method: 'GET', url: '/api/v1/audit/export', headers: { authorization: `Bearer ${j('aud1')}` } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/^application\/x-ndjson/);
    const lignes = r.body
      .split('\n')
      .map((l) => JSON.parse(l) as { rang: number; contenu: string; empreintePrecedente: string; empreinte: string });
    expect(lignes.length).toBeGreaterThan(5);
    let precedente = lignes[0]?.empreintePrecedente ?? '';
    lignes.forEach((l, i) => {
      expect(l.rang).toBe(i + 1);
      expect(l.empreintePrecedente).toBe(precedente);
      const calcule = createHash('sha256')
        .update(Buffer.from(l.empreintePrecedente, 'hex'))
        .update(l.contenu, 'utf8')
        .digest('hex');
      expect(calcule, `rang ${String(l.rang)}`).toBe(l.empreinte);
      precedente = l.empreinte;
    });
    const a = await b.pool.query("SELECT 1 FROM journal_audit WHERE action = 'audit.exporter' AND auteur = $1", [
      `oidc:${comptes['aud1']?.sujet ?? ''}`,
    ]);
    expect(a.rowCount).toBe(1);
    expect((await requete(b.serveur, 'GET', '/api/v1/audit/export', { jeton: j('op1') })).statut).toBe(403);
  });
});

describe('ADM-01 — matrice rôles × routes de la plateforme, éprouvée contre l’API réelle', () => {
  const ROLES: readonly (readonly [string, readonly Role[]])[] = [
    ['sa1', ['super_administrateur']],
    ['op1', ['operateur']],
    ['sup1', ['support']],
    ['aud1', ['auditeur']],
    ['sansrole', []],
  ];
  const ID = '0190a0b0-0000-7000-8000-0000000000ff';

  // Liaison route → action, écrite à la main (indépendante du code) : une route rebranchée sur une action plus
  // large (ex. suspendre gardé par organisation.lire) est détectée ; toute route nouvelle doit être ajoutée ici.
  const ATTENDU: Readonly<Record<string, string>> = {
    'GET /api/v1/audit': 'audit.lire',
    'GET /api/v1/audit/export': 'audit.exporter',
    'GET /api/v1/sessions': 'session.gerer',
    'POST /api/v1/sessions/:sessionId/actions/revoquer': 'session.gerer',
    'GET /api/v1/utilisateurs/:utilisateurId/sessions': 'session.administrer',
    'POST /api/v1/utilisateurs/:utilisateurId/sessions/:sessionId/actions/revoquer': 'session.administrer',
    'POST /api/v1/deconnexion': 'session.gerer',
    'GET /api/v1/extensions': 'extension.lire',
    'POST /api/v1/extensions': 'extension.gerer',
    'POST /api/v1/extensions/configuration': 'extension.gerer',
    'GET /api/v1/organizations': 'organisation.lire',
    'POST /api/v1/organizations': 'organisation.creer',
    'POST /api/v1/organizations/:organisationId/actions/suspendre': 'organisation.suspendre',
    'POST /api/v1/organizations/:organisationId/actions/reactiver': 'organisation.reactiver',
    'POST /api/v1/organizations/:organisationId/actions/supprimer': 'organisation.supprimer',
    'GET /api/v1/jobs/:tacheId': 'tache.lire',
    'GET /api/v1/nodes': 'noeud.lire',
    'GET /api/v1/uplink-capacity': 'noeud.lire',
    'POST /api/v1/uplink-measurements': 'region.gerer',
    // T3-10 (AUT-12, OBS-02) : actions automatiques de la remédiation et métrique du disjoncteur (lecture de l'infrastructure).
    'GET /api/v1/remediations': 'noeud.lire',
    'GET /api/v1/remediations/metrics': 'noeud.lire',
    'POST /api/v1/nodes/enrollment-tokens': 'jeton_noeud.creer',
    'POST /api/v1/nodes/:noeudId/actions/approuver': 'noeud.approuver',
    'POST /api/v1/nodes/:noeudId/actions/rejeter': 'noeud.approuver',
    'POST /api/v1/nodes/:noeudId/actions/mettre_en_quarantaine': 'noeud.approuver',
    'POST /api/v1/nodes/:noeudId/actions/reinstaller': 'noeud.approuver',
    'POST /api/v1/nodes/:noeudId/actions/cordonner': 'noeud.maintenance',
    'POST /api/v1/nodes/:noeudId/actions/decordonner': 'noeud.maintenance',
    'POST /api/v1/nodes/:noeudId/actions/vidanger': 'noeud.maintenance',
    'POST /api/v1/nodes/:noeudId/actions/terminer_vidange': 'noeud.maintenance',
    'POST /api/v1/nodes/:noeudId/actions/annuler': 'noeud.maintenance',
    'POST /api/v1/nodes/:noeudId/actions/retirer': 'noeud.retirer',
    'POST /api/v1/waf-derogations/:demandeId/actions/approuver': 'derogation.approuver',
    // P0-1 : réglages de la plateforme modifiables à chaud (super-administrateur seulement).
    'GET /api/v1/settings': 'plateforme.configurer',
    'GET /api/v1/settings/:cle': 'plateforme.configurer',
    'PUT /api/v1/settings/:cle': 'plateforme.configurer',
    'GET /api/v1/settings/:cle/historique': 'plateforme.configurer',
    'POST /api/v1/settings/:cle/actions/restaurer': 'plateforme.configurer',
    'GET /api/v1/changes': 'changement.lire',
    'GET /api/v1/changes/:changementId': 'changement.lire',
    'POST /api/v1/changes': 'changement.demander',
    'POST /api/v1/changes/:changementId/evaluation': 'changement.demander',
    'POST /api/v1/changes/:changementId/preproduction-proof': 'changement.preproduction',
    'POST /api/v1/changes/:changementId/enhanced-approval': 'changement.approuver_renforce',
    'POST /api/v1/changes/:changementId/actions/ouvrir_essai': 'changement.preproduction',
    'POST /api/v1/changes/:changementId/actions/echouer_essai': 'changement.preproduction',
    'POST /api/v1/changes/:changementId/actions/approuver': 'changement.approuver',
    'POST /api/v1/changes/:changementId/actions/refuser': 'changement.approuver',
    'POST /api/v1/changes/:changementId/actions/declencher': 'changement.declencher',
    'POST /api/v1/changes/:changementId/actions/terminer': 'changement.declencher',
    'POST /api/v1/changes/:changementId/actions/revenir': 'changement.declencher',
    'POST /api/v1/changes/:changementId/actions/annuler': 'changement.demander',
    'POST /api/v1/freezes': 'gel.declarer',
    // T3-03 (BAK-02, BAK-04) : sauvegardes d'une application (routes mixtes : jeton d'organisation ou compte de plateforme).
    'GET /api/v1/applications/:applicationId/backups': 'sauvegarde.restaurer',
    'POST /api/v1/applications/:applicationId/backups/:sauvegardeId/actions/restaurer': 'sauvegarde.restaurer',
    'POST /api/v1/applications/:applicationId/backups/:sauvegardeId/actions/supprimer': 'sauvegarde.restaurer',
    'GET /api/v1/applications/:applicationId/backups/:sauvegardeId/elements/:element/download':
      'sauvegarde.telecharger',
    // T3-04 : exercice de perte de site (restauration de contrôle).
    'POST /api/v1/exercices/perte-de-site': 'sauvegarde.restaurer',
    // DNS-04 à DNS-09 (h26) : noms de domaine (disponibilité, réservation, actions, enregistrements).
    'GET /api/v1/domains/check': 'domaine.lire',
    'GET /api/v1/domains': 'domaine.lire',
    'POST /api/v1/domains': 'domaine.gerer',
    'GET /api/v1/domains/:domaineId': 'domaine.lire',
    'POST /api/v1/domains/:domaineId/actions/:evenement': 'domaine.gerer',
    'GET /api/v1/domains/:domaineId/records': 'domaine.lire',
    'POST /api/v1/domains/:domaineId/records': 'domaine.gerer',
    // SVC-11 à SVC-13 (T5-01) : proxy de sortie et socle des services.
    'GET /api/v1/egress/rules': 'sortie.lire',
    'GET /api/v1/egress/rules/:regleId': 'sortie.lire',
    'POST /api/v1/egress/rules/:regleId/actions/:action': 'sortie.approuver',
    'GET /api/v1/egress/journal': 'sortie.lire',
    'GET /api/v1/services': 'noeud.lire',
    'POST /api/v1/services': 'region.gerer',
    'POST /api/v1/services/:code/tests': 'region.gerer',
    'POST /api/v1/services/:code/actions/:action': 'region.gerer',
    // FIN-01 à FIN-06 (T5-06, T5-07) : facturation, avoirs, paiements, relances, export, modèle de coûts.
    'GET /api/v1/billing/invoices': 'facturation.lire',
    'GET /api/v1/billing/invoices/:factureId': 'facturation.lire',
    'GET /api/v1/billing/plans': 'facturation.lire',
    'GET /api/v1/billing/reminders': 'facturation.lire',
    'GET /api/v1/billing/settings': 'facturation.lire',
    'POST /api/v1/billing/settings': 'facturation.gerer',
    'POST /api/v1/billing/plans': 'facturation.gerer',
    'GET /api/v1/billing/series': 'facturation.lire',
    'POST /api/v1/billing/series': 'facturation.gerer',
    'GET /api/v1/billing/series/:code/verification': 'facturation.lire',
    'POST /api/v1/billing/invoices': 'facturation.gerer',
    'POST /api/v1/billing/invoices/actions/emit-month': 'facturation.gerer',
    'POST /api/v1/billing/invoices/:factureId/credit-notes': 'facturation.gerer',
    'POST /api/v1/billing/invoices/:factureId/payments': 'facturation.gerer',
    'POST /api/v1/billing/payments/:paiementId/actions/cancel': 'facturation.gerer',
    'POST /api/v1/billing/reminders/actions/run': 'facturation.gerer',
    'GET /api/v1/billing/exports/accounting': 'facturation.lire',
    'GET /api/v1/billing/reports/profitability': 'facturation.lire',
    'GET /api/v1/billing/cost-models': 'facturation.lire',
    'POST /api/v1/billing/cost-models': 'facturation.gerer',
    'POST /api/v1/billing/actual-costs': 'facturation.gerer',
    // SVC-06, SVC-07 (D33, E-36) : pont de courriel, fermé tant que le MOA n'a pas levé le verrou.
    'GET /api/v1/bridge': 'sortie.lire',
    'GET /api/v1/bridge/aliases': 'sortie.lire',
    'POST /api/v1/bridge/aliases': 'region.gerer',
    'GET /api/v1/bridge/journal': 'sortie.lire',
    'POST /api/v1/bridge/sortants': 'region.gerer',
    'POST /api/v1/bridge/organisations/:organisationId/actions/:action': 'region.gerer',
    'POST /api/v1/bridge/organisations/:organisationId/abus': 'abus.traiter',
    'POST /api/v1/bridge/arret': 'abus.traiter',
    'POST /api/v1/bridge/reprise': 'region.gerer',
    // Back-office de maintenance (fenêtres, tâches, services, diagnostic, postes d'amélioration) et réarmement du disjoncteur.
    'GET /api/v1/maintenance/tableau': 'noeud.lire',
    'GET /api/v1/maintenance/fenetres': 'noeud.lire',
    'POST /api/v1/maintenance/fenetres': 'noeud.maintenance',
    'POST /api/v1/maintenance/fenetres/:fenetreId/actions/annuler': 'noeud.maintenance',
    'POST /api/v1/maintenance/taches/:tacheId/actions/relancer': 'noeud.maintenance',
    'POST /api/v1/maintenance/files/actions/reprendre': 'noeud.maintenance',
    'GET /api/v1/maintenance/services': 'noeud.lire',
    'POST /api/v1/maintenance/services/:nom/actions/redemarrer': 'noeud.maintenance',
    'POST /api/v1/remediations/disjoncteur/actions/rearmer': 'disjoncteur.lever',
    'GET /api/v1/maintenance/diagnostic': 'audit.exporter',
    'GET /api/v1/maintenance/propositions': 'changement.lire',
    'GET /api/v1/maintenance/postes': 'poste_amelioration.gerer',
    'POST /api/v1/maintenance/postes': 'poste_amelioration.gerer',
    'POST /api/v1/maintenance/postes/:jetonId/actions/revoquer': 'poste_amelioration.gerer',
  };

  it('ADM-01 : chaque route de plateforme est gardée par l’action attendue, et aucune route n’échappe à la liste', () => {
    expect(Object.fromEntries(routesPlateforme().map((r) => [`${r.methode} ${r.chemin}`, r.action]))).toEqual(ATTENDU);
  });

  // S2-1 : une condition de la table des droits ne peut être déclarée « gérée » par une route que si la route
  // l'applique réellement. Liste écrite à la main et exhaustive : toute nouvelle déclaration doit y être justifiée.
  // `noeud.retirer` (double_approbation) et `organisation.supprimer` n'y figurent PAS : aucune seconde approbation
  // n'existe encore pour eux, la route répond donc 403 APPROVAL_REQUIRED (échec fermé ; décision MOA en attente).
  const GEREES_ATTENDUES: Readonly<Record<string, readonly string[]>> = {
    'GET /api/v1/audit': ['hors_super_admin'],
    'POST /api/v1/changes/:changementId/enhanced-approval': ['double_approbation'],
    'POST /api/v1/changes/:changementId/actions/approuver': ['approbation_distincte'],
    'POST /api/v1/changes/:changementId/actions/refuser': ['approbation_distincte'],
    'POST /api/v1/waf-derogations/:demandeId/actions/approuver': ['approbation_distincte'],
  };
  it('ADM-01, CLU-05 : seules les routes qui appliquent réellement une condition la déclarent gérée (retirer et supprimer : aucune)', () => {
    const vues = Object.fromEntries(
      routesPlateforme()
        .filter((r) => r.conditionsGerees.length > 0)
        .map((r) => [`${r.methode} ${r.chemin}`, r.conditionsGerees]),
    );
    expect(vues).toEqual(GEREES_ATTENDUES);
  });

  it('ADM-01 : l’inventaire couvre chaque route de plateforme, toutes gardées par une action connue de la table', () => {
    const routes = routesPlateforme();
    expect(routes.length).toBeGreaterThanOrEqual(15);
    for (const r of routes) {
      const d = autoriser([{ role: 'super_administrateur', organisationId: null }], r.action, {
        organisationId: null,
        propre: r.propre,
      });
      expect(d.permis, `${r.methode} ${r.chemin} : action ${r.action} inconnue de la table`).toBe(true);
    }
  });

  for (const r of routesPlateforme())
    it(`ADM-01 : ${r.methode} ${r.chemin} (${r.action}) — chaque rôle obtient exactement son droit`, async () => {
      const url = r.chemin.replace(/:[A-Za-z]+/g, ID);
      for (const [compte, roles] of ROLES) {
        await b.viderDebit();
        const d = autoriser(
          roles.map((role) => ({ role, organisationId: null })),
          r.action,
          { organisationId: null, propre: r.propre },
        );
        const rep = await requete(b.serveur, r.methode, url, {
          jeton: j(compte),
          ...(r.methode === 'POST' ? { corps: {} } : {}),
        });
        const code = rep.corps['code'];
        if (!d.permis) expect([rep.statut, code], `${compte} doit être refusé`).toEqual([403, 'FORBIDDEN']);
        else if (d.conditions.some((c) => !r.conditionsGerees.includes(c)))
          expect([rep.statut, code], `${compte} : approbation requise`).toEqual([403, 'APPROVAL_REQUIRED']);
        else {
          // Passé la garde : ni refus de droit, ni panne (un 5xx masquerait un défaut).
          expect(rep.statut, `${compte} doit passer la garde (${String(code)})`).not.toBe(403);
          expect(rep.statut, `${compte} : réponse ${String(code)}`).toBeLessThan(500);
        }
      }
    });
});
