import { createHash } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { canonique } from '../donnees/json.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';

/**
 * T5-02, SVC-02, SVC-03, JUR-07 — identité unique des visiteurs (« compte souverain »), E-31 : Keycloak, realm
 * `visiteurs` (ADR-27, ADR-50). Aucune authentification maison : la plateforme tient
 *  1. le registre des applications qui ADOPTENT le compte (jamais par obligation) et la représentation stricte du client
 *     Keycloak qui en découle (redirection exacte sur le domaine de l'application, PKCE S256, pas de flux implicite) ;
 *  2. les comptes (identifiant interne pseudonyme + sujet OIDC), sans courriel, nom, adresse ni agent ;
 *  3. la suppression et l'export de compte (JUR-07) : suppression immédiate côté plateforme, puis côté Keycloak
 *     (reprise tant qu'elle n'a pas abouti) ; export complet et vérifiable (empreinte).
 */

export const PREFIXE_CLIENT = 'visiteur-';
const ETATS_FERMES = ['SUPPRESSION', 'RETENTION', 'SUPPRIMEE'];
const HOTE = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+';
const REDIRECTION = new RegExp(`^https://(?<hote>${HOTE})(?<chemin>/[A-Za-z0-9._~/-]*)?$`);

const refus = (code: string, statut: number, message: string): ErreurMetier => new ErreurMetier(code, statut, message);

/**
 * Redirection non validée = vol de code. Une adresse de retour est admise seulement si, ENSEMBLE : https, sans port,
 * sans identifiants, sans paramètre ni fragment, sans joker, sans point-segment ni encodage, hôte en minuscules,
 * et hôte égal au domaine de l'application ou sous-domaine de celui-ci. Aucune normalisation tolérante : refus.
 */
