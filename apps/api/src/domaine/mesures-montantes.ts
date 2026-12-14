import { randomUUID } from 'node:crypto';
import { capaciteDepuisDebits, debitMontantIperf3, type CapaciteMontante } from '@souverainnet/contracts';
import type pg from 'pg';
import { transaction, type Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';

/**
 * PRF-04 : débits montants mesurés, stockés par le plan de contrôle. Une sortie d'iperf3 en échec, sans débit ou
 * illisible est REFUSÉE (422) : elle ne devient jamais un 0 stocké. Sans mesure, une région n'apparaît pas.
 */
export interface CapaciteRegion extends CapaciteMontante {
  readonly region: string;
  readonly mesureLe: Date;
}

/** Dépose le lot de séries d'une liaison ; renvoie le nombre de séries retenues. */
export async function enregistrerMesures(
  c: Client,
  region: string,
  liaison: string,
  sorties: readonly unknown[],
): Promise<number> {
  const debits = sorties.map((s) => {
    try {
      return debitMontantIperf3(JSON.stringify(s));
    } catch (e) {
      throw new ErreurMetier('MESURE_INVALIDE', 422, e instanceof RangeError ? e.message : 'mesure illisible');
    }
  });
  const lot = randomUUID();
  for (const d of debits)
    await c.query('INSERT INTO mesures_montantes (region, liaison, lot, debit_mbps) VALUES ($1, $2, $3, $4)', [
      region,
      liaison,
      lot,
      d,
    ]);
  return debits.length;
}

/** Capacité par région, d'après le dernier lot de chaque liaison ; vide si rien n'a été mesuré. */
export async function capacitesMontantes(pool: pg.Pool): Promise<CapaciteRegion[]> {
  return transaction(pool, async (c) => {
    const r = await c.query<{ region: string; liaison: string; debits: number[]; mesure_le: Date }>(
      `SELECT region, liaison, array_agg(debit_mbps ORDER BY id) AS debits, max(mesure_le) AS mesure_le
         FROM mesures_montantes m
        WHERE lot = (SELECT lot FROM mesures_montantes x WHERE x.region = m.region AND x.liaison = m.liaison
                      ORDER BY x.mesure_le DESC, x.id DESC LIMIT 1)
        GROUP BY region, liaison ORDER BY region, liaison`,
    );
    const parRegion = new Map<string, { liaison: string; debitsMbps: number[]; le: Date }[]>();
    for (const l of r.rows)
      parRegion.set(l.region, [
        ...(parRegion.get(l.region) ?? []),
        { liaison: l.liaison, debitsMbps: l.debits, le: l.mesure_le },
      ]);
    return [...parRegion].map(([region, liaisons]) => ({
      region,
      ...capaciteDepuisDebits(liaisons),
      mesureLe: new Date(Math.max(...liaisons.map((l) => l.le.getTime()))),
    }));
  });
}
