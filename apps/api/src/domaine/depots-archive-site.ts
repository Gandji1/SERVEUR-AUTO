/**
 * APP-03, APP-09, SEC-13, ADR-20 — dépôt de l'archive d'un SITE STATIQUE : le chemin API « déposer → vérifier → publier ».
 *
 *  1. `demanderDepot` : l'organisation annonce l'empreinte SHA-256 et la taille de son archive ; le registre
 *     `depots_archive_site` lie cette empreinte à l'organisation (migration 0081), et l'URL présignée de dépôt vers la
 *     QUARANTAINE est signée à la demande (`urlEnvoiArchive` : type et taille signés, durée plafonnée, jamais conservée) ;
 *  2. le client dépose directement sur le stockage (corps hors API) ;
 *  3. `verifierDepot` : taille, structure (chemins sûrs, liens, bombes, empreinte), types, exécutables et antivirus,
 *     par `controlerArchive` — le même contrôle que la tâche de publication, qui le refait de toute façon ;
 *  4. la PUBLICATION est celle qui existe déjà : `POST /applications` (création) ou l'action `mettre_a_jour` avec
 *     `source.archive` (mise à jour) ; le service lit l'archive en quarantaine, la contrôle de nouveau, l'écrit dans le
 *     compartiment Garage du site et génère la route de passerelle (applications.ts).
 *
 * Un antivirus indisponible ne change AUCUN état (refus reprenable, 503) ; un refus sur le fond est consigné (REFUSE,
 * code) et rejoué à l'identique tant que le client n'a pas redemandé un dépôt. Aucune valeur de ce fichier ne vient d'une
 * source : les bornes ci-dessous sont des décisions du MOA à confirmer (docs/suivi/decisions-moa-a-signer.md).
 */
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { cleArchive, controlerArchive, type PorteStatique } from './applications.js';
import { ErreurMetier } from './erreurs.js';
import type { Contexte } from './organisations.js';
import { urlEnvoiArchive } from './site-statique.js';
import { EXPIRATION_PRESIGNEE_DEFAUT_S, EXPIRATION_PRESIGNEE_MAX_S } from './urls-presignees.js';
import { LIMITES_ARCHIVE_DEFAUT } from './source-deploiement.js';

/** Demandes de dépôt ouvertes (URL encore valable) par organisation. Valeur sans source : décision du MOA. */
export const DEPOTS_OUVERTS_MAX = 20;
/** Conservation d'une demande après son échéance (puis demande et archive de quarantaine sont purgées). Sans source. */
export const RETENTION_DEPOT_MS = 24 * 3_600_000;

export type EtatDepot = 'DEMANDE' | 'VERIFIE' | 'REFUSE';
export type CodeRefusDepot = 'ARCHIVE_INVALID' | 'ARCHIVE_TOO_LARGE' | 'ARCHIVE_INFECTED' | 'SITE_REFUSED';

const CODES_REFUS: ReadonlySet<string> = new Set<CodeRefusDepot>([
  'ARCHIVE_INVALID',
  'ARCHIVE_TOO_LARGE',
  'ARCHIVE_INFECTED',
  'SITE_REFUSED',
]);

interface LigneDepot {
  id: string;
  organisation_id: string;
  sha256: string;
  taille: string;
  etat: EtatDepot;
  refus_code: CodeRefusDepot | null;
  inventaire: { sha256: string; fichiers: number; octets: number } | null;
  demande_le: Date;
  expire_le: Date;
  verifie_le: Date | null;
}
const COLONNES = 'id, organisation_id, sha256, taille, etat, refus_code, inventaire, demande_le, expire_le, verifie_le';

export interface VueDepot {
  readonly id: string;
  readonly sha256: string;
  readonly taille: number;
  /** « EXPIRE » : URL échue sans que le contrôle ait eu lieu (état dérivé, jamais stocké). */
  readonly etat: EtatDepot | 'EXPIRE';
  readonly expireLe: string;
  readonly verifieLe?: string;
  readonly refus?: { readonly code: CodeRefusDepot };
  readonly inventaire?: { readonly sha256: string; readonly fichiers: number; readonly octets: number };
}

