/**
 * ADM-04 et erratum E-32 §5 — temporisation par couple (identifiant, adresse) dans le VRAI formulaire de
 * connexion de Keycloak, avec l'extension SouverainNet (infra/identite/extension). Preuve exigée par E-32 :
 * « attaque de verrouillage depuis une adresse : le titulaire légitime se connecte ». Les adresses sont simulées
 * par X-Forwarded-For (Keycloak d'essai démarré avec --proxy-headers=xforwarded).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

const KC = inject('keycloakUrl');
const REALM = `plateforme-verrou-${randomBytes(4).toString('hex')}`;
const REALM_PROD = `plateforme-prod-${randomBytes(4).toString('hex')}`;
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
  for (const login of [
    'titulaire',
    'cible',
    'variante',
    'six',
    'controle',
    'parallele',
    'mandataire',
    'courriel',
    'succes',
  ]) {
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
  await adminJson(`/${REALM_PROD}`, 'DELETE').catch(() => undefined);
}, 60_000);

const attendre = (ms: number): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

describe('ADM-04 et E-32 — temporisation et verrouillage', () => {
  it('ADM-04 : après 6 échecs comptés depuis une adresse, elle attend 4 s — même avec le bon mot de passe', async () => {
    // Indépendant de la seconde courante : on compte les échecs effectivement enregistrés (une tentative
    // temporisée n'en est pas un) ; après le 6e, l'attente est de 4 s, bien plus que la tentative suivante.
    let comptes = 0;
    while (comptes < 6) {
      const r = await tenter('titulaire', 'mauvais', '198.51.100.10');
      if (r === 'refuse') comptes++;
      else await attendre(2100);
    }
    expect(await tenter('titulaire', mdpTitulaire, '198.51.100.10')).toBe('temporise');
  }, 60_000);

  it('E-32 : une attaque depuis une adresse ne bloque pas le titulaire légitime, depuis la sienne', async () => {
    expect(await tenter('titulaire', mdpTitulaire, '203.0.113.7')).toBe('connecte');
  });

  it('ADM-04 : les variantes d’écriture de l’identifiant (espaces, casse) ne donnent aucun essai de plus', async () => {
    for (const v of ['variante', ' variante', 'VARIANTE ', '\tVariante', '  vArIaNtE  '])
      expect(await tenter(v, 'mauvais', '198.51.100.20')).toBe('refuse');
    expect(await tenter('variante', mdpTitulaire, '198.51.100.20')).toBe('temporise');
  });

  it('ADM-04 : un caractère de contrôle devant l’identifiant (retiré par Keycloak) ne donne aucun essai de plus', async () => {
    for (let i = 0; i < 5; i++) expect(await tenter('controle', 'mauvais', '198.51.100.30')).toBe('refuse');
    expect(await tenter('controle', 'mauvais', '198.51.100.30')).toBe('temporise');
    for (const v of ['\u0001controle', '\u000econtrole', 'controle\u001f', '\u0008CONTROLE'])
      expect(await tenter(v, mdpTitulaire, '198.51.100.30')).toBe('temporise');
  });

  it('ADM-04 : nom et courriel du même compte partagent le même compteur (clé sur le compte résolu)', async () => {
    const formes = ['courriel', 'courriel@essai.invalid', 'COURRIEL', 'Courriel@Essai.Invalid', 'courriel'];
    for (const f of formes) expect(await tenter(f, 'mauvais', '198.51.100.50')).toBe('refuse');
    expect(await tenter('courriel@essai.invalid', mdpTitulaire, '198.51.100.50')).toBe('temporise');
  });

  it('ADM-04 : une connexion réussie remet à zéro les échecs de ce couple', async () => {
    for (let i = 0; i < 4; i++) expect(await tenter('succes', 'mauvais', '198.51.100.60')).toBe('refuse');
    expect(await tenter('succes', mdpTitulaire, '198.51.100.60')).toBe('connecte');
    // Sans remise à zéro, ces deux échecs seraient le 5e et le 6e : le second serait temporisé.
    expect(await tenter('succes', 'mauvais', '198.51.100.60')).toBe('refuse');
    expect(await tenter('succes', 'mauvais', '198.51.100.60')).toBe('refuse');
    expect(await tenter('succes', 'mauvais', '198.51.100.60')).toBe('refuse');
    expect(await tenter('succes', 'mauvais', '198.51.100.60')).toBe('refuse');
    // Après remise à zéro, c'est le 5e échec du couple : la tentative suivante est temporisée.
    expect(await tenter('succes', 'mauvais', '198.51.100.60')).toBe('refuse');
    expect(await tenter('succes', 'mauvais', '198.51.100.60')).toBe('temporise');
  });

  it('ADM-04 : 40 tentatives simultanées depuis une adresse ne vérifient pas plus de 5 mots de passe', async () => {
    const r = await Promise.all(Array.from({ length: 40 }, () => tenter('parallele', 'mauvais', '198.51.100.40')));
    const refus = r.filter((x) => x === 'refuse').length;
    expect(refus).toBeGreaterThanOrEqual(1);
    expect(refus).toBeLessThanOrEqual(5);
    expect(r.filter((x) => x === 'temporise').length).toBe(40 - refus);
  });

  it('E-32 : X-Forwarded-For venant d’une adresse qui n’est pas un mandataire de confiance est ignoré', () => {
    // Le client tourne dans le réseau Docker (adresse non listée dans --proxy-trusted-addresses) et annonce une
    // adresse différente à chaque tentative : Keycloak les attribue toutes à sa vraie adresse.
    const conteneur = inject('keycloakConteneur');
    const ip = execFileSync(
      'docker',
      ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', conteneur],
      {
        encoding: 'utf8',
      },
    ).trim();
    execFileSync('docker', [
      'cp',
      new URL('./outils/ClientNonMandataire.java', import.meta.url).pathname,
      `${conteneur}:/tmp/ClientNonMandataire.java`,
    ]);
    const sortie = execFileSync(
      'docker',
      [
        'exec',
        conteneur,
        'java',
        '/tmp/ClientNonMandataire.java',
        `http://${ip}:8080`,
        REALM,
        'navigateur-essai',
        RETOUR,
        'mandataire',
        '7',
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    const lignes = sortie.split('\n').filter((l) => /^(connecte|refuse|temporise)$/.test(l));
    expect(lignes).toEqual(['refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'temporise', 'temporise']);
  }, 150_000);

  it('ADM-04 : en IPv6, tout le /64 compte pour une seule adresse', async () => {
    for (let i = 1; i <= 5; i++) expect(await tenter('six', 'mauvais', `2001:db8:5:6::${String(i)}`)).toBe('refuse');
    expect(await tenter('six', mdpTitulaire, '2001:db8:5:6::ff')).toBe('temporise');
    expect(await tenter('six', mdpTitulaire, '2001:db8:5:7::1')).toBe('connecte');
  });

  it('E-32 : sous attaque depuis 3 adresses, les adresses fautives sont bloquées, pas le titulaire qui s’est trompé une fois', async () => {
    expect(await tenter('cible', 'faute-de-frappe', '203.0.113.50')).toBe('refuse');
    // 8 échecs d'attaque + 1 faute du titulaire : sous le plafond du compte (10, vérifié par les essais Java).
    for (const [a, n] of [
      ['192.0.2.1', 3],
      ['192.0.2.2', 3],
      ['192.0.2.3', 2],
    ] as const)
      for (let i = 0; i < n; i++) expect(await tenter('cible', 'mauvais', a)).toBe('refuse');
    expect(await tenter('cible', mdpTitulaire, '192.0.2.1')).toBe('temporise');
    expect(await tenter('cible', mdpTitulaire, '203.0.113.50')).toBe('connecte');
    expect(await tenter('cible', mdpTitulaire, '192.0.2.200')).toBe('connecte');
  });

  it('ADM-03 : un identifiant inexistant est traité exactement comme un compte réel (aucune divulgation)', async () => {
    const reponses: string[] = [];
    for (let i = 0; i < 6; i++) reponses.push(await tenter('personne-ici', 'mauvais', '198.51.100.99'));
    expect(reponses).toEqual(['refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'temporise']);
  });

  it('ADM-04 et E-31 : le realm de PRODUCTION importé refuse le mot de passe direct, même via admin-cli', async () => {
    const brut = readFileSync(new URL('../../infra/identite/realms/plateforme.json', import.meta.url), 'utf8');
    const prod = JSON.parse(brut.replaceAll('${DOMAINE_PLATEFORME}', 'essai.invalid')) as Record<string, unknown>;
    await adminJson('', 'POST', { ...prod, realm: REALM_PROD, sslRequired: 'none' });
    const lu = (await adminJson(`/${REALM_PROD}`)) as { directGrantFlow: string; browserFlow: string };
    expect([lu.browserFlow, lu.directGrantFlow]).toEqual(['souverain-navigateur', 'souverain-refus-direct']);
    const mdp = `Aa1-${randomBytes(12).toString('hex')}`;
    await adminJson(`/${REALM_PROD}/users`, 'POST', {
      username: 'operateur',
      enabled: true,
      emailVerified: true,
      email: 'operateur@essai.invalid',
      firstName: 'Essai',
      lastName: 'Operateur',
      credentials: [{ type: 'password', value: mdp, temporary: false }],
    });
    // admin-cli admet le mot de passe direct par défaut : c'est le flux du realm qui le refuse (401) ; le client
    // du panneau ne l'admet pas du tout (400 unauthorized_client).
    for (const [client, statut] of [
      ['admin-cli', 401],
      ['souverain-panneau', 400],
    ] as const) {
      const r = await fetch(`${KC}/realms/${REALM_PROD}/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'password', client_id: client, username: 'operateur', password: mdp }),
      });
      const corps = await r.text();
      expect([client, r.status, corps.includes('access_token')]).toEqual([client, statut, false]);
    }
  }, 60_000);
});
