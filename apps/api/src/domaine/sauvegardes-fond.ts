import type pg from 'pg';
import { exclusif } from './consommation-fond.js';
import {
  archiverJournaux,
  evaluerAlertes,
  expirerEchues,
  planifierQuotidiennes,
  verifierIntegrite,
  type BilanPlanification,
  type MoteurSauvegardes,
} from './sauvegardes.js';

/**
 * BAK-01, BAK-04, BAK-07 — tâche de fond des sauvegardes : un tour à la fois dans la plateforme (verrou
 * consultatif de la base) et dans ce processus. Chaque étape est indépendante : la panne de l'une est alertée et
 * n'arrête pas les autres (une panne d'archivage ne doit pas masquer l'alerte de retard qui en découle).
 */
export const VERROU_SAUVEGARDES = 150_903;
const INTERVALLE_MIN_MS = 1000;
const INTERVALLE_MAX_MS = 3_600_000;

export interface BilanTourSauvegardes {
  readonly planification: BilanPlanification | null;
  readonly journauxArchives: number;
  readonly verifies: number;
  readonly purgesDemandees: number;
}

export async function tourSauvegardes(m: MoteurSauvegardes): Promise<BilanTourSauvegardes | null> {
  let bilan: BilanTourSauvegardes | null = null;
  const nom = (e: unknown): string => (e instanceof Error ? e.name : 'inconnue');
  const pris = await exclusif(m.pool as pg.Pool, VERROU_SAUVEGARDES, async () => {
    const alerte = (etape: string, e: unknown): void =>
      m.alerter?.('erreur', `sauvegardes : étape en échec (${etape})`, { etape, erreur: nom(e) });
    let planification: BilanPlanification | null = null;
    let journauxArchives = 0;
    let verifies = 0;
    let purgesDemandees = 0;
    try {
      planification = await planifierQuotidiennes(m);
    } catch (e) {
      alerte('planification', e);
    }
    if (m.journaux !== undefined)
      for (const g of m.grappes ?? [])
        try {
          journauxArchives += (await archiverJournaux(m, g)).archives;
        } catch (e) {
          alerte(`archivage ${g}`, e);
        }
    try {
      verifies = (await verifierIntegrite(m)).verifies;
    } catch (e) {
      alerte('verification', e);
    }
    try {
      purgesDemandees = await expirerEchues(m);
    } catch (e) {
      alerte('retention', e);
    }
    try {
      await evaluerAlertes(m);
    } catch (e) {
      alerte('alertes', e);
    }
    bilan = { planification, journauxArchives, verifies, purgesDemandees };
  });
  return pris ? bilan : null;
}

/** Minuterie bornée : un tour à la fois, arrêt propre. Rend la fonction d'arrêt. */
export function demarrerSauvegardes(m: MoteurSauvegardes, intervalleMs = 60_000): () => Promise<void> {
  if (!Number.isFinite(intervalleMs) || intervalleMs < INTERVALLE_MIN_MS || intervalleMs > INTERVALLE_MAX_MS)
    throw new Error(`intervalle invalide : ${String(intervalleMs)} ms (entre 1 s et 1 h)`);
  let enCours: Promise<void> | undefined;
  let arrete = false;
  const minuterie = setInterval(() => {
    if (arrete || enCours !== undefined) return;
    enCours = tourSauvegardes(m)
      .then(() => undefined)
      .catch((e: unknown) => {
        m.alerter?.('erreur', 'sauvegardes : tour en échec', { erreur: e instanceof Error ? e.name : 'inconnue' });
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
