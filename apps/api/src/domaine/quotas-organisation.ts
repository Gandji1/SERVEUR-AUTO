import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';

/**
 * Quotas PAR ORGANISATION lus dans `organisations.quotas` (contrat : schéma Organisation) : `applications` (nombre de sites
 * et d'applications non soldés) et `deploiementsHeure` (créations et mises à jour d'application sur la dernière heure).
 * Ce sont des plafonds de PROTECTION (anti-abus d'une inscription ouverte, docs/exploitation/portail-clients.md), pas des
 * prix : la facture suit le plan tarifaire en vigueur (FIN-01), jamais ces plafonds. Une organisation sans valeur posée n'est
 * pas plafonnée ici (comportement d'avant). Le super-administrateur les relève par organisation.
 */
export const QUOTA_APPLICATIONS = 'applications';
export const QUOTA_DEPLOIEMENTS_HEURE = 'deploiementsHeure';

/** États d'application qui ne comptent plus dans le quota (même liste que la suppression d'une organisation). */
const ETATS_SOLDES = ['SUPPRIMEE', 'RETENTION', 'ECHEC', 'BROUILLON'] as const;
/** Types de tâche qui comptent comme un déploiement (domaine/applications.ts : TACHE_CREATION, TACHE_MISE_A_JOUR). */
const TACHES_DEPLOIEMENT = ['application.creer', 'application.mettre_a_jour'] as const;

const entier = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;

/**
 * Jugé dans la transaction de la demande (sérialisable) : deux demandes simultanées ne dépassent pas ensemble le plafond.
 * `creation` compte aussi le nombre d'applications ; toute demande compte dans la limite horaire.
 */
export async function exigerQuotasOrganisation(
  c: Client,
  organisationId: string,
  demande: 'creation' | 'deploiement',
): Promise<void> {
  const o = await c.query<{ quotas: Record<string, unknown> | null }>(
    'SELECT quotas FROM organisations WHERE id = $1 AND supprime_le IS NULL',
    [organisationId],
  );
  const q = o.rows[0]?.quotas ?? {};
  const maxApplications = entier(q[QUOTA_APPLICATIONS]);
  if (demande === 'creation' && maxApplications !== undefined) {
    const n = await c.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM applications WHERE organisation_id = $1 AND NOT (etat = ANY($2::text[]))',
      [organisationId, ETATS_SOLDES],
    );
    if ((n.rows[0]?.n ?? 0) >= maxApplications)
      throw new ErreurMetier(
        'QUOTA_EXCEEDED',
        422,
        `quota d'applications atteint (${String(maxApplications)}) : demandez son relèvement à l'exploitation`,
      );
  }
  const maxHeure = entier(q[QUOTA_DEPLOIEMENTS_HEURE]);
  if (maxHeure !== undefined) {
    const n = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM taches
        WHERE organisation_id = $1 AND type = ANY($2::text[]) AND cree_le > now() - interval '1 hour'`,
      [organisationId, TACHES_DEPLOIEMENT],
    );
    if ((n.rows[0]?.n ?? 0) >= maxHeure)
      throw new ErreurMetier(
        'DEPLOYMENT_RATE_LIMITED',
        429,
        `limite de déploiements atteinte (${String(maxHeure)} par heure) : réessayez plus tard`,
      );
  }
}
