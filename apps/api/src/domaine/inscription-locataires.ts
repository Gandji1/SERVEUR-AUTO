import { randomBytes } from 'node:crypto';
import { type Attribution, type Role } from '@souverainnet/contracts';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction, type Client } from '../donnees/base.js';
import { enregistrerEvenement } from '../donnees/evenements.js';
import { ErreurMetier } from './erreurs.js';
import { porteesDuRole, type Portee, type PrincipalJeton } from './jetons-api.js';
import { creerOrganisation } from './organisations.js';
import type { ServiceReglages } from './reglages-plateforme.js';
import { validerSession } from './sessions.js';

/**
 * D32 (décision de l'utilisateur, à signer) : INSCRIPTION OUVERTE, SANS VALIDATION. Un client qui se connecte pour la première
 * fois par le realm « locataires » obtient, en UNE transaction idempotente : son compte, son organisation (nom proposé,
 * modifiable), son rôle de propriétaire, ses quotas minimaux (réglages `inscription.*`) et l'état ACTIVE. Aucun droit de
 * plateforme n'en découle jamais : l'appartenance créée porte une organisation, jamais `organisation_id NULL`.
 *
 * Garde-fous d'abus (docs/exploitation/portail-clients.md) : nombre d'inscriptions par adresse source et par heure, plafond
 * global par jour (comptés dans le journal d'audit, action `organisation.inscription`), quotas minimaux, suspension en un
 * clic par le super-administrateur (celle d'ADM-08), journal d'audit de chaque création.
 */
export const ACTION_INSCRIPTION = 'organisation.inscription';
/** Portées qu'une session de client ne reçoit jamais : un jeton d'API créé par une session aurait pour parent une session. */
const PORTEES_JETON_SEULEMENT: readonly Portee[] = ['jetons:gerer'];

export type QuotasInscrits = {
  readonly applications: number;
  readonly domaines: number;
  readonly disqueOctets: number;
  readonly deploiementsHeure: number;
};

/** Quotas minimaux d'une organisation inscrite seule : réglages de plateforme à chaud (aucun prix, FIN-01). */
export async function quotasInscrits(reglages: ServiceReglages): Promise<QuotasInscrits> {
  const applications = await reglages.lireEntier('inscription.quota_applications');
  return {
    applications,
    // Un nom de domaine par application : le quota de domaines suit celui des applications.
    domaines: applications,
    disqueOctets: await reglages.lireEntier('inscription.quota_disque_octets'),
    deploiementsHeure: await reglages.lireEntier('inscription.quota_deploiements_heure'),
  };
}

export interface ResultatInscription {
  readonly utilisateurId: string;
  readonly organisationId: string;
  readonly creee: boolean;
  readonly etatOrganisation: string;
}

/**
 * Compte et organisation du client dont l'identité vient d'être vérifiée (sujet Keycloak du realm « locataires »).
 * Idempotent : un client déjà inscrit retrouve SON organisation, rien n'est recréé (le sujet est unique en base). Un compte
 * suspendu n'ouvre rien. Refus d'abus AVANT toute écriture : 429 SIGNUP_RATE_LIMITED (adresse) ou SIGNUP_CAPACITY_REACHED (jour).
 */
export async function inscrireOuRetrouver(
  pool: pg.Pool,
  reglages: ServiceReglages,
  e: { sujet: string; adresse: string; correlation: string },
): Promise<ResultatInscription> {
  const existant = await retrouver(pool, e.sujet);
  if (existant !== undefined) return existant;
  const parAdresse = await reglages.lireEntier('inscription.par_adresse_heure');
  const parJour = await reglages.lireEntier('inscription.global_jour');
  const quotas = await quotasInscrits(reglages);
  return transaction(pool, async (c) => {
    // Une inscription concurrente du même sujet (deux onglets) : la seconde retrouve la première, sans doublon.
    const deja = await retrouver(c, e.sujet);
    if (deja !== undefined) return deja;
    const x = { auteur: `inscription:${e.sujet}`, correlation: e.correlation, adresse: e.adresse };
    const heure = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM journal_audit
        WHERE action = $1 AND adresse = $2::inet AND date > now() - interval '1 hour'`,
      [ACTION_INSCRIPTION, e.adresse],
    );
    if ((heure.rows[0]?.n ?? 0) >= parAdresse)
      throw new ErreurMetier(
        'SIGNUP_RATE_LIMITED',
        429,
        'trop d’inscriptions depuis cette adresse : réessayez plus tard',
      );
    const jour = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM journal_audit WHERE action = $1 AND date > now() - interval '24 hours'`,
      [ACTION_INSCRIPTION],
    );
    if ((jour.rows[0]?.n ?? 0) >= parJour)
      throw new ErreurMetier('SIGNUP_CAPACITY_REACHED', 503, 'les inscriptions du jour sont closes : réessayez demain');
    const identifiant = `client-${randomBytes(6).toString('hex')}`;
    const organisationId = await creerOrganisation(c, x, identifiant, `Mon organisation (${identifiant})`, quotas);
    // Compte du realm « locataires » : jamais un compte de plateforme (la base lie `realm` au sujet).
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
      [e.sujet],
    );
    const utilisateurId = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: utilisateurId,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: e.correlation,
    });
    await c.query("INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')", [
      utilisateurId,
      organisationId,
    ]);
    await auditer(c, {
      auteur: x.auteur,
      action: ACTION_INSCRIPTION,
      ressource: `organisation/${organisationId}`,
      apres: { organisationId, utilisateurId, role: 'proprietaire', quotas },
      adresse: e.adresse,
    });
    return { utilisateurId, organisationId, creee: true, etatOrganisation: 'ACTIVE' };
  });
}

