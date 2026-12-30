/**
 * Outils des essais du portail des clients : realm « locataires » réel (infra/identite/realms/locataires.json), formulaire
 * d'inscription et de connexion de Keycloak, appels HTTP avec le témoin de session du portail.
 */
import { readFileSync } from 'node:fs';
import type { Serveur } from '../../apps/api/src/http/serveur.js';

export const ORIGINE_PORTAIL = 'https://portail.essai.invalid';

/** Importe le fichier de configuration du dépôt tel quel (seuls le nom du realm, le domaine et le TLS d'essai changent). */
export async function creerRealmLocataires(
  kc: string,
  admin: string,
  realm: string,
  domaine: string,
  retour?: string,
  deconnexion?: string,
): Promise<void> {
  const brut = readFileSync(new URL('../../infra/identite/realms/locataires.json', import.meta.url), 'utf8');
  const r = JSON.parse(brut.replaceAll('${DOMAINE_PLATEFORME}', domaine)) as Record<string, unknown>;
  // L'import par fichier ignore les clés inconnues, pas l'API d'administration : le commentaire du fichier est retiré.
  delete r['_commentaire'];
  r['realm'] = realm;
  r['sslRequired'] = 'none';
  if (retour !== undefined) {
    // Navigateur réel : l'adresse de retour est celle du frontal d'essai (http, port choisi à l'écoute).
    const c = (
      r['clients'] as { clientId: string; redirectUris?: string[]; attributes?: Record<string, string> }[]
    ).find((x) => x.clientId === 'souverain-portail');
    if (c !== undefined) {
      c.redirectUris = [retour];
      c.attributes = { ...c.attributes, 'post.logout.redirect.uris': deconnexion ?? retour };
    }
  }
  const rep = await fetch(`${kc}/admin/realms`, {
    method: 'POST',
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    body: JSON.stringify(r),
  });
  if (!rep.ok) throw new Error(`création du realm : ${String(rep.status)} ${await rep.text()}`);
}

type Pot = Map<string, string>;
const entete = (p: Pot): string => [...p].map(([k, v]) => `${k}=${v}`).join('; ');
async function aller(url: string, p: Pot, init: RequestInit = {}): Promise<Response> {
  const entetes = new Headers(init.headers);
  entetes.set('cookie', entete(p));
  const r = await fetch(url, { ...init, redirect: 'manual', headers: entetes });
  for (const c of r.headers.getSetCookie()) {
    const [kv = ''] = c.split(';');
    const i = kv.indexOf('=');
    if (c.toLowerCase().includes('max-age=0') || kv.slice(i + 1) === '') p.delete(kv.slice(0, i));
    else p.set(kv.slice(0, i), kv.slice(i + 1));
  }
  return r;
}
const decoder = (s: string, base: string): string => new URL(s.replaceAll('&amp;', '&'), base).toString();

/** Suit les redirections de Keycloak jusqu'à l'adresse de retour (code et état) donnée au navigateur. */
async function jusquAuRetour(r: Response, p: Pot, retour: string, url: string): Promise<URL> {
  let courant = r;
  let courantUrl = url;
  for (let i = 0; i < 10; i++) {
    const loc = courant.headers.get('location') ?? '';
    if (loc.startsWith(retour)) return new URL(loc);
    if (loc === '') break;
    courant = await aller(new URL(loc, courantUrl).toString(), p);
    courantUrl = new URL(loc, courantUrl).toString();
  }
  const corps = await courant.text();
  throw new Error(
    `retour inattendu (${String(courant.status)}) : ${corps.slice(corps.indexOf('<body'), corps.indexOf('<body') + 1500).replace(/\s+/g, ' ')}`,
  );
}

export async function inscrireChezKeycloak(
  adresse: string,
  retour: string,
  login: string,
  courriel: string,
  motDePasse: string,
): Promise<URL> {
  const p: Pot = new Map();
  const page = await aller(adresse, p);
  const html = await page.text();
  const lien = /id="kc-registration"[\s\S]*?href="([^"]+)"/.exec(html)?.[1];
  if (lien === undefined)
    throw new Error(`lien d'inscription introuvable (${String(page.status)}) : ${html.slice(0, 500)}`);
  const urlForm = decoder(lien, adresse);
  const form = await aller(urlForm, p);
  const h2 = await form.text();
  const action = /<form[^>]*id="kc-register-form"[^>]*action="([^"]+)"/.exec(h2)?.[1];
  if (action === undefined)
    throw new Error(`formulaire d'inscription introuvable (${String(form.status)}) : ${h2.slice(0, 500)}`);
  const urlAction = decoder(action, urlForm);
  const r = await aller(urlAction, p, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      username: login,
      email: courriel,
      firstName: 'Essai',
      lastName: login,
      password: motDePasse,
      'password-confirm': motDePasse,
    }),
  });
  if (r.status !== 302)
    throw new Error(`inscription refusée (${String(r.status)}) : ${(await r.text()).slice(0, 800)}`);
  return jusquAuRetour(r, p, retour, urlAction);
}

