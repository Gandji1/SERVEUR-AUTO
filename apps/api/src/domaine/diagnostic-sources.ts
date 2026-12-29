import type pg from 'pg';
import type { SourceDiagnostic } from './diagnostic.js';
import { lireTableau, type VersionsDeployees } from './maintenance.js';

/**
 * Sources réelles du paquet de diagnostic. LISTE BLANCHE : chaque requête nomme ses colonnes ; aucune colonne de payload
 * libre (`avant`, `apres`, `details`, `parametres`, `manifeste`, `pem`, `message`) n'est lue. Le masquage de
 * diagnostic.ts s'applique ensuite à tout ce qui sort d'ici.
 */
export const JOURNAL_RECENT_MAX = 200;

export function sourcesDiagnostic(
  pool: Pick<pg.Pool, 'query'>,
  versions: VersionsDeployees,
  maintenant: Date,
  journalLocal: () => readonly Record<string, unknown>[] = () => [],
): SourceDiagnostic[] {
  const lignes = async (sql: string, p: unknown[] = []): Promise<Record<string, unknown>[]> =>
    (await pool.query<Record<string, unknown>>(sql, p)).rows;
  return [
    { nom: 'tableau', lire: () => lireTableau(pool, versions, maintenant) },
    {
      nom: 'audit_recent',
      lire: () =>
        lignes(
          `SELECT numero, rang, date, auteur, action, ressource FROM journal_audit
            ORDER BY numero DESC LIMIT $1`,
          [JOURNAL_RECENT_MAX],
        ),
    },
    {
      nom: 'changements',
      lire: () =>
        lignes(
          `SELECT id, titre, cible, etat, risque, urgent, demandeur, cree_le, maj_le FROM changements
            ORDER BY id DESC LIMIT 100`,
        ),
    },
    {
      nom: 'journal_changements_recent',
      lire: () =>
        lignes(
          `SELECT rang, date, ressource, auteur, action, etat_avant, etat_apres FROM journal_changements
            ORDER BY rang DESC LIMIT $1`,
          [JOURNAL_RECENT_MAX],
        ),
    },
    {
      nom: 'taches_recentes',
      lire: () =>
        lignes(
          `SELECT id, type, etat, tentatives, erreur_code, cree_le, maj_le FROM taches
            ORDER BY maj_le DESC, id DESC LIMIT 200`,
        ),
    },
    {
      nom: 'remediation_recente',
      lire: () =>
        lignes(
          `SELECT id, famille, ressource, action, tentative, resultat, acteur, debut FROM remediation_actions
            ORDER BY debut DESC, id DESC LIMIT 100`,
        ),
    },
    {
      nom: 'pont_courriel_recent',
      lire: () =>
        lignes(
          `SELECT instant, direction, decision, motif, nb_destinataires, octets FROM pont_courriel_journal
            ORDER BY id DESC LIMIT 100`,
        ),
    },
    {
      nom: 'sauvegardes_recentes',
      lire: () =>
        lignes(
          `SELECT id, sujet, declencheur, etat, erreur_code, debut, fin FROM sauvegardes
            ORDER BY debut DESC, id DESC LIMIT 100`,
        ),
    },
    { nom: 'journal_local', lire: () => Promise.resolve([...journalLocal()]) },
  ];
}

/** Anneau en mémoire des derniers messages du journal local (alertes et erreurs du processus). Jamais persisté. */
export class JournalRecent {
  private readonly lignes: Record<string, unknown>[] = [];
  constructor(private readonly max = 200) {}
  ajouter(niveau: string, message: string, champs?: Record<string, unknown>, date: Date = new Date()): void {
    this.lignes.push({ date: date.toISOString(), niveau, message, champs: champs ?? {} });
    if (this.lignes.length > this.max) this.lignes.splice(0, this.lignes.length - this.max);
  }
  lire(): readonly Record<string, unknown>[] {
    return [...this.lignes];
  }
}
