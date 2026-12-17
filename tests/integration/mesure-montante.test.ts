/**
 * T2-12 — PRF-04 de bout en bout sur le BANC : iperf3 RÉEL entre deux conteneurs (une paire de réseaux Docker =
 * deux « liaisons »), exécuté par infra/reseau/mesure-montante.sh ; les sorties sont déposées dans le plan de
 * contrôle (vraie base, migration 0050) ; le panneau en mode réel affiche la valeur relue de la base.
 * Limite (non vérifié sur matériel) : le banc mesure des ponts Docker sur une machine, pas la liaison montante
 * d'un opérateur ; le script n'a jamais tourné sur une liaison réelle. Seul le chemin mesure → stockage → affichage
 * est éprouvé. Les routes HTTP (POST /uplink-measurements, GET /uplink-capacity) sont éprouvées de bout en bout
 * par tests/integration/uplink-http.test.ts ; seule la garde par rôle l'est aussi par plateforme.test.ts (ADM-01) ;
 * la prise en compte à la création d'une application l'est par tests/integration/debit-creation.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { capacitesMontantes, enregistrerMesures } from '../../apps/api/src/domaine/mesures-montantes.js';
import { Tableau } from '../../apps/web/src/ecrans/Tableau.js';
import { t } from '../../apps/web/src/messages.js';
import { baseDeTest } from './base.js';

const R = new URL('../../', import.meta.url).pathname;
const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8', timeout: 300_000 }).trim();
const ID = `edmond-t212-${String(process.pid)}`;
const REGION = `banc-${String(process.pid)}`;
const LIAISONS = ['lien-a', 'lien-b'] as const;
let travail = '';
let pool: pg.Pool;
let fermer: () => Promise<void>;
const sorties = new Map<string, string[]>();

const ip = (conteneur: string, reseau: string): string =>
  docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${reseau}").IPAddress}}`, conteneur);

beforeAll(async () => {
  ({ pool, fermer } = await baseDeTest());
  docker('build', '-q', '-t', 'souverain-iperf3-banc:essai', join(R, 'infra/reseau/banc'));
  travail = mkdtempSync(join(tmpdir(), 'montante-'));
  for (const l of LIAISONS) docker('network', 'create', `${ID}-${l}`);
  docker(
    'run',
    '-d',
    '--name',
    `${ID}-serveur`,
    '--network',
    `${ID}-lien-a`,
    'souverain-iperf3-banc:essai',
    'iperf3',
    '-s',
  );
  docker('network', 'connect', `${ID}-lien-b`, `${ID}-serveur`);
  docker(
    'run',
    '-d',
    '--name',
    `${ID}-client`,
    '--network',
    `${ID}-lien-a`,
    '-v',
    `${join(R, 'infra/reseau')}:/script:ro`,
    '-v',
    `${travail}:/travail`,
    '-w',
    '/travail',
    'souverain-iperf3-banc:essai',
    'sleep',
    '3600',
  );
  docker('network', 'connect', `${ID}-lien-b`, `${ID}-client`);
  // Le serveur iperf3 écoute dès son démarrage ; on laisse une seconde à son socket.
  execFileSync('sleep', ['2']);
  for (const l of LIAISONS) {
    // Le script réel, sans modification : 2 séries de 2 s, liées à l'adresse du client sur CETTE liaison.
    docker(
      'exec',
      `${ID}-client`,
      'bash',
      '/script/mesure-montante.sh',
      REGION,
      l,
      ip(`${ID}-client`, `${ID}-${l}`),
      ip(`${ID}-serveur`, `${ID}-${l}`),
      '2',
      '2',
    );
    sorties.set(
      l,
      readdirSync(join(travail, 'mesures', REGION))
        .filter((f) => f.startsWith(`${l}-`))
        .sort()
        .map((f) => readFileSync(join(travail, 'mesures', REGION, f), 'utf8')),
    );
  }
}, 600_000);

afterAll(async () => {
  for (const c of ['client', 'serveur']) {
    try {
      docker('rm', '-f', `${ID}-${c}`);
    } catch {
      /* absent */
    }
  }
  for (const l of LIAISONS) {
    try {
      docker('network', 'rm', `${ID}-${l}`);
    } catch {
      /* absent */
    }
  }
  if (travail !== '') rmSync(travail, { recursive: true, force: true });
  await fermer();
});

const vue = (r: Awaited<ReturnType<typeof capacitesMontantes>>[number]) =>
  JSON.parse(JSON.stringify({ ...r, mesureLe: r.mesureLe.toISOString() })) as Parameters<
    typeof Tableau
  >[0]['montantes'] extends readonly (infer U)[] | undefined
    ? U
    : never;

