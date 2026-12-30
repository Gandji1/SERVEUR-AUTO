import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';

/**
 * ADM-05 — sessions du panneau (modèle « BFF ») : le navigateur ne détient jamais de jeton OIDC, seulement un
 * témoin __Host- HttpOnly, Secure, SameSite=Strict. La connexion suit le flux code + PKCE S256 de Keycloak
 * (E-31) ; l'état est lié au navigateur par un témoin temporaire. Seules les empreintes SHA-256 des témoins sont
 * stockées (ADM-12). Une session expire après 15 min d'inactivité et 12 h au plus ; elle se liste et se révoque.
 */
export const INACTIVITE_S = 15 * 60;
export const DUREE_MAX_S = 12 * 3600;
export const DUREE_CONNEXION_S = 300;
export const TEMOIN_SESSION = '__Host-souverain-session';
/**
 * Portail des clients (D32, realm « locataires ») : un témoin DISTINCT de celui du panneau. Les deux hôtes (admin.… et
 * portail.…) ont déjà chacun leur témoin __Host- ; le nom différent garantit en plus qu'un témoin de client n'est jamais lu
 * comme une session de plateforme (et inversement), même si un navigateur ou un mandataire les mélangeait.
 */
export const TEMOIN_LOCATAIRE = '__Host-souverain-portail';
export const TEMOIN_CONNEXION = '__Host-souverain-connexion';
export type RealmSession = 'plateforme' | 'locataires';

const empreinte = (v: string): Buffer => createHash('sha256').update(v, 'utf8').digest();
const aleatoire = (): string => randomBytes(32).toString('base64url');
const FORME = /^[A-Za-z0-9_-]{43}$/;

/** Lecture d'un témoin dans l'en-tête Cookie ; un nom présent deux fois est refusé (injection de témoin). */
export function lireTemoin(entete: string | undefined, nom: string): string | undefined {
  const valeurs = (entete ?? '')
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.startsWith(`${nom}=`))
    .map((p) => p.slice(nom.length + 1));
  return valeurs.length === 1 && FORME.test(valeurs[0] ?? '') ? valeurs[0] : undefined;
}

/** Attributs imposés par ADM-05 ; le témoin de connexion est Lax (il doit revenir de Keycloak), 5 min. */
export const temoinSession = (v: string, realm: RealmSession = 'plateforme'): string =>
  `${realm === 'locataires' ? TEMOIN_LOCATAIRE : TEMOIN_SESSION}=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${String(DUREE_MAX_S)}`;
export const temoinConnexion = (v: string): string =>
  `${TEMOIN_CONNEXION}=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${String(DUREE_CONNEXION_S)}`;
