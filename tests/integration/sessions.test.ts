/**
 * ADM-05 (TST-19) — sessions du panneau : connexion par le VRAI Keycloak (flux code + PKCE S256, formulaire de
 * connexion réel), témoin __Host- HttpOnly Secure SameSite=Strict, 15 min d'inactivité, 12 h au plus (horloge
 * de l'application maîtrisée), liste, révocation, déconnexion, protection CSRF. Aucun jeton OIDC n'atteint le
 * navigateur ; la base ne garde que les empreintes des témoins.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { WebSocket } from 'ws';
import { publier } from '../../apps/api/src/donnees/evenements.js';
import { diffuser } from '../../apps/api/src/http/temps-reel.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, type Banc } from './api-base.js';

const KC = inject('keycloakUrl');
const REALM = `plateforme-sess-${randomBytes(4).toString('hex')}`;
const AUTRE = `locataires-sess-${randomBytes(4).toString('hex')}`;
const ORIGINE = 'https://admin.essai.invalid';
const RETOUR = `${ORIGINE}/api/v1/connexion/retour`;
let admin = '';
let b: Banc;
let bAutre: Banc;
let adresseWs = '';
let decalageMs = 0;
const comptes: Record<string, { sujet: string; mdp: string; id: string }> = {};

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

interface Reponse {
  statut: number;
  corps: Record<string, unknown>;
  entetes: Record<string, string | string[] | number | undefined>;
}

async function appel(
  methode: 'GET' | 'POST',
  url: string,
  o: { cookie?: string; origine?: string | null; cle?: boolean; banc?: Banc; corps?: unknown } = {},
): Promise<Reponse> {
  const entetes: Record<string, string> = { 'user-agent': 'essai-navigateur/1.0' };
  if (o.cookie !== undefined) entetes['cookie'] = o.cookie;
  if (methode === 'POST') {
    if (o.origine !== null) entetes['origin'] = o.origine ?? ORIGINE;
    if (o.cle !== false) entetes['idempotency-key'] = randomUUID();
  }
  const r = await (o.banc ?? b).serveur.app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: methode,
      url,
      headers: o.corps !== undefined ? { ...entetes, 'content-type': 'application/json' } : entetes,
      ...(o.corps !== undefined ? { payload: JSON.stringify(o.corps) } : {}),
    });
  let corps: Record<string, unknown> = {};
  try {
    corps = r.json<Record<string, unknown>>();
  } catch {
    /* corps vide */
  }
  return { statut: r.statusCode, corps, entetes: r.headers };
}

const temoins = (r: Reponse): string[] => {
  const v = r.entetes['set-cookie'];
  return Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
};
const valeur = (cookie: string): string => cookie.split(';')[0] ?? '';

/** Formulaire de connexion réel de Keycloak : renvoie l'adresse de retour (code et état) donnée au navigateur. */
async function seConnecterChezKeycloak(adresse: string, login: string, mdp: string): Promise<URL> {
  const page = await fetch(adresse, { redirect: 'manual' });
  const cookies = page.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const html = await page.text();
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
  if (action === undefined) throw new Error(`formulaire introuvable (${String(page.status)}) : ${html.slice(0, 300)}`);
  const r = await fetch(action, {
    method: 'POST',
    headers: { cookie: cookies, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: login, password: mdp, credentialId: '' }),
    redirect: 'manual',
  });
  const loc = r.headers.get('location') ?? '';
  if (!loc.startsWith(RETOUR)) throw new Error(`retour inattendu (${String(r.status)}) : ${loc}`);
  return new URL(loc);
}

