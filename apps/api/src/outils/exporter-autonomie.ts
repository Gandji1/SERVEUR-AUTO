import { rename, writeFile } from 'node:fs/promises';
import type pg from 'pg';

/**
 * OBS-11 (T3-06) — mesures tirées du journal d'audit pour les indicateurs d'autonomie et le tableau de bord : fichier texte au format
 * Prometheus, lu par le collecteur de fichiers texte d'Alloy (infra/supervision/prometheus/scrape/autonomie.yml).
 *  - intervention_humaine_derniere_timestamp_secondes : dernière écriture d'une SESSION HUMAINE (auteur `oidc:…`, comme
 *    estSessionHumaine) ; absente si le journal n'en contient aucune (jamais 0 : « pas de mesure ») ;
 *  - actions_automatiques_total, changements_journalises_total : entrées du journal d'audit par catégorie (vue supervision_actions).
 * Choix à valider par le MOA : ce qui compte comme « intervention humaine » (toute écriture au journal par une session humaine).
 */
export async function mesuresAudit(pool: pg.Pool): Promise<string> {
  const h = await pool.query<{ t: string | null }>(
    "SELECT extract(epoch FROM max(date))::bigint AS t FROM journal_audit WHERE auteur ~ '^oidc:'",
  );
  const derniere = h.rows[0]?.t;
  // Le rôle applicatif n'a aucun droit sur la vue (migration 0072) : une fonction ne rend que le nombre d'entrées par catégorie.
  const n = await pool.query<{ categorie: string; n: string }>(
    'SELECT categorie, n::text AS n FROM supervision_actions_par_categorie()',
  );
  const nb = (c: string): string => n.rows.find((r) => r.categorie === c)?.n ?? '0';
  const lignes = [
    '# TYPE intervention_humaine_derniere_timestamp_secondes gauge',
    ...(derniere === null || derniere === undefined
      ? []
      : [`intervention_humaine_derniere_timestamp_secondes ${derniere}`]),
    '# TYPE actions_automatiques_total counter',
    `actions_automatiques_total ${nb('automatique')}`,
    '# TYPE changements_journalises_total counter',
    `changements_journalises_total ${nb('changement')}`,
  ];
  return `${lignes.join('\n')}\n`;
}

/** Écrit le fichier atomiquement (le collecteur ne lit jamais un fichier à moitié écrit). */
export async function ecrireMesuresAudit(pool: pg.Pool, chemin: string): Promise<void> {
  const tmp = `${chemin}.tmp`;
  await writeFile(tmp, await mesuresAudit(pool), { mode: 0o644 });
  await rename(tmp, chemin);
}
