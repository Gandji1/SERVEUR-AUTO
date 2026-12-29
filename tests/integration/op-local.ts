/**
 * T5-02 — fournisseur OpenID Connect de TEST, écrit ici (Keycloak est injoignable : quay.io bloqué). Il applique les
 * règles que Keycloak applique au realm `visiteurs` (clients publics, PKCE S256 exigé, adresse de retour exacte, code à
 * usage unique) et signe de vrais jetons (ES256). Il peut aussi émettre des jetons FORGÉS pour éprouver le client.
 * Il ne prouve rien sur Keycloak : il éprouve le CLIENT (apps/api/src/domaine/oidc-visiteurs.ts) et les clients générés.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
export const cle = (): { privateKey: KeyObject; publicKey: KeyObject } =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' });

export function signer(k: KeyObject, charge: Record<string, unknown>, entete: Record<string, unknown> = {}): string {
  const t = `${enc({ alg: 'ES256', kid: 'op1', typ: 'JWT', ...entete })}.${enc(charge)}`;
  return `${t}.${createSign('SHA256').update(t).sign({ key: k, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

export interface ClientOp {
  readonly redirectUris: readonly string[];
}
interface Code {
  client: string;
  challenge: string;
  nonce: string;
  redirect: string;
  sujet: string;
  utilise: boolean;
}

export class FournisseurLocal {
  readonly paire = cle();
  readonly clients = new Map<string, ClientOp>();
  readonly codes = new Map<string, Code>();
  /** Appels reçus par le point d'échange (corps décodés) : prouve ce que le client envoie, et si rien n'est envoyé. */
  readonly echanges: URLSearchParams[] = [];
  /** Modifie la réponse de l'échange (jeton forgé, type de jeton, etc.). */
  forger: ((r: Record<string, unknown>, c: Code) => Record<string, unknown>) | undefined;
  private serveur!: Server;
  issuer = '';
  jetonUrl = '';
  clesUrl = '';

  async demarrer(realm = 'visiteurs'): Promise<void> {
    this.serveur = createServer((req, rep) => {
      const corps: Buffer[] = [];
      req.on('data', (d: Buffer) => corps.push(d));
      req.on('end', () => {
        const url = req.url ?? '';
        if (url === '/certs') {
          rep.setHeader('content-type', 'application/json');
          rep.end(
            JSON.stringify({ keys: [{ ...this.paire.publicKey.export({ format: 'jwk' }), kid: 'op1', use: 'sig' }] }),
          );
          return;
        }
        if (url === '/token' && req.method === 'POST') {
          const p = new URLSearchParams(Buffer.concat(corps).toString('utf8'));
          this.echanges.push(p);
          const r = this.echange(p);
          rep.statusCode = 'erreur' in r ? 400 : 200;
          rep.setHeader('content-type', 'application/json');
          rep.end(JSON.stringify(r));
          return;
        }
        rep.statusCode = 404;
        rep.end();
      });
    });
    await new Promise<void>((ok) => this.serveur.listen(0, '127.0.0.1', ok));
    const port = (this.serveur.address() as AddressInfo).port;
    this.issuer = `https://id.essai/realms/${realm}`;
    this.jetonUrl = `http://127.0.0.1:${String(port)}/token`;
    this.clesUrl = `http://127.0.0.1:${String(port)}/certs`;
  }

  async arreter(): Promise<void> {
    await new Promise<void>((ok) =>
      this.serveur.close(() => {
        ok();
      }),
    );
  }

  /**
   * Point d'autorisation (appelé par le « navigateur » du test avec l'adresse de la redirection). Comme Keycloak :
   * client connu, adresse de retour EXACTE, PKCE S256 exigé. Renvoie les paramètres du retour, ou l'erreur affichée
   * au visiteur (sans jamais rediriger vers une adresse non enregistrée).
   */
  autoriser(adresse: string, sujet: string): { retour: URLSearchParams } | { refus: string } {
    const q = new URL(adresse).searchParams;
    const client = this.clients.get(q.get('client_id') ?? '');
    if (client === undefined) return { refus: 'client inconnu' };
    const redirect = q.get('redirect_uri') ?? '';
    if (!client.redirectUris.includes(redirect)) return { refus: 'redirect_uri non enregistrée' };
    if (q.get('response_type') !== 'code') return { refus: 'response_type' };
    if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? ''))
      return { refus: 'PKCE S256 requis' };
    const code = randomBytes(24).toString('base64url');
    this.codes.set(code, {
      client: q.get('client_id') ?? '',
      challenge: q.get('code_challenge') ?? '',
      nonce: q.get('nonce') ?? '',
      redirect,
      sujet,
      utilise: false,
    });
    return { retour: new URLSearchParams({ code, state: q.get('state') ?? '', iss: this.issuer }) };
  }

  charge(c: Code, surcharge: Record<string, unknown> = {}): Record<string, unknown> {
    const maintenant = Math.floor(Date.now() / 1000);
    return {
      iss: this.issuer,
      sub: c.sujet,
      aud: c.client,
      azp: c.client,
      typ: 'ID',
      iat: maintenant,
      exp: maintenant + 240,
      nonce: c.nonce,
      ...surcharge,
    };
  }

  private echange(p: URLSearchParams): Record<string, unknown> {
    const c = this.codes.get(p.get('code') ?? '');
    // Code à usage unique, lié au client, à l'adresse de retour et au vérificateur PKCE (RFC 6749 §4.1.3, RFC 7636).
    if (c === undefined || c.utilise) return { erreur: 'invalid_grant' };
    c.utilise = true;
    if (p.get('client_id') !== c.client || p.get('redirect_uri') !== c.redirect) return { erreur: 'invalid_grant' };
    const v = p.get('code_verifier') ?? '';
    if (createHash('sha256').update(v).digest('base64url') !== c.challenge) return { erreur: 'invalid_grant' };
    const acces = signer(this.paire.privateKey, this.charge(c, { typ: 'Bearer', aud: 'account', scope: 'openid' }));
    const base: Record<string, unknown> = {
      token_type: 'Bearer',
      access_token: acces,
      id_token: signer(this.paire.privateKey, this.charge(c)),
    };
    return this.forger !== undefined ? this.forger(base, c) : base;
  }
}
