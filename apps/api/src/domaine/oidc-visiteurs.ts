import { createHash, randomBytes, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import { lireJwks, type Recuperateur } from '../http/oidc.js';
import { ErreurMetier } from './erreurs.js';
import { trouverOuCreerCompte, type AdminIdentite } from './identite-visiteurs.js';

/**
 * T5-02, SVC-02 — client OpenID Connect du compte souverain : la console « mon compte souverain » (export,
 * suppression) de l'API est elle-même une application adoptante. Flux code + PKCE S256 contre Keycloak (realm
 * `visiteurs`, E-31) ; chaque défense contre les attaques courantes est un refus testé :
 *
 *  - redirection non validée : l'adresse de retour est celle de la configuration, jamais celle de la requête ;
 *  - CSRF de connexion et fixation : l'état est lié au navigateur par un témoin ; un état d'un autre navigateur est
 *    refusé SANS être consommé (l'attaquant ne peut pas brûler l'état d'un tiers), un état inconnu aussi ;
 *  - rejeu de code : l'état est à usage unique (DELETE … RETURNING) ; un second retour avec le même état est refusé
 *    avant tout échange ;
 *  - PKCE : vérificateur de 256 bits, défi S256 toujours envoyé, vérificateur jamais divulgué hors du corps de l'échange ;
 *  - mélange d'émetteurs (mix-up, RFC 9207) : le paramètre `iss` du retour doit être l'émetteur configuré, et son
 *    absence est refusée ; le point d'échange vient de la configuration, jamais du retour ;
 *  - confusion de jetons : le jeton d'identité doit être signé par les clés de l'émetteur, destiné à CE client
 *    (aud, azp), porter le nonce de CETTE connexion, ne pas être un jeton d'accès (typ), et avoir une durée de vie ≤ 5 min ;
 *    algorithmes admis : RS256, PS256, ES256 (jamais « none », jamais HMAC).
 *
 * Le motif précis d'un refus reste dans `ErreurConnexionVisiteur.motif` (journal) ; le client ne reçoit qu'un message
 * générique (pas d'oracle).
 */
export const TEMOIN_VISITEUR = '__Host-souverain-visiteur';
export const TEMOIN_CONNEXION_VISITEUR = '__Host-souverain-visiteur-connexion';
export const DUREE_CONNEXION_S = 300;
export const DUREE_ID_MAX_S = 300;
export const INACTIVITE_DEFAUT_S = 1800;
export const DUREE_MAX_DEFAUT_S = 12 * 3600;
export const REAUTH_DEFAUT_S = 600;
const TOLERANCE_S = 30;
const CACHE_CLES_MS = 300_000;
const RECHARGEMENT_MIN_MS = 30_000;
const FORME = /^[A-Za-z0-9_-]{43}$/;

export interface ConfigVisiteurs {
  /** Émetteur public du realm visiteurs, https://id.<domaine>/realms/visiteurs. */
  readonly issuer: string;
  /** Client public de la console (déclaré dans infra/identite/realms/visiteurs.json). */
  readonly client: string;
  /** Adresse de retour enregistrée chez Keycloak (…/api/v1/compte-souverain/retour). */
  readonly redirection: string;
  /** Origine web de la console : seule admise pour les écritures par témoin (CSRF) et cible après connexion. */
  readonly origine: string;
  readonly jetonUrl?: string;
  readonly clesUrl?: string;
  readonly admin?: AdminIdentite;
  readonly inactiviteS?: number;
  readonly dureeMaxS?: number;
  /** Ancienneté maximale de l'authentification pour une action sensible (suppression). */
  readonly reauthS?: number;
}

export class ErreurConnexionVisiteur extends ErreurMetier {
  constructor(readonly motif: string) {
    super('LOGIN_FAILED', 401, 'connexion refusée : recommencez');
  }
}
const non = (motif: string): ErreurConnexionVisiteur => new ErreurConnexionVisiteur(motif);

const empreinte = (v: string): Buffer => createHash('sha256').update(v, 'utf8').digest();
const aleatoire = (): string => randomBytes(32).toString('base64url');

export const temoinVisiteur = (v: string, dureeS: number): string =>
  `${TEMOIN_VISITEUR}=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${String(dureeS)}`;
export const temoinConnexionVisiteur = (v: string): string =>
  `${TEMOIN_CONNEXION_VISITEUR}=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${String(DUREE_CONNEXION_S)}`;
export const effacerTemoinVisiteur = (nom: string): string =>
  `${nom}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

/** Début : état, vérificateur PKCE, nonce et témoin temporaire ; renvoie l'adresse d'autorisation de Keycloak. */
export async function debuterConnexionVisiteur(
  pool: pg.Pool,
  c: ConfigVisiteurs,
): Promise<{ adresse: string; temoin: string }> {
  const etat = aleatoire();
  const temoin = aleatoire();
  const nonce = aleatoire();
  const verificateur = randomBytes(32);
  await pool.query('DELETE FROM connexions_visiteurs_en_cours WHERE expire_le < now()');
  await pool.query(
    `INSERT INTO connexions_visiteurs_en_cours (etat_empreinte, temoin_empreinte, verificateur, nonce_empreinte, expire_le)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
    [empreinte(etat), empreinte(temoin), verificateur, empreinte(nonce), DUREE_CONNEXION_S],
  );
  const q = new URLSearchParams({
    client_id: c.client,
    response_type: 'code',
    scope: 'openid',
    redirect_uri: c.redirection,
    state: etat,
    nonce,
    code_challenge: createHash('sha256').update(verificateur.toString('base64url')).digest('base64url'),
    code_challenge_method: 'S256',
  });
  return { adresse: `${c.issuer}/protocol/openid-connect/auth?${q.toString()}`, temoin };
}

