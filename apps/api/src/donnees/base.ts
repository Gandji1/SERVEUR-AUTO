import pg from 'pg';

export type Client = pg.PoolClient;

/**
 * Pool PostgreSQL : session en UTC (ADM-11), délai de requête borné. Une connexion coupée par la base
 * (redémarrage, bascule, arrêt administratif) est signalée au journal au lieu de faire tomber le processus ;
 * la requête en cours échoue et la transaction est reprise ou rapportée par l'appelant.
 */
export function creerPool(url: string, journal: (e: Error) => void = () => undefined): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max: 10, statement_timeout: 15_000 });
  pool.on('error', journal);
  pool.on('connect', (c) => {
    c.on('error', journal);
    void c.query("SET TIME ZONE 'UTC'");
  });
  return pool;
}

/** Exécute `travail` dans une transaction sérialisable ; reprend sur conflit de sérialisation (40001). */
export async function transaction<T>(pool: pg.Pool, travail: (c: Client) => Promise<T>, tentatives = 5): Promise<T> {
  for (let essai = 1; ; essai++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const r = await travail(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      if ((e as { code?: string }).code !== '40001' || essai >= tentatives) throw e;
    } finally {
      c.release();
    }
  }
}
