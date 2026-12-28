import { statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { secondesDeLEnvironnement } from '../domaine/minuterie-bornee.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T3-06 (OBS-11) : export périodique des mesures d'autonomie tirées du journal d'audit, FACULTATIF.
 *  - SOUVERAIN_AUTONOMIE_MESURES : chemin ABSOLU du fichier texte Prometheus à écrire (dossier existant), lu par le collecteur de
 *    fichiers texte (infra/supervision/prometheus/scrape/autonomie.yml). Absent : aucun export ;
 *  - SOUVERAIN_AUTONOMIE_INTERVALLE_S : période d'écriture (60 s par défaut, comme le scrape ; 5 s à 1 h).
 * Une valeur invalide refuse le démarrage (échec fermé : un export demandé qui ne tournerait pas serait un indicateur muet).
 */
export interface ConfigAutonomie {
  readonly chemin: string;
  readonly intervalleMs: number;
}

export function autonomieDeLEnvironnement(env: Env): ConfigAutonomie | undefined {
  const chemin = env['SOUVERAIN_AUTONOMIE_MESURES'];
  if (chemin === undefined || chemin === '') return undefined;
  if (!isAbsolute(chemin) || chemin.endsWith('/'))
    throw new Error('SOUVERAIN_AUTONOMIE_MESURES : chemin absolu d’un fichier attendu');
  if (!statSync(dirname(chemin), { throwIfNoEntry: false })?.isDirectory())
    throw new Error('SOUVERAIN_AUTONOMIE_MESURES : dossier du fichier introuvable');
  return {
    chemin,
    intervalleMs: secondesDeLEnvironnement(env, 'SOUVERAIN_AUTONOMIE_INTERVALLE_S', 60, 5, 3600) * 1000,
  };
}