export async function seConnecterChezKeycloak(
  adresse: string,
  retour: string,
  login: string,
  mdp: string,
): Promise<URL> {
  const p: Pot = new Map();
  const page = await aller(adresse, p);
  const html = await page.text();
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html)?.[1];
  if (action === undefined) throw new Error(`formulaire introuvable (${String(page.status)}) : ${html.slice(0, 300)}`);
  const urlAction = decoder(action, adresse);
  const r = await aller(urlAction, p, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: login, password: mdp, credentialId: '' }),
  });
  return jusquAuRetour(r, p, retour, urlAction);
}

/** Résultat d'une tentative de connexion : soit le retour (code et état), soit la page que Keycloak a affichée à la place. */
export interface TentativeConnexion {
  retour?: URL;
  statut: number;
  page: string;
}

/**
 * Connexion par le formulaire de Keycloak avec, si le serveur le demande ET que `codeOtp` est fourni, le second facteur
 * (formulaire `kc-otp-login-form`). Ne lève pas d'erreur sur un refus : la page est renvoyée pour que l'essai la lise.
 */
export async function tenterConnexionChezKeycloak(
  adresse: string,
  retour: string,
  login: string,
  mdp: string,
  codeOtp?: () => string,
): Promise<TentativeConnexion> {
  const p: Pot = new Map();
  const page = await aller(adresse, p);
  const html = await page.text();
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html)?.[1];
  if (action === undefined) throw new Error(`formulaire introuvable (${String(page.status)}) : ${html.slice(0, 300)}`);
  const urlAction = decoder(action, adresse);
  let courant = await aller(urlAction, p, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: login, password: mdp, credentialId: '' }),
  });
  let courantUrl = urlAction;
  let otpEnvoye = false;
  for (let i = 0; i < 12; i++) {
    const loc = courant.headers.get('location');
    if (loc !== null) {
      if (loc.startsWith(retour)) return { retour: new URL(loc), statut: courant.status, page: '' };
      courantUrl = new URL(loc, courantUrl).toString();
      courant = await aller(courantUrl, p);
      continue;
    }
    const corps = await courant.text();
    const formOtp = /<form[^>]*id="kc-otp-login-form"[^>]*action="([^"]+)"/.exec(corps)?.[1];
    if (formOtp !== undefined && codeOtp !== undefined && !otpEnvoye) {
      otpEnvoye = true;
      courantUrl = decoder(formOtp, courantUrl);
      courant = await aller(courantUrl, p, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ otp: codeOtp(), login: 'Sign In' }),
      });
      continue;
    }
    return { statut: courant.status, page: corps };
  }
  throw new Error('trop de redirections');
}

export interface ReponseAppel {
  statut: number;
  corps: Record<string, unknown>;
  entetes: Record<string, string | string[] | number | undefined>;
  temoins: string[];
}

/** Appel HTTP du navigateur du client : témoin de session, origine du portail (CSRF), clé d'idempotence. */
export async function appelerAvecTemoin(
  s: Serveur,
  methode: 'GET' | 'POST',
  url: string,
  o: {
    cookie?: string;
    corps?: unknown;
    origine?: string | null;
    cle?: boolean;
    entetes?: Record<string, string>;
  } = {},
): Promise<ReponseAppel> {
  const e: Record<string, string> = { 'user-agent': 'essai-navigateur/1.0', ...o.entetes };
  if (o.cookie !== undefined) e['cookie'] = o.cookie;
  if (methode === 'POST') {
    if (o.origine !== null) e['origin'] = o.origine ?? ORIGINE_PORTAIL;
    if (o.cle !== false) e['idempotency-key'] = crypto.randomUUID();
  }
  if (o.corps !== undefined) e['content-type'] = 'application/json';
  const r = await s.app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: methode,
      url,
      headers: e,
      ...(o.corps !== undefined ? { payload: JSON.stringify(o.corps) } : {}),
    });
  let corps: Record<string, unknown> = {};
  try {
    corps = r.json<Record<string, unknown>>();
  } catch {
    /* corps vide */
  }
  const sc = r.headers['set-cookie'];
  return {
    statut: r.statusCode,
    corps,
    entetes: r.headers,
    temoins: Array.isArray(sc) ? sc : typeof sc === 'string' ? [sc] : [],
  };
}
