/**
 * AUT-17, AUT-15 (T3-12, TST-38, erratum E-29 pt 5) : harnais « compte rendu d'autonomie ».
 * ATTENTION : les cas « CALCUL ACCÉLÉRÉ » vérifient UNIQUEMENT le calcul sur des lignes fournies ; ils ne prouvent PAS 72 h réelles
 * (ENG-07 : jamais simulé). L'essai de 72 h réelles, source de temps coupée, est « non vérifié » : voir infra/essais-longs/tst-38/.
 * Les cas « journal réel » lisent le vrai journal d'audit de PostgreSQL (fenêtre de quelques secondes : verdict attendu non vérifié).
 */
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditer } from '../../apps/api/src/donnees/audit.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { GardeHorloge } from '../../apps/api/src/domaine/horloge-fiable.js';
import { tourHorloge } from '../../apps/api/src/domaine/horloge-fond.js';
import { remedier, signalerPanne, type Deps } from '../../apps/api/src/domaine/remediation.js';
import {
  AUTEUR_HUMAIN,
  SEUIL_HEURES,
  calculerCompteRendu,
  compteRenduAutonomie,
  lancer,
  type LigneJournal,
} from '../../apps/api/src/outils/compte-rendu-autonomie.js';
import { baseDeTest } from './base.js';

const H = 3_600_000;
const T0 = new Date('2026-12-28T00:00:00Z');
const FIN = new Date(T0.getTime() + 72 * H);

let n = 0;
const ligne = (
  heures: number,
  auteur: string,
  action: string,
  ressource = 'x',
  resultat: string | null = null,
): LigneJournal => ({
  numero: String(++n),
  date: new Date(T0.getTime() + heures * H),
  auteur,
  action,
  ressource,
  resultat,
});
/** Journal d'un essai idéal : GNSS coupé à t0, une panne réparée toutes les 24 h, aucun humain. */
const essaiIdeal = (): LigneJournal[] => [
  ligne(0.05, 'systeme:horloge', 'automatique.source_perdue', 'noeud/n1', 'reussie'),
  ligne(1, 'remediation', 'remediation.demarree', 'r1'),
  ligne(1.01, 'remediation', 'remediation.terminee', 'r1', 'reussie'),
  ligne(25, 'remediation', 'remediation.terminee', 'r2', 'reussie'),
  ligne(49, 'remediation', 'remediation.terminee', 'r3', 'reussie'),
];
const calc = (
  l: readonly LigneJournal[],
  o: { pannes?: number; fin?: Date; brut?: boolean } = {},
): ReturnType<typeof calculerCompteRendu> =>
  calculerCompteRendu(o.brut === true ? l : [...l].sort((a, b) => a.date.getTime() - b.date.getTime()), {
    debut: T0,
    fin: o.fin ?? FIN,
    ...(o.pannes === undefined ? {} : { pannesInjectees: o.pannes }),
  });

