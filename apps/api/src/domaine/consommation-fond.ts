import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import {
  collecterMemoireProcesseur,
  collecterStockage,
  collecterTrafic,
  derniereFinTrafic,
  lignesDuJournal,
  type PorteMetriques,
} from './consommation.js';
import type { Contexte } from './organisations.js';
import { reconcilierSuspensions, type MoteurSuspension } from './suspension-locataire.js';

/**
 * ADM-08 et ADM-09 — tâches de fond du plan de contrôle : convergence des suspensions vers la grappe, et collecte
 * de la consommation. Même forme que `demarrerPurgeReservations` (DAT-12) :
 *  - un tour à la fois dans ce processus (un tour qui dure plus que l'intervalle fait sauter le suivant) ;
 *  - un tour à la fois dans la plateforme : verrou consultatif de la base, pris SANS attendre — une autre instance
 *    qui tient le verrou fait sauter le tour (les mesures ne sont donc jamais écrites deux fois) ;
 *  - une panne d'une source ou de la grappe est ALERTÉE et réessayée au tour suivant, jamais masquée ni remplacée
 *    par une valeur (aucun zéro inventé) ;
 *  - arrêt propre : la minuterie est coupée et le tour en cours est attendu.
 */

const INTERVALLE_MIN_MS = 1000;
const INTERVALLE_MAX_MS = 86_400_000;

/** Clés des verrous consultatifs (entiers 32 bits stables, propres à ces deux tâches). */
export const VERROU_SUSPENSIONS = 150_801;
export const VERROU_CONSOMMATION = 150_902;

export type Alerter = (message: string, champs: Record<string, unknown>) => void;

const nomErreur = (e: unknown): string => (e instanceof Error ? e.name : '');

function verifierIntervalle(ms: number): void {
  if (!Number.isFinite(ms) || ms < INTERVALLE_MIN_MS || ms > INTERVALLE_MAX_MS)
    throw new Error(`intervalle invalide : ${String(ms)} ms (entre 1 s et 24 h)`);
}

/** Exécute `travail` si le verrou consultatif est libre ; rend `false` sans rien faire s'il est tenu ailleurs. */
export async function exclusif(pool: pg.Pool, verrou: number, travail: () => Promise<void>): Promise<boolean> {
  const c = await pool.connect();
  try {
    const r = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [verrou]);
    if (r.rows[0]?.ok !== true) return false;
    try {
      await travail();
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [verrou]);
    }
    return true;
  } finally {
    c.release();
  }
}