export const effacerTemoin = (nom: string): string => `${nom}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

export interface ConfigConnexion {
  /** Émetteur public du realm plateforme (identique à celui du vérificateur). */
  readonly issuer: string;
  readonly client: string;
  /** Adresse de retour enregistrée chez Keycloak (…/api/v1/connexion/retour). */
  readonly redirection: string;
  /** Origine du panneau : seule admise pour les écritures par témoin (CSRF) et cible après connexion. */
  readonly origine: string;
  /** Point d'échange du code (peut être interne à la grappe) ; par défaut issuer + /protocol/openid-connect/token. */
  readonly jetonUrl?: string;
}

/** Début : état, vérificateur PKCE et témoin temporaire ; renvoie l'adresse d'autorisation de Keycloak. */
export async function debuterConnexion(
  pool: pg.Pool,
  c: ConfigConnexion,
  realm: RealmSession = 'plateforme',
): Promise<{ adresse: string; temoin: string }> {
  const etat = aleatoire();
  const temoin = aleatoire();
  const verificateur = randomBytes(32);
  const v = verificateur.toString('base64url');
  await pool.query('DELETE FROM connexions_en_cours WHERE expire_le < now()');
  await pool.query(
    `INSERT INTO connexions_en_cours (etat_empreinte, temoin_empreinte, verificateur, realm, expire_le)
     VALUES ($1, $2, $3, $5, now() + make_interval(secs => $4))`,
    [empreinte(etat), empreinte(temoin), verificateur, DUREE_CONNEXION_S, realm],
  );
  const q = new URLSearchParams({
    client_id: c.client,
    response_type: 'code',
    scope: 'openid',
    redirect_uri: c.redirection,
    state: etat,
    code_challenge: createHash('sha256').update(v).digest('base64url'),
    code_challenge_method: 'S256',
    // ADM-05 : une session révoquée ou expirée ne se rouvre jamais en silence par la session SSO de Keycloak.
    prompt: 'login',
  });
  return { adresse: `${c.issuer}/protocol/openid-connect/auth?${q.toString()}`, temoin };
}

const refus = (): ErreurMetier => new ErreurMetier('LOGIN_FAILED', 401, 'connexion refusée : recommencez');

/**
 * Retour : l'état est consommé une seule fois, doit être lié au témoin de CE navigateur et non expiré ; le code
 * est échangé avec le vérificateur PKCE. Renvoie le jeton d'accès (à valider par l'appelant, E-31).
 */
export async function consommerRetour(
  pool: pg.Pool,
  c: ConfigConnexion,
  code: string | undefined,
  etat: string | undefined,
  temoin: string | undefined,
  echanger: (url: string, corps: URLSearchParams) => Promise<unknown> = echangerHttp,
): Promise<string> {
  return (await consommerRetourDeRealm(pool, (r) => (r === 'plateforme' ? c : undefined), code, etat, temoin, echanger))
    .jeton;
}

/**
 * Même retour, quand l'adresse de retour est commune à deux realms (panneau et portail des clients) : le realm est celui
 * ENREGISTRÉ au départ de la connexion (lié à l'état, à usage unique), jamais une valeur donnée par le navigateur ; sa
 * configuration est choisie par `choisir` (absente : connexion refusée, état consommé).
 */
export async function consommerRetourDeRealm(
  pool: pg.Pool,
  choisir: (realm: RealmSession) => ConfigConnexion | undefined,
  code: string | undefined,
  etat: string | undefined,
  temoin: string | undefined,
  echanger: (url: string, corps: URLSearchParams) => Promise<unknown> = echangerHttp,
): Promise<{ jeton: string; realm: RealmSession; config: ConfigConnexion }> {
  if (code === undefined || etat === undefined || temoin === undefined) throw refus();
  if (!FORME.test(etat) || !/^[\x21-\x7e]{1,2048}$/.test(code)) throw refus();
  const r = await pool.query<{
    temoin_empreinte: Buffer;
    verificateur: Buffer;
    valide: boolean;
    realm: RealmSession;
  }>(
    'DELETE FROM connexions_en_cours WHERE etat_empreinte = $1 RETURNING temoin_empreinte, verificateur, realm, expire_le > now() AS valide',
    [empreinte(etat)],
  );
  const l = r.rows[0];
  if (!l?.valide || !timingSafeEqual(l.temoin_empreinte, empreinte(temoin))) throw refus();
  const c = choisir(l.realm);
  if (c === undefined) throw refus();
  const reponse = await echanger(
    c.jetonUrl ?? `${c.issuer}/protocol/openid-connect/token`,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: c.redirection,
      client_id: c.client,
      code_verifier: l.verificateur.toString('base64url'),
    }),
  ).catch(() => {
    throw refus();
  });
  const jeton = (reponse as { access_token?: unknown } | null)?.access_token;
  if (typeof jeton !== 'string') throw refus();
  return { jeton, realm: l.realm, config: c };
}

async function echangerHttp(url: string, corps: URLSearchParams): Promise<unknown> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: corps,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`échange du code : ${String(r.status)}`);
  return await r.json();
}

/** Ouvre une session de 12 h au plus pour un compte déjà vérifié ; audit « session.ouverte ». */
export async function ouvrirSession(
  pool: pg.Pool,
  utilisateurId: string,
  sujet: string,
  adresse: string,
  agent: string | undefined,
  maintenant: Date,
  realm: RealmSession = 'plateforme',
): Promise<string> {
  const temoin = aleatoire();
  await transaction(pool, async (c) => {
    const r = await c.query<{ id: string }>(
      `INSERT INTO sessions (temoin_empreinte, utilisateur_id, realm, adresse, agent, expire_max)
       VALUES ($1, $2, $6, $3, $4, now() + make_interval(secs => $5)) RETURNING id`,
      [empreinte(temoin), utilisateurId, adresse, agent?.slice(0, 300) ?? null, DUREE_MAX_S, realm],
    );
    await auditer(c, {
      auteur: `oidc:${sujet}`,
      action: 'session.ouverte',
      ressource: `session/${r.rows[0]?.id ?? ''}`,
      adresse,
    });
    // Activité de départ à l'heure de l'application (même horloge que les contrôles suivants).
    await c.query('UPDATE sessions SET derniere_activite = $2 WHERE id = $1', [r.rows[0]?.id, maintenant]);
  });
  return temoin;
}

/**
 * Session valide : non révoquée, active dans les 15 dernières minutes, moins de 12 h. L'activité est relevée
 * dans la même instruction (aucune fenêtre entre le contrôle et la prolongation).
 */
export async function validerSession(
  pool: pg.Pool,
  temoin: string,
  maintenant: Date,
  realm: RealmSession = 'plateforme',
): Promise<{ session: string; utilisateurId: string; sujet: string }> {
  const e = empreinte(temoin);
  const r = await pool.query<{ id: string; utilisateur_id: string; sujet_oidc: string }>(
    `UPDATE sessions s SET derniere_activite = GREATEST(s.derniere_activite, $2::timestamptz)
       FROM utilisateurs u
      WHERE s.temoin_empreinte = $1 AND s.revoque_le IS NULL AND u.id = s.utilisateur_id
        AND s.realm = $4 AND u.realm = $4
        AND s.derniere_activite > $2::timestamptz - make_interval(secs => $3)
        AND s.expire_max > $2::timestamptz
        AND u.etat = 'ACTIF' AND u.supprime_le IS NULL
      RETURNING s.id, s.utilisateur_id, u.sujet_oidc`,
    [e, maintenant, INACTIVITE_S, realm],
  );
  const l = r.rows[0];
  if (!l) {
    // Expiration définitive : une session refusée une fois ne revit jamais (même si l'horloge recule).
    await pool.query('UPDATE sessions SET revoque_le = now() WHERE temoin_empreinte = $1 AND revoque_le IS NULL', [e]);
    throw new ErreurMetier('SESSION_EXPIRED', 401, 'session expirée ou révoquée : reconnectez-vous');
  }
  return { session: l.id, utilisateurId: l.utilisateur_id, sujet: l.sujet_oidc };
}

/**
 * Contrôle SANS prolonger l'activité (flux temps réel, ADM-10) : un onglet ouvert sur le flux ne garde pas une
 * session vivante au-delà de 15 min d'inactivité de son titulaire.
 */
export async function sessionEncoreValide(pool: pg.Pool, sessionId: string, maintenant: Date): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM sessions s JOIN utilisateurs u ON u.id = s.utilisateur_id
      WHERE s.id = $1 AND s.revoque_le IS NULL AND s.expire_max > $2::timestamptz
        AND s.derniere_activite > $2::timestamptz - make_interval(secs => $3)
        AND u.etat = 'ACTIF' AND u.supprime_le IS NULL`,
    [sessionId, maintenant, INACTIVITE_S],
  );
  return r.rowCount === 1;
}