export type Echanger = (url: string, corps: URLSearchParams) => Promise<unknown>;

export const echangerHttp: Echanger = async (url, corps) => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: corps,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`échange du code : ${String(r.status)}`);
  const texte = await r.text();
  if (texte.length > 65_536) throw new Error('réponse trop grande');
  return JSON.parse(texte) as unknown;
};

const recupererHttp: Recuperateur = async (url) => {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`clés de l’émetteur : ${String(r.status)}`);
  const texte = await r.text();
  if (texte.length > 65_536) throw new Error('clés de l’émetteur : réponse trop grande');
  return JSON.parse(texte) as unknown;
};

const ALGORITHMES: Readonly<Record<string, { kty: 'RSA' | 'EC'; pss?: boolean }>> = {
  RS256: { kty: 'RSA' },
  PS256: { kty: 'RSA', pss: true },
  ES256: { kty: 'EC' },
};

interface ClePublique {
  readonly cle: KeyObject;
  readonly kty: 'RSA' | 'EC';
  readonly alg?: string;
}

/** Clés de l'émetteur : en cache 5 min, un seul rechargement toutes les 30 s (identifiant de clé inconnu). */
export class ClesEmetteur {
  private cles = new Map<string, ClePublique>();
  private lues = -Infinity;
  private dernierEssai = -Infinity;
  constructor(
    private readonly adresse: string,
    private readonly horloge: () => number = Date.now,
    private readonly recuperer: Recuperateur = recupererHttp,
  ) {}

  async trouver(kid: string): Promise<ClePublique | undefined> {
    const maintenant = this.horloge();
    if (maintenant - this.lues >= CACHE_CLES_MS) await this.recharger(maintenant);
    let k = this.cles.get(kid);
    if (k === undefined && maintenant - this.dernierEssai >= RECHARGEMENT_MIN_MS) {
      await this.recharger(maintenant);
      k = this.cles.get(kid);
    }
    return k;
  }

  private async recharger(maintenant: number): Promise<void> {
    this.dernierEssai = maintenant;
    try {
      this.cles = lireJwks(await this.recuperer(this.adresse));
      this.lues = maintenant;
    } catch {
      /* injoignable : les clés connues restent ; sans clé, le jeton est refusé (échec fermé) */
    }
  }
}

const b64 = (s: string): Buffer => {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw non('encodage');
  return Buffer.from(s, 'base64url');
};
function json(s: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(b64(s).toString('utf8')) as unknown;
  } catch {
    throw non('forme');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw non('forme');
  return v as Record<string, unknown>;
}

export interface JetonIdentite {
  readonly sujet: string;
}

/**
 * Jeton d'identité (OIDC Core §3.1.3.7) : signature, émetteur, destinataire (aud, azp), nonce, horodatages, type.
 * `accesJeton` : si le jeton porte at_hash, il doit correspondre au jeton d'accès reçu avec lui.
 */
