import type { Role } from '@souverainnet/contracts';
import type pg from 'pg';

/**
 * Compte de la plateforme actif et ses rôles ACTUELS, relus en base (ADM-01). Une seule requête pour la garde HTTP
 * (à chaque requête) et pour l'exécution des tâches destructives (au moment de jouer la tâche, S4-3) : INV-05.
 */
export async function compteActif(pool: pg.Pool, sujet: string): Promise<{ id: string; roles: Role[] } | undefined> {
  const u = await pool.query<{ id: string; roles: Role[] }>(
    `SELECT u.id, array(SELECT a.role FROM appartenances a WHERE a.utilisateur_id = u.id
                         AND a.organisation_id IS NULL AND a.supprime_le IS NULL) AS roles
       FROM utilisateurs u WHERE u.sujet_oidc = $1 AND u.realm = 'plateforme' AND u.etat = 'ACTIF' AND u.supprime_le IS NULL`,
    [sujet],
  );
  return u.rows[0];
}