export const vueDepot = (l: LigneDepot, maintenant: Date): VueDepot => ({
  id: l.id,
  sha256: l.sha256,
  taille: Number(l.taille),
  etat: l.etat === 'DEMANDE' && l.expire_le.getTime() <= maintenant.getTime() ? 'EXPIRE' : l.etat,
  expireLe: l.expire_le.toISOString(),
  ...(l.verifie_le !== null ? { verifieLe: l.verifie_le.toISOString() } : {}),
  ...(l.refus_code !== null ? { refus: { code: l.refus_code } } : {}),
  ...(l.inventaire !== null ? { inventaire: l.inventaire } : {}),
});

const refusStocke = (code: CodeRefusDepot): ErreurMetier =>
  new ErreurMetier(
    code,
    code === 'ARCHIVE_TOO_LARGE' ? 413 : 422,
    'APP-03, SEC-13 : archive refusée au contrôle ; rien n’est publié (redemander un dépôt pour en envoyer une autre)',
  );

const introuvable = (): ErreurMetier => new ErreurMetier('NOT_FOUND', 404, 'ressource introuvable');

export interface DemandeDepot {
  readonly organisationId: string;
  readonly sha256: string;
  readonly taille: number;
  readonly maintenant: Date;
  readonly expireS: number;
  readonly tailleMax: number;
}

/** Durée de validité de l'URL, bornée par la signature elle-même (urls-presignees.ts) : jamais plus de 15 minutes. */
export const dureeDepotS = (st: PorteStatique): number =>
  Math.min(st.acces?.expireS ?? EXPIRATION_PRESIGNEE_DEFAUT_S, EXPIRATION_PRESIGNEE_MAX_S);

/**
 * Enregistre (ou renouvelle) la demande de dépôt de l'organisation pour cette empreinte. Rejouée pour la même empreinte,
 * elle rend la MÊME ligne (une ligne par organisation et empreinte) remise à « DEMANDE » avec une échéance neuve.
 */
export async function demanderDepot(c: Client, x: Contexte, d: DemandeDepot): Promise<VueDepot> {
  // ADM-08 : un locataire suspendu ne dépose rien.
  const org = await c.query<{ etat: string }>('SELECT etat FROM organisations WHERE id = $1 AND supprime_le IS NULL', [
    d.organisationId,
  ]);
  if (org.rows[0]?.etat !== 'ACTIVE')
    throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'ADM-08 : organisation suspendue ou inconnue');
  if (d.taille > d.tailleMax)
    throw new ErreurMetier('ARCHIVE_TOO_LARGE', 413, 'APP-03 : archive plus grande que la limite admise');
  // Sérialise les demandes d'une même organisation : le plafond de demandes ouvertes ne se contourne pas en parallèle.
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended('depots-archive-site:' || $1::text, 0))", [
    d.organisationId,
  ]);
  const ouvertes = await c.query<{ n: string }>(
    `SELECT count(*) AS n FROM depots_archive_site
      WHERE organisation_id = $1 AND etat = 'DEMANDE' AND expire_le > $2 AND sha256 <> $3`,
    [d.organisationId, d.maintenant, d.sha256],
  );
  if (Number(ouvertes.rows[0]?.n) >= DEPOTS_OUVERTS_MAX)
    throw new ErreurMetier(
      'ARCHIVE_DEPOSITS_LIMIT',
      429,
      'APP-03 : trop de dépôts d’archive ouverts pour cette organisation (attendre leur échéance)',
    );
  const expire = new Date(d.maintenant.getTime() + d.expireS * 1000);
  const r = await c.query<LigneDepot>(
    `INSERT INTO depots_archive_site (organisation_id, sha256, taille, demande_le, expire_le) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (organisation_id, sha256) DO UPDATE SET taille = $3, etat = 'DEMANDE', refus_code = NULL,
       inventaire = NULL, verifie_le = NULL, demande_le = $4, expire_le = $5
     RETURNING ${COLONNES}`,
    [d.organisationId, d.sha256, d.taille, d.maintenant, expire],
  );
  const l = r.rows[0];
  if (l === undefined) throw new Error('demande de dépôt non enregistrée');
  await auditer(c, {
    auteur: x.auteur,
    action: 'site.archive.demander',
    ressource: `depot-archive-site:${l.id}`,
    apres: { sha256: d.sha256, taille: d.taille, expireLe: expire.toISOString() },
    ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
  });
  return vueDepot(l, d.maintenant);
}