let pool: pg.Pool;
let url: string;
let fermer: () => Promise<void>;
beforeAll(async () => {
  ({ pool, url, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
}, 60_000);

describe('AUT-17 : définitions reprises de T3-06 (OBS-11), jamais redéfinies', () => {
  it('AUT-17 : le seuil de 72 h est celui de l’indicateur d’autonomie (infra/supervision/autonomie.py) et du TDR §3.2', () => {
    const py = readFileSync(new URL('../../infra/supervision/autonomie.py', import.meta.url), 'utf8');
    expect(/"humain_heures":\s*(\d+)/.exec(py)?.[1]).toBe(String(SEUIL_HEURES));
    expect(SEUIL_HEURES).toBe(72);
  });

  it('AUT-17 : « intervention humaine » = auteur de session oidc: comme l’exportateur d’OBS-11', () => {
    const ts = readFileSync(new URL('../../apps/api/src/outils/exporter-autonomie.ts', import.meta.url), 'utf8');
    expect(ts).toContain("auteur ~ '^oidc:'");
    expect(AUTEUR_HUMAIN.test('oidc:alice')).toBe(true);
    for (const a of ['systeme:horloge', 'remediation', 'operateur', 'xoidc:alice'])
      expect(AUTEUR_HUMAIN.test(a)).toBe(false);
  });
});

describe('AUT-17 : CALCUL ACCÉLÉRÉ du compte rendu (ne prouve PAS 72 h réelles)', () => {
  it('AUT-17 TST-38 : essai idéal (source coupée à t0, 3 pannes réparées, aucun humain, 72 h) : atteint', () => {
    const c = calc(essaiIdeal(), { pannes: 3 });
    expect(c).toMatchObject({ verdict: 'atteint', plusLongueSansHumainHeures: 72, motifs: [] });
    expect(c.interventionsHumaines).toEqual([]);
    expect(c.remediations).toEqual({ traitees: 3, attendues: 3 });
    expect(c.sourceDeTemps.coupeeLe).toBe('2026-12-28T00:03:00.000Z');
  });

  it('AUT-17 : chaque intervention humaine est attribuée (auteur, action, ressource, date) et casse la période : non atteint', () => {
    const c = calc([...essaiIdeal(), ligne(30, 'oidc:alice', 'remediation.ressource_rearmee', 'r2')], { pannes: 3 });
    expect(c.verdict).toBe('non_atteint');
    expect(c.interventionsHumaines).toEqual([
      expect.objectContaining({
        auteur: 'oidc:alice',
        action: 'remediation.ressource_rearmee',
        ressource: 'r2',
        date: '2026-12-29T06:00:00.000Z',
      }),
    ]);
    expect(c.parAuteur).toEqual({ 'oidc:alice': 1 });
    expect(c.plusLongueSansHumainHeures).toBe(42);
    expect(c.motifs[0]).toMatch(/intervention\(s\) humaine\(s\)/);
  });

  it('AUT-17 : les actions des composants (systeme:*, remediation) ne sont jamais comptées comme humaines', () => {
    const c = calc(essaiIdeal(), { pannes: 3 });
    expect(c.interventionsHumaines).toHaveLength(0);
    expect(c.actionsAutomatiques).toBeGreaterThanOrEqual(1);
  });

  it('AUT-17 : fenêtre de moins de 72 h : non vérifié (jamais « atteint »)', () => {
    const c = calc(essaiIdeal(), { pannes: 3, fin: new Date(T0.getTime() + 48 * H) });
    expect(c.verdict).toBe('non_verifie');
    expect(c.motifs.join(' ')).toMatch(/fenêtre de 48 h < 72 h/);
  });

  it('AUT-15 AUT-17 : source de temps non coupée à t0 : essai non conforme, non vérifié', () => {
    const c = calc(essaiIdeal().slice(1), { pannes: 3 });
    expect(c.verdict).toBe('non_verifie');
    expect(c.motifs.join(' ')).toMatch(/source de temps non coupée/);
    const tard = calc([ligne(5, 'systeme:horloge', 'automatique.source_perdue'), ...essaiIdeal().slice(1)], {
      pannes: 3,
    });
    expect(tard.verdict).toBe('non_verifie');
  });

  it('AUT-17 : pannes injectées non déclarées : non vérifié', () => {
    const c = calc(essaiIdeal());
    expect(c.verdict).toBe('non_verifie');
    expect(c.motifs.join(' ')).toMatch(/pannes injectées non déclarées/);
  });

  it('AUT-17 : une panne injectée ni réparée ni escaladée : non atteint ; une panne escaladée compte comme traitée', () => {
    expect(calc(essaiIdeal(), { pannes: 4 })).toMatchObject({ verdict: 'non_atteint' });
    const escaladee = [...essaiIdeal(), ligne(70, 'remediation', 'remediation.escaladee', 'r4')];
    expect(calc(escaladee, { pannes: 4 }).verdict).toBe('atteint');
  });

  it('AUT-15 : une alerte critique d’horloge (saut, dérive, source rejetée) : non atteint (E-29 pt 5)', () => {
    for (const a of ['saut_avant', 'saut_arriere', 'derive_depassee', 'source_rejetee', 'retour_arriere_redemarrage']) {
      const c = calc([...essaiIdeal(), ligne(10, 'systeme:horloge', `automatique.${a}`, 'noeud/n1', 'reussie')], {
        pannes: 3,
      });
      expect(c.verdict, a).toBe('non_atteint');
      expect(c.alertesCritiquesHorloge).toBe(1);
    }
  });

  it('AUT-15 : source de temps rétablie pendant la fenêtre : l’essai « source coupée » est invalidé', () => {
    const c = calc(
      [...essaiIdeal(), ligne(40, 'systeme:horloge', 'automatique.source_retrouvee', 'noeud/n1', 'reussie')],
      {
        pannes: 3,
      },
    );
    expect(c.verdict).toBe('non_atteint');
    expect(c.sourceDeTemps.retablieLe).not.toBeNull();
  });

  it('AUT-17 : journal non ordonné (date antérieure à l’entrée précédente : saut arrière) : non vérifié', () => {
    const l = essaiIdeal();
    l.splice(
      3,
      0,
      ligne(10, 'remediation', 'remediation.terminee', 'rx', 'reussie'),
      ligne(2, 'remediation', 'remediation.terminee', 'ry', 'reussie'),
    );
    const c = calc(l, { pannes: 3, brut: true });
    expect(c.verdict).toBe('non_verifie');
    expect(c.anomalies[0]).toMatch(/journal non ordonné/);
  });

  it('AUT-17 : le seuil se règle sans élargissement silencieux : fenêtre de 72 h et humain à 71 h : non atteint', () => {
    const c = calc([...essaiIdeal(), ligne(71, 'oidc:bob', 'changement.approuve', 'ch-1')], { pannes: 3 });
    expect(c.verdict).toBe('non_atteint');
    expect(c.plusLongueSansHumainHeures).toBe(71);
  });

  it('AUT-17 E-29 pt 5 : une intervention humaine datée exactement à t0 ou à la fin de la fenêtre invalide l\u2019essai', () => {
    for (const h of [0, 72]) {
      const c = calc([...essaiIdeal(), ligne(h, 'oidc:eve', 'changement.approuve', 'ch-1')], { pannes: 3 });
      expect(c.verdict).toBe('non_atteint');
      expect(c.interventionsHumaines).toHaveLength(1);
      expect(c.motifs.join(' ')).toMatch(/intervention\(s\) humaine\(s\)/);
    }
  });
});

describe('AUT-17 : journal réel de PostgreSQL (fenêtre courte : jamais « atteint »)', () => {
  it('AUT-17 AUT-15 : lit les entrées réelles : coupure de source, remédiation automatique, intervention humaine attribuée', async () => {
    const debut = new Date(Date.now() - 60_000);
    const g = new GardeHorloge({ murale: () => new Date(), monotone: () => 0 });
    await tourHorloge(
      pool,
      g,
      'noeud-cr',
      () => Promise.resolve(null),
      () => undefined,
    );
    const deps: Deps = { horloge: () => new Date(), emettre: () => undefined };
    await signalerPanne(pool, { ressource: 'cr-1', region: 'region-cr', domaine: 'd1' }, deps);
    await remedier(
      pool,
      { ressource: 'cr-1', action: 'redemarrer_instance', acteur: 'remediation' },
      { redemarrer_instance: () => Promise.resolve({ ok: true }) },
      deps,
    );
    await transaction(pool, (c) =>
      auditer(c, { auteur: 'oidc:carole', action: 'remediation.disjoncteur_rearme', ressource: 'region/x' }),
    );
    const fin = new Date(Date.now() + 60_000);
    const c = await compteRenduAutonomie(pool, { debut, fin, pannesInjectees: 1 });
    expect(c.interventionsHumaines.map((i) => [i.auteur, i.action])).toEqual([
      ['oidc:carole', 'remediation.disjoncteur_rearme'],
    ]);
    expect(c.sourceDeTemps.coupeeLe).not.toBeNull();
    expect(c.remediations).toEqual({ traitees: 1, attendues: 1 });
    expect(c.actionsAutomatiques).toBeGreaterThanOrEqual(2);
    // Une intervention humaine dans la fenêtre invalide l'essai (E-10 pt 4) : non atteint, même sur une fenêtre courte.
    expect(c.verdict).toBe('non_atteint');
    expect(c.motifs.join(' ')).toMatch(/intervention\(s\) humaine\(s\)/);
    const vide = await compteRenduAutonomie(pool, {
      debut: new Date(Date.now() - 7_200_000),
      fin: new Date(Date.now() - 3_600_000),
      pannesInjectees: 0,
    });
    expect(vide.verdict).toBe('non_verifie'); // journal vide : ni preuve, ni échec
  });

  it('AUT-17 : la ligne de commande rend le code 3 (non vérifié) avec le compte rendu, 2 sans base ni fenêtre', async () => {
    let sortie = '';
    const debut = new Date(Date.now() - 7_200_000).toISOString();
    const fin = new Date(Date.now() - 3_600_000).toISOString();
    const code = await lancer(
      { SOUVERAIN_JOURNAL_URL: url },
      ['--debut', debut, '--fin', fin, '--pannes', '0'],
      (t) => (sortie += t),
    );
    expect(code).toBe(3);
    expect((JSON.parse(sortie) as { verdict: string }).verdict).toBe('non_verifie');
    expect(await lancer({}, ['--debut', debut, '--fin', fin], () => undefined)).toBe(2);
    expect(await lancer({ SOUVERAIN_JOURNAL_URL: url }, [], () => undefined)).toBe(2);
  });
});
