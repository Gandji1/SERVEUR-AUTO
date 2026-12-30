import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { ErreurMetier } from '../domaine/erreurs.js';

/**
 * E-31 §3 et ADM-01 : l'API valide elle-même les jetons d'accès de Keycloak, fournisseur d'identité unique :
 * signature (clés publiques de l'émetteur), émetteur exact, audience, client émetteur (azp), niveau
 * d'authentification (acr : second facteur, E-31 §2), durée de vie ≤ 5 min, horodatages. Aucune décision
 * d'autorisation n'est prise par Keycloak : les rôles viennent de la base et de contracts/droits.yaml.
 *
 * Algorithmes admis : RS256, PS256 (clé RSA ≥ 2048 bits), ES256 (courbe P-256). Jamais « none », jamais HMAC.
 * Clés en cache 5 min ; un seul rechargement à la fois ; au plus un rechargement toutes les 30 s, même après
 * un échec ; les clés déjà connues restent utilisables pendant une panne de l'émetteur (au plus 1 h).
 */
export interface Emetteur {
  /** Émetteur public exact, ex. https://id.<domaine>/realms/plateforme (E-03 : un seul par realm). */
  readonly issuer: string;
  readonly realm: 'plateforme' | 'locataires';
  /** Adresse des clés (peut être interne à la grappe) ; par défaut issuer + /protocol/openid-connect/certs. */
  readonly jwks?: string;
  readonly audience: string;
  /** Clients admis (azp) ; absent : tout client du realm portant l'audience (refusé en production). */
  readonly clients?: readonly string[];
  /** Valeurs d'acr admises (authentification à second facteur) ; absent : non contrôlé (refusé en production). */
  readonly acr?: readonly string[];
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
const SECOURS_MS = 3_600_000;
const JWKS_MAX_OCTETS = 65_536;

/** Le client ne reçoit qu'un motif générique ; le motif précis est gardé pour le journal (pas d'oracle). */
export class ErreurOidc extends ErreurMetier {
  constructor(readonly motif: string) {
    super('OIDC_TOKEN_INVALID', 401, 'jeton d’identité refusé');
  }
}
const refus = (motif: string): ErreurOidc => new ErreurOidc(motif);

const ALGORITHMES: Readonly<Record<string, { kty: 'RSA' | 'EC'; pss?: boolean }>> = {
  RS256: { kty: 'RSA' },
  PS256: { kty: 'RSA', pss: true },
  ES256: { kty: 'EC' },
};

const b64 = (s: string): Buffer => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw refus('encodage');
  return Buffer.from(s, 'base64url');
};

function json(s: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(b64(s).toString('utf8')) as unknown;
  } catch {
    throw refus('forme');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw refus('forme');
  return v as Record<string, unknown>;
}

interface Cle {
  readonly cle: KeyObject;
  readonly kty: 'RSA' | 'EC';
  readonly alg?: string;
}
interface Cles {
  readonly cles: Map<string, Cle>;
  readonly lues: number;
}

export type Recuperateur = (url: string) => Promise<unknown>;
const recupererHttp: Recuperateur = async (url) => {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`clés de l'émetteur : ${String(r.status)}`);
  const texte = await r.text();
  if (texte.length > JWKS_MAX_OCTETS) throw new Error('clés de l’émetteur : réponse trop grande');
  return JSON.parse(texte) as unknown;
};