export function validerRedirection(uri: unknown, domaine: string): string {
  const non = (m: string): ErreurMetier => refus('REDIRECT_URI_REFUSED', 422, `adresse de retour refusée : ${m}`);
  if (typeof uri !== 'string' || uri.length > 512) throw non('forme');
  const m = REDIRECTION.exec(uri);
  if (m === null) throw non('https, hôte en minuscules, aucun port, joker, paramètre, fragment ni identifiant');
  const chemin = m.groups?.['chemin'] ?? '';
  if (/(^|\/)\.\.?(\/|$)|\/\//.test(chemin)) throw non('chemin ambigu');
  const hote = m.groups?.['hote'] ?? '';
  if (!(hote === domaine || hote.endsWith(`.${domaine}`))) throw non('hors du domaine de l’application');
  return uri;
}

export interface Adoption {
  readonly applicationId: string;
  readonly clientId: string;
  readonly redirectUris: readonly string[];
  readonly etat: 'ACTIVE' | 'RETIREE';
  readonly adoptePar: string;
  readonly adopteLe: Date;
  readonly retireLe: Date | null;
}

interface LigneAdoption {
  application_id: string;
  client_id: string;
  redirect_uris: string[];
  etat: 'ACTIVE' | 'RETIREE';
  adopte_par: string;
  adopte_le: Date;
  retire_le: Date | null;
}
const enAdoption = (l: LigneAdoption): Adoption => ({
  applicationId: l.application_id,
  clientId: l.client_id,
  redirectUris: l.redirect_uris,
  etat: l.etat,
  adoptePar: l.adopte_par,
  adopteLe: l.adopte_le,
  retireLe: l.retire_le,
});

async function applicationAdoptante(
  c: Client | pg.Pool,
  applicationId: string,
  organisationId: string,
): Promise<{ domaine: string; technique: string }> {
  const r = await c.query<{ etat: string; organisation_id: string; domaine: string; identifiant_technique: string }>(
    'SELECT etat, organisation_id, domaine, identifiant_technique FROM applications WHERE id = $1',
    [applicationId],
  );
  const a = r.rows[0];
  if (a?.organisation_id !== organisationId || ETATS_FERMES.includes(a.etat))
    throw refus('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  return { domaine: a.domaine, technique: a.identifiant_technique };
}

/** Adoption (ou mise à jour des adresses de retour) : chaque adresse est validée ; le client est propre à l'application. */
export async function adopterIdentite(
  c: Client,
  x: Contexte,
  organisationId: string,
  applicationId: string,
  redirectUris: readonly string[],
): Promise<Adoption> {
  const a = await applicationAdoptante(c, applicationId, organisationId);
  if (redirectUris.length < 1 || redirectUris.length > 5)
    throw refus('VALIDATION_FAILED', 400, 'une à cinq adresses de retour');
  const uris = [...new Set(redirectUris.map((u) => validerRedirection(u, a.domaine)))];
  const r = await c.query<LigneAdoption>(
    `INSERT INTO adoptions_identite_visiteurs (application_id, client_id, redirect_uris, adopte_par)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (application_id) DO UPDATE SET redirect_uris = $3, etat = 'ACTIVE', retire_le = NULL, maj_le = now()
     RETURNING *`,
    [applicationId, `${PREFIXE_CLIENT}${a.technique}`, uris, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'identite_visiteurs.adoption',
    ressource: `application/${applicationId}`,
    apres: { redirectUris: uris },
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  return enAdoption(r.rows[0] as LigneAdoption);
}

/** Retrait à tout moment : le client Keycloak est retiré à la prochaine synchronisation ; les comptes ne changent pas. */
export async function retirerAdoption(
  c: Client,
  x: Contexte,
  organisationId: string,
  applicationId: string,
): Promise<Adoption | null> {
  await applicationAdoptante(c, applicationId, organisationId);
  const r = await c.query<LigneAdoption>(
    `UPDATE adoptions_identite_visiteurs SET etat = 'RETIREE', retire_le = now(), maj_le = now()
      WHERE application_id = $1 AND etat = 'ACTIVE' RETURNING *`,
    [applicationId],
  );
  if (r.rows[0] === undefined) return null;
  await auditer(c, {
    auteur: x.auteur,
    action: 'identite_visiteurs.retrait',
    ressource: `application/${applicationId}`,
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  return enAdoption(r.rows[0]);
}

export async function lireAdoption(
  pool: pg.Pool,
  organisationId: string,
  applicationId: string,
): Promise<Adoption | null> {
  await applicationAdoptante(pool, applicationId, organisationId);
  const r = await pool.query<LigneAdoption>('SELECT * FROM adoptions_identite_visiteurs WHERE application_id = $1', [
    applicationId,
  ]);
  return r.rows[0] === undefined ? null : enAdoption(r.rows[0]);
}

/** Client Keycloak d'une application adoptante : strict par construction (aucune option laissée à l'application). */
export interface ClientKeycloak {
  readonly clientId: string;
  readonly protocol: 'openid-connect';
  readonly enabled: true;
  readonly publicClient: true;
  readonly standardFlowEnabled: true;
  readonly implicitFlowEnabled: false;
  readonly directAccessGrantsEnabled: false;
  readonly serviceAccountsEnabled: false;
  readonly authorizationServicesEnabled: false;
  readonly bearerOnly: false;
  readonly consentRequired: true;
  readonly fullScopeAllowed: false;
  readonly redirectUris: readonly string[];
  readonly webOrigins: readonly string[];
  readonly attributes: Readonly<Record<string, string>>;
  readonly defaultClientScopes: readonly string[];
  readonly optionalClientScopes: readonly string[];
}

export function representationClient(clientId: string, redirectUris: readonly string[]): ClientKeycloak {
  return {
    clientId,
    protocol: 'openid-connect',
    enabled: true,
    // Public + PKCE S256 : aucun secret de client à conserver ni à divulguer (ENG-10).
    publicClient: true,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    authorizationServicesEnabled: false,
    bearerOnly: false,
    // Le visiteur voit et accepte ce que l'application reçoit.
    consentRequired: true,
    fullScopeAllowed: false,
    // Correspondance EXACTE (Keycloak n'admet un joker que s'il est écrit : validerRedirection n'en laisse passer aucun).
    redirectUris: [...redirectUris].sort(),
    webOrigins: [],
    attributes: {
      'pkce.code.challenge.method': 'S256',
      'post.logout.redirect.uris': '',
      'oauth2.device.authorization.grant.enabled': 'false',
      'standard.token.exchange.enabled': 'false',
      'use.refresh.tokens': 'true',
      'client_credentials.use_refresh_token': 'false',
      'access.token.lifespan': '300',
    },
    defaultClientScopes: ['basic'],
    optionalClientScopes: ['profile', 'email'],
  };
}

/** Port d'administration de Keycloak (realm visiteurs). Implémenté par infra/admin-keycloak.ts ; absent : « non vérifié ». */
export interface AdminIdentite {
  listerClients(): Promise<readonly { clientId: string; redirectUris: readonly string[] }[]>;
  enregistrerClient(client: ClientKeycloak): Promise<void>;
  supprimerClient(clientId: string): Promise<void>;
  /** Profil et consentements d'un compte (export JUR-07) ; null si le compte n'existe plus. */
  lireUtilisateur(sujet: string): Promise<{ profil: Record<string, unknown>; consentements: unknown[] } | null>;
  /** Supprime le compte chez Keycloak (sessions et consentements avec lui) ; idempotent (compte absent = succès). */
  supprimerUtilisateur(sujet: string): Promise<void>;
}

export interface BilanSynchronisation {
  readonly crees: string[];
  readonly misAJour: string[];
  readonly retires: string[];
}

/** Aligne les clients Keycloak sur les adoptions : seuls les clients préfixés « visiteur- » sont jamais touchés. */
export async function synchroniserClients(pool: pg.Pool, admin: AdminIdentite): Promise<BilanSynchronisation> {
  const voulus = await pool.query<{ client_id: string; redirect_uris: string[] }>(
    "SELECT client_id, redirect_uris FROM adoptions_identite_visiteurs WHERE etat = 'ACTIVE'",
  );
  const reels = new Map((await admin.listerClients()).map((k) => [k.clientId, k.redirectUris]));
  const bilan: BilanSynchronisation = { crees: [], misAJour: [], retires: [] };
  const attendus = new Set<string>();
  for (const v of voulus.rows) {
    attendus.add(v.client_id);
    const actuel = reels.get(v.client_id);
    if (actuel !== undefined && canonique([...actuel].sort()) === canonique([...v.redirect_uris].sort())) continue;
    await admin.enregistrerClient(representationClient(v.client_id, v.redirect_uris));
    (actuel === undefined ? bilan.crees : bilan.misAJour).push(v.client_id);
  }
  for (const id of reels.keys())
    if (id.startsWith(PREFIXE_CLIENT) && !attendus.has(id)) {
      await admin.supprimerClient(id);
      bilan.retires.push(id);
    }
  return bilan;
}

// ───────────────────────────── comptes, suppression, export ─────────────────────────────

export const empreinteSujet = (sujet: string): string => createHash('sha256').update(sujet, 'utf8').digest('hex');
const SUJET = /^[A-Za-z0-9._:@|-]{1,255}$/;

export interface CompteSouverain {
  readonly id: string;
  readonly etat: 'ACTIF' | 'SUPPRIME';
}

/** Première connexion : le compte est créé. Un compte supprimé n'est jamais rouvert (403), même avec un jeton valide. */
export async function trouverOuCreerCompte(c: Client, sujet: string): Promise<CompteSouverain> {
  if (!SUJET.test(sujet)) throw refus('LOGIN_FAILED', 401, 'connexion refusée : recommencez');
  const e = empreinteSujet(sujet);
  await c.query(
    `INSERT INTO comptes_souverains (sujet_empreinte, sujet_oidc) VALUES ($1, $2) ON CONFLICT (sujet_empreinte) DO NOTHING`,
    [e, sujet],
  );
  const r = await c.query<{ id: string; etat: 'ACTIF' | 'SUPPRIME' }>(
    'SELECT id, etat FROM comptes_souverains WHERE sujet_empreinte = $1 FOR UPDATE',
    [e],
  );
  const l = r.rows[0] as { id: string; etat: 'ACTIF' | 'SUPPRIME' };
  if (l.etat === 'SUPPRIME') throw refus('ACCOUNT_DELETED', 403, 'ce compte souverain a été supprimé');
  return l;
}

const auteurVisiteur = (id: string): string => `visiteur:${id}`;

async function finaliserIdentite(pool: pg.Pool, id: string, admin: AdminIdentite | undefined): Promise<boolean> {
  const r = await pool.query<{ sujet_oidc: string | null }>(
    "SELECT sujet_oidc FROM comptes_souverains WHERE id = $1 AND etat = 'SUPPRIME'",
    [id],
  );
  const sujet = r.rows[0]?.sujet_oidc;
  if (r.rows[0] === undefined) return false;
  if (sujet === null || sujet === undefined) return true;
  if (admin === undefined) return false;
  try {
    await admin.supprimerUtilisateur(sujet);
  } catch {
    return false;
  }
  await transaction(pool, async (c) => {
    const u = await c.query(
      `UPDATE comptes_souverains SET sujet_oidc = NULL, identite_supprimee_le = now()
        WHERE id = $1 AND etat = 'SUPPRIME' AND sujet_oidc IS NOT NULL`,
      [id],
    );
    if ((u.rowCount ?? 0) > 0)
      await auditer(c, {
        auteur: auteurVisiteur(id),
        action: 'compte_souverain.identite_supprimee',
        ressource: `compte/${id}`,
      });
  });
  return true;
}

export interface BilanSuppression {
  /** SUPPRIMEE : plus aucune trace du sujet chez Keycloak ni en clair ici ; EN_ATTENTE : reprise par reprendreSuppressions. */
  readonly identite: 'SUPPRIMEE' | 'EN_ATTENTE';
}

/**
 * JUR-07 : suppression immédiate côté plateforme (plus de session, plus de connexion, jetons refusés), puis chez
 * Keycloak. Idempotente. Le journal d'audit (chaîne scellée, immuable) ne garde que l'identifiant interne pseudonyme.
 */
export async function supprimerCompte(
  pool: pg.Pool,
  compteId: string,
  admin?: AdminIdentite,
): Promise<BilanSuppression> {
  await transaction(pool, async (c) => {
    const r = await c.query<{ etat: string }>('SELECT etat FROM comptes_souverains WHERE id = $1 FOR UPDATE', [
      compteId,
    ]);
    if (r.rows[0] === undefined) throw refus('ACCOUNT_NOT_FOUND', 404, 'compte introuvable');
    if (r.rows[0].etat === 'SUPPRIME') return;
    await c.query("UPDATE comptes_souverains SET etat = 'SUPPRIME', supprime_le = now() WHERE id = $1", [compteId]);
    await c.query('DELETE FROM sessions_visiteurs WHERE compte_id = $1', [compteId]);
    await auditer(c, {
      auteur: auteurVisiteur(compteId),
      action: 'compte_souverain.supprime',
      ressource: `compte/${compteId}`,
    });
  });
  return { identite: (await finaliserIdentite(pool, compteId, admin)) ? 'SUPPRIMEE' : 'EN_ATTENTE' };
}

/** Reprise des suppressions chez Keycloak restées en attente (panne, port absent) ; à lancer périodiquement. */
export async function reprendreSuppressions(pool: pg.Pool, admin: AdminIdentite): Promise<number> {
  const r = await pool.query<{ id: string }>(
    "SELECT id FROM comptes_souverains WHERE etat = 'SUPPRIME' AND sujet_oidc IS NOT NULL ORDER BY supprime_le LIMIT 100",
  );
  let n = 0;
  for (const { id } of r.rows) if (await finaliserIdentite(pool, id, admin)) n++;
  return n;
}

export interface ExportCompte {
  readonly donnees: Record<string, unknown>;
  /** SHA-256 de la forme canonique de `donnees` : le visiteur ou un tiers peut le recalculer. */
  readonly empreinte: string;
}

/** JUR-07 : tout ce que la plateforme et Keycloak détiennent sur CE compte, rien d'un autre. */
export async function exporterCompte(
  pool: pg.Pool,
  compteId: string,
  admin?: AdminIdentite,
  maintenant: Date = new Date(),
): Promise<ExportCompte> {
  const compte = await transaction(pool, async (c) => {
    const r = await c.query<{
      id: string;
      sujet_oidc: string | null;
      cree_le: Date;
      derniere_connexion_le: Date | null;
    }>(
      "SELECT id, sujet_oidc, cree_le, derniere_connexion_le FROM comptes_souverains WHERE id = $1 AND etat = 'ACTIF' FOR UPDATE",
      [compteId],
    );
    if (r.rows[0] === undefined) throw refus('ACCOUNT_NOT_FOUND', 404, 'compte introuvable');
    await auditer(c, {
      auteur: auteurVisiteur(compteId),
      action: 'compte_souverain.export',
      ressource: `compte/${compteId}`,
    });
    return r.rows[0];
  });
  const sessions = await pool.query<{
    id: string;
    cree_le: Date;
    derniere_activite: Date;
    expire_max: Date;
    revoque_le: Date | null;
  }>(
    'SELECT id, cree_le, derniere_activite, expire_max, revoque_le FROM sessions_visiteurs WHERE compte_id = $1 ORDER BY cree_le, id',
    [compteId],
  );
  const journal = await pool.query<{ date: Date; action: string; ressource: string }>(
    'SELECT date, action, ressource FROM journal_audit WHERE auteur = $1 ORDER BY date, id',
    [auteurVisiteur(compteId)],
  );
  let identite: Record<string, unknown> = { fournisseur: 'keycloak', disponible: false };
  if (admin !== undefined && compte.sujet_oidc !== null) {
    try {
      const u = await admin.lireUtilisateur(compte.sujet_oidc);
      if (u !== null)
        identite = { fournisseur: 'keycloak', disponible: true, profil: u.profil, consentements: u.consentements };
    } catch {
      /* fournisseur injoignable : le fichier le dit (disponible: false), il ne prétend rien d'autre */
    }
  }
  const donnees = {
    version: 1,
    produitLe: maintenant.toISOString(),
    compte: {
      id: compte.id,
      creeLe: compte.cree_le.toISOString(),
      derniereConnexionLe: compte.derniere_connexion_le?.toISOString() ?? null,
    },
    sessions: sessions.rows.map((s) => ({
      id: s.id,
      creeLe: s.cree_le.toISOString(),
      derniereActivite: s.derniere_activite.toISOString(),
      expireMax: s.expire_max.toISOString(),
      revoqueLe: s.revoque_le?.toISOString() ?? null,
    })),
    journal: journal.rows.map((j) => ({ date: j.date.toISOString(), action: j.action, ressource: j.ressource })),
    identite,
  };
  return { donnees, empreinte: createHash('sha256').update(canonique(donnees)).digest('hex') };
}
