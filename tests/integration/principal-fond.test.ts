/**
 * T2-15 — ADM-09 : le serveur démarré par `demarrer` lance bien la collecte de la consommation (avant ce lot, les
 * collecteurs n'étaient appelés que par les tests), et son arrêt est propre.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lireMesures } from '../../apps/api/src/domaine/consommation.js';
import { creerOrganisation } from '../../apps/api/src/domaine/organisations.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { RegistreUsagePg } from '../../apps/api/src/donnees/usage-stockage.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';

let base: Awaited<ReturnType<typeof baseDeTest>>;
beforeAll(async () => {
  base = await baseDeTest();
}, 120_000);
afterAll(async () => base.fermer(), 60_000);

describe('ADM-09 — collecte de fond lancée par le serveur démarré', () => {
  it('ADM-09 : demarrer lance la collecte (une mesure de stockage apparaît d’elle-même), refuse un journal introuvable, et s’arrête (l’arrêt de la minuterie est jugé dans consommation.test.ts)', async () => {
    const ident = `fond-${randomBytes(4).toString('hex')}`;
    const org = await transaction(base.pool, (c) =>
      creerOrganisation(c, { auteur: 'essai:fond', correlation: randomBytes(8).toString('hex') }, ident, ident),
    );
    const reg = new RegistreUsagePg(base.pool);
    const r = await reg.reserver(org, 'site', 'o/1', 4096, { application: 10 ** 9, locataire: 10 ** 9 });
    if (!('reservation' in r)) throw new Error('réservation refusée');
    await reg.confirmer(r.reservation, 4096);
    const journal = mkdtempSync(join(tmpdir(), 'c6-fond-'));
    const env = {
      SOUVERAIN_PROFIL: 'dev',
      SOUVERAIN_PG_MIGRATION: base.url,
      SOUVERAIN_PG_APP: base.urlApp,
      SOUVERAIN_ECOUTE: '127.0.0.1:0',
      SOUVERAIN_CONSOMMATION_JOURNAL: journal,
      SOUVERAIN_CONSOMMATION_INTERVALLE_S: '5',
    };
    // Échec fermé : un journal introuvable empêche de démarrer (rien n'est lancé à moitié).
    await expect(
      demarrer(
        { ...env, SOUVERAIN_CONSOMMATION_JOURNAL: join(journal, 'absent') },
        { surveillanceMs: 1000, alertesMs: 1000 },
      ),
    ).rejects.toThrow('SOUVERAIN_CONSOMMATION_JOURNAL');
    const s = await demarrer(env, { surveillanceMs: 1000, alertesMs: 1000 });
    try {
      expect(await lireMesures(base.pool, org, new Date(0), new Date('2100-01-01'))).toEqual([]);
      await expect
        .poll(async () => (await lireMesures(base.pool, org, new Date(0), new Date('2100-01-01'))).length, {
          timeout: 30_000,
        })
        .toBeGreaterThanOrEqual(1);
      const m = (await lireMesures(base.pool, org, new Date(0), new Date('2100-01-01')))[0];
      expect(m).toMatchObject({ grandeur: 'stockage', valeur: 4096, source: 'registre-usage' });
    } finally {
      await s.fermer();
      rmSync(journal, { recursive: true, force: true });
    }
  }, 90_000);
});
