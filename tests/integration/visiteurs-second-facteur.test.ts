/**
 * SVC-03, E-32, E-31 — realm « visiteurs » (infra/identite/realms/visiteurs.json, importé tel quel) sur un Keycloak 26.8.2
 * RÉEL : le second facteur est FACULTATIF (un compte sans facteur se connecte avec son seul mot de passe) mais OBLIGATOIRE
 * dès qu'un facteur est configuré (un compte avec un code à usage unique ne passe jamais sans lui). Parcours du navigateur :
 * code d'autorisation + PKCE S256, puis échange du code au point de jeton. Constat de h55 sur « locataires » : un sous-flux
 * imbriqué dans le sous-flux conditionnel faisait échouer toute connexion d'un compte sans facteur (invalid_user_credentials).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { tenterConnexionChezKeycloak } from './portail-clients-banc.js';

const KC = inject('keycloakUrl');
const REALM = `visiteurs-${randomBytes(3).toString('hex')}`;
const RETOUR = 'http://127.0.0.1:9/api/v1/compte-souverain/retour';
const CLIENT = 'souverain-compte';
let admin = '';

const b64u = (b: Buffer): string => b.toString('base64url');
const mdp = (): string => randomBytes(12).toString('hex');

/** TOTP (RFC 6238, HmacSHA1, 6 chiffres, 30 s — otpPolicy du realm). Keycloak utilise les OCTETS du texte stocké comme clé. */
function totp(secretTexte: string, decalagePas = 0): string {
  const pas = Math.floor(Date.now() / 30_000) + decalagePas;
  const m = Buffer.alloc(8);
  m.writeBigUInt64BE(BigInt(pas));
  const h = createHmac('sha1', Buffer.from(secretTexte, 'utf8')).update(m).digest();
  const o = (h[h.length - 1] ?? 0) & 0xf;
  const n = (h.readUInt32BE(o) & 0x7fffffff) % 1_000_000;
  return String(n).padStart(6, '0');
}

async function jetonAdmin(): Promise<string> {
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
  return ((await t.json()) as { access_token: string }).access_token;
}

/** Importe le fichier du dépôt tel quel (seuls le nom du realm, le domaine, le TLS d'essai et l'adresse de retour changent). */
async function importerRealm(): Promise<void> {
  const brut = readFileSync(new URL('../../infra/identite/realms/visiteurs.json', import.meta.url), 'utf8');
  const r = JSON.parse(brut.replaceAll('${DOMAINE_PLATEFORME}', 'essai.invalid')) as Record<string, unknown>;
  delete r['_commentaire'];
  r['realm'] = REALM;
  r['sslRequired'] = 'none';
  for (const c of r['clients'] as {
    clientId: string;
    redirectUris?: string[];
    attributes?: Record<string, string>;
  }[]) {
    if (c.clientId !== CLIENT) continue;
    c.redirectUris = [RETOUR];
    c.attributes = { ...c.attributes, 'post.logout.redirect.uris': RETOUR };
  }
  const rep = await fetch(`${KC}/admin/realms`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    body: JSON.stringify(r),
  });
  if (!rep.ok) throw new Error(`création du realm : ${String(rep.status)} ${await rep.text()}`);
}

async function creerCompte(login: string, motDePasse: string, secretOtp?: string): Promise<void> {
  const credentials: Record<string, unknown>[] = [{ type: 'password', value: motDePasse, temporary: false }];
  if (secretOtp !== undefined)
    credentials.push({
      type: 'otp',
      secretData: JSON.stringify({ value: secretOtp }),
      credentialData: JSON.stringify({ subType: 'totp', digits: 6, period: 30, algorithm: 'HmacSHA1', counter: 0 }),
    });
  const rep = await fetch(`${KC}/admin/realms/${REALM}/users`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      username: login,
      email: `${login}@essai.invalid`,
      firstName: 'Essai',
      lastName: login,
      enabled: true,
      emailVerified: true,
      credentials,
    }),
  });
  if (rep.status !== 201) throw new Error(`création du compte : ${String(rep.status)} ${await rep.text()}`);
}

/** Message d'erreur que Keycloak affiche à la place du retour (vide si la page n'en porte pas). */
const erreurAffichee = (page: string): string => {
  if (page === '') return '';
  const texte = page
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  return (
    /Invalid [^.]*\.|[Aa]ccount is[^.]*\./.exec(texte)?.[0] ??
    `page sans message d'erreur reconnu : ${texte.slice(0, 200)}`
  );
};

