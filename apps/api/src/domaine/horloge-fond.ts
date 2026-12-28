import type pg from 'pg';
import { transaction } from '../donnees/base.js';
import { journaliserActionAutomatique } from './actions-automatiques.js';
import type { GardeHorloge, Instant } from './horloge-fiable.js';
import type { EmettreAlerte } from './remediation.js';

/**
 * AUT-15 (T3-12) — tour périodique de la garde d'horloge d'UN nœud : lit la source de temps, journalise chaque événement
 * (auteur `systeme:horloge`, action `automatique.<code>`, AUT-12), émet l'alerte, persiste le plancher. Aucun exécutant matériel :
 * la lecture de la source (chrony, récepteur GNSS) est fournie par l'exploitation (`lireSource`), non vérifiée ici.
 */
const NOEUD = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export async function chargerPlancher(pool: pg.Pool, noeud: string): Promise<Date | null> {
  const r = await pool.query<{ plancher: Date }>('SELECT plancher FROM horloge_reperes WHERE noeud = $1', [noeud]);
  return r.rows[0]?.plancher ?? null;
}

/** Le plancher ne fait que croître (GREATEST, et trigger de la migration 0073). */
export async function persisterPlancher(pool: pg.Pool, noeud: string, plancher: Date): Promise<void> {
  await pool.query(
    `INSERT INTO horloge_reperes (noeud, plancher) VALUES ($1, $2)
     ON CONFLICT (noeud) DO UPDATE SET plancher = GREATEST(horloge_reperes.plancher, EXCLUDED.plancher), maj_le = now()`,
    [noeud, plancher],
  );
}

/**
 * `lireSource` rend l'écart de l'horloge locale à la source en ms, ou `null` (source coupée) ; une exception vaut `null`.
 * Les événements ne sont acquittés qu'après leur écriture au journal : un échec d'écriture ne perd rien.
 */
export async function tourHorloge(
  pool: pg.Pool,
  garde: GardeHorloge,
  noeud: string,
  lireSource: () => Promise<number | null>,
  emettre: EmettreAlerte,
): Promise<Instant> {
  if (!NOEUD.test(noeud)) throw new Error('nom de nœud invalide');
  let ecart: number | null;
  try {
    ecart = await lireSource();
  } catch {
    ecart = null;
  }
  garde.observerSource(ecart);
  const instant = garde.evaluer();
  for (const e of garde.evenementsEnAttente()) {
    await transaction(pool, (c) =>
      journaliserActionAutomatique(c, {
        composant: 'horloge',
        verbe: e.code,
        ressource: `noeud/${noeud}`,
        motif: e.message.slice(0, 500),
        resultat: 'reussie',
        apres: { niveau: e.niveau, etat: instant.etat, incertitudeMs: Math.round(instant.incertitudeMs), ...e.champs },
      }),
    );
    garde.acquitter(1);
    if (e.niveau !== 'info')
      emettre(e.niveau === 'critique' ? 'critique' : 'alerte', e.message, { noeud, code: e.code });
  }
  await persisterPlancher(pool, noeud, instant.tot);
  return instant;
}