export async function lireDepot(
  pool: pg.Pool | Client,
  organisationId: string,
  id: string,
  maintenant: Date,
): Promise<{ ligne: LigneDepot; vue: VueDepot }> {
  const r = await pool.query<LigneDepot>(
    `SELECT ${COLONNES} FROM depots_archive_site WHERE id = $1 AND organisation_id = $2`,
    [id, organisationId],
  );
  const ligne = r.rows[0];
  if (ligne === undefined) throw introuvable();
  return { ligne, vue: vueDepot(ligne, maintenant) };
}

/**
 * URL de dépôt à remettre au client, SIGNÉE ICI (jamais stockée) : seulement tant que la demande est ouverte, et pour le
 * temps qui lui reste (une réponse rejouée ne rallonge pas la fenêtre). Rend `undefined` sinon.
 */
export function urlDepot(st: PorteStatique, l: VueDepot, maintenant: Date): string | undefined {
  if (st.acces === undefined || l.etat !== 'DEMANDE') return undefined;
  const restantS = Math.floor((new Date(l.expireLe).getTime() - maintenant.getTime()) / 1000);
  if (restantS < 1) return undefined;
  return urlEnvoiArchive(
    { ...st.acces, expireS: Math.min(restantS, EXPIRATION_PRESIGNEE_MAX_S) },
    l.sha256,
    l.taille,
    st.limites ?? LIMITES_ARCHIVE_DEFAUT,
    maintenant,
  );
}

