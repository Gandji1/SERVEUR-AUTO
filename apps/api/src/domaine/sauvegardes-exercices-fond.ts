import { exclusif } from './consommation-fond.js';
import { planifierExercices, type BilanExercices, type MoteurExercices } from './sauvegardes-exercices.js';

/**
 * BAK-06 — tâche de fond des exercices de restauration : même forme que `tourSauvegardes` (un tour à la fois dans la
 * plateforme par verrou consultatif, un à la fois dans ce processus, arrêt propre). Un tour peut être long (une
 * restauration) : le tour suivant est sauté, jamais empilé. Une panne est alertée, jamais masquée.
 */
export const VERROU_EXERCICES = 150_904;
const INTERVALLE_MIN_MS = 1000;
const INTERVALLE_MAX_MS = 3_600_000;

export async function tourExercices(m: MoteurExercices): Promise<BilanExercices | null> {
  let bilan: BilanExercices | null = null;
  const pris = await exclusif(m.pool, VERROU_EXERCICES, async () => {
    try {
      bilan = await planifierExercices(m);
    } catch (e) {
      m.alerter?.('erreur', 'exercices de restauration : tour en échec', {
        erreur: e instanceof Error ? e.name : 'inconnue',
      });
    }
  });
  return pris ? bilan : null;
}

/** Minuterie bornée (5 min par défaut) : un tour à la fois, arrêt propre. Rend la fonction d'arrêt. */
export function demarrerExercices(m: MoteurExercices, intervalleMs = 300_000): () => Promise<void> {
  if (!Number.isFinite(intervalleMs) || intervalleMs < INTERVALLE_MIN_MS || intervalleMs > INTERVALLE_MAX_MS)
    throw new Error(`intervalle invalide : ${String(intervalleMs)} ms (entre 1 s et 1 h)`);
  let enCours: Promise<void> | undefined;
  let arrete = false;
  const minuterie = setInterval(() => {
    if (arrete || enCours !== undefined) return;
    enCours = tourExercices(m)
      .then(() => undefined)
      .catch((e: unknown) => {
        m.alerter?.('erreur', 'exercices de restauration : tour en échec', {
          erreur: e instanceof Error ? e.name : 'inconnue',
        });
      })
      .finally(() => {
        enCours = undefined;
      });
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    arrete = true;
    clearInterval(minuterie);
    await enCours;
  };
}
