import { estActionAutorisee, type ActionRemediation } from '@souverainnet/contracts';
import type { Executants } from '../domaine/remediation.js';
import { secondesDeLEnvironnement } from '../domaine/minuterie-bornee.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T3-10 (AUT-08, AUT-09, ENG-07) : configuration FACULTATIVE du suivi de la remédiation, lue de l'environnement.
 *  - SOUVERAIN_REMEDIATION_INTERVALLE_S : période du suivi (60 s par défaut ; 5 s à 1 h) ;
 *  - SOUVERAIN_REMEDIATION_EXECUTANTS : actions de la liste fermée dont un exécutant RÉEL serait branché. AUCUN exécutant réel n'est
 *    livré (kubectl, systemd, certificats : non vérifié) : toute valeur est refusée au démarrage, en nommant l'action.
 *    Absente (cas normal), aucune action n'est exécutée et chaque panne est alertée (échec fermé, jamais simulée).
 */
export const EXECUTANTS_LIVRES: readonly ActionRemediation[] = [];

export interface ConfigRemediation {
  readonly intervalleMs: number;
}

export function executantsDeLEnvironnement(env: Env): Executants {
  const brut = env['SOUVERAIN_REMEDIATION_EXECUTANTS'];
  if (brut === undefined || brut.trim() === '') return {};
  for (const nom of brut.split(',').map((a) => a.trim())) {
    if (!estActionAutorisee(nom))
      throw new Error(`SOUVERAIN_REMEDIATION_EXECUTANTS : « ${nom} » n'est pas dans la liste fermée (AUT-08)`);
    if (!EXECUTANTS_LIVRES.includes(nom))
      throw new Error(
        `SOUVERAIN_REMEDIATION_EXECUTANTS : aucun exécutant réel livré pour « ${nom} » (ENG-07, non vérifié)`,
      );
  }
  return {};
}

export function remediationDeLEnvironnement(env: Env): ConfigRemediation {
  executantsDeLEnvironnement(env);
  return { intervalleMs: secondesDeLEnvironnement(env, 'SOUVERAIN_REMEDIATION_INTERVALLE_S', 60, 5, 3600) * 1000 };
}