/** Départ du navigateur : code d'autorisation + PKCE S256 + nonce, comme le fait le client souverain-compte. */
function depart(): { adresse: string; verifieur: string; etat: string } {
  const verifieur = b64u(randomBytes(32));
  const etat = b64u(randomBytes(32));
  const q = new URLSearchParams({
    client_id: CLIENT,
    response_type: 'code',
    redirect_uri: RETOUR,
    scope: 'openid',
    state: etat,
    nonce: b64u(randomBytes(32)),
    code_challenge: b64u(createHash('sha256').update(verifieur).digest()),
    code_challenge_method: 'S256',
  });
  return { adresse: `${KC}/realms/${REALM}/protocol/openid-connect/auth?${q.toString()}`, verifieur, etat };
}

/** Échange le code au point de jeton avec le vérificateur PKCE : renvoie le sujet du jeton d'identité. */
async function echanger(code: string, verifieur: string): Promise<string> {
  const rep = await fetch(`${KC}/realms/${REALM}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT,
      code,
      redirect_uri: RETOUR,
      code_verifier: verifieur,
    }),
  });
  const corps = (await rep.json()) as { id_token?: string };
  expect(rep.status, JSON.stringify(corps)).toBe(200);
  const charge = JSON.parse(Buffer.from((corps.id_token ?? '').split('.')[1] ?? '', 'base64url').toString('utf8')) as {
    sub: string;
  };
  return charge.sub;
}

beforeAll(async () => {
  admin = await jetonAdmin();
  await importerRealm();
}, 240_000);
afterAll(async () => {
  await fetch(`${KC}/admin/realms/${REALM}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } }).catch(
    () => undefined,
  );
}, 60_000);

describe('SVC-03, E-32 — second facteur facultatif, obligatoire dès qu’il est configuré (Keycloak réel)', () => {
  it('SVC-03 : un compte SANS second facteur se connecte avec son mot de passe seul (code + PKCE jusqu’au jeton d’identité)', async () => {
    const login = `sans${randomBytes(3).toString('hex')}`;
    const m = mdp();
    await creerCompte(login, m);
    const d = depart();
    const t = await tenterConnexionChezKeycloak(d.adresse, RETOUR, login, m);
    expect(erreurAffichee(t.page), 'aucun retour : message affiché à la place').toBe('');
    expect(t.retour).toBeDefined();
    expect(t.retour?.searchParams.get('state')).toBe(d.etat);
    const code = t.retour?.searchParams.get('code') ?? '';
    expect(code).not.toBe('');
    expect(await echanger(code, d.verifieur)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('SVC-03 : un compte AVEC un code à usage unique (TOTP) ne passe PAS sans ce code : Keycloak demande le facteur et ne rend aucun code d’autorisation', async () => {
    const login = `avec${randomBytes(3).toString('hex')}`;
    const m = mdp();
    await creerCompte(login, m, 'secretessai-20-cars');
    const t = await tenterConnexionChezKeycloak(depart().adresse, RETOUR, login, m);
    expect(t.retour, 'le mot de passe seul ne suffit pas').toBeUndefined();
    expect(t.page).toContain('kc-otp-login-form');
  });

  it('SVC-03 : un compte AVEC TOTP se connecte avec un code valide ; un code faux est refusé', async () => {
    const login = `otp${randomBytes(3).toString('hex')}`;
    const m = mdp();
    const secret = 'secretessai-20-cars';
    await creerCompte(login, m, secret);
    const faux = (): string => (totp(secret) === '000000' ? '111111' : '000000');
    const refus = await tenterConnexionChezKeycloak(depart().adresse, RETOUR, login, m, faux);
    expect(refus.retour, 'un code faux ne passe pas').toBeUndefined();
    const d = depart();
    const ok = await tenterConnexionChezKeycloak(d.adresse, RETOUR, login, m, () => totp(secret));
    expect(erreurAffichee(ok.page)).toBe('');
    const code = ok.retour?.searchParams.get('code') ?? '';
    expect(code).not.toBe('');
    expect(await echanger(code, d.verifieur)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('E-32 : un mauvais mot de passe est refusé, avec ou sans second facteur configuré', async () => {
    const sans = `ms${randomBytes(3).toString('hex')}`;
    const avec = `ma${randomBytes(3).toString('hex')}`;
    await creerCompte(sans, mdp());
    await creerCompte(avec, mdp(), 'secretessai-20-cars');
    for (const l of [sans, avec]) {
      const t = await tenterConnexionChezKeycloak(depart().adresse, RETOUR, l, mdp(), () =>
        totp('secretessai-20-cars'),
      );
      expect(t.retour, l).toBeUndefined();
    }
  });
});
