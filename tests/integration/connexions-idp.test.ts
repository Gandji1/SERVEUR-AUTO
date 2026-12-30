/**
 * ADM-06 — journal des connexions : de vrais échecs de connexion sur le realm de PRODUCTION importé dans le vrai
 * Keycloak sont recopiés dans le journal d'audit par le client de service en lecture seule, une seule fois, sans
 * l'identifiant saisi.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { collecterConnexions, type ConfigCollecte } from '../../apps/api/src/domaine/connexions-idp.js';
import { baseDeTest } from './base.js';

const KC = inject('keycloakUrl');
const REALM = `plateforme-cnx-${randomBytes(4).toString('hex')}`;
let admin = '';
let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let config: ConfigCollecte;
let idCompte = '';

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

/** Envoi réel du formulaire de connexion de Keycloak avec un mauvais mot de passe. */
async function echouer(login: string, mot: string): Promise<void> {
  const q = new URLSearchParams({
    client_id: 'souverain-panneau',
    response_type: 'code',
    scope: 'openid',
    redirect_uri: 'https://admin.essai.invalid/api/v1/connexion/retour',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
  });
  const page = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/auth?${q.toString()}`, {
    redirect: 'manual',
    headers: { 'x-forwarded-for': '198.51.100.77' },
  });
  const cookies = page.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/
    .exec(await page.text())?.[1]
    ?.replaceAll('&amp;', '&');
  if (action === undefined) throw new Error('formulaire introuvable');
  await fetch(action, {
    method: 'POST',
    headers: {
      cookie: cookies,
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': '198.51.100.77',
    },
    body: new URLSearchParams({ username: login, password: mot, credentialId: '' }),
    redirect: 'manual',
  });
}

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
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
  const prod = JSON.parse(
    readFileSync(new URL('../../infra/identite/realms/plateforme.json', import.meta.url), 'utf8').replaceAll(
      '${DOMAINE_PLATEFORME}',
      'essai.invalid',
    ),
  ) as Record<string, unknown>;
  await adminJson('', 'POST', { ...prod, realm: REALM, sslRequired: 'none' });
  await adminJson(`/${REALM}/users`, 'POST', {
    username: 'titulaire',
    enabled: true,
    emailVerified: true,
    email: 'titulaire@essai.invalid',
    firstName: 'Essai',
    lastName: 'Titulaire',
    credentials: [{ type: 'password', value: `Aa1-${randomBytes(10).toString('hex')}`, temporary: false }],
  });
  idCompte = ((await adminJson(`/${REALM}/users?username=titulaire&exact=true`)) as { id: string }[])[0]?.id ?? '';
  const clients = (await adminJson(`/${REALM}/clients?clientId=souverain-collecteur-audit`)) as { id: string }[];
  const secret = (await adminJson(`/${REALM}/clients/${clients[0]?.id ?? ''}/client-secret`)) as { value: string };
  config = { base: KC, realm: REALM, client: 'souverain-collecteur-audit', secret: secret.value };
}, 120_000);
afterAll(async () => {
  await fermer();
  await adminJson(`/${REALM}`, 'DELETE').catch(() => undefined);
}, 60_000);

describe('ADM-06 — journal des connexions', () => {
  it('ADM-06 : les échecs réels de connexion entrent au journal d’audit, une seule fois, sans l’identifiant saisi', async () => {
    const motSaisi = `motdepasse-tape-dans-identifiant-${randomBytes(3).toString('hex')}`;
    await echouer('titulaire', 'mauvais');
    await echouer(motSaisi, 'mauvais');
    let n = 0;
    for (let i = 0; i < 20 && n < 2; i++) {
      n += await collecterConnexions(pool, config);
      if (n < 2) await new Promise((r) => setTimeout(r, 250));
    }
    expect(n).toBe(2);
    expect(await collecterConnexions(pool, config)).toBe(0);
    const r = await proprietaire.query<{
      auteur: string;
      action: string;
      ressource: string;
      apres: Record<string, unknown>;
    }>("SELECT auteur, action, ressource, apres FROM journal_audit WHERE action = 'connexion.echec' ORDER BY date");
    expect(r.rows.map((l) => [l.auteur, l.ressource])).toEqual([
      [`idp:${REALM}`, `utilisateur/${idCompte}`],
      [`idp:${REALM}`, 'utilisateur/inconnu'],
    ]);
    expect(r.rows.every((l) => typeof l.apres['erreur'] === 'string')).toBe(true);
    expect(JSON.stringify(r.rows)).not.toContain(motSaisi);
  }, 60_000);

  it('ADM-06 : sans le secret du client de service, aucune lecture des événements', async () => {
    await expect(collecterConnexions(pool, { ...config, secret: 'faux' })).rejects.toThrow('jeton refusé');
  });
});

describe('ADM-06 — réussites, déconnexions, adresse et pagination', () => {
  const SIMPLE = `plateforme-cnx2-${randomBytes(4).toString('hex')}`;
  const mdpAgent = `Aa1-${randomBytes(10).toString('hex')}`;
  let cfg2: ConfigCollecte;
  beforeAll(async () => {
    // Realm d'essai minimal (mot de passe direct admis ICI SEULEMENT, pour produire des connexions réussies).
    await adminJson('', 'POST', {
      realm: SIMPLE,
      enabled: true,
      sslRequired: 'none',
      eventsEnabled: true,
      enabledEventTypes: ['LOGIN', 'LOGIN_ERROR', 'LOGOUT'],
      clients: [
        { clientId: 'essai', publicClient: true, directAccessGrantsEnabled: true, standardFlowEnabled: false },
        {
          clientId: 'souverain-collecteur-audit',
          publicClient: false,
          serviceAccountsEnabled: true,
          standardFlowEnabled: false,
          defaultClientScopes: ['kc-admin-api'],
        },
      ],
      users: [
        {
          username: 'service-account-souverain-collecteur-audit',
          enabled: true,
          serviceAccountClientId: 'souverain-collecteur-audit',
          clientRoles: { 'realm-management': ['view-events'] },
        },
        {
          username: 'agent',
          enabled: true,
          emailVerified: true,
          email: 'agent@essai.invalid',
          firstName: 'A',
          lastName: 'A',
          credentials: [{ type: 'password', value: mdpAgent }],
        },
      ],
    });
    const cl = (await adminJson(`/${SIMPLE}/clients?clientId=souverain-collecteur-audit`)) as { id: string }[];
    const sec = (await adminJson(`/${SIMPLE}/clients/${cl[0]?.id ?? ''}/client-secret`)) as { value: string };
    cfg2 = { base: KC, realm: SIMPLE, client: 'souverain-collecteur-audit', secret: sec.value };
  }, 60_000);
  afterAll(async () => {
    await adminJson(`/${SIMPLE}`, 'DELETE').catch(() => undefined);
  }, 60_000);

  it('ADM-06 : connexion réussie et déconnexion journalisées avec l’adresse ; pagination sans perte', async () => {
    const jeton = async (): Promise<{ refresh_token: string }> =>
      (await (
        await fetch(`${KC}/realms/${SIMPLE}/protocol/openid-connect/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'password',
            client_id: 'essai',
            username: 'agent',
            password: mdpAgent,
          }),
        })
      ).json()) as { refresh_token: string };
    const sessions = [await jeton(), await jeton(), await jeton()];
    await fetch(`${KC}/realms/${SIMPLE}/protocol/openid-connect/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: 'essai', refresh_token: sessions[0]?.refresh_token ?? '' }),
    });
    let n = 0;
    for (let i = 0; i < 20 && n < 4; i++) {
      n += await collecterConnexions(pool, cfg2, 2); // pages de 2 : 4 événements exigent plusieurs pages
      if (n < 4) await new Promise((r) => setTimeout(r, 250));
    }
    expect(n).toBe(4);
    const r = await proprietaire.query<{ action: string; adresse: string | null }>(
      'SELECT action, host(adresse) AS adresse FROM journal_audit WHERE auteur = $1 ORDER BY date',
      [`idp:${SIMPLE}`],
    );
    expect(r.rows.map((l) => l.action).sort()).toEqual([
      'connexion.reussie',
      'connexion.reussie',
      'connexion.reussie',
      'deconnexion',
    ]);
    expect(r.rows.every((l) => l.adresse !== null && /^\d+\.\d+\.\d+\.\d+$/.test(l.adresse))).toBe(true);
  }, 60_000);
});
