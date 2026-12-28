import type pg from 'pg';
import { verifierJournalChangements } from './changements.js';

/**
 * EXP-06 (défense en profondeur) : tour périodique de vérification indépendante du journal des changements
 * (rangs, chaînage, contenu scellé, ancre dans le journal d'audit). Toute rupture est ALERTÉE avec son rang et son
 * motif ; une vérification qui échoue (base injoignable) l'est aussi : un contrôle muet vaudrait un contrôle réussi.
 * Aucune réparation n'est tentée ici : le journal est la preuve, il ne se corrige pas.
 */
export type Alerter = (message: string, champs: Record<string, unknown>) => void;

/** Rend `true` si le journal est sain, `false` si une rupture ou une panne a été alertée. */
export async function surveillerJournalChangements(pool: pg.Pool, alerter: Alerter): Promise<boolean> {
  try {
    const a = await verifierJournalChangements(pool);
    if (a === null) return true;
    alerter('journal des changements : rupture d’intégrité (EXP-06)', { rang: a.rang, motif: a.motif });
    return false;
  } catch (e) {
    alerter('journal des changements : vérification en échec (EXP-06)', { nom: e instanceof Error ? e.name : '' });
    return false;
  }
}
