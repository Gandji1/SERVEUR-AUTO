import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { ErreurMetier } from '../domaine/erreurs.js';

/**
 * E-31 §3 et ADM-01 : l'API valide elle-même les jetons d'accès de Keycloak, fournisseur d'identité unique :
 * signature (clés publiques de l'émetteur), émetteur exact, audience, durée de vie ≤ 5 min, horodatages. Aucune
 * décision d'autorisation n'est prise par Keycloak : les rôles viennent de la base et de contracts/droits.yaml.
 *
 * Algorithmes admis : RS256, PS256, ES256 (jamais « none », jamais HMAC : une clé publique ne doit pas servir de
 * secret partagé). Les clés sont mises en cache 5 min ; un identifiant de clé inconnu déclenche au plus un
 * rechargement toutes les 30 s (rotation des clés sans ouvrir une amplification de requêtes).
 */
export interface Emetteur {
  /** Émetteur public exact, ex. https://id.<domaine>/realms/plateforme (E-03 : un seul par realm). */
  readonly issuer: string;
  readonly realm: 'plateforme' | 'locataires';
  /** Adresse des clés (peut être interne à la grappe) ; par défaut issuer + /protocol/openid-connect/certs. */
  readonly jwks?: string;
  readonly audience: string;
}

export interface JetonOidc {
  readonly sujet: string;
  readonly realm: 'plateforme' | 'locataires';
  readonly expireA: number;
}

export const DUREE_MAX_S = 300;
const TOLERANCE_S = 30;
const CACHE_MS = 300_000;
const RECHARGEMENT_MIN_MS = 30_000;

const refus = (motif: string): ErreurMetier =>
  new ErreurMetier('OIDC_TOKEN_INVALID', 401, `jeton d’identité refusé : ${motif}`);

const ALGORITHMES: Readonly<Record<string, { hash: 'sha256'; kty: 'RSA' | 'EC'; pss?: boolean; dsa?: 'ieee-p1363' }>> =
  {
    RS256: { hash: 'sha256', kty: 'RSA' },
    PS256: { hash: 'sha256', kty: 'RSA', pss: true },
    ES256: { hash: 'sha256', kty: 'EC', dsa: 'ieee-p1363' },
  };

const b64 = (s: string): Buffer => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw refus('encodage');
  return Buffer.from(s, 'base64url');
};

function json(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(b64(s).toString('utf8')) as unknown;
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw refus('forme');
    return v as Record<string, unknown>;
  } catch (e) {
    throw e instanceof ErreurMetier ? e : refus('forme');
  }
}

interface Cles {
  readonly cles: Map<string, { cle: KeyObject; kty: string; alg?: string }>;
  readonly lues: number;
}

export type Recuperateur = (url: string) => Promise<unknown>;
const recupererHttp: Recuperateur = async (url) => {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`clés de l'émetteur : ${String(r.status)}`);
  return r.json();
};

export class VerificateurOidc {
  private readonly cache = new Map<string, Cles>();
  private readonly dernierRechargement = new Map<string, number>();

  constructor(
    private readonly emetteurs: readonly Emetteur[],
    private readonly horloge: () => number = Date.now,
    private readonly recuperer: Recuperateur = recupererHttp,
  ) {
    for (const e of emetteurs) {
      if (!/^https?:\/\/[^\s/]+\/realms\/[a-z0-9-]+$/.test(e.issuer))
        throw new Error(`émetteur invalide : ${e.issuer}`);
      if (e.audience === '') throw new Error('audience requise');
    }
  }

