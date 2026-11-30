import type pg from 'pg';
import { masquerSecrets } from './donnees/json.js';

/**
 * SEC-07 et ADM-06 — canal d'alerte vers les astreintes : toute alerte (activation ou tentative de secours,
 * panne d'une tâche, publication en échec…) est POSTée en JSON à l'adresse des astreintes du MOA, avec reprises
 * bornées (1 s, 2 s, 4 s). Envoi en arrière-plan : une alerte ne bloque jamais une requête. Les champs passent
 * par le masquage des secrets (ADM-12).
 */
export type Journal = (niveau: 'info' | 'alerte' | 'erreur', message: string, champs?: Record<string, unknown>) => void;

export interface OptionsAlertes {
  readonly tentatives?: number;
  readonly delaiInitialMs?: number;
  readonly delaiRequeteMs?: number;
  /** Échec définitif (toutes tentatives épuisées) : reste dans le journal local. */
  readonly echec?: (message: string) => void;
}

export function alerteurHttp(url: string, o: OptionsAlertes = {}): { envoyer: Journal; vider: () => Promise<void> } {
  if (!/^https?:\/\/\S+$/.test(url)) throw new Error('adresse des astreintes invalide');
  const tentatives = o.tentatives ?? 4;
  const delai = o.delaiInitialMs ?? 1000;
  const enCours = new Set<Promise<void>>();
  const envoyer: Journal = (niveau, message, champs) => {
    if (niveau === 'info') return;
    const corps = JSON.stringify({
      source: 'souverainnet-api',
      niveau,
      message,
      champs: masquerSecrets(champs ?? {}),
      date: new Date().toISOString(),
    });
    const p = (async (): Promise<void> => {
      for (let i = 0; i < tentatives; i++) {
        try {
          const r = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: corps,
            redirect: 'error',
            signal: AbortSignal.timeout(o.delaiRequeteMs ?? 5000),
          });
          if (r.ok) return;
        } catch {
          /* reprise */
        }
        if (i < tentatives - 1) await new Promise((ok) => setTimeout(ok, delai * 2 ** i));
      }
      o.echec?.(message);
    })();
    enCours.add(p);
    void p.finally(() => enCours.delete(p));
  };
  return {
    envoyer,
    vider: async () => {
      await Promise.all([...enCours]);
    },
  };
}

/**
 * SEC-07 — remise SYNCHRONE d'une alerte (une tentative) : lève une erreur si les astreintes ne l'ont pas
 * acceptée. Utilisée par le publieur pour les événements secours.* de la file sortante : l'événement n'est
 * marqué publié qu'après accusé de réception, donc l'alerte survit à une panne du récepteur ou du processus.
 */
export async function remettreAlerte(url: string, message: string, champs: Record<string, unknown>): Promise<void> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      source: 'souverainnet-api',
      niveau: 'alerte',
      message,
      champs: masquerSecrets(champs),
      date: new Date().toISOString(),
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`astreintes : alerte refusée (${String(r.status)})`);
}

/** Message d'astreinte d'un événement du secours. */
export const messageSecours = (type: string): string =>
  type === 'secours.active'
    ? 'compte de secours ACTIVÉ : une session de super-administration de 1 h est ouverte'
    : `compte de secours : ${type}`;

/**
 * SEC-07 — consommateur des alertes du secours, indépendant de la publication : chaque événement secours.* non
 * encore remis est POSTé aux astreintes, puis marqué remis (alertes_remises) ; une panne arrête le tour (l'alerte
 * sera retentée) sans bloquer la file d'événements. Remise UNIQUE par ce canal, même avec plusieurs instances :
 * l'événement est réservé (verrou consultatif de transaction) et son absence de remise revérifiée avant l'envoi.
 * (L'alerte immédiate du journal reste un second canal, plus rapide : en cas de doute, une alerte de trop.)
 */
export async function remettreAlertesSecours(pool: pg.Pool, url: string): Promise<number> {
  const r = await pool.query<{ id: string; type: string; donnees: Record<string, unknown> }>(
    `SELECT e.id, e.type, e.donnees FROM evenements_sortants e
      WHERE e.type LIKE 'secours.%' AND NOT EXISTS (SELECT 1 FROM alertes_remises a WHERE a.evenement_id = e.id)
      ORDER BY e.survenu_le, e.id LIMIT 50`,
  );
  let n = 0;
  for (const e of r.rows) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const verrou = await c.query<{ ok: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 7260200)) AS ok',
        [e.id],
      );
      const dejaRemise =
        (await c.query('SELECT 1 FROM alertes_remises WHERE evenement_id = $1', [e.id])).rowCount === 1;
      if (verrou.rows[0]?.ok !== true || dejaRemise) {
        await c.query('ROLLBACK');
        continue;
      }
      await remettreAlerte(url, messageSecours(e.type), { evenement: e.id, type: e.type, ...e.donnees });
      await c.query('INSERT INTO alertes_remises (evenement_id) VALUES ($1)', [e.id]);
      await c.query('COMMIT');
      n++;
    } catch (x) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw x;
    } finally {
      c.release();
    }
  }
  return n;
}