async function consigner(
  pool: pg.Pool,
  x: Contexte,
  l: LigneDepot,
  maintenant: Date,
  resultat: { refus: CodeRefusDepot } | { inventaire: NonNullable<LigneDepot['inventaire']> },
): Promise<LigneDepot> {
  return transaction(pool, async (c) => {
    const r =
      'refus' in resultat
        ? await c.query<LigneDepot>(
            `UPDATE depots_archive_site SET etat = 'REFUSE', refus_code = $3, inventaire = NULL, verifie_le = $4
              WHERE id = $1 AND organisation_id = $2 RETURNING ${COLONNES}`,
            [l.id, l.organisation_id, resultat.refus, maintenant],
          )
        : await c.query<LigneDepot>(
            `UPDATE depots_archive_site SET etat = 'VERIFIE', refus_code = NULL, inventaire = $3, verifie_le = $4
              WHERE id = $1 AND organisation_id = $2 RETURNING ${COLONNES}`,
            [l.id, l.organisation_id, JSON.stringify(resultat.inventaire), maintenant],
          );
    const n = r.rows[0];
    if (n === undefined) throw introuvable();
    await auditer(c, {
      auteur: x.auteur,
      action: 'refus' in resultat ? 'site.archive.refuser' : 'site.archive.verifier',
      ressource: `depot-archive-site:${l.id}`,
      apres:
        'refus' in resultat
          ? { sha256: l.sha256, refus: resultat.refus }
          : { sha256: l.sha256, inventaire: resultat.inventaire },
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
    return n;
  });
}

/**
 * Contrôle l'archive déposée en quarantaine. Succès : « VERIFIE » (l'archive y reste, en attente de publication).
 * Refus sur le fond : « REFUSE » consigné, archive retirée de la quarantaine, erreur à code stable rejouée à l'identique.
 * Archive absente : 410 si l'URL est échue (redemander), sinon 422 (pas encore déposée). Antivirus indisponible : 503,
 * aucun état n'est modifié (le contrôle est repris tel quel).
 */
export async function verifierDepot(
  pool: pg.Pool,
  st: PorteStatique,
  x: Contexte,
  organisationId: string,
  id: string,
  maintenant: Date,
): Promise<VueDepot> {
  const { ligne } = await lireDepot(pool, organisationId, id, maintenant);
  if (ligne.refus_code !== null && CODES_REFUS.has(ligne.refus_code)) throw refusStocke(ligne.refus_code);
  const cle = cleArchive(ligne.sha256);
  const taille = await st.quarantaine.taille(cle);
  if (taille === null) {
    if (ligne.expire_le.getTime() <= maintenant.getTime())
      throw new ErreurMetier(
        'ARCHIVE_UPLOAD_EXPIRED',
        410,
        'APP-03 : l’URL de dépôt est échue et aucune archive n’a été déposée ; redemander un dépôt',
      );
    throw new ErreurMetier('ARCHIVE_NOT_UPLOADED', 422, 'APP-03 : archive absente de la quarantaine (à téléverser)');
  }
  // La taille est jugée AVANT toute lecture : une archive géante n'est jamais chargée en mémoire.
  const limites = st.limites ?? LIMITES_ARCHIVE_DEFAUT;
  if (taille > limites.tailleMax) {
    await st.quarantaine.supprimer(cle);
    await consigner(pool, x, ligne, maintenant, { refus: 'ARCHIVE_TOO_LARGE' });
    throw refusStocke('ARCHIVE_TOO_LARGE');
  }
  if (taille !== Number(ligne.taille)) {
    // La signature impose la taille annoncée : un autre octet-compte n'est pas le dépôt de cette demande.
    await consigner(pool, x, ligne, maintenant, { refus: 'ARCHIVE_INVALID' });
    throw refusStocke('ARCHIVE_INVALID');
  }
  try {
    const c = await controlerArchive(st, ligne.sha256);
    const l = await consigner(pool, x, ligne, maintenant, {
      inventaire: { sha256: c.inventaire.sha256, fichiers: c.inventaire.fichiers, octets: c.inventaire.octets },
    });
    return vueDepot(l, maintenant);
  } catch (e) {
    // Antivirus indisponible : refus REPRENABLE, rien n'est consigné (l'archive reste en quarantaine).
    if (e instanceof ErreurMetier && CODES_REFUS.has(e.code)) {
      await consigner(pool, x, ligne, maintenant, { refus: e.code as CodeRefusDepot });
    }
    throw e;
  }
}

/**
 * Purge des demandes de l'organisation échues depuis plus de `RETENTION_DEPOT_MS`, et des archives de quarantaine que
 * plus aucune demande ne réclame. Appelée à chaque nouvelle demande : le registre ne grossit pas sans borne.
 */
export async function purgerDepots(
  pool: pg.Pool,
  st: PorteStatique,
  organisationId: string,
  maintenant: Date,
): Promise<number> {
  const limite = new Date(maintenant.getTime() - RETENTION_DEPOT_MS);
  const r = await pool.query<{ sha256: string }>(
    'DELETE FROM depots_archive_site WHERE organisation_id = $1 AND expire_le < $2 RETURNING sha256',
    [organisationId, limite],
  );
  for (const sha of new Set(r.rows.map((l) => l.sha256))) {
    const restant = await pool.query('SELECT 1 FROM depots_archive_site WHERE sha256 = $1 LIMIT 1', [sha]);
    if (restant.rowCount === 0) await st.quarantaine.supprimer(cleArchive(sha));
  }
  return r.rowCount ?? 0;
}