/** Ferme la session désignée par son témoin (portail des clients : le client n'a pas d'écran des sessions) ; auditée. */
export async function revoquerSessionParTemoin(
  pool: pg.Pool,
  temoin: string,
  realm: RealmSession,
  auteur: string,
  adresse: string,
): Promise<void> {
  await transaction(pool, async (c) => {
    const r = await c.query<{ id: string }>(
      'UPDATE sessions SET revoque_le = now() WHERE temoin_empreinte = $1 AND realm = $2 AND revoque_le IS NULL RETURNING id',
      [empreinte(temoin), realm],
    );
    const id = r.rows[0]?.id;
    if (id !== undefined) await auditer(c, { auteur, action: 'session.revoquee', ressource: `session/${id}`, adresse });
  });
}

export interface SessionPublique {
  readonly id: string;
  readonly creeLe: Date;
  readonly derniereActivite: Date;
  readonly expireMax: Date;
  readonly adresse: string | null;
  readonly agent: string | null;
}

/** Sessions actives du compte (ADM-05 : liste), par ordre d'identifiant, après `apres` (pagination API-03). */
export async function listerSessions(
  pool: pg.Pool,
  utilisateurId: string,
  maintenant: Date,
  apres: string | undefined,
  nombre: number,
): Promise<SessionPublique[]> {
  const r = await pool.query<{
    id: string;
    cree_le: Date;
    derniere_activite: Date;
    expire_max: Date;
    adresse: string | null;
    agent: string | null;
  }>(
    `SELECT id, cree_le, derniere_activite, expire_max, host(adresse) AS adresse, agent FROM sessions
      WHERE utilisateur_id = $1 AND revoque_le IS NULL AND expire_max > $2::timestamptz
        AND derniere_activite > $2::timestamptz - make_interval(secs => $3)
        AND ($4::uuid IS NULL OR id > $4::uuid)
      ORDER BY id LIMIT $5`,
    [utilisateurId, maintenant, INACTIVITE_S, apres ?? null, nombre],
  );
  return r.rows.map((l) => ({
    id: l.id,
    creeLe: l.cree_le,
    derniereActivite: l.derniere_activite,
    expireMax: l.expire_max,
    adresse: l.adresse,
    agent: l.agent,
  }));
}

/** Révocation (ADM-05) d'une session du compte ; définitive ; auditée. Une session d'autrui est introuvable. */
export async function revoquerSession(
  pool: pg.Pool,
  utilisateurId: string,
  sessionId: string,
  auteur: string,
  adresse: string,
): Promise<void> {
  await transaction(pool, async (c) => {
    const r = await c.query(
      'UPDATE sessions SET revoque_le = now() WHERE id = $1 AND utilisateur_id = $2 AND revoque_le IS NULL',
      [sessionId, utilisateurId],
    );
    if (r.rowCount === 0) {
      const existe = await c.query('SELECT 1 FROM sessions WHERE id = $1 AND utilisateur_id = $2', [
        sessionId,
        utilisateurId,
      ]);
      if (existe.rowCount === 0) throw new ErreurMetier('NOT_FOUND', 404, 'session introuvable');
      return;
    }
    await auditer(c, { auteur, action: 'session.revoquee', ressource: `session/${sessionId}`, adresse });
  });
}