export async function verifierJetonIdentite(
  jeton: string,
  c: Pick<ConfigVisiteurs, 'issuer' | 'client'>,
  nonceEmpreinte: Buffer,
  cles: ClesEmetteur,
  maintenantMs: number,
  accesJeton?: string,
): Promise<JetonIdentite> {
  const p = jeton.split('.');
  if (p.length !== 3 || jeton.length > 8192) throw non('forme');
  const [t, ch, s] = p as [string, string, string];
  const entete = json(t);
  const charge = json(ch);
  const alg = typeof entete['alg'] === 'string' ? entete['alg'] : '';
  const spec = ALGORITHMES[alg];
  if (spec === undefined) throw non('algorithme interdit');
  if (entete['crit'] !== undefined) throw non('extension critique');
  if (entete['typ'] !== undefined && entete['typ'] !== 'JWT') throw non('type d’en-tête');
  const cle = await cles.trouver(typeof entete['kid'] === 'string' ? entete['kid'] : '');
  if (cle === undefined || cle.kty !== spec.kty || (cle.alg !== undefined && cle.alg !== alg))
    throw non('clé inconnue');
  const ok = verify(
    'sha256',
    Buffer.from(`${t}.${ch}`),
    {
      key: cle.cle,
      ...(spec.pss === true ? { padding: 6, saltLength: 32 } : {}),
      ...(spec.kty === 'EC' ? { dsaEncoding: 'ieee-p1363' as const } : {}),
    },
    b64(s),
  );
  if (!ok) throw non('signature');
  if (charge['iss'] !== c.issuer) throw non('émetteur du jeton');
  const aud = charge['aud'];
  const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
  if (!audiences.includes(c.client)) throw non('destinataire');
  if (audiences.length > 1 && charge['azp'] !== c.client) throw non('client autorisé');
  if (charge['azp'] !== undefined && charge['azp'] !== c.client) throw non('client autorisé');
  // Un jeton d'accès ou de rafraîchissement n'est jamais pris pour un jeton d'identité.
  if (charge['typ'] !== undefined && charge['typ'] !== 'ID') throw non('type de jeton');
  const maintenant = Math.floor(maintenantMs / 1000);
  const entier = (k: string): number => {
    const v = charge[k];
    if (typeof v !== 'number' || !Number.isInteger(v)) throw non(`${k} absent ou invalide`);
    return v;
  };
  const exp = entier('exp');
  const iat = entier('iat');
  if (exp <= maintenant - TOLERANCE_S) throw non('expiré');
  if (iat > maintenant + TOLERANCE_S) throw non('émis dans le futur');
  if (exp - iat > DUREE_ID_MAX_S) throw non('durée de vie supérieure à 5 min');
  const nbf = charge['nbf'];
  if (nbf !== undefined && (typeof nbf !== 'number' || nbf > maintenant + TOLERANCE_S)) throw non('pas encore valide');
  const nonce = charge['nonce'];
  if (typeof nonce !== 'string' || !timingSafeEqual(empreinte(nonce), nonceEmpreinte)) throw non('nonce');
  const hash = charge['at_hash'];
  if (hash !== undefined) {
    if (accesJeton === undefined) throw non('at_hash sans jeton d’accès');
    const attendu = createHash('sha256').update(accesJeton).digest().subarray(0, 16).toString('base64url');
    if (hash !== attendu) throw non('at_hash');
  }
  const sujet = charge['sub'];
  if (typeof sujet !== 'string' || !/^[A-Za-z0-9._:@|-]{1,255}$/.test(sujet)) throw non('sujet');
  return { sujet };
}

export interface RetourAutorisation {
  readonly code: string | undefined;
  readonly etat: string | undefined;
  readonly iss: string | undefined;
  readonly erreur: string | undefined;
}

export interface DependancesRetour {
  readonly echanger?: Echanger;
  readonly cles: ClesEmetteur;
  readonly horloge?: () => number;
}

/**
 * Retour de Keycloak. L'état n'est consommé que si le témoin du navigateur correspond (un tiers qui connaît un état ne
 * peut pas le brûler) ; il est à usage unique. Renvoie le sujet vérifié.
 */
export async function terminerConnexionVisiteur(
  pool: pg.Pool,
  c: ConfigVisiteurs,
  r: RetourAutorisation,
  temoin: string | undefined,
  d: DependancesRetour,
): Promise<{ sujet: string }> {
  if (r.etat === undefined || temoin === undefined || !FORME.test(r.etat)) throw non('état ou témoin absent');
  const consomme = await pool.query<{ verificateur: Buffer; nonce_empreinte: Buffer; valide: boolean }>(
    `DELETE FROM connexions_visiteurs_en_cours WHERE etat_empreinte = $1 AND temoin_empreinte = $2
     RETURNING verificateur, nonce_empreinte, expire_le > now() AS valide`,
    [empreinte(r.etat), empreinte(temoin)],
  );
  const l = consomme.rows[0];
  if (l === undefined) throw non('état inconnu, déjà utilisé ou d’un autre navigateur');
  if (!l.valide) throw non('connexion expirée');
  if (r.erreur !== undefined) throw non('refus du fournisseur');
  // RFC 9207 : l'émetteur de la réponse doit être l'émetteur attendu ; son absence est refusée.
  if (r.iss !== c.issuer) throw non('émetteur de la réponse');
  if (r.code === undefined || !/^[\x21-\x7e]{1,2048}$/.test(r.code)) throw non('code');
  let rep: unknown;
  try {
    rep = await (d.echanger ?? echangerHttp)(
      c.jetonUrl ?? `${c.issuer}/protocol/openid-connect/token`,
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: r.code,
        redirect_uri: c.redirection,
        client_id: c.client,
        code_verifier: l.verificateur.toString('base64url'),
      }),
    );
  } catch {
    throw non('échange du code refusé');
  }
  const o = (rep ?? {}) as { id_token?: unknown; access_token?: unknown; token_type?: unknown };
  if (typeof o.token_type !== 'string' || o.token_type.toLowerCase() !== 'bearer') throw non('type de jeton reçu');
  if (typeof o.id_token !== 'string') throw non('jeton d’identité absent');
  const acces = typeof o.access_token === 'string' ? o.access_token : undefined;
  if (acces !== undefined && acces === o.id_token) throw non('jeton d’accès présenté comme jeton d’identité');
  const j = await verifierJetonIdentite(o.id_token, c, l.nonce_empreinte, d.cles, (d.horloge ?? Date.now)(), acces);
  return { sujet: j.sujet };
}