/** Minuterie bornée : un tour à la fois, arrêt propre. Rend la fonction d'arrêt. */
function demarrerBornee(tour: () => Promise<void>, intervalleMs: number): () => Promise<void> {
  verifierIntervalle(intervalleMs);
  let enCours: Promise<void> | undefined;
  let arrete = false;
  const minuterie = setInterval(() => {
    if (arrete || enCours !== undefined) return;
    enCours = tour().finally(() => {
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

/** ADM-08 : un tour de convergence ; toute application non convergée est alertée (et reprise au tour suivant). */
export async function tourSuspensions(m: MoteurSuspension, alerter: Alerter): Promise<boolean> {
  return exclusif(m.pool, VERROU_SUSPENSIONS, async () => {
    const x: Contexte = { auteur: 'systeme:suspension', correlation: randomBytes(16).toString('hex') };
    try {
      await reconcilierSuspensions(m, x);
    } catch (e) {
      alerter('suspension des locataires : application non convergée (ADM-08)', {
        nom: nomErreur(e),
        echecs: e instanceof AggregateError ? e.errors.length : 1,
      });
    }
  }).catch((e: unknown) => {
    alerter('suspension des locataires : tour en échec (ADM-08)', { nom: nomErreur(e) });
    return false;
  });
}

/** ADM-08 : convergence périodique des instances vers le registre des suspensions. */
export function demarrerSuspensions(m: MoteurSuspension, alerter: Alerter, intervalleMs = 15_000): () => Promise<void> {
  return demarrerBornee(async () => {
    await tourSuspensions(m, alerter);
  }, intervalleMs);
}

export interface ConfigConsommation {
  readonly pool: pg.Pool;
  /** Source mémoire et processeur (metrics.k8s.io) ; absente : ces deux grandeurs ne sont PAS mesurées. */
  readonly metriques?: PorteMetriques;
  /** Dossier du journal d'accès des passerelles ; absent : le trafic n'est PAS mesuré. */
  readonly dossierJournal?: string;
  readonly intervalleMs: number;
  /**
   * Délai de grâce de la fin de fenêtre de trafic : une ligne est écrite après la fin de sa requête ; la fenêtre
   * s'arrête donc un peu avant « maintenant » pour ne pas manquer une ligne encore en écriture (défaut : 5 s).
   */
  readonly graceMs?: number;
  readonly horloge?: () => Date;
}

export interface BilanTour {
  /** Sources lues ce tour-ci, par grandeur ; une source en panne n'y figure pas (elle est alertée). */
  readonly ecrites: Readonly<Record<'memoire_processeur' | 'stockage' | 'trafic', number | null>>;
}

/**
 * ADM-09 : un tour de collecte. Chaque source est indépendante : la panne de l'une n'arrête pas les autres.
 * Trafic : la fenêtre COMMENCE à la fin de la dernière fenêtre mesurée (aucun octet ignoré, aucun compté deux
 * fois) et s'arrête à `maintenant − grâce`. Sans fenêtre précédente, la première ne remonte que d'un intervalle :
 * le trafic antérieur au premier tour n'est pas mesuré (non vérifiable : on ne sait pas depuis quand le journal
 * court sans avoir été mesuré).
 */
export async function tourConsommation(c: ConfigConsommation, alerter: Alerter): Promise<BilanTour | null> {
  const horloge = c.horloge ?? ((): Date => new Date());
  let bilan: BilanTour | undefined;
  const pris = await exclusif(c.pool, VERROU_CONSOMMATION, async () => {
    const ecrites: Record<'memoire_processeur' | 'stockage' | 'trafic', number | null> = {
      memoire_processeur: null,
      stockage: null,
      trafic: null,
    };
    const essayer = async (nom: keyof typeof ecrites, source: string, f: () => Promise<number>): Promise<void> => {
      try {
        ecrites[nom] = await f();
      } catch (e) {
        alerter(`consommation : collecte « ${source} » en échec (ADM-09)`, { nom: nomErreur(e) });
      }
    };
    if (c.metriques !== undefined) {
      const metriques = c.metriques;
      await essayer('memoire_processeur', 'metrics.k8s.io', () =>
        collecterMemoireProcesseur(c.pool, metriques, horloge),
      );
    }
    await essayer('stockage', 'registre-usage', () => collecterStockage(c.pool, horloge));
    if (c.dossierJournal !== undefined) {
      const dossier = c.dossierJournal;
      await essayer('trafic', 'journal-passerelle', async () => {
        const fin = new Date(horloge().getTime() - (c.graceMs ?? 5000));
        const debut = (await derniereFinTrafic(c.pool)) ?? new Date(fin.getTime() - c.intervalleMs);
        if (!(debut.getTime() < fin.getTime())) return 0;
        const b = await collecterTrafic(c.pool, lignesDuJournal(dossier, debut), debut, fin);
        return b.ecrites;
      });
    }
    bilan = { ecrites };
  });
  return pris ? (bilan ?? null) : null;
}

/** ADM-09 : collecte périodique de la consommation (mémoire, processeur, stockage, trafic). */
export function demarrerConsommation(c: ConfigConsommation, alerter: Alerter): () => Promise<void> {
  return demarrerBornee(async () => {
    await tourConsommation(c, alerter).catch((e: unknown) => {
      alerter('consommation : tour en échec (ADM-09)', { nom: nomErreur(e) });
    });
  }, c.intervalleMs);
}

/** Pas de la minuterie réglable : l'intervalle est relu à chaque pas, un changement s'applique donc en une seconde au plus. */
const PAS_REGLABLE_MS = 1000;

/**
 * P0-1 : collecte périodique dont la période est lue à chaud (réglage `consommation.intervalle_s`) : un tour à la fois,
 * un tour dès que le temps écoulé depuis le début du précédent atteint la période courante. Sans redémarrage.
 */
export function demarrerConsommationReglable(
  c: ConfigConsommation,
  alerter: Alerter,
  intervalleMs: () => Promise<number>,
  horloge: () => number = Date.now,
): () => Promise<void> {
  let enCours: Promise<void> | undefined;
  let arrete = false;
  let dernier = horloge();
  const minuterie = setInterval(() => {
    if (arrete || enCours !== undefined) return;
    enCours = (async () => {
      const periode = await intervalleMs().catch(() => c.intervalleMs);
      if (horloge() - dernier < periode) return;
      dernier = horloge();
      await tourConsommation(c, alerter).catch((e: unknown) => {
        alerter('consommation : tour en échec (ADM-09)', { nom: nomErreur(e) });
      });
    })().finally(() => {
      enCours = undefined;
    });
  }, PAS_REGLABLE_MS);
  minuterie.unref();
  return async () => {
    arrete = true;
    clearInterval(minuterie);
    await enCours;
  };
}