async function retrouver(c: Client | pg.Pool, sujet: string): Promise<ResultatInscription | undefined> {
  const r = await c.query<{
    id: string;
    etat: string;
    organisation_id: string | null;
    organisation_etat: string | null;
  }>(
    `SELECT u.id, u.etat, a.organisation_id, o.etat AS organisation_etat
       FROM utilisateurs u
       LEFT JOIN appartenances a ON a.utilisateur_id = u.id AND a.role = 'proprietaire' AND a.supprime_le IS NULL
       LEFT JOIN organisations o ON o.id = a.organisation_id AND o.supprime_le IS NULL
      WHERE u.sujet_oidc = $1 AND u.realm = 'locataires' AND u.supprime_le IS NULL`,
    [sujet],
  );
  const l = r.rows[0];
  if (l === undefined) return undefined;
  if (l.etat !== 'ACTIF') throw new ErreurMetier('ACCOUNT_SUSPENDED', 403, 'compte suspendu');
  if (l.organisation_id === null || l.organisation_etat === null) return undefined;
  return {
    utilisateurId: l.id,
    organisationId: l.organisation_id,
    creee: false,
    etatOrganisation: l.organisation_etat,
  };
}

/**
 * Principal d'une session de client (témoin `TEMOIN_LOCATAIRE`) : mêmes portées que le jeton d'un propriétaire, bornées par
 * le rôle ACTUEL (ADM-01) et jamais `jetons:gerer`. Organisation suspendue : 403 ORGANIZATION_SUSPENDED, comme pour un jeton
 * (ADM-08 : la suspension coupe l'accès à la requête suivante). Le principal ne porte que SON organisation : l'isolation
 * inter-locataires est celle de tous les contrôleurs (`memeOrganisation`, clauses WHERE sur l'organisation du principal).
 */
export async function principalDeSessionLocataire(
  pool: pg.Pool,
  temoin: string,
  maintenant: Date,
): Promise<PrincipalJeton> {
  const s = await validerSession(pool, temoin, maintenant, 'locataires');
  const r = await pool.query<{ organisation_id: string; organisation_etat: string; roles: Role[] }>(
    `SELECT a.organisation_id, o.etat AS organisation_etat,
            array(SELECT b.role FROM appartenances b WHERE b.utilisateur_id = $1 AND b.organisation_id = a.organisation_id
                   AND b.supprime_le IS NULL) AS roles
       FROM appartenances a JOIN organisations o ON o.id = a.organisation_id AND o.supprime_le IS NULL
      WHERE a.utilisateur_id = $1 AND a.organisation_id IS NOT NULL AND a.supprime_le IS NULL
      ORDER BY a.cree_le LIMIT 1`,
    [s.utilisateurId],
  );
  const l = r.rows[0];
  if (l === undefined) throw new ErreurMetier('ACCOUNT_NOT_PROVISIONED', 403, 'aucune organisation pour ce compte');
  if (l.organisation_etat !== 'ACTIVE') throw new ErreurMetier('ORGANIZATION_SUSPENDED', 403, 'organisation suspendue');
  const attributions: Attribution[] = l.roles.map((role) => ({ role, organisationId: l.organisation_id }));
  const portees = new Set(
    [...porteesDuRole(attributions, l.organisation_id)].filter((p) => !PORTEES_JETON_SEULEMENT.includes(p)),
  );
  if (portees.size === 0) throw new ErreurMetier('SCOPE_INSUFFICIENT', 403, 'aucun droit pour ce compte');
  return {
    genre: 'jeton',
    id: s.session,
    organisationId: l.organisation_id,
    utilisateurId: s.utilisateurId,
    portees,
  };
}