export function lireTemoinVisiteur(entete: string | undefined, nom: string): string | undefined {
  const valeurs = (entete ?? '')
    .split(';')
    .map((x) => x.trim())
    .filter((x) => x.startsWith(`${nom}=`))
    .map((x) => x.slice(nom.length + 1));
  return valeurs.length === 1 && FORME.test(valeurs[0] ?? '') ? valeurs[0] : undefined;
}

/** Ouvre la session de la console pour un sujet vérifié (compte créé à la première connexion). */
export async function ouvrirSessionVisiteur(pool: pg.Pool, c: ConfigVisiteurs, sujet: string): Promise<string> {
  const temoin = aleatoire();
  await transaction(pool, async (cl) => {
    const compte = await trouverOuCreerCompte(cl, sujet);
    await cl.query('UPDATE comptes_souverains SET derniere_connexion_le = now() WHERE id = $1', [compte.id]);
    await cl.query(
      `INSERT INTO sessions_visiteurs (temoin_empreinte, compte_id, expire_max)
       VALUES ($1, $2, now() + make_interval(secs => $3))`,
      [empreinte(temoin), compte.id, c.dureeMaxS ?? DUREE_MAX_DEFAUT_S],
    );
    await auditer(cl, {
      auteur: `visiteur:${compte.id}`,
      action: 'compte_souverain.connexion',
      ressource: `compte/${compte.id}`,
    });
  });
  return temoin;
}

export interface SessionVisiteur {
  readonly session: string;
  readonly compteId: string;
  readonly authentifieLe: Date;
}

/** Session valide : non révoquée, active dans la fenêtre d'inactivité, non expirée, compte ACTIF. */
export async function validerSessionVisiteur(
  pool: pg.Pool,
  c: ConfigVisiteurs,
  temoin: string,
  maintenant: Date,
): Promise<SessionVisiteur> {
  const r = await pool.query<{ id: string; compte_id: string; authentifie_le: Date }>(
    `UPDATE sessions_visiteurs s SET derniere_activite = GREATEST(s.derniere_activite, $2::timestamptz)
       FROM comptes_souverains k
      WHERE s.temoin_empreinte = $1 AND s.revoque_le IS NULL AND k.id = s.compte_id AND k.etat = 'ACTIF'
        AND s.derniere_activite > $2::timestamptz - make_interval(secs => $3)
        AND s.expire_max > $2::timestamptz
      RETURNING s.id, s.compte_id, s.authentifie_le`,
    [empreinte(temoin), maintenant, c.inactiviteS ?? INACTIVITE_DEFAUT_S],
  );
  const l = r.rows[0];
  if (l === undefined) {
    await pool.query(
      'UPDATE sessions_visiteurs SET revoque_le = now() WHERE temoin_empreinte = $1 AND revoque_le IS NULL',
      [empreinte(temoin)],
    );
    throw new ErreurMetier('SESSION_EXPIRED', 401, 'session expirée ou révoquée : reconnectez-vous');
  }
  return { session: l.id, compteId: l.compte_id, authentifieLe: l.authentifie_le };
}

export async function revoquerSessionVisiteur(pool: pg.Pool, session: string): Promise<void> {
  await pool.query('UPDATE sessions_visiteurs SET revoque_le = now() WHERE id = $1 AND revoque_le IS NULL', [session]);
}

/** Action sensible : l'authentification doit dater de moins de `reauthS` secondes, sinon se reconnecter. */
export function exigerAuthentificationRecente(s: SessionVisiteur, c: ConfigVisiteurs, maintenant: Date): void {
  if (maintenant.getTime() - s.authentifieLe.getTime() > (c.reauthS ?? REAUTH_DEFAUT_S) * 1000)
    throw new ErreurMetier('REAUTH_REQUIRED', 401, 'action sensible : reconnectez-vous puis recommencez');
}
