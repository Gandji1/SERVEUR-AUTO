import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import { exclusif } from './consommation-fond.js';
import type { EmettreAlerte } from './remediation.js';

/**
 * T3-10 (AUT-08, AUT-09, ENG-07) — suivi périodique des pannes de la remédiation. Aucun exécutant réel n'est livré
 * (kubectl, systemd, certificats : non vérifié) : le suivi N'EXÉCUTE AUCUNE ACTION et ne simule rien. Toute ressource qui reste
 * EN_PANNE sans exécutant est signalée à l'astreinte, UNE fois par panne (la ligne d'audit `remediation.sans_executant`
 * fait foi, donc aussi d'une instance ou d'un redémarrage à l'autre, INV-07). Le réarmement du disjoncteur et des
 * ressources reste manuel : ce suivi n'y touche pas.
 */
export const VERROU_REMEDIATION = 150_905;

export interface BilanSuiviRemediation {
  /** Ressources dont la panne vient d'être signalée à l'astreinte (une seule fois par panne). */
  readonly alertees: readonly string[];
}

export async function tourSuiviRemediation(
  pool: pg.Pool,
  emettre: EmettreAlerte,
): Promise<BilanSuiviRemediation | null> {
  let alertees: string[] = [];
  const pris = await exclusif(pool, VERROU_REMEDIATION, async () => {
    const r = await pool.query<{ ressource: string; region: string; domaine: string }>(
      `SELECT r.ressource, r.region, r.domaine FROM remediation_ressources r
        WHERE r.etat = 'EN_PANNE'
          AND NOT EXISTS (SELECT 1 FROM journal_audit a WHERE a.action = 'remediation.sans_executant'
                           AND a.ressource = r.ressource AND a.date >= r.maj_le)
        ORDER BY r.maj_le, r.ressource`,
    );
    for (const l of r.rows) {
      await transaction(pool, (c) =>
        auditer(c, {
          auteur: 'remediation',
          action: 'remediation.sans_executant',
          ressource: l.ressource,
          apres: { region: l.region, domaine: l.domaine },
        }),
      );
      emettre(
        'alerte',
        `Ressource ${l.ressource} en panne sans exécutant de remédiation : aucune action automatique exécutée, intervention humaine requise (AUT-08, ENG-07)`,
        {
          ressource: l.ressource,
          region: l.region,
          domaine: l.domaine,
        },
      );
      alertees = [...alertees, l.ressource];
    }
  });
  return pris ? { alertees } : null;
}
