/**
 * T4-07 — côté serveur de la navigation hors connexion par site (APP-17, CLI-23, CLI-24, CLI-30 ; E-16, E-23).
 *
 *  - la POLITIQUE d'un site vient de son manifeste déployé (bloc `offline`), jamais d'une valeur codée en dur ;
 *  - le RÉCEPTEUR des écritures différées (SDK de synchronisation) : une action = une clé d'idempotence tirée par le client
 *    avant l'envoi. La clé rejouée rend le même accusé sans second effet, même plus de 24 h après (registre en ajout seul,
 *    migration 0090) ; la même clé avec un autre corps est refusée (422). La SOURCE tranche : une écriture dont `base`
 *    n'est pas la version courante est un conflit rendu au client, qui le garde et le signale (CLI-24, CLI-32).
 *
 * Un accusé « appliquee » n'est rendu qu'APRÈS l'écriture durable du document et de sa ligne de registre, dans la même
 * transaction : le client n'efface une action de sa file qu'à ce moment (E-16 §1).
 */
import { createHash } from 'node:crypto';
import {
  actionValide,
  AGE_MAX_ACTION_JOURS,
  politiqueHorsConnexion,
  TAILLE_CHARGE_MAX,
  type AccuseAction,
  type ActionHorsConnexion,
  type Manifeste,
  type PolitiqueHorsConnexion,
} from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';

export interface SiteHorsConnexion {
  readonly applicationId: string;
  readonly organisationId: string;
  readonly nom: string;
  readonly politique: PolitiqueHorsConnexion;
}

const NOM_SITE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ETATS_SERVIS = ['EN_SERVICE', 'DEGRADEE', 'MISE_A_JOUR'];

/**
 * Site servi sous ce nom, avec sa politique. Introuvable (null) si le nom n'est pas servi, si l'application n'est pas en
 * service ou si son locataire est suspendu (ADM-08) : rien n'est alors proposé en cache.
 */
export async function lireSite(db: pg.Pool | pg.PoolClient, nom: string): Promise<SiteHorsConnexion | null> {
  if (!NOM_SITE.test(nom) || nom.length > 253) return null;
  const r = await db.query<{ id: string; organisation_id: string; manifeste: Manifeste }>(
    `SELECT a.id, a.organisation_id, a.manifeste FROM routes_application r JOIN applications a ON a.id = r.application_id
      WHERE r.nom_complet = $1 AND r.actif AND a.etat = ANY($2)
        AND NOT EXISTS (SELECT 1 FROM suspensions_locataire s WHERE s.organisation_id = a.organisation_id AND s.reactivee_le IS NULL)`,
    [nom, ETATS_SERVIS],
  );
  const l = r.rows[0];
  if (l === undefined) return null;
  const offline = (l.manifeste as { spec?: { offline?: Parameters<typeof politiqueHorsConnexion>[0] } }).spec?.offline;
  return {
    applicationId: l.id,
    organisationId: l.organisation_id,
    nom,
    politique: politiqueHorsConnexion(offline),
  };
}

const empreinteCorps = (a: ActionHorsConnexion): string =>
  createHash('sha256')
    .update(JSON.stringify([a.type, a.cible, a.base, a.charge ?? null, a.creeLe]))
    .digest('hex');

interface LigneRegistre {
  empreinte: string;
  statut: 'appliquee' | 'conflit' | 'refusee';
  version_resultante: number | null;
  detail: string | null;
}

interface Document {
  version: number;
  valeur: unknown;
  supprime: boolean;
}

async function lireDocument(c: Client, applicationId: string, cle: string, verrou: boolean): Promise<Document | null> {
  const r = await c.query<Document>(
    `SELECT version, valeur, supprime FROM documents_hors_connexion WHERE application_id = $1 AND cle = $2${verrou ? ' FOR UPDATE' : ''}`,
    [applicationId, cle],
  );
  return r.rows[0] ?? null;
}

/** Lecture d'un document par son propriétaire (le client y lit la version qu'il rendra comme `base`). */
export async function lireDocumentSite(
  db: pg.Pool,
  applicationId: string,
  cle: string,
): Promise<{ version: number; valeur: unknown } | null> {
  const c = await db.connect();
  try {
    const d = await lireDocument(c, applicationId, cle, false);
    return d === null || d.supprime ? null : { version: d.version, valeur: d.valeur };
  } finally {
    c.release();
  }
}

type Resultat = {
  statut: 'appliquee' | 'conflit' | 'refusee';
  version: number | null;
  detail?: string;
  courant?: unknown;
};