/** Parcours complet du navigateur ; renvoie le témoin de session (« nom=valeur ») et la réponse finale. */
async function connexion(login: string): Promise<{ cookie: string; retour: Reponse }> {
  const c = comptes[login];
  if (c === undefined) throw new Error(login);
  // Les essais enchaînent des dizaines de connexions depuis une seule adresse : seaux de débit remis à zéro
  // (la limitation elle-même est vérifiée par securite-api.test.ts).
  await b.viderDebit();
  const debut = await appel('GET', '/api/v1/connexion');
  const temoinConnexion = valeur(temoins(debut)[0] ?? '');
  const retour = await seConnecterChezKeycloak(String(debut.entetes['location']), login, c.mdp);
  const r = await appel('GET', `/api/v1/connexion/retour${retour.search}`, { cookie: temoinConnexion });
  const session = temoins(r).find((t) => t.startsWith('__Host-souverain-session=')) ?? '';
  return { cookie: valeur(session), retour: r };
}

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
  for (const nom of [REALM, AUTRE])
    await adminJson('', 'POST', {
      realm: nom,
      enabled: true,
      sslRequired: 'none',
      accessTokenLifespan: 300,
      clients: [
        {
          clientId: 'souverain-panneau',
          publicClient: true,
          standardFlowEnabled: true,
          directAccessGrantsEnabled: false,
          implicitFlowEnabled: false,
          attributes: { 'pkce.code.challenge.method': 'S256' },
          redirectUris: [RETOUR],
          protocolMappers: [
            {
              name: 'audience-api',
              protocol: 'openid-connect',
              protocolMapper: 'oidc-audience-mapper',
              config: { 'included.custom.audience': 'souverain-api', 'access.token.claim': 'true' },
            },
          ],
        },
      ],
    });
  const issuer = `${KC}/realms/${REALM}`;
  const oidc = new VerificateurOidc([
    { issuer, realm: 'plateforme', audience: 'souverain-api', clients: ['souverain-panneau'], acr: ['1'] },
  ]);
  b = await banc({
    config: {
      oidc,
      connexion: { issuer, client: 'souverain-panneau', redirection: RETOUR, origine: ORIGINE },
      horloge: () => new Date(Date.now() + decalageMs),
      battementTempsReel: 150,
    },
  });
  await b.serveur.app.listen(0, '127.0.0.1');
  adresseWs = (await b.serveur.app.getUrl()).replace('http', 'ws');
  for (const [login, roles] of [
    ['sa1', ['super_administrateur']],
    ['op1', ['operateur']],
    ['op2', ['operateur']],
    ['sa2', ['super_administrateur']],
    // Troisième titulaire : retirer le rôle de sa2 laisse les 2 super-administrateurs exigés (CNT-01).
    ['sa3', ['super_administrateur']],
    ['inconnu', null],
  ] as const) {
    const mdp = randomBytes(12).toString('hex');
    await adminJson(`/${REALM}/users`, 'POST', {
      username: login,
      enabled: true,
      emailVerified: true,
      email: `${login}@essai.invalid`,
      firstName: 'Essai',
      lastName: login,
      credentials: [{ type: 'password', value: mdp, temporary: false }],
    });
    const u = (await adminJson(`/${REALM}/users?username=${login}&exact=true`)) as { id: string }[];
    const sujet = u[0]?.id ?? '';
    let id = '';
    if (roles !== null)
      id = await transaction(b.pool, async (c) => {
        const r = await c.query<{ id: string }>(
          "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
          [sujet],
        );
        const nouveau = r.rows[0]?.id ?? '';
        await enregistrerEvenement(c, {
          agregatType: 'utilisateur',
          agregatId: nouveau,
          version: 1,
          type: 'utilisateur.cree',
          donnees: {},
          correlation: 'essai',
        });
        for (const role of roles)
          await c.query('INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, $2)', [nouveau, role]);
        return nouveau;
      });
    comptes[login] = { sujet, mdp, id };
  }
  // Second banc : la connexion du panneau pointe (par erreur de configuration) vers un realm « locataires ».
  const issuerAutre = `${KC}/realms/${AUTRE}`;
  bAutre = await banc({
    config: {
      oidc: new VerificateurOidc([
        { issuer: issuerAutre, realm: 'locataires', audience: 'souverain-api', clients: ['souverain-panneau'] },
      ]),
      connexion: { issuer: issuerAutre, client: 'souverain-panneau', redirection: RETOUR, origine: ORIGINE },
    },
  });
  const mdpLoc = randomBytes(12).toString('hex');
  await adminJson(`/${AUTRE}/users`, 'POST', {
    username: 'loc1',
    enabled: true,
    emailVerified: true,
    email: 'loc1@essai.invalid',
    firstName: 'Essai',
    lastName: 'loc1',
    credentials: [{ type: 'password', value: mdpLoc, temporary: false }],
  });
  comptes['loc1'] = { sujet: '', mdp: mdpLoc, id: '' };
}, 180_000);
afterAll(async () => {
  await b.fermer();
  await bAutre.fermer();
  for (const nom of [REALM, AUTRE]) await adminJson(`/${nom}`, 'DELETE').catch(() => undefined);
}, 60_000);