  /** Vrai si la chaîne a la forme d'un JWT (trois segments base64url) : le jeton d'API « snk_ » ne l'a jamais. */
  static estJwt(jeton: string): boolean {
    return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jeton);
  }

  private async cles(e: Emetteur, forcer: boolean): Promise<Cles> {
    const maintenant = this.horloge();
    const c = this.cache.get(e.issuer);
    if (c !== undefined && !forcer && maintenant - c.lues < CACHE_MS) return c;
    if (c !== undefined && forcer && maintenant - (this.dernierRechargement.get(e.issuer) ?? 0) < RECHARGEMENT_MIN_MS)
      return c;
    this.dernierRechargement.set(e.issuer, maintenant);
    const brut = (await this.recuperer(e.jwks ?? `${e.issuer}/protocol/openid-connect/certs`)) as { keys?: unknown };
    const cles = new Map<string, { cle: KeyObject; kty: string; alg?: string }>();
    for (const k of Array.isArray(brut.keys)
      ? (brut.keys as ({ kty?: string; kid?: string; use?: string; alg?: string } & Record<string, unknown>)[])
      : []) {
      if (typeof k.kid !== 'string' || (k.use !== undefined && k.use !== 'sig')) continue;
      if (k.kty !== 'RSA' && k.kty !== 'EC') continue;
      try {
        cles.set(k.kid, {
          cle: createPublicKey({ key: k, format: 'jwk' }),
          kty: k.kty,
          ...(k.alg !== undefined ? { alg: k.alg } : {}),
        });
      } catch {
        /* clé illisible : ignorée */
      }
    }
    const n = { cles, lues: maintenant };
    this.cache.set(e.issuer, n);
    return n;
  }

  async verifier(jeton: string): Promise<JetonOidc> {
    const parties = jeton.split('.');
    if (parties.length !== 3 || jeton.length > 8192) throw refus('forme');
    const [t, c, s] = parties as [string, string, string];
    const entete = json(t);
    const charge = json(c);
    const alg = typeof entete['alg'] === 'string' ? entete['alg'] : '';
    const spec = ALGORITHMES[alg];
    if (spec === undefined) throw refus(`algorithme ${alg.slice(0, 10)} interdit`);
    if (entete['crit'] !== undefined) throw refus('extension critique');
    const kid = typeof entete['kid'] === 'string' ? entete['kid'] : '';
    const e = this.emetteurs.find((x) => x.issuer === charge['iss']);
    if (e === undefined) throw refus('émetteur inconnu');
    let cle = (await this.cles(e, false)).cles.get(kid);
    if (cle === undefined) cle = (await this.cles(e, true)).cles.get(kid);
    if (cle === undefined || cle.kty !== spec.kty || (cle.alg !== undefined && cle.alg !== alg))
      throw refus('clé inconnue');
    const ok = verify(
      spec.hash,
      Buffer.from(`${t}.${c}`),
      {
        key: cle.cle,
        ...(spec.pss ? { padding: 6, saltLength: 32 } : {}),
        ...(spec.dsa ? { dsaEncoding: spec.dsa } : {}),
      },
      b64(s),
    );
    if (!ok) throw refus('signature');
    const maintenant = Math.floor(this.horloge() / 1000);
    const nombre = (k: string): number => {
      const v = charge[k];
      if (typeof v !== 'number' || !Number.isInteger(v)) throw refus(`${k} absent`);
      return v;
    };
    const exp = nombre('exp');
    const iat = nombre('iat');
    if (exp <= maintenant - TOLERANCE_S) throw refus('expiré');
    if (iat > maintenant + TOLERANCE_S) throw refus('émis dans le futur');
    if (typeof charge['nbf'] === 'number' && charge['nbf'] > maintenant + TOLERANCE_S) throw refus('pas encore valide');
    if (exp - iat > DUREE_MAX_S) throw refus('durée de vie supérieure à 5 min (E-31)');
    const aud = charge['aud'];
    const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
    if (!audiences.includes(e.audience)) throw refus('audience');
    if (charge['typ'] !== undefined && charge['typ'] !== 'Bearer') throw refus('type de jeton');
    const sujet = charge['sub'];
    if (typeof sujet !== 'string' || !/^[A-Za-z0-9._:@|-]{1,255}$/.test(sujet)) throw refus('sujet');
    return { sujet, realm: e.realm, expireA: exp };
  }
}
