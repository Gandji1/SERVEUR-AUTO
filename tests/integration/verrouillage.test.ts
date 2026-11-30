/**
 * ADM-04 et erratum E-32 §5 — temporisation par couple (identifiant, adresse) dans le VRAI formulaire de
 * connexion de Keycloak, avec l'extension SouverainNet (infra/identite/extension). Preuve exigée par E-32 :
 * « attaque de verrouillage depuis une adresse : le titulaire légitime se connecte ». Les adresses sont simulées
 * par X-Forwarded-For (Keycloak d'essai démarré avec --proxy-headers=xforwarded).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

const KC = inject('keycloakUrl');
const REALM = `plateforme-verrou-${randomBytes(4).toString('hex')}`;
const RETOUR = 'http://127.0.0.1:9/retour';
let admin = '';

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

/** Une tentative complète : page de connexion, puis envoi du formulaire depuis l'adresse donnée. */
async function tenter(login: string, mdp: string, adresse: string): Promise<'connecte' | 'refuse' | 'temporise'> {
  const xff = { 'x-forwarded-for': adresse };
  const page = await fetch(
    `${KC}/realms/${REALM}/protocol/openid-connect/auth?client_id=navigateur-essai&response_type=code&scope=openid&redirect_uri=${encodeURIComponent(RETOUR)}`,
    { headers: xff, redirect: 'manual' },
  );
  const cookies = page.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const html = await page.text();
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
  if (action === undefined)
    throw new Error(`formulaire de connexion introuvable (${String(page.status)}) : ${html.slice(0, 300)}`);
  const r = await fetch(action, {
    method: 'POST',
    headers: { ...xff, cookie: cookies, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: login, password: mdp, credentialId: '' }),
    redirect: 'manual',
  });
  if (r.status === 302 && (r.headers.get('location') ?? '').startsWith(RETOUR)) return 'connecte';
  const texte = await r.text();
  if (/Too many attempts|Trop de tentatives/.test(texte)) return 'temporise';
  return 'refuse';
}

const mdpTitulaire = randomBytes(12).toString('hex');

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
  await adminJson('', 'POST', {
    realm: REALM,
    enabled: true,
    // La protection native de Keycloak (par compte seulement) est remplacée par l'extension (E-32).
    bruteForceProtected: false,
    // Essai en http local avec des adresses simulées publiques ; la production impose https (sslRequired: all).
    sslRequired: 'none',
    clients: [
      {
        clientId: 'navigateur-essai',
        publicClient: true,
        standardFlowEnabled: true,
        directAccessGrantsEnabled: false,
        redirectUris: [RETOUR],
      },
    ],
  });
  await adminJson(`/${REALM}/authentication/flows`, 'POST', {
    alias: 'souverain-navigateur',
    providerId: 'basic-flow',
    topLevel: true,
    builtIn: false,
  });
  await adminJson(`/${REALM}/authentication/flows/souverain-navigateur/executions/execution`, 'POST', {
    provider: 'souverain-formulaire-temporise',
  });
  const ex = (await adminJson(`/${REALM}/authentication/flows/souverain-navigateur/executions`)) as {
    id: string;
    providerId: string;
  }[];
  const e = ex.find((x) => x.providerId === 'souverain-formulaire-temporise');
  if (e === undefined) throw new Error('extension SouverainNet absente de Keycloak');
  await adminJson(`/${REALM}/authentication/flows/souverain-navigateur/executions`, 'PUT', {
    ...e,
    requirement: 'REQUIRED',
  });
  await adminJson(`/${REALM}`, 'PUT', { browserFlow: 'souverain-navigateur' });
  for (const login of ['titulaire', 'cible']) {
    await adminJson(`/${REALM}/users`, 'POST', {
      username: login,
      enabled: true,
      emailVerified: true,
      email: `${login}@essai.invalid`,
      firstName: 'Essai',
      lastName: login,
      credentials: [{ type: 'password', value: mdpTitulaire, temporary: false }],
    });
  }
}, 120_000);
afterAll(async () => {
  await adminJson(`/${REALM}`, 'DELETE').catch(() => undefined);
}, 60_000);

describe('ADM-04 et E-32 — temporisation et verrouillage', () => {
  it('ADM-04 : après 5 échecs depuis une adresse, cette adresse est temporisée — même avec le bon mot de passe', async () => {
    for (let i = 0; i < 5; i++) expect(await tenter('titulaire', 'mauvais', '198.51.100.10')).toBe('refuse');
    expect(await tenter('titulaire', 'mauvais', '198.51.100.10')).toBe('temporise');
    expect(await tenter('titulaire', mdpTitulaire, '198.51.100.10')).toBe('temporise');
  });

  it('E-32 : une attaque depuis une adresse ne bloque pas le titulaire légitime, depuis la sienne', async () => {
    expect(await tenter('titulaire', mdpTitulaire, '203.0.113.7')).toBe('connecte');
  });

  it('E-32 : des échecs depuis 3 adresses verrouillent le compte pour ces adresses, pas pour une adresse saine', async () => {
    for (const a of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) expect(await tenter('cible', 'mauvais', a)).toBe('refuse');
    expect(await tenter('cible', mdpTitulaire, '192.0.2.1')).toBe('temporise');
    expect(await tenter('cible', mdpTitulaire, '192.0.2.200')).toBe('connecte');
  });

  it('ADM-03 : un identifiant inexistant est traité exactement comme un compte réel (aucune divulgation)', async () => {
    const reponses: string[] = [];
    for (let i = 0; i < 6; i++) reponses.push(await tenter('personne-ici', 'mauvais', '198.51.100.99'));
    expect(reponses).toEqual(['refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'temporise']);
  });
});
