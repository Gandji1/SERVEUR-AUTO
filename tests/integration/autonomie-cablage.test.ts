/**
 * T3-06 (câblage h17) — OBS-11, AUT-12 : `demarrer()` exporte périodiquement les mesures d'autonomie du journal d'audit
 * (fichier texte Prometheus) quand SOUVERAIN_AUTONOMIE_MESURES est posée ; absente, rien n'est écrit ; invalide, le démarrage est
 * refusé. L'export est lu avec le rôle APPLICATIF (souverain_app), celui du processus. PostgreSQL RÉEL.
 * NON VÉRIFIÉ : lecture par Alloy/Prometheus de ce fichier (couverte ailleurs sur le banc d'autonomie).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { journaliserActionAutomatique } from '../../apps/api/src/domaine/actions-automatiques.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { autonomieDeLEnvironnement } from '../../apps/api/src/infra/autonomie-env.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';

let base: Awaited<ReturnType<typeof baseDeTest>>;
let dossier = '';
beforeAll(async () => {
  base = await baseDeTest();
  dossier = mkdtempSync(join(tmpdir(), 'h17-autonomie-'));
}, 120_000);
afterAll(async () => {
  rmSync(dossier, { recursive: true, force: true });
  await base.fermer();
}, 60_000);

const envBase = (extra: Record<string, string> = {}): Record<string, string> => ({
  SOUVERAIN_PROFIL: 'dev',
  SOUVERAIN_PG_MIGRATION: base.url,
  SOUVERAIN_PG_APP: base.urlApp,
  SOUVERAIN_ECOUTE: '127.0.0.1:0',
  SOUVERAIN_CONSOMMATION_INTERVALLE_S: '86400',
  ...extra,
});

describe('OBS-11 — configuration de l’export lue de l’environnement', () => {
  it('OBS-11 : absente → aucun export ; chemin relatif, dossier absent ou intervalle hors bornes → refus', () => {
    expect(autonomieDeLEnvironnement({})).toBeUndefined();
    expect(() => autonomieDeLEnvironnement({ SOUVERAIN_AUTONOMIE_MESURES: 'relatif.prom' })).toThrow('chemin absolu');
    expect(() => autonomieDeLEnvironnement({ SOUVERAIN_AUTONOMIE_MESURES: '/inexistant-h17/a.prom' })).toThrow(
      'dossier',
    );
    expect(() =>
      autonomieDeLEnvironnement({
        SOUVERAIN_AUTONOMIE_MESURES: join(tmpdir(), 'a.prom'),
        SOUVERAIN_AUTONOMIE_INTERVALLE_S: '2',
      }),
    ).toThrow('SOUVERAIN_AUTONOMIE_INTERVALLE_S');
    expect(autonomieDeLEnvironnement({ SOUVERAIN_AUTONOMIE_MESURES: join(tmpdir(), 'a.prom') })?.intervalleMs).toBe(
      60_000,
    );
  });
});

describe('OBS-11 — le point d’entrée exporte les mesures d’autonomie (mutation : sans l’appel, ces tests échouent)', () => {
  it('OBS-11 AUT-12 : le fichier est écrit périodiquement et suit le journal (une action automatique de plus change le compteur)', async () => {
    const fichier = join(dossier, 'audit.prom');
    const s = await demarrer(envBase({ SOUVERAIN_AUTONOMIE_MESURES: fichier, SOUVERAIN_AUTONOMIE_INTERVALLE_S: '5' }));
    try {
      const lire = async (motif: RegExp): Promise<boolean> => {
        const fin = Date.now() + 30_000;
        while (Date.now() < fin) {
          if (existsSync(fichier) && motif.test(readFileSync(fichier, 'utf8'))) return true;
          await new Promise((ok) => setTimeout(ok, 300));
        }
        return false;
      };
      expect(await lire(/^actions_automatiques_total 0$/m), 'premier export absent').toBe(true);
      await transaction(base.pool, (c) =>
        journaliserActionAutomatique(c, {
          composant: 'remediation',
          verbe: 'redemarrer_instance',
          ressource: 'pod/x',
          motif: 'essai OBS-11',
          resultat: 'reussie',
        }),
      );
      expect(await lire(/^actions_automatiques_total 1$/m), 'compteur non mis à jour').toBe(true);
      expect(readFileSync(fichier, 'utf8')).toContain('# TYPE changements_journalises_total counter');
    } finally {
      await s.fermer();
    }
  }, 90_000);

  it('OBS-11 : sans variable, aucun fichier ; une variable invalide refuse le démarrage', async () => {
    const fichier = join(dossier, 'jamais.prom');
    const s = await demarrer(envBase());
    await new Promise((ok) => setTimeout(ok, 1500));
    await s.fermer();
    expect(existsSync(fichier)).toBe(false);
    await expect(demarrer(envBase({ SOUVERAIN_AUTONOMIE_MESURES: 'relatif.prom' }))).rejects.toThrow(
      'SOUVERAIN_AUTONOMIE_MESURES',
    );
  }, 60_000);
});
