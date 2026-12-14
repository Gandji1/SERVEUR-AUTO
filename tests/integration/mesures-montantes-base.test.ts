/**
 * T2-12 — PRF-04 : contraintes de la table mesures_montantes (migration 0050), éprouvées DIRECTEMENT en SQL,
 * sans passer par le code de production : un débit nul, négatif ou démesuré n'entre jamais dans la table.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
});
afterAll(async () => {
  await fermer();
});

const inserer = (debit: number | string | null, region = 'reg-a', liaison = 'lien-a'): Promise<unknown> =>
  pool.query('INSERT INTO mesures_montantes (region, liaison, lot, debit_mbps) VALUES ($1, $2, $3, $4)', [
    region,
    liaison,
    randomUUID(),
    debit,
  ]);

describe('PRF-04 — contraintes de mesures_montantes (0050)', () => {
  it('PRF-04 : un débit à 0, négatif, démesuré ou nul (NULL) est refusé par la base', async () => {
    for (const debit of [0, -1, -0.001, 1e7, 2e7])
      await expect(inserer(debit), String(debit)).rejects.toMatchObject({
        code: '23514',
        constraint: 'mesures_montantes_debit_mbps_check',
      });
    await expect(inserer(null)).rejects.toMatchObject({ code: '23502' });
    expect((await pool.query('SELECT 1 FROM mesures_montantes')).rowCount).toBe(0);
  });

  it('PRF-04 : un débit strictement positif et sous la borne est accepté (bornes : 0,001 et 9 999 999)', async () => {
    await inserer(0.001);
    await inserer(9_999_999);
    expect((await pool.query('SELECT 1 FROM mesures_montantes')).rowCount).toBe(2);
  });

  it('PRF-04 : une région ou une liaison mal formée est refusée', async () => {
    await expect(inserer(10, 'Reg A')).rejects.toMatchObject({ code: '23514' });
    await expect(inserer(10, 'reg-a', '')).rejects.toMatchObject({ code: '23514' });
  });
});
