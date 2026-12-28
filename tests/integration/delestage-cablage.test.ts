/**
 * T3-07 (câblage h17) — INF-10, AUT-06, ENG-07 : `demarrer()` lance la boucle de délestage SEULEMENT si l'adresse de Prometheus
 * et la configuration de la base (seuils, hystérésis, délai, ordre) sont valides ; sinon elle ne démarre pas et le motif est
 * écrit au journal ; elle s'arrête proprement à la fermeture. Aucun exécutant d'arrêt n'est livré : un geste échoue fermé
 * (ARRET_ECHEC au journal du délestage, aucune ligne d'arrêt), jamais simulé.
 * Banc : PostgreSQL RÉEL. La charge de la batterie est servie par un serveur HTTP d'essai au format de l'API de Prometheus :
 * elle prouve le chemin (lecture → moteur → journal), PAS la mesure d'un onduleur ni Prometheus (couverts par delestage.test.ts,
 * Prometheus réel) ; matériel et exécutants réels : NON VÉRIFIÉ.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { delestageDeLEnvironnement } from '../../apps/api/src/infra/delestage-env.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';

let base: Awaited<ReturnType<typeof baseDeTest>>;
let prom: Server;
let urlProm = '';
let charge = 15;
beforeAll(async () => {
  base = await baseDeTest();
  prom = createServer((_req, rep) => {
    rep.writeHead(200, { 'content-type': 'application/json' });
    rep.end(JSON.stringify({ status: 'success', data: { result: [{ value: [0, String(charge)] }] } }));
  });
  await new Promise<void>((ok) => prom.listen(0, '127.0.0.1', ok));
  urlProm = `http://127.0.0.1:${String((prom.address() as { port: number }).port)}`;
}, 120_000);
afterAll(async () => {
  prom.close();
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
const journalDelestage = async (): Promise<{ evenement: string; service: string | null }[]> =>
  (
    await base.pool.query<{ evenement: string; service: string | null }>(
      'SELECT evenement, service FROM delestage_journal ORDER BY horodatage, id',
    )
  ).rows;
async function attendre(f: () => Promise<boolean>, ms = 30_000): Promise<boolean> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await f()) return true;
    await new Promise((ok) => setTimeout(ok, 300));
  }
  return false;
}
const sortieErreur = (): { lire: () => string; fin: () => void } => {
  let texte = '';
  const espion = vi.spyOn(process.stderr, 'write').mockImplementation((c: string | Uint8Array) => {
    texte += String(c);
    return true;
  });
  return {
    lire: () => texte,
    fin: () => {
      espion.mockRestore();
    },
  };
};

describe('INF-10 — configuration de la boucle lue de l’environnement', () => {
  it('INF-10 : adresse absente ou invalide, intervalle hors bornes → refus motivé (jamais d’exception) ; valide → configuration', () => {
    expect(delestageDeLEnvironnement({}).refus).toMatch(/SOUVERAIN_DELESTAGE_PROMETHEUS absente/);
    expect(delestageDeLEnvironnement({ SOUVERAIN_DELESTAGE_PROMETHEUS: 'ftp://x' }).refus).toMatch(/adresse http/);
    expect(
      delestageDeLEnvironnement({
        SOUVERAIN_DELESTAGE_PROMETHEUS: 'http://prom:9090',
        SOUVERAIN_DELESTAGE_INTERVALLE_S: '4',
      }).refus,
    ).toMatch(/SOUVERAIN_DELESTAGE_INTERVALLE_S/);
    expect(delestageDeLEnvironnement({ SOUVERAIN_DELESTAGE_PROMETHEUS: 'http://prom:9090' }).config).toEqual({
      urlPrometheus: 'http://prom:9090',
      intervalleMs: 60_000,
    });
  });
});

describe('INF-10, AUT-06 — le point d’entrée lance (ou non) la boucle de délestage (mutation : sans l’appel, ces tests échouent)', () => {
  it('INF-10 : sans adresse de Prometheus, la boucle ne démarre pas et l’écrit au journal', async () => {
    const e = sortieErreur();
    const s = await demarrer(envBase());
    try {
      expect(e.lire()).toContain('SOUVERAIN_DELESTAGE_PROMETHEUS absente');
    } finally {
      e.fin();
      await s.fermer();
    }
  }, 60_000);

  it('INF-10 : adresse fournie mais configuration absente en base → boucle non démarrée, motif au journal, aucun geste', async () => {
    const e = sortieErreur();
    const s = await demarrer(
      envBase({ SOUVERAIN_DELESTAGE_PROMETHEUS: urlProm, SOUVERAIN_DELESTAGE_INTERVALLE_S: '5' }),
    );
    try {
      expect(e.lire()).toContain('CONFIGURATION_ABSENTE');
      await new Promise((ok) => setTimeout(ok, 7000));
      expect(await journalDelestage()).toEqual([]);
    } finally {
      e.fin();
      await s.fermer();
    }
  }, 60_000);

  it('INF-10 AUT-06 ENG-07 : configuration valide → la boucle tourne : sous le seuil d’arrêt, l’arrêt du premier service échoue FERMÉ (journalisé, alerté, aucun arrêt enregistré)', async () => {
    await base.proprietaire.query(
      `INSERT INTO delestage_configuration (seuil_reduction_pourcent, seuil_arret_pourcent, hysteresis_pourcent, delai_demarrage_secondes)
       VALUES (40, 20, 5, 1)`,
    );
    await base.proprietaire.query(
      `INSERT INTO delestage_ordre (service, categorie, classe, prioritaire, rang, noeud, depend_de) VALUES
         ('transcodage', 'charge_non_prioritaire', NULL, false, 1, 'n1', '{}'),
         ('socle', 'amorcage', NULL, true, 2, 'n1', '{}')`,
    );
    charge = 15;
    const e = sortieErreur();
    const s = await demarrer(
      envBase({ SOUVERAIN_DELESTAGE_PROMETHEUS: urlProm, SOUVERAIN_DELESTAGE_INTERVALLE_S: '5' }),
    );
    try {
      expect(await attendre(async () => (await journalDelestage()).some((l) => l.evenement === 'ARRET_ECHEC'))).toBe(
        true,
      );
      expect((await journalDelestage()).find((l) => l.evenement === 'ARRET_ECHEC')?.service).toBe('transcodage');
      expect((await base.pool.query('SELECT 1 FROM delestage_arrets')).rowCount).toBe(0);
      expect(e.lire()).toContain('exécutant de l’arrêt non fourni');
    } finally {
      e.fin();
      await s.fermer();
    }
    // Arrêt propre : plus aucun tour après la fermeture.
    const n = (await journalDelestage()).length;
    await new Promise((ok) => setTimeout(ok, 7000));
    expect((await journalDelestage()).length).toBe(n);
  }, 90_000);

  it('INF-10 : une charge illisible (Prometheus muet) est journalisée (CHARGE_ILLISIBLE) et alertée, sans geste', async () => {
    charge = Number.NaN;
    await base.proprietaire.query('TRUNCATE delestage_arrets').catch(() => undefined);
    const avant = (await journalDelestage()).filter((l) => l.evenement === 'CHARGE_ILLISIBLE').length;
    const e = sortieErreur();
    const s = await demarrer(
      envBase({ SOUVERAIN_DELESTAGE_PROMETHEUS: urlProm, SOUVERAIN_DELESTAGE_INTERVALLE_S: '5' }),
    );
    try {
      expect(
        await attendre(
          async () => (await journalDelestage()).filter((l) => l.evenement === 'CHARGE_ILLISIBLE').length > avant,
        ),
      ).toBe(true);
      expect(e.lire()).toContain('charge de la batterie illisible');
    } finally {
      e.fin();
      await s.fermer();
    }
  }, 90_000);
});
