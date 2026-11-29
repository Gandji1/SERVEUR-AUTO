import pg from 'pg';

export type Client = pg.PoolClient;

export interface OptionsPool {
  readonly journal?: (e: Error) => void;
  readonly max?: number;
}

/**
 * Pool PostgreSQL. L'URL désigne le compte de connexion : pour l'application, le rôle sans privilège
 * souverain_app, jamais un superutilisateur (ADM-06, ADM-12). La session est en UTC dès l'ouverture
 * (ADM-11). Une connexion coupée par la base est signalée au journal au lieu de faire tomber le processus.
 */
export function creerPool(url: string, o: OptionsPool = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: o.max ?? 10,
    statement_timeout: 15_000,
    options: '-c TimeZone=UTC',
  });
  const journal = o.journal ?? (() => undefined);
  pool.on('error', journal);
  pool.on('connect', (c) => c.on('error', journal));
  return pool;
}

const REPRENABLES = new Set(['40001', '40P01']);

/** Transaction sérialisable ; reprise sur conflit de sérialisation (40001) ou interblocage (40P01). */
export async function transaction<T>(pool: pg.Pool, travail: (c: Client) => Promise<T>, tentatives = 6): Promise<T> {
  for (let essai = 1; ; essai++) {
    const c = await pool.connect();
    let rompue = false;
    try {
      await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const r = await travail(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {
        rompue = true;
      });
      const code = (e as { code?: string }).code ?? '';
      if (!REPRENABLES.has(code) || essai >= tentatives) throw e;
      await new Promise((ok) => setTimeout(ok, 5 * essai + Math.floor(Math.random() * 10)));
    } finally {
      // Une connexion rompue n'est jamais remise dans le pool.
      c.release(rompue);
    }
  }
}
