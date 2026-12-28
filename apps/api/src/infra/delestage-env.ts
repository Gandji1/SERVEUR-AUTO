import { secondesDeLEnvironnement } from '../domaine/minuterie-bornee.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T3-07 (INF-10, AUT-06) : configuration FACULTATIVE de la boucle de délestage, lue de l'environnement. Les seuils, l'hystérésis,
 * le délai entre démarrages et l'ordre d'arrêt sont ceux de la base (delestage_configuration, delestage_ordre : posés par
 * l'exploitation, sans valeur par défaut) ; l'environnement ne porte que :
 *  - SOUVERAIN_DELESTAGE_PROMETHEUS : adresse http(s) du Prometheus qui expose `batterie_charge_pourcent` (INF-09) ;
 *  - SOUVERAIN_DELESTAGE_INTERVALLE_S : période de la boucle (60 s par défaut, la charge étant mesurée chaque minute, OBS-09 ; 5 s à 1 h).
 * Sans adresse : la boucle ne démarre pas. Une valeur invalide ne fait pas échouer le démarrage de la plateforme : la boucle ne
 * démarre pas et le motif est écrit au journal (une plateforme qui refuse de démarrer faute de délestage serait pire que sans).
 */
export interface ConfigDelestageEnv {
  readonly urlPrometheus: string;
  readonly intervalleMs: number;
}

export function delestageDeLEnvironnement(env: Env): { config?: ConfigDelestageEnv; refus?: string } {
  const url = env['SOUVERAIN_DELESTAGE_PROMETHEUS'];
  if (url === undefined || url === '')
    return { refus: 'SOUVERAIN_DELESTAGE_PROMETHEUS absente : boucle de délestage non démarrée' };
  if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(url))
    return { refus: 'SOUVERAIN_DELESTAGE_PROMETHEUS : adresse http(s) attendue : boucle de délestage non démarrée' };
  try {
    return {
      config: {
        urlPrometheus: url,
        intervalleMs: secondesDeLEnvironnement(env, 'SOUVERAIN_DELESTAGE_INTERVALLE_S', 60, 5, 3600) * 1000,
      },
    };
  } catch (e) {
    return { refus: `${e instanceof Error ? e.message : 'configuration invalide'} : boucle de délestage non démarrée` };
  }
}
