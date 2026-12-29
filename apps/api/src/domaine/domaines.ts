import {
  controlerEtiquette,
  controlerEtiquetteTrompeuse,
  normaliserEtiquette,
  origineN0,
} from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';
import { extensionAlignee } from './extensions.js';
import {
  ajouterEnregistrement,
  changerNom,
  listerNotoires,
  reserver,
  type Enregistrement,
  type PlagesEnregistrements,
  type SignalHameconnage,
  type TypeEnregistrement,
} from './noms.js';
import type { Contexte } from './organisations.js';

/**
 * Domaines de l'API (DNS-04, DNS-06, DNS-08, DNS-09 ; erratum E-21) : disponibilité, réservation par organisation,
 * lecture, actions de la machine `contracts/machines/nom.json` et enregistrements. Cette couche COMPOSE le registre
 * existant (noms.ts) : elle ne réécrit ni la machine, ni la réservation atomique, ni les contrôles d'enregistrements
 * (déclencheurs de 0013, 0020, 0021). Les enregistrements alimentent la zone par `lireRegistre` (reconciliation-dns.ts),
 * seule voie : aucune zone n'est écrite ici (une source de vérité, INV-05).
 */

/** Motif normalisé de refus de disponibilité (contrat, `verifierDisponibilite` ; E-21). */
export type MotifIndisponibilite =
  'ATTRIBUE' | 'RESERVE' | 'QUARANTAINE' | 'BLOQUE' | 'RESERVE_PLATEFORME' | 'MARQUE_NOTOIRE' | 'GRAMMAIRE';

export interface Disponibilite {
  readonly disponible: boolean;
  readonly motif?: MotifIndisponibilite;
}

const MOTIF_PAR_ETAT: Readonly<Record<string, MotifIndisponibilite>> = {
  RESERVE: 'RESERVE',
  QUARANTAINE: 'QUARANTAINE',
  BLOQUE: 'BLOQUE',
  REVUE: 'BLOQUE',
};

async function extensionActive(c: Client | pg.Pool, nom: string): Promise<string> {
  const r = await c.query<{ id: string }>("SELECT id FROM extensions WHERE nom = $1 AND etat = 'ACTIVE'", [nom]);
  const id = r.rows[0]?.id;
  if (id === undefined) throw new ErreurMetier('EXTENSION_UNKNOWN', 422, `extension inconnue : ${nom.slice(0, 63)}`);
  return id;
}

/**
 * DNS-04, E-21 : disponibilité indicative (seule la réservation tranche, DNS-06). L'ordre des contrôles est celui de
 * `reserver` (grammaire, réservés de la plateforme, noms notoires), puis l'état du nom : la réponse prédit le refus que
 * la réservation donnerait.
 */
export async function verifierDisponibilite(
  c: Client | pg.Pool,
  brute: string,
  extensionNom: string,
): Promise<Disponibilite> {
  const extensionId = await extensionActive(c, extensionNom);
  const etiquette = normaliserEtiquette(brute) ?? brute;
  const reserves = new Set(
    (
      await c.query<{ etiquette: string }>(
        'SELECT etiquette FROM noms_reserves WHERE extension_id IS NULL OR extension_id = $1',
        [extensionId],
      )
    ).rows.map((l) => l.etiquette),
  );
  const refus = controlerEtiquette(etiquette, reserves);
  if (refus === 'RESERVE') return { disponible: false, motif: 'RESERVE_PLATEFORME' };
  if (refus !== null) return { disponible: false, motif: 'GRAMMAIRE' };
  if (await extensionAlignee(c, extensionId)) {
    if (controlerEtiquetteTrompeuse(etiquette, await listerNotoires(c)) !== null)
      return { disponible: false, motif: 'MARQUE_NOTOIRE' };
  }
  const n = await c.query<{ etat: string }>('SELECT etat FROM noms WHERE etiquette = $1 AND extension_id = $2', [
    etiquette,
    extensionId,
  ]);
  const etat = n.rows[0]?.etat;
  if (etat === undefined || etat === 'DISPONIBLE') return { disponible: true };
  return { disponible: false, motif: MOTIF_PAR_ETAT[etat] ?? 'ATTRIBUE' };
}

/* ------------------------------------------------------------------------------------------------------
 * Lecture
 * ---------------------------------------------------------------------------------------------------- */

export interface LigneDomaine {
  readonly id: string;
  readonly etiquette: string;
  readonly extension: string;
  readonly organisation_id: string;
  readonly etat: string;
  readonly generation: number;
  readonly echeance: Date | null;
  readonly version: string;
}