describe('PRF-04 — iperf3 réel, stockage, affichage', () => {
  it('PRF-04 : le script produit de vraies sorties iperf3 (version, connexion, débit reçu mesuré)', () => {
    for (const l of LIAISONS) {
      expect(sorties.get(l), l).toHaveLength(2);
      for (const s of sorties.get(l) ?? []) {
        const j = JSON.parse(s) as {
          start: { version: string; connected: unknown[] };
          end: { sum_received: { bits_per_second: number } };
        };
        expect(j.start.version).toMatch(/^iperf 3\./);
        expect(j.start.connected.length).toBeGreaterThan(0);
        expect(j.end.sum_received.bits_per_second).toBeGreaterThan(1e6);
      }
    }
  });

  it('PRF-04 : les mesures déposées sont relues de la base ; le panneau réel affiche cette valeur (et non une autre)', async () => {
    for (const l of LIAISONS)
      await transaction(pool, (c) =>
        enregistrerMesures(
          c,
          REGION,
          l,
          (sorties.get(l) ?? []).map((s) => JSON.parse(s) as unknown),
        ),
      );
    const lue = (await capacitesMontantes(pool)).find((r) => r.region === REGION);
    // Valeur attendue recalculée ICI, à la main, depuis les sorties brutes (ni le code de production ni
    // capaciteMontanteRegion) : par liaison le minimum des séries (débit reçu, Mbit/s entiers inférieurs),
    // puis total moins la plus grande liaison.
    const parLiaison = LIAISONS.map((l) =>
      Math.floor(
        Math.min(
          ...(sorties.get(l) ?? []).map(
            (s) =>
              (JSON.parse(s) as { end: { sum_received: { bits_per_second: number } } }).end.sum_received
                .bits_per_second / 1e6,
          ),
        ),
      ),
    );
    const somme = parLiaison.reduce((a, v) => a + v, 0);
    const attendu = {
      totalMbps: somme,
      apresPerteMbps: somme - Math.max(...parLiaison),
    };
    expect(lue?.liaisons.map((l) => l.mbps)).toEqual(parLiaison);
    expect(lue?.apresPerteMbps).toBe(attendu.apresPerteMbps);
    expect(lue?.totalMbps).toBe(attendu.totalMbps);
    expect(attendu.apresPerteMbps).toBeGreaterThan(0);
    const html = renderToStaticMarkup(
      createElement(Tableau, { flux: [], clients: 0, demonstration: false, montantes: lue ? [vue(lue)] : [] }),
    );
    expect(html).toContain(t('tableau.montante.region', { region: REGION }));
    expect(html).toContain(t('unite.mbps', { valeur: String(attendu.apresPerteMbps) }));
    expect(html).not.toContain(t('tableau.montante.demonstration'));
  });

  it('PRF-04 : valeur fixée en dur — deux liaisons de 940 Mbit/s : 1880 au total, 940 après perte, 940 affiché', async () => {
    const region = `${REGION}-fixe`;
    const sortie = (mbps: number): unknown => ({ end: { sum_received: { bits_per_second: mbps * 1e6 } } });
    for (const l of LIAISONS)
      await transaction(pool, (c) => enregistrerMesures(c, region, l, [sortie(940), sortie(960)]));
    const lue = (await capacitesMontantes(pool)).find((r) => r.region === region);
    expect(lue?.liaisons).toEqual([
      { liaison: 'lien-a', mbps: 940 },
      { liaison: 'lien-b', mbps: 940 },
    ]);
    expect(lue?.totalMbps).toBe(1880);
    expect(lue?.apresPerteMbps).toBe(940);
    const html = renderToStaticMarkup(
      createElement(Tableau, { flux: [], clients: 0, demonstration: false, montantes: lue ? [vue(lue)] : [] }),
    );
    expect(html).toContain(t('unite.mbps', { valeur: '940' }));
  });

  it('PRF-04 : une sortie iperf3 en échec est refusée (422) et ne laisse aucun zéro stocké', async () => {
    const region = `${REGION}-echec`;
    for (const mauvaise of [
      { error: 'unable to connect to server' },
      { end: { sum_received: { bits_per_second: 0 } } },
      {},
    ]) {
      await expect(transaction(pool, (c) => enregistrerMesures(c, region, 'lien-a', [mauvaise]))).rejects.toMatchObject(
        {
          statut: 422,
        },
      );
    }
    expect((await capacitesMontantes(pool)).some((r) => r.region === region)).toBe(false);
  });

  it('PRF-04 : sans mesure, le panneau réel affiche « — » et « non mesuré », jamais 0', async () => {
    const vide = (await capacitesMontantes(pool)).filter((r) => r.region === `${REGION}-jamais`);
    expect(vide).toEqual([]);
    for (const montantes of [undefined, vide.map(vue)]) {
      const html = renderToStaticMarkup(
        createElement(Tableau, { flux: [], clients: 0, demonstration: false, montantes }),
      );
      expect(html).toContain(t('tableau.montante.non_mesure'));
      expect(html).not.toContain('Mbit/s');
    }
  });
});