/** Clés lisibles et sûres seulement ; un identifiant de clé présent deux fois est écarté (ambigu). */
export function lireJwks(brut: unknown): Map<string, Cle> {
  const cles = new Map<string, Cle>();
  const vus = new Set<string>();
  const doublons = new Set<string>();
  const liste = (brut as { keys?: unknown } | null)?.keys;
  for (const k of Array.isArray(liste) ? (liste as Record<string, unknown>[]) : []) {
    const kid = k['kid'];
    if (typeof kid !== 'string' || kid === '' || (k['use'] !== undefined && k['use'] !== 'sig')) continue;
    if (vus.has(kid)) doublons.add(kid);
    vus.add(kid);
    const kty = k['kty'];
    if (kty !== 'RSA' && kty !== 'EC') continue;
    if (kty === 'EC' && k['crv'] !== 'P-256') continue;
    try {
      const cle = createPublicKey({ key: k, format: 'jwk' });
      if (kty === 'RSA' && (cle.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) continue;
      cles.set(kid, { cle, kty, ...(typeof k['alg'] === 'string' ? { alg: k['alg'] } : {}) });
    } catch {
      /* clé illisible : ignorée */
    }
  }
  for (const d of doublons) cles.delete(d);
  return cles;
}

export class VerificateurOidc {
  private readonly cache = new Map<string, Cles>();
  private readonly dernierEssai = new Map<string, number>();
  private readonly enVol = new Map<string, Promise<Cles | undefined>>();

  constructor(
    readonly emetteurs: readonly Emetteur[],
    private readonly horloge: () => number = Date.now,
    private readonly recuperer: Recuperateur = recupererHttp,
  ) {
    const vus = new Set<string>();
    for (const e of emetteurs) {
      const m = /^https?:\/\/[^\s/]+\/realms\/([a-z0-9-]+)$/.exec(e.issuer);
      if (!m) throw new Error(`émetteur invalide : ${e.issuer}`);
      if (!(m[1] ?? '').startsWith(e.realm))
        throw new Error(`émetteur ${e.issuer} : le nom du realm doit commencer par « ${e.realm} »`);
      if (vus.has(e.issuer)) throw new Error(`émetteur en double : ${e.issuer}`);
      vus.add(e.issuer);
      if (e.audience === '') throw new Error('audience requise');
      if (e.jwks !== undefined && !/^https?:\/\/\S+$/.test(e.jwks))
        throw new Error(`adresse des clés invalide : ${e.jwks}`);
    }
  }

  /** Vrai si la chaîne a la forme d'un JWT (trois segments base64url) : le jeton d'API « snk_ » ne l'a jamais. */
  static estJwt(jeton: string): boolean {
    return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jeton);
  }

  /** Clés de l'émetteur ; `forcer` demande un rechargement (identifiant de clé inconnu), borné à 1 par 30 s. */
  private async cles(e: Emetteur, forcer: boolean): Promise<Cles | undefined> {
    const maintenant = this.horloge();
    const c = this.cache.get(e.issuer);
    if (c !== undefined && !forcer && maintenant - c.lues < CACHE_MS) return c;
    const secours = c !== undefined && maintenant - c.lues < SECOURS_MS ? c : undefined;
    const enCours = this.enVol.get(e.issuer);
    if (enCours !== undefined) return enCours;
    if (maintenant - (this.dernierEssai.get(e.issuer) ?? -Infinity) < RECHARGEMENT_MIN_MS) return secours;
    this.dernierEssai.set(e.issuer, maintenant);
    const p = (async (): Promise<Cles | undefined> => {
      try {
        const n = {
          cles: lireJwks(await this.recuperer(e.jwks ?? `${e.issuer}/protocol/openid-connect/certs`)),
          lues: this.horloge(),
        };
        this.cache.set(e.issuer, n);
        return n;
      } catch {
        // Panne de l'émetteur : les clés déjà connues restent valables au plus 1 h.
        return secours;
      } finally {
        this.enVol.delete(e.issuer);
      }
    })();
    this.enVol.set(e.issuer, p);
    return p;
  }

  async verifier(jeton: string): Promise<JetonOidc> {
    const parties = jeton.split('.');
    if (parties.length !== 3 || jeton.length > 8192) throw refus('forme');
    const [t, c, s] = parties as [string, string, string];
    const entete = json(t);
    const charge = json(c);
    const alg = typeof entete['alg'] === 'string' ? entete['alg'] : '';
    const spec = ALGORITHMES[alg];
    if (spec === undefined) throw refus('algorithme interdit');
    if (entete['crit'] !== undefined) throw refus('extension critique');
    const kid = typeof entete['kid'] === 'string' ? entete['kid'] : '';
    const e = this.emetteurs.find((x) => x.issuer === charge['iss']);
    if (e === undefined) throw refus('émetteur inconnu');
    let jeu = await this.cles(e, false);
    if (jeu === undefined) throw new ErreurMetier('IDP_UNAVAILABLE', 503, 'fournisseur d’identité injoignable');
    let cle = jeu.cles.get(kid);
    if (cle === undefined) {
      jeu = await this.cles(e, true);
      cle = jeu?.cles.get(kid);
    }
    if (cle === undefined || cle.kty !== spec.kty || (cle.alg !== undefined && cle.alg !== alg))
      throw refus('clé inconnue');
    const ok = verify(
      'sha256',
      Buffer.from(`${t}.${c}`),
      {
        key: cle.cle,
        ...(spec.pss === true ? { padding: 6, saltLength: 32 } : {}),
        ...(spec.kty === 'EC' ? { dsaEncoding: 'ieee-p1363' as const } : {}),
      },
      b64(s),
    );
    if (!ok) throw refus('signature');
    const maintenant = Math.floor(this.horloge() / 1000);
    const entier = (k: string, requis: boolean): number | undefined => {
      const v = charge[k];
      if (v === undefined && !requis) return undefined;
      if (typeof v !== 'number' || !Number.isInteger(v)) throw refus(`${k} absent ou invalide`);
      return v;
    };
    const exp = entier('exp', true) ?? 0;
    const iat = entier('iat', true) ?? 0;
    const nbf = entier('nbf', false);
    if (exp <= maintenant - TOLERANCE_S) throw refus('expiré');
    if (iat > maintenant + TOLERANCE_S) throw refus('émis dans le futur');
    if (nbf !== undefined && nbf > maintenant + TOLERANCE_S) throw refus('pas encore valide');
    if (exp - iat > DUREE_MAX_S) throw refus('durée de vie supérieure à 5 min (E-31)');
    const aud = charge['aud'];
    const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
    if (!audiences.includes(e.audience)) throw refus('audience');
    if (e.clients !== undefined && !e.clients.includes(String(charge['azp']))) throw refus('client émetteur');
    if (e.acr !== undefined && !e.acr.includes(String(charge['acr'])))
      throw refus('niveau d’authentification insuffisant');
    if (charge['typ'] !== undefined && charge['typ'] !== 'Bearer') throw refus('type de jeton');
    const sujet = charge['sub'];
    if (typeof sujet !== 'string' || !/^[A-Za-z0-9._:@|-]{1,255}$/.test(sujet)) throw refus('sujet');
    return { sujet, realm: e.realm, expireA: exp };
  }
}

