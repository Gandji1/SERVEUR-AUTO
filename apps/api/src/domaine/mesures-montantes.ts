import { randomUUID } from 'node:crypto';
import {
  admettreDebit,
  capaciteDepuisDebits,
  debitMontantIperf3,
  type CapaciteMontante,
} from '@souverainnet/contracts';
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

const SQL_DERNIERS_LOTS = `SELECT region, liaison, array_agg(debit_mbps ORDER BY id) AS debits, max(mesure_le) AS mesure_le
         FROM mesures_montantes m
        WHERE lot = (SELECT lot FROM mesures_montantes x WHERE x.region = m.region AND x.liaison = m.liaison
                      ORDER BY x.mesure_le DESC, x.id DESC LIMIT 1)`;

function regrouper(
  lignes: readonly { region: string; liaison: string; debits: number[]; mesure_le: Date }[],
): CapaciteRegion[] {
  const parRegion = new Map<string, { liaison: string; debitsMbps: number[]; le: Date }[]>();
  for (const l of lignes)
    parRegion.set(l.region, [
      ...(parRegion.get(l.region) ?? []),
      { liaison: l.liaison, debitsMbps: l.debits, le: l.mesure_le },
    ]);
  return [...parRegion].map(([region, liaisons]) => ({
    region,
    ...capaciteDepuisDebits(liaisons),
    mesureLe: new Date(Math.max(...liaisons.map((l) => l.le.getTime()))),
  }));
}

/** Capacité par région, d'après le dernier lot de chaque liaison ; vide si rien n'a été mesuré. */
export async function capacitesMontantes(pool: pg.Pool): Promise<CapaciteRegion[]> {
  return transaction(pool, async (c) => {
    const r = await c.query<{ region: string; liaison: string; debits: number[]; mesure_le: Date }>(
      `${SQL_DERNIERS_LOTS} GROUP BY region, liaison ORDER BY region, liaison`,
    );
    return regrouper(r.rows);
  });
}

/** États dans lesquels une application ne porte plus de trafic : son plafond ne compte plus. */
const ETATS_SANS_TRAFIC = ['SUPPRIMEE', 'SUPPRESSION', 'RETENTION'];

/**
 * PRF-04 : prise en compte de la capacité montante mesurée à la création d'une application. Le plafond demandé
 * (`limits.bandwidthMbps`, E-35) s'ajoute à ceux des applications déjà déclarées dans la même région ; la somme
 * ne dépasse pas la capacité restante après perte de la plus grande liaison. Sans plafond déclaré : rien n'est
 * évalué. Sans mesure : refus (lecture protectrice, décision MOA à ratifier). Verrou de transaction par région :
 * deux créations simultanées ne se partagent pas deux fois la même capacité.
 */
export async function exigerDebitAdmis(c: Client, region: string, nouveauMbps: number | undefined): Promise<void> {
  if (nouveauMbps === undefined) return;
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`debit-montant:${region}`]);
  const cap = await c.query<{ region: string; liaison: string; debits: number[]; mesure_le: Date }>(
    `${SQL_DERNIERS_LOTS} AND region = $1 GROUP BY region, liaison`,
    [region],
  );
  const capacite = regrouper(cap.rows)[0]?.apresPerteMbps;
  const ex = await c.query<{ plafond: number }>(
    `SELECT (manifeste->'spec'->'limits'->>'bandwidthMbps')::int AS plafond
       FROM applications
      WHERE manifeste->'spec'->>'region' = $1 AND NOT (etat = ANY($2))
        AND manifeste->'spec'->'limits'->>'bandwidthMbps' IS NOT NULL`,
    [region, ETATS_SANS_TRAFIC],
  );
  const d = admettreDebit(
    capacite,
    ex.rows.map((l) => l.plafond),
    nouveauMbps,
  );
  if (d.admis) return;
  if (d.code === 'MESURE_ABSENTE')
    throw new ErreurMetier(
      'UPLINK_CAPACITY_UNMEASURED',
      422,
      `PRF-04 : aucune capacité montante mesurée pour la région « ${region} » ; un plafond de débit ne peut être accordé`,
    );
  throw new ErreurMetier(
    'UPLINK_CAPACITY_EXCEEDED',
    422,
    `PRF-04 : plafond de ${String(nouveauMbps)} Mbit/s refusé, capacité montante restante de la région « ${region} » insuffisante (${String(capacite)} Mbit/s après perte de la plus grande liaison)`,
  );
}