async function appliquer(c: Client, site: SiteHorsConnexion, a: ActionHorsConnexion): Promise<Resultat> {
  const doc = await lireDocument(c, site.applicationId, a.cible, true);
  const present = doc !== null && !doc.supprime;
  if (a.type === 'document.ecrire') {
    const attendu = present ? a.base === doc.version : a.base === null || (doc !== null && a.base === doc.version);
    if (!attendu)
      return {
        statut: 'conflit',
        version: doc?.version ?? null,
        detail: 'la source a une autre version de ce document',
        ...(present ? { courant: doc.valeur } : {}),
      };
    const version = (doc?.version ?? 0) + 1;
    await c.query(
      `INSERT INTO documents_hors_connexion (application_id, cle, version, valeur, supprime) VALUES ($1, $2, $3, $4, false)
         ON CONFLICT (application_id, cle) DO UPDATE SET version = $3, valeur = $4, supprime = false, maj_le = now()`,
      [site.applicationId, a.cible, version, JSON.stringify(a.charge)],
    );
    return { statut: 'appliquee', version };
  }
  // document.supprimer
  if (!present) return { statut: 'refusee', version: doc?.version ?? null, detail: 'cible_absente' };
  if (a.base !== doc.version)
    return {
      statut: 'conflit',
      version: doc.version,
      detail: 'la source a une autre version de ce document',
      courant: doc.valeur,
    };
  const version = doc.version + 1;
  await c.query(
    'UPDATE documents_hors_connexion SET version = $3, valeur = NULL, supprime = true, maj_le = now() WHERE application_id = $1 AND cle = $2',
    [site.applicationId, a.cible, version],
  );
  return { statut: 'appliquee', version };
}

/**
 * Reçoit UNE action différée. `cle` : clé d'idempotence (UUID) choisie par le client ; `principal` : jeton de l'appelant.
 * Erreurs : 400 corps invalide, 422 clé réutilisée avec un autre corps. Un refus métier (écritures non déclarées, action trop
 * ancienne, cible absente) est un accusé « refusee » enregistré, jamais une disparition.
 */
export async function recevoirAction(
  pool: pg.Pool,
  x: { auteur: string; adresse?: string },
  site: SiteHorsConnexion,
  principal: string,
  cle: string,
  brut: unknown,
  maintenant: Date,
): Promise<AccuseAction> {
  if (!actionValide(brut)) throw new ErreurMetier('ACTION_INVALID', 400, 'action hors connexion invalide');
  const a = brut;
  if (a.charge !== undefined && JSON.stringify(a.charge).length > TAILLE_CHARGE_MAX)
    throw new ErreurMetier('ACTION_TOO_LARGE', 400, `charge de plus de ${String(TAILLE_CHARGE_MAX)} octets`);
  const empreinte = empreinteCorps(a);
  return transaction(pool, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `hc:${site.applicationId}:${principal}:${cle}`,
    ]);
    const prec = (
      await c.query<LigneRegistre>(
        `SELECT empreinte, statut, version_resultante, detail FROM actions_hors_connexion
          WHERE application_id = $1 AND principal = $2 AND cle = $3`,
        [site.applicationId, principal, cle],
      )
    ).rows[0];
    if (prec !== undefined) {
      if (prec.empreinte !== empreinte)
        throw new ErreurMetier('IDEMPOTENCY_KEY_REUSED', 422, 'cette clé a déjà servi pour une autre action');
      // Rejeu : même résultat, aucun second effet. Le conflit rejoué rend l'état COURANT de la source.
      const courant = prec.statut === 'conflit' ? await lireDocument(c, site.applicationId, a.cible, false) : null;
      return {
        cle,
        statut: prec.statut === 'appliquee' ? 'deja_appliquee' : prec.statut,
        version: courant?.version ?? prec.version_resultante,
        ...(prec.detail !== null ? { detail: prec.detail } : {}),
        ...(courant !== null && !courant.supprime ? { courant: courant.valeur } : {}),
      };
    }
    let r: Resultat;
    if (!site.politique.ecritures) r = { statut: 'refusee', version: null, detail: 'ecritures_non_declarees' };
    else if (maintenant.getTime() - Date.parse(a.creeLe) > AGE_MAX_ACTION_JOURS * 86_400_000)
      r = { statut: 'refusee', version: null, detail: 'action_trop_ancienne' };
    else r = await appliquer(c, site, a);
    await c.query(
      `INSERT INTO actions_hors_connexion (application_id, organisation_id, principal, cle, type, cible, base_version,
         empreinte, statut, version_resultante, detail, cree_le_client) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        site.applicationId,
        site.organisationId,
        principal,
        cle,
        a.type,
        a.cible,
        a.base,
        empreinte,
        r.statut,
        r.version,
        r.detail ?? null,
        a.creeLe,
      ],
    );
    await auditer(c, {
      auteur: x.auteur,
      action: `hors_connexion.action_${r.statut}`,
      ressource: `site/${site.nom}`,
      apres: { type: a.type, cible: a.cible, version: r.version },
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
    return {
      cle,
      statut: r.statut,
      version: r.version,
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
      ...(r.courant !== undefined ? { courant: r.courant } : {}),
    };
  });
}