describe('ADM-05 — sessions du panneau', () => {
  it('ADM-05 : la connexion passe par Keycloak avec PKCE S256 et un état lié au navigateur (témoin temporaire)', async () => {
    const debut = await appel('GET', '/api/v1/connexion');
    expect(debut.statut).toBe(302);
    const a = new URL(String(debut.entetes['location']));
    expect(a.origin + a.pathname).toBe(`${KC}/realms/${REALM}/protocol/openid-connect/auth`);
    expect(a.searchParams.get('code_challenge_method')).toBe('S256');
    expect(a.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.searchParams.get('redirect_uri')).toBe(RETOUR);
    const [t] = temoins(debut);
    expect(t).toMatch(
      /^__Host-souverain-connexion=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=300$/,
    );
  });

  it('ADM-05 : témoin de session __Host-, HttpOnly, Secure, SameSite=Strict, 12 h ; aucun jeton OIDC au navigateur', async () => {
    const { cookie, retour } = await connexion('sa1');
    expect(retour.statut).toBe(302);
    expect(retour.entetes['location']).toBe(`${ORIGINE}/`);
    const session = temoins(retour).find((t) => t.startsWith('__Host-souverain-session=')) ?? '';
    expect(session).toMatch(
      /^__Host-souverain-session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/,
    );
    expect(session).not.toMatch(/Domain=/i);
    expect(temoins(retour)).toContain(
      '__Host-souverain-connexion=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
    );
    expect(JSON.stringify(retour.entetes)).not.toMatch(/eyJ[A-Za-z0-9_-]+\.eyJ/);
    expect((await appel('GET', '/api/v1/extensions', { cookie })).statut).toBe(200);
    // ADM-06 : l'ouverture de session est au journal d'audit, attribuée au compte.
    const ouverte = await b.proprietaire.query<{ auteur: string }>(
      "SELECT auteur FROM journal_audit WHERE action = 'session.ouverte' ORDER BY date DESC LIMIT 1",
    );
    expect(ouverte.rows[0]?.auteur).toBe(`oidc:${comptes['sa1']?.sujet ?? ''}`);
    // La base ne garde que l'empreinte SHA-256 du témoin (ADM-12).
    const brut = cookie.split('=')[1] ?? '';
    const r = await b.proprietaire.query<{ n: string }>(
      'SELECT count(*) AS n FROM sessions WHERE temoin_empreinte = $1',
      [createHash('sha256').update(brut).digest()],
    );
    expect(r.rows[0]?.n).toBe('1');
    const clair = await b.proprietaire.query(
      "SELECT 1 FROM sessions WHERE encode(temoin_empreinte, 'escape') LIKE $1",
      [`%${brut}%`],
    );
    expect(clair.rowCount).toBe(0);
  });

  it('ADM-05 : l’état est à usage unique et lié au témoin du navigateur qui a commencé la connexion', async () => {
    const c = comptes['sa1'];
    if (c === undefined) throw new Error('sa1');
    // Retour présenté par un AUTRE navigateur (témoin de connexion différent) : refusé.
    const d1 = await appel('GET', '/api/v1/connexion');
    const d2 = await appel('GET', '/api/v1/connexion');
    const retour = await seConnecterChezKeycloak(String(d1.entetes['location']), 'sa1', c.mdp);
    const autre = await appel('GET', `/api/v1/connexion/retour${retour.search}`, {
      cookie: valeur(temoins(d2)[0] ?? ''),
    });
    expect([autre.statut, autre.corps['code']]).toEqual([401, 'LOGIN_FAILED']);
    // L'état a été consommé par l'essai refusé : même le bon navigateur ne peut plus le rejouer.
    const rejoue = await appel('GET', `/api/v1/connexion/retour${retour.search}`, {
      cookie: valeur(temoins(d1)[0] ?? ''),
    });
    expect([rejoue.statut, rejoue.corps['code']]).toEqual([401, 'LOGIN_FAILED']);
    // Sans témoin de connexion : refusé.
    const d3 = await appel('GET', '/api/v1/connexion');
    const r3 = await seConnecterChezKeycloak(String(d3.entetes['location']), 'sa1', c.mdp);
    expect((await appel('GET', `/api/v1/connexion/retour${r3.search}`)).statut).toBe(401);
  });

  it('ADM-05 : un compte non provisionné en base n’obtient aucune session', async () => {
    const { cookie, retour } = await connexion('inconnu');
    expect([retour.statut, retour.corps['code'], cookie]).toEqual([403, 'ACCOUNT_NOT_PROVISIONED', '']);
  });

  it('ADM-05 : expiration après 15 min d’inactivité', async () => {
    const { cookie } = await connexion('sa1');
    try {
      decalageMs = 14 * 60_000;
      expect((await appel('GET', '/api/v1/extensions', { cookie })).statut).toBe(200);
      decalageMs = (14 + 15) * 60_000 - 1000;
      expect((await appel('GET', '/api/v1/extensions', { cookie })).statut).toBe(200);
      decalageMs = (14 + 15 + 15) * 60_000 + 1000;
      const r = await appel('GET', '/api/v1/extensions', { cookie });
      expect([r.statut, r.corps['code']]).toEqual([401, 'SESSION_EXPIRED']);
      expect(temoins(r)).toContain('__Host-souverain-session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
      // L'expiration est définitive : la session ne revit pas, même si l'horloge revient en arrière.
      decalageMs = (14 + 15) * 60_000;
      expect((await appel('GET', '/api/v1/extensions', { cookie })).statut).toBe(401);
    } finally {
      decalageMs = 0;
    }
  });

  it('ADM-05 : 12 h au plus, même avec une activité continue', async () => {
    const { cookie } = await connexion('op1');
    try {
      for (let m = 10; m < 12 * 60; m += 10) {
        decalageMs = m * 60_000;
        expect((await appel('GET', '/api/v1/sessions', { cookie })).statut).toBe(200);
      }
      decalageMs = 12 * 3600_000 + 5000;
      const r = await appel('GET', '/api/v1/sessions', { cookie });
      expect([r.statut, r.corps['code']]).toEqual([401, 'SESSION_EXPIRED']);
    } finally {
      decalageMs = 0;
    }
  }, 60_000);

  it('ADM-05 : liste des sessions du compte (la courante est marquée) ; aucune session d’autrui', async () => {
    const a = await connexion('sa1');
    const autre = await connexion('op1');
    const l = await appel('GET', '/api/v1/sessions', { cookie: a.cookie });
    expect(l.statut).toBe(200);
    const donnees = l.corps['elements'] as { id: string; courante: boolean; agent: string; adresse: string }[];
    expect(donnees.filter((s) => s.courante)).toHaveLength(1);
    expect(donnees.every((s) => s.agent === 'essai-navigateur/1.0')).toBe(true);
    const lAutre = (await appel('GET', '/api/v1/sessions', { cookie: autre.cookie })).corps['elements'] as {
      id: string;
    }[];
    for (const s of lAutre) expect(donnees.map((d) => d.id)).not.toContain(s.id);
    expect(JSON.stringify(l.corps)).not.toMatch(/empreinte|temoin/);
  });

  it('ADM-05 : révocation d’une autre session du compte, définitive ; celle d’autrui est introuvable', async () => {
    const a = await connexion('sa1');
    const b2 = await connexion('sa1');
    const autre = await connexion('op1');
    const idB = (
      (await appel('GET', '/api/v1/sessions', { cookie: b2.cookie })).corps['elements'] as {
        id: string;
        courante: boolean;
      }[]
    ).find((s) => s.courante)?.id;
    const idAutre = (
      (await appel('GET', '/api/v1/sessions', { cookie: autre.cookie })).corps['elements'] as {
        id: string;
        courante: boolean;
      }[]
    ).find((s) => s.courante)?.id;
    expect(
      (await appel('POST', `/api/v1/sessions/${String(idAutre)}/actions/revoquer`, { cookie: a.cookie })).statut,
    ).toBe(404);
    expect((await appel('GET', '/api/v1/sessions', { cookie: autre.cookie })).statut).toBe(200);
    expect((await appel('POST', `/api/v1/sessions/${String(idB)}/actions/revoquer`, { cookie: a.cookie })).statut).toBe(
      204,
    );
    expect((await appel('POST', `/api/v1/sessions/${String(idB)}/actions/revoquer`, { cookie: a.cookie })).statut).toBe(
      204,
    );
    const r = await appel('GET', '/api/v1/extensions', { cookie: b2.cookie });
    expect([r.statut, r.corps['code']]).toEqual([401, 'SESSION_EXPIRED']);
    expect((await appel('GET', '/api/v1/extensions', { cookie: a.cookie })).statut).toBe(200);
    const audit = await b.proprietaire.query(
      "SELECT 1 FROM journal_audit WHERE action = 'session.revoquee' AND ressource = $1",
      [`session/${String(idB)}`],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('ADM-05 : déconnexion — session révoquée, témoin effacé, fin de session Keycloak proposée', async () => {
    const { cookie } = await connexion('sa1');
    const r = await appel('POST', '/api/v1/deconnexion', { cookie });
    expect(r.statut).toBe(200);
    expect(temoins(r)).toContain('__Host-souverain-session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
    const fin = new URL(String(r.corps['finSession']));
    expect(fin.origin + fin.pathname).toBe(`${KC}/realms/${REALM}/protocol/openid-connect/logout`);
    expect(fin.searchParams.get('post_logout_redirect_uri')).toBe(`${ORIGINE}/`);
    expect((await appel('GET', '/api/v1/extensions', { cookie })).statut).toBe(401);
  });

  it('ADM-05 : écriture par témoin refusée depuis une autre origine ou sans origine (CSRF)', async () => {
    const { cookie } = await connexion('sa1');
    for (const origine of ['https://attaquant.invalid', null]) {
      const r = await appel('POST', '/api/v1/deconnexion', { cookie, origine });
      expect([r.statut, r.corps['code']]).toEqual([403, 'CSRF_REFUSED']);
    }
    expect((await appel('GET', '/api/v1/extensions', { cookie })).statut).toBe(200);
  });

  it('ADM-01 et ADM-05 : les droits sont relus à chaque requête ; un compte suspendu perd sa session', async () => {
    const { cookie } = await connexion('op1');
    expect((await appel('GET', '/api/v1/sessions', { cookie })).statut).toBe(200);
    const id = comptes['op1']?.id ?? '';
    await transaction(b.proprietaire, async (c) => {
      const v = await c.query<{ version: string }>('SELECT version FROM utilisateurs WHERE id = $1', [id]);
      const version = Number(v.rows[0]?.version ?? 1) + 1;
      await enregistrerEvenement(c, {
        agregatType: 'utilisateur',
        agregatId: id,
        version,
        type: 'utilisateur.suspendu',
        donnees: {},
        correlation: 'essai',
      });
      await c.query("UPDATE utilisateurs SET etat = 'SUSPENDU', version = $2 WHERE id = $1", [id, version]);
    });
    expect((await appel('GET', '/api/v1/sessions', { cookie })).statut).toBe(401);
  });

  it('ADM-01 et ADM-05 : la session porte les droits du compte — opérateur limité, rôle retiré pris en compte', async () => {
    const op = await connexion('op2');
    expect((await appel('GET', '/api/v1/extensions', { cookie: op.cookie })).statut).toBe(200);
    const creation = await appel('POST', '/api/v1/extensions', { cookie: op.cookie });
    expect([creation.statut, creation.corps['code']]).toEqual([403, 'FORBIDDEN']);
    const autrui = await appel('GET', `/api/v1/utilisateurs/${comptes['sa1']?.id ?? ''}/sessions`, {
      cookie: op.cookie,
    });
    expect([autrui.statut, autrui.corps['code']]).toEqual([403, 'FORBIDDEN']);
    // Super-administrateur dont le rôle est retiré : la requête suivante est refusée.
    const sa = await connexion('sa2');
    expect(
      (await appel('GET', `/api/v1/utilisateurs/${comptes['op2']?.id ?? ''}/sessions`, { cookie: sa.cookie })).statut,
    ).toBe(200);
    const id = comptes['sa2']?.id ?? '';
    await transaction(b.pool, async (c) => {
      await c.query('UPDATE utilisateurs SET version = version + 1 WHERE id = $1', [id]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 2, 'utilisateur.role_retire', '{}', 'x')",
        [id],
      );
      await c.query('UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1', [id]);
    });
    const apres = await appel('GET', `/api/v1/utilisateurs/${comptes['op2']?.id ?? ''}/sessions`, {
      cookie: sa.cookie,
    });
    expect([apres.statut, apres.corps['code']]).toEqual([403, 'FORBIDDEN']);
    expect((await appel('GET', '/api/v1/extensions', { cookie: sa.cookie })).statut).toBe(403);
  });

  it('ADM-05 : un super-administrateur liste et révoque les sessions d’un autre compte (audité)', async () => {
    const victime = await connexion('op2');
    const sa = await connexion('sa1');
    const l = await appel('GET', `/api/v1/utilisateurs/${comptes['op2']?.id ?? ''}/sessions`, { cookie: sa.cookie });
    const sessions = l.corps['elements'] as { id: string; courante: boolean }[];
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    expect(sessions.every((x) => !x.courante)).toBe(true);
    for (const x of sessions)
      expect(
        (
          await appel('POST', `/api/v1/utilisateurs/${comptes['op2']?.id ?? ''}/sessions/${x.id}/actions/revoquer`, {
            cookie: sa.cookie,
          })
        ).statut,
      ).toBe(204);
    expect((await appel('GET', '/api/v1/sessions', { cookie: victime.cookie })).statut).toBe(401);
    const audit = await b.proprietaire.query<{ auteur: string }>(
      "SELECT auteur FROM journal_audit WHERE action = 'session.revoquee' AND ressource = $1",
      [`session/${sessions[0]?.id ?? ''}`],
    );
    expect(audit.rows[0]?.auteur).toBe(`oidc:${comptes['sa1']?.sujet ?? ''}`);
  });

  it('ADM-05 : un opérateur ne révoque pas la session d’un autre compte (403, session intacte, rien d’audité)', async () => {
    const op = await connexion('op2');
    const sa = await connexion('sa1');
    const idSa =
      (
        (await appel('GET', '/api/v1/sessions', { cookie: sa.cookie })).corps['elements'] as {
          id: string;
          courante: boolean;
        }[]
      ).find((x) => x.courante)?.id ?? '';
    const r = await appel(
      'POST',
      `/api/v1/utilisateurs/${comptes['sa1']?.id ?? ''}/sessions/${idSa}/actions/revoquer`,
      { cookie: op.cookie },
    );
    expect([r.statut, r.corps['code']]).toEqual([403, 'FORBIDDEN']);
    expect((await appel('GET', '/api/v1/extensions', { cookie: sa.cookie })).statut).toBe(200);
    const audit = await b.proprietaire.query(
      "SELECT 1 FROM journal_audit WHERE action = 'session.revoquee' AND ressource = $1",
      [`session/${idSa}`],
    );
    expect(audit.rowCount).toBe(0);
  });

  it('ADM-05 : la liste n’affiche ni les sessions révoquées ni les sessions inactives', async () => {
    const a = await connexion('sa1');
    const revoquee = await connexion('sa1');
    const inactive = await connexion('sa1');
    const id = async (cookie: string): Promise<string> =>
      (
        (await appel('GET', '/api/v1/sessions', { cookie })).corps['elements'] as { id: string; courante: boolean }[]
      ).find((x) => x.courante)?.id ?? '';
    const idRevoquee = await id(revoquee.cookie);
    const idInactive = await id(inactive.cookie);
    expect((await appel('POST', `/api/v1/sessions/${idRevoquee}/actions/revoquer`, { cookie: a.cookie })).statut).toBe(
      204,
    );
    await b.proprietaire.query("UPDATE sessions SET derniere_activite = now() - interval '16 minutes' WHERE id = $1", [
      idInactive,
    ]);
    const ids = (
      (await appel('GET', '/api/v1/sessions', { cookie: a.cookie })).corps['elements'] as { id: string }[]
    ).map((x) => x.id);
    expect(ids).toContain(await id(a.cookie));
    expect(ids).not.toContain(idRevoquee);
    expect(ids).not.toContain(idInactive);
  });

  it('ADM-05 : un état de connexion de plus de 5 min est refusé', async () => {
    const c = comptes['sa1'];
    if (c === undefined) throw new Error('sa1');
    await b.viderDebit();
    const debut = await appel('GET', '/api/v1/connexion');
    const etat = new URL(String(debut.entetes['location'])).searchParams.get('state') ?? '';
    const retour = await seConnecterChezKeycloak(String(debut.entetes['location']), 'sa1', c.mdp);
    await b.proprietaire.query(
      "UPDATE connexions_en_cours SET cree_le = now() - interval '10 minutes', expire_le = now() - interval '5 minutes' - interval '1 second' WHERE etat_empreinte = $1",
      [createHash('sha256').update(etat).digest()],
    );
    const r = await appel('GET', `/api/v1/connexion/retour${retour.search}`, {
      cookie: valeur(temoins(debut)[0] ?? ''),
    });
    expect([r.statut, r.corps['code']]).toEqual([401, 'LOGIN_FAILED']);
  });

  it('ADM-05 et E-31 : un jeton d’un realm autre que « plateforme » n’ouvre aucune session', async () => {
    const debut = await appel('GET', '/api/v1/connexion', { banc: bAutre });
    const retour = await seConnecterChezKeycloak(String(debut.entetes['location']), 'loc1', comptes['loc1']?.mdp ?? '');
    const r = await appel('GET', `/api/v1/connexion/retour${retour.search}`, {
      cookie: valeur(temoins(debut)[0] ?? ''),
      banc: bAutre,
    });
    expect([r.statut, r.corps['code']]).toEqual([403, 'FORBIDDEN']);
    expect(temoins(r).some((t) => t.startsWith('__Host-souverain-session=') && !t.includes('Max-Age=0'))).toBe(false);
  });

  it('ADM-05 : aucune reconnexion silencieuse — Keycloak redemande l’authentification malgré sa session SSO', async () => {
    const c = comptes['sa1'];
    if (c === undefined) throw new Error('sa1');
    await b.viderDebit();
    const d1 = await appel('GET', '/api/v1/connexion');
    expect(new URL(String(d1.entetes['location'])).searchParams.get('prompt')).toBe('login');
    // Premier passage : on garde les témoins SSO de Keycloak, comme un navigateur.
    const page = await fetch(String(d1.entetes['location']), { redirect: 'manual' });
    let cookiesKc = page.headers.getSetCookie().map((x) => x.split(';')[0]);
    const action =
      /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(await page.text())?.[1]?.replaceAll('&amp;', '&') ?? '';
    const r1 = await fetch(action, {
      method: 'POST',
      headers: { cookie: cookiesKc.join('; '), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'sa1', password: c.mdp, credentialId: '' }),
      redirect: 'manual',
    });
    expect(r1.headers.get('location') ?? '').toMatch(/^https:\/\/admin\.essai\.invalid\//);
    cookiesKc = [...cookiesKc, ...r1.headers.getSetCookie().map((x) => x.split(';')[0])];
    expect(cookiesKc.some((x) => x?.startsWith('KEYCLOAK_IDENTITY') === true)).toBe(true);
    // Seconde connexion avec la session SSO : le formulaire est redemandé (pas de redirection directe).
    const d2 = await appel('GET', '/api/v1/connexion');
    const p2 = await fetch(String(d2.entetes['location']), {
      headers: { cookie: cookiesKc.join('; ') },
      redirect: 'manual',
    });
    expect(p2.status).toBe(200);
    expect(await p2.text()).toMatch(/id="kc-form-login"/);
  });

  it('ADM-05 : témoin mal formé ou dupliqué : aucune authentification', async () => {
    const { cookie } = await connexion('sa1');
    expect((await appel('GET', '/api/v1/extensions', { cookie: `${cookie}; ${cookie}` })).statut).toBe(401);
    expect((await appel('GET', '/api/v1/extensions', { cookie: '__Host-souverain-session=abc' })).statut).toBe(401);
  });
});

describe('ADM-10 et ADM-05 — flux temps réel de la plateforme par la session du panneau', () => {
  const ouvrir = (cookie: string, origin?: string): Promise<WebSocket> =>
    new Promise((ok, ko) => {
      const ws = new WebSocket(`${adresseWs}/api/v1/events`, {
        headers: { cookie, ...(origin !== undefined ? { origin } : {}) },
      });
      ws.once('open', () => {
        ok(ws);
      });
      ws.once('unexpected-response', (_q, rep) => {
        ko(Object.assign(new Error('refus'), { statut: rep.statusCode }));
      });
      ws.once('error', ko);
    });
  const fermeture = (ws: WebSocket): Promise<number> => new Promise((ok) => ws.once('close', ok));
  const publierTout = async (): Promise<void> => {
    while ((await publier(b.pool, (e) => diffuser(b.valkey, e, b.espace))) > 0);
  };

  it('ADM-10 : la session reçoit en direct les événements de la plateforme et des organisations', async () => {
    const { cookie } = await connexion('sa1');
    await publierTout();
    const ws = await ouvrir(cookie, ORIGINE);
    const recus: { type: string; organisationId: string | null }[] = [];
    ws.on('message', (m: Buffer) =>
      recus.push(JSON.parse(m.toString()) as { type: string; organisationId: string | null }),
    );
    const ident = `flux-${randomBytes(3).toString('hex')}`;
    expect(
      (await appel('POST', '/api/v1/organizations', { cookie, corps: { nom: ident, identifiant: ident } })).statut,
    ).toBe(201);
    await publierTout();
    await expect.poll(() => recus.map((x) => x.type), { timeout: 5000 }).toContain('organisation.creee');
    expect(recus.find((x) => x.type === 'organisation.creee')?.organisationId).toMatch(/^[0-9a-f-]{36}$/);
    ws.close();
  });

  it('ADM-10 : origine étrangère ou absente refusée (détournement de WebSocket entre sites)', async () => {
    const { cookie } = await connexion('sa1');
    await expect(ouvrir(cookie, 'https://attaquant.invalid')).rejects.toMatchObject({ statut: 403 });
    await expect(ouvrir(cookie)).rejects.toMatchObject({ statut: 403 });
  });

  it('ADM-05 : session révoquée → flux fermé (1008) en moins d’un battement', async () => {
    const { cookie } = await connexion('sa1');
    const ws = await ouvrir(cookie, ORIGINE);
    const ferme = fermeture(ws);
    expect((await appel('POST', '/api/v1/deconnexion', { cookie })).statut).toBe(200);
    expect(await ferme).toBe(1008);
  });

  it('ADM-05 : le flux ne prolonge pas la session — 15 min sans activité du titulaire la ferment', async () => {
    const { cookie } = await connexion('sa1');
    const ws = await ouvrir(cookie, ORIGINE);
    const ferme = fermeture(ws);
    try {
      decalageMs = 15 * 60_000 + 1000;
      expect(await ferme).toBe(1008);
    } finally {
      decalageMs = 0;
    }
  });
});