/** Contrôles du profil prod (E-31) : https, clients et niveau d'authentification déclarés pour chaque émetteur. */
export function refusProdOidc(v: VerificateurOidc): string[] {
  const r: string[] = [];
  for (const e of v.emetteurs) {
    if (!e.issuer.startsWith('https://') || (e.jwks !== undefined && !e.jwks.startsWith('https://')))
      r.push(`émetteur ${e.issuer} : https requis pour l’émetteur et ses clés`);
    if (e.clients === undefined || e.clients.length === 0) r.push(`émetteur ${e.issuer} : clients admis (azp) requis`);
    // D32 : le realm « locataires » (portail des clients) a un second facteur FACULTATIF, donc aucun acr n'y est exigé ;
    // ses sessions ne donnent jamais un droit de plateforme (jetons d'organisation, jamais de route de plateforme).
    if (e.realm === 'locataires') continue;
    if (e.acr === undefined || e.acr.length === 0)
      r.push(`émetteur ${e.issuer} : niveau d’authentification (acr) requis`);
    // ADM-02 : un niveau atteint par le mot de passe seul (0, 1 ou « mot-de-passe ») n'ouvre jamais la plateforme.
    else if (e.acr.some((a) => ['0', '1', 'mot-de-passe'].includes(a)))
      r.push(`émetteur ${e.issuer} : acr sans second facteur refusé (${e.acr.join(', ')})`);
  }
  return r;
}
