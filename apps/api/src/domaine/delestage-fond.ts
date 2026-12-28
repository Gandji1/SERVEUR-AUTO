import type pg from 'pg';
import {
  chargerConfiguration,
  chargerOrdre,
  tourDelestage,
  type ActionsDelestage,
  type BilanTour,
} from './delestage-moteur.js';
import { verifierConfiguration, verifierOrdre } from './delestage.js';
import { exclusif } from './consommation-fond.js';
import { demarrerMinuterieBornee } from './minuterie-bornee.js';

/**
 * T3-07 (INF-10, AUT-06, ENG-07) — boucle périodique du délestage, un tour à la fois dans la plateforme (verrou consultatif).
 * Démarre SEULEMENT si la configuration de la base (seuils, hystérésis, délai, ordre) est présente et cohérente ; sinon elle ne
 * démarre pas et le motif est écrit au journal. Les gestes réels (arrêt, reprise d'un service) n'ont pas d'exécutant livré
 * (grappe, onduleur : non vérifié) : ils échouent fermés, sont journalisés (ARRET_ECHEC, REPRISE_ECHEC) et alertés, jamais simulés.
 */
export const VERROU_DELESTAGE = 150_904;

export type Journal = (niveau: 'alerte' | 'erreur', message: string, champs?: Record<string, unknown>) => void;

export async function motifsConfigurationDelestage(pool: pg.Pool): Promise<string[]> {
  const config = await chargerConfiguration(pool);
  if (config === null) return ['CONFIGURATION_ABSENTE'];
  const ordre = await chargerOrdre(pool);
  return [...(ordre.length === 0 ? ['ORDRE_ABSENT'] : []), ...verifierConfiguration(config), ...verifierOrdre(ordre)];
}

export async function demarrerDelestage(
  pool: pg.Pool,
  o: {
    readonly lireCharge: () => Promise<number>;
    readonly intervalleMs: number;
    readonly journal: Journal;
    readonly actions?: ActionsDelestage;
  },
): Promise<() => Promise<void>> {
  const motifs = await motifsConfigurationDelestage(pool);
  if (motifs.length > 0) {
    o.journal('alerte', 'délestage : configuration absente ou incohérente, boucle non démarrée (INF-10)', { motifs });
    return () => Promise.resolve();
  }
  const stop = new AbortController();
  const nonFourni = (geste: string, service: string): Promise<never> => {
    o.journal('alerte', `délestage : exécutant de ${geste} non fourni, aucun service touché (ENG-07, non vérifié)`, {
      service,
    });
    return Promise.reject(new Error('exécutant de délestage non fourni'));
  };
  const actions: ActionsDelestage = o.actions ?? {
    arreter: (s) => nonFourni('l’arrêt', s.service),
    demarrer: (s) => nonFourni('la reprise', s.service),
  };
  const pause = (ms: number): Promise<void> =>
    new Promise((ok, ko) => {
      const t = setTimeout(ok, ms);
      stop.signal.addEventListener('abort', () => {
        clearTimeout(t);
        ko(new Error('délestage arrêté'));
      });
    });
  const signaler = (b: BilanTour): void => {
    if (b.refus.length > 0)
      o.journal('alerte', 'délestage : ordre ou configuration refusés (INF-10)', { motifs: b.refus });
    else if (b.charge === null)
      o.journal('alerte', 'délestage : charge de la batterie illisible, aucun geste (INF-10)');
    else if (b.arretes.length > 0 || b.repris.length > 0)
      o.journal('alerte', 'délestage : services arrêtés ou repris (INF-10, AUT-06)', {
        arretes: b.arretes,
        repris: b.repris,
        charge: b.charge,
      });
  };
  const arreterMinuterie = demarrerMinuterieBornee(
    async () => {
      await exclusif(pool, VERROU_DELESTAGE, async () => {
        signaler(await tourDelestage(pool, { lireCharge: o.lireCharge, actions, pause }));
      });
    },
    o.intervalleMs,
    (e: unknown) => {
      if (!stop.signal.aborted)
        o.journal('alerte', 'délestage : tour en échec', { nom: e instanceof Error ? e.name : '' });
    },
  );
  return async () => {
    stop.abort();
    await arreterMinuterie();
  };
}