/**
 * Domaine d'une organisation : le titulaire pour un nom attribué ; l'organisation demandeuse (0078) pour un nom
 * RESERVE tant que la ligne vise CETTE réservation (même échéance). Un nom DISPONIBLE ou en QUARANTAINE n'est à personne
 * (`titulaire_id` y reste posé, il ne sert plus) ; une réservation faite par la création d'une application n'a pas de
 * ligne : elle n'est pas un domaine de l'API tant que l'application ne l'a pas attribuée.
 */
const DOMAINES = `
  FROM noms n
  JOIN extensions x ON x.id = n.extension_id
  LEFT JOIN reservations_domaine r ON r.nom_id = n.id AND n.etat = 'RESERVE' AND r.echeance = n.echeance
  CROSS JOIN LATERAL (SELECT CASE
      WHEN n.etat = 'RESERVE' THEN r.organisation_id
      WHEN n.etat IN ('DISPONIBLE', 'QUARANTAINE') THEN NULL
      ELSE n.titulaire_id END AS id) o`;
const COLONNES = `n.id, n.etiquette, x.nom AS extension, o.id AS organisation_id, n.etat, n.generation, n.echeance,
  n.version::text AS version`;

/** Lecture d'un domaine ; `organisationId` non nul : cloisonnement (le domaine d'une autre organisation est introuvable). */
export async function lireDomaine(
  c: Client | pg.Pool,
  id: string,
  organisationId: string | null,
  verrou = false,
): Promise<LigneDomaine> {
  const r = await c.query<LigneDomaine>(
    `SELECT ${COLONNES} ${DOMAINES}
      WHERE n.id = $1 AND o.id IS NOT NULL AND ($2::uuid IS NULL OR o.id = $2::uuid)
      ${verrou ? 'FOR UPDATE OF n' : ''}`,
    [id, organisationId],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('DOMAIN_NOT_FOUND', 404, 'domaine introuvable');
  return l;
}

export async function listerDomaines(
  c: Client | pg.Pool,
  f: { organisationId: string | null; etat: string | null; apres: string | null; limite: number },
): Promise<LigneDomaine[]> {
  const r = await c.query<LigneDomaine>(
    `SELECT ${COLONNES} ${DOMAINES}
      WHERE o.id IS NOT NULL AND ($1::uuid IS NULL OR o.id = $1::uuid) AND ($2::text IS NULL OR n.etat = $2)
        AND ($3::uuid IS NULL OR n.id > $3::uuid)
      ORDER BY n.id LIMIT $4`,
    [f.organisationId, f.etat, f.apres, f.limite],
  );
  return r.rows;
}

/** E-01 : origine web du relais du nom et de sa génération ; absente tant que le nom n'a pas de génération. */
export function origineDuDomaine(l: Pick<LigneDomaine, 'etiquette' | 'extension' | 'generation'>): string | null {
  return origineN0([l.etiquette], l.extension, l.generation);
}

/* ------------------------------------------------------------------------------------------------------
 * Réservation
 * ---------------------------------------------------------------------------------------------------- */

/** États de nom qui comptent dans le quota de domaines d'une organisation (un nom en rétention ou en quarantaine, non). */
const ETATS_COMPTES = [
  'RESERVE',
  'ACTIF',
  'EXPIRATION_PROCHE',
  'GRACE',
  'SUSPENDU',
  'GRACE_SUSPENDUE',
  'TRANSFERT_EN_ATTENTE',
] as const;

/** L'organisation existe et est ACTIVE ; ses quotas (`quotas.domaines`, contrat) quand ils sont posés. */
async function organisationActive(c: Client, id: string): Promise<{ quota: number | null }> {
  const o = await c.query<{ etat: string; quotas: { domaines?: unknown } }>(
    'SELECT etat, quotas FROM organisations WHERE id = $1 AND supprime_le IS NULL',
    [id],
  );
  const l = o.rows[0];
  if (l === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
  if (l.etat !== 'ACTIVE') throw new ErreurMetier('ORGANIZATION_NOT_ACTIVE', 409, 'organisation non active');
  const q = l.quotas.domaines;
  return { quota: typeof q === 'number' && Number.isInteger(q) && q >= 0 ? q : null };
}

/**
 * DNS-06 : réservation ATOMIQUE par `reserver` (409 NAME_TAKEN pour le perdant, 422 pour la grammaire, un réservé, un nom
 * notoire). Le nom reste RESERVE jusqu'à l'événement `attribuer` ; l'organisation demandeuse est consignée (0078).
 */
export async function reserverDomaine(
  c: Client,
  x: Contexte,
  organisationId: string,
  etiquette: string,
  extensionNom: string,
  options: { readonly alerter?: (signal: SignalHameconnage) => void } = {},
): Promise<LigneDomaine> {
  const { quota } = await organisationActive(c, organisationId);
  const extensionId = await extensionActive(c, extensionNom);
  if (quota !== null) {
    const n = await c.query<{ n: string }>(
      `SELECT count(*)::text AS n ${DOMAINES} WHERE o.id = $1 AND n.etat = ANY($2::text[])`,
      [organisationId, ETATS_COMPTES],
    );
    if (Number(n.rows[0]?.n ?? 0) >= quota)
      throw new ErreurMetier('QUOTA_EXCEEDED', 422, `quota de domaines atteint (${String(quota)})`);
  }
  const nom = await reserver(c, x, etiquette, extensionId, options);
  // L'échéance est copiée par SQL : un Date JavaScript perd les microsecondes, et la ligne ne vaudrait plus.
  await c.query(
    `INSERT INTO reservations_domaine (nom_id, organisation_id, echeance, reserve_par)
       SELECT n.id, $2, n.echeance, $3 FROM noms n WHERE n.id = $1
     ON CONFLICT (nom_id) DO UPDATE SET organisation_id = EXCLUDED.organisation_id, echeance = EXCLUDED.echeance,
       reserve_par = EXCLUDED.reserve_par, reserve_le = now()`,
    [nom.id, organisationId, x.auteur],
  );
  await auditer(c, {
    auteur: x.auteur,
    action: 'domaine.reserver',
    ressource: `nom/${nom.id}`,
    apres: { organisationId },
    ...(x.adresse ? { adresse: x.adresse } : {}),
  });
  return lireDomaine(c, nom.id, null);
}

/* ------------------------------------------------------------------------------------------------------
 * Actions
 * ---------------------------------------------------------------------------------------------------- */

/** Événements que le locataire propriétaire, ou la plateforme, peut demander (droit `domaine.gerer`). */
export const EVENEMENTS_GERER: ReadonlySet<string> = new Set(['attribuer', 'liberer', 'renouveler', 'supprimer']);
/** Événements réservés à la plateforme (droit `domaine.suspendre`), toujours motivés. */
export const EVENEMENTS_SUSPENDRE: ReadonlySet<string> = new Set(['suspendre', 'reactiver', 'supprimer_pour_abus']);
/**
 * Événements du contrat que cette route ne sert pas : la demande de transfert, son acceptation et son refus, et l'acte
 * d'office exigent une partie destinataire ou un transfert désigné, que le corps du contrat (Motif) ne porte pas.
 */
export const EVENEMENTS_NON_LIVRES: ReadonlySet<string> = new Set([
  'demander_transfert',
  'accepter_transfert',
  'refuser_transfert',
  'transferer_d_office',
]);
/** Événements qui exigent un motif écrit (même seuil que l'acte d'office et la clôture de revue de noms.ts). */
const MOTIF_OBLIGATOIRE: ReadonlySet<string> = new Set(['suspendre', 'supprimer_pour_abus']);
export const MOTIF_LONGUEUR_MIN = 10;

/** États d'application qui ne retiennent plus le nom (même liste que la suppression d'organisation). */
const ETATS_APPLICATION_SOLDES = ['SUPPRIMEE', 'RETENTION', 'ECHEC', 'BROUILLON'] as const;

export async function agirSurDomaine(
  c: Client,
  x: Contexte,
  id: string,
  evenement: string,
  o: { readonly organisationId: string | null; readonly motif?: string; readonly version?: string },
): Promise<LigneDomaine> {
  // Verrou de ligne d'abord : la version comparée est celle que l'action transforme.
  const avant = await lireDomaine(c, id, o.organisationId, true);
  if (o.version !== undefined && o.version !== avant.version)
    throw new ErreurMetier('VERSION_MISMATCH', 412, 'le domaine a changé depuis la version lue (If-Match)');
  const motif = o.motif?.trim();
  if (MOTIF_OBLIGATOIRE.has(evenement) && (motif === undefined || motif.length < MOTIF_LONGUEUR_MIN))
    throw new ErreurMetier(
      'REASON_REQUIRED',
      422,
      `${evenement} exige un motif écrit d’au moins ${String(MOTIF_LONGUEUR_MIN)} caractères`,
    );
  if (evenement === 'attribuer' || evenement === 'renouveler') await organisationActive(c, avant.organisation_id);
  if (evenement === 'supprimer') {
    // Un nom porté par une application vivante ne se supprime pas sous elle : l'application se supprime d'abord (APP-02).
    const a = await c.query('SELECT 1 FROM applications a WHERE a.nom_id = $1 AND a.etat <> ALL($2::text[]) LIMIT 1', [
      id,
      ETATS_APPLICATION_SOLDES,
    ]);
    if (a.rowCount !== 0)
      throw new ErreurMetier('DOMAIN_IN_USE', 409, 'une application utilise ce domaine : la supprimer d’abord');
  }
  await changerNom(c, x, id, evenement, {
    ...(evenement === 'attribuer' ? { titulaireId: avant.organisation_id } : {}),
    ...(motif !== undefined && motif !== '' ? { motif } : {}),
  });
  // L'état d'arrivée se lit sur le nom lui-même : un nom libéré (DISPONIBLE) n'est plus le domaine de personne.
  const apres = await c.query<Pick<LigneDomaine, 'etat' | 'generation' | 'echeance' | 'version'>>(
    'SELECT etat, generation, echeance, version::text AS version FROM noms WHERE id = $1',
    [id],
  );
  return { ...avant, ...apres.rows[0] };
}

/* ------------------------------------------------------------------------------------------------------
 * Enregistrements
 * ---------------------------------------------------------------------------------------------------- */

/**
 * États où le titulaire écrit ses enregistrements : le nom est attribué et rend au moins son apex (§9.3). Un nom suspendu,
 * en transfert, en rétention ou bloqué ne se modifie pas.
 */
export const ETATS_ECRITURE_ENREGISTREMENTS: ReadonlySet<string> = new Set(['ACTIF', 'EXPIRATION_PROCHE', 'GRACE']);

export interface LigneEnregistrement {
  readonly id: string;
  readonly sous_domaine: string;
  readonly type: TypeEnregistrement;
  readonly valeur: string;
  readonly priorite: number | null;
  readonly ttl: number;
  readonly desactive_le: Date | null;
}

export async function listerEnregistrements(
  c: Client | pg.Pool,
  nomId: string,
  apres: string | null,
  limite: number,
): Promise<LigneEnregistrement[]> {
  const r = await c.query<LigneEnregistrement>(
    `SELECT id, sous_domaine, type, valeur, priorite, ttl, desactive_le FROM enregistrements_dns
      WHERE nom_id = $1 AND ($2::uuid IS NULL OR id > $2::uuid) ORDER BY id LIMIT $3`,
    [nomId, apres, limite],
  );
  return r.rows;
}

export interface NouvelEnregistrementDomaine {
  readonly nom: string;
  readonly type: TypeEnregistrement;
  readonly valeur: string;
  readonly priorite?: number;
  readonly ttl: number;
}

/**
 * DNS-08, DNS-09, E-14, E-21 : écrit un enregistrement du titulaire. Les contrôles de forme et de plusieurs lignes
 * (exclusivité du CNAME, boucles, quota, MX vers un nom, `_acme-challenge`) sont ceux de la base ; ceux d'adresse (plages
 * publiques du MOA) et de sous-domaine notoire sont ceux de `ajouterEnregistrement`. S'y ajoutent deux refus qui évitent un
 * enregistrement accepté puis écarté en silence de la zone : A/AAAA à l'apex (géré par la plateforme, E-14) et TXT portant
 * un guillemet ou une barre oblique inverse (non représentables par le serveur de noms).
 */
export async function creerEnregistrementDomaine(
  c: Client,
  x: Contexte,
  domaine: LigneDomaine,
  e: NouvelEnregistrementDomaine,
  plages: PlagesEnregistrements,
  options: { readonly alerter?: (signal: SignalHameconnage) => void } = {},
): Promise<Enregistrement> {
  if (!ETATS_ECRITURE_ENREGISTREMENTS.has(domaine.etat))
    throw new ErreurMetier(
      'DOMAIN_STATE_FORBIDS_RECORDS',
      409,
      `les enregistrements ne s’écrivent pas sur un domaine à l’état ${domaine.etat}`,
    );
  const sousDomaine = e.nom === '@' ? '' : e.nom;
  if (sousDomaine === '' && (e.type === 'A' || e.type === 'AAAA'))
    throw new ErreurMetier('RECORD_INVALID', 422, 'A et AAAA à l’apex : adresse gérée par la plateforme (E-14)');
  if (e.type === 'TXT' && /["\\]/.test(e.valeur))
    throw new ErreurMetier('RECORD_INVALID', 422, 'TXT : guillemet et barre oblique inverse non représentables');
  // Les noms et adresses se comparent en minuscules (E-21) ; un TXT garde sa casse.
  const valeur = e.type === 'TXT' ? e.valeur : e.valeur.toLowerCase();
  return ajouterEnregistrement(
    c,
    x,
    domaine.organisation_id,
    {
      nomId: domaine.id,
      sousDomaine,
      type: e.type,
      valeur,
      ...(e.priorite !== undefined ? { priorite: e.priorite } : {}),
      ttl: e.ttl,
    },
    plages,
    options,
  );
}
