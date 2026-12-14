/**
 * T2-11 — APP-01 : un processus mort ne laisse pas de reliquats. Une tâche EN_COURS (ou en COMPENSATION) dont
 * l'exécutant a disparu est reprise au redémarrage : à l'étape idempotente, ou compensée si plus aucune tentative ne
 * reste. L'« arrêt brutal » est celui que voit la base : les connexions de l'exécutant sont coupées net
 * (pg_terminate_backend), sans que son code ait la moindre chance de s'achever. Tant qu'un exécutant VIT, sa tâche
 * n'est jamais reprise (le bail est un verrou consultatif de session).
 */
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import {
  creerTache,
  executerSuivante,
  lireTache,
  reprendreOrphelines,
  REPRISES_MAX,
  type Executant,
} from '../../apps/api/src/domaine/taches.js';
import { creerPool, transaction } from '../../apps/api/src/donnees/base.js';
import { demarrerExecutant } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let urlApp = '';
let fermer: () => Promise<void>;
let org = '';
const ctx = (): Contexte => ({ auteur: 'essai:orphelines', correlation: randomBytes(16).toString('hex') });
beforeAll(async () => {
  const b = await baseDeTest();
  ({ pool, proprietaire, urlApp, fermer } = b);
  org = await transaction(pool, (c) => creerOrganisation(c, ctx(), 'orph-org', 'orph-org'));
}, 120_000);
afterAll(async () => fermer(), 60_000);

const tache = (type: string): Promise<string> =>
  transaction(pool, (c) => creerTache(c, ctx(), { organisationId: org, type, parametres: {} }));
const etat = async (id: string): Promise<string> => (await lireTache(pool, id, org)).etat;
const attendre = async (cond: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => {
  for (const fin = Date.now() + ms; Date.now() < fin; await new Promise((ok) => setTimeout(ok, 50)))
    if (await cond()) return;
  throw new Error('condition jamais remplie');
};

/**
 * Lance « un autre processus » : son propre pool, des connexions étiquetées. Son exécutant s'arrête en pleine
 * étape ; `tuer()` coupe ses connexions comme le ferait la mort du processus. La promesse de l'exécuteur ne se
 * termine jamais (et ne doit pas : le processus est mort).
 */
function processusBloque(
  type: string,
  appName: string,
  echecsAvant = 0,
): { demarre: () => boolean; tuer: () => Promise<void> } {
  const zombie = creerPool(`${urlApp}?application_name=${appName}`, { journal: () => undefined });
  let demarre = false;
  let appels = 0;
  const ex: Executant = {
    executer: () => {
      // Panne passagère `echecsAvant` fois (tentatives consommées), puis l'étape reste en cours, sans fin.
      if (++appels <= echecsAvant) return Promise.reject(new Error('panne passagère'));
      demarre = true;
      return new Promise<void>(() => undefined);
    },
    compenser: () => {
      demarre = true;
      return new Promise<void>(() => undefined);
    },
  };
  void executerSuivante(zombie, { [type]: ex }).catch(() => undefined);
  return {
    demarre: () => demarre,
    tuer: async () => {
      await proprietaire.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1',
        [appName],
      );
    },
  };
}

describe('APP-01 — reprise des tâches orphelines après la mort d’un exécutant', () => {
  it('APP-01 : une tâche dont l’exécutant VIT n’est jamais reprise ; après sa mort elle reprend à l’étape et réussit', async () => {
    const id = await tache('essai.orphelin');
    const p = processusBloque('essai.orphelin', 'zombie-reprise');
    await attendre(p.demarre);
    expect(await etat(id)).toBe('EN_COURS');
    let rejouee = 0;
    const apres: Record<string, Executant> = {
      'essai.orphelin': {
        executer: () => {
          rejouee++;
          return Promise.resolve();
        },
      },
    };
    // L'exécutant vit : le bail est tenu, rien à reprendre, rien n'est rejoué.
    expect(await reprendreOrphelines(pool, apres)).toEqual([]);
    expect(rejouee).toBe(0);
    expect(await etat(id)).toBe('EN_COURS');
    // Mort brutale : plus de bail → reprise ; une tentative est consommée, l'étape rejouée une fois.
    await p.tuer();
    await attendre(async () => (await reprendreOrphelines(pool, apres)).includes(id));
    expect(rejouee).toBe(1);
    expect(await lireTache(pool, id, org)).toMatchObject({
      etat: 'REUSSIE',
      tentatives: 1,
      erreurCode: 'TASK_ORPHANED',
    });
    // Une tâche terminée n'est plus reprise.
    expect(await reprendreOrphelines(pool, apres)).toEqual([]);
    expect(rejouee).toBe(1);
  }, 60_000);

  it('APP-01 : plus aucune tentative restante — la tâche orpheline est COMPENSÉE, jamais rejouée', async () => {
    const id = await tache('essai.epuise');
    // Les tentatives sont consommées pour de vrai : REPRISES_MAX pannes, puis l'étape reste en cours.
    const p = processusBloque('essai.epuise', 'zombie-epuise', REPRISES_MAX);
    await attendre(p.demarre, 30_000);
    expect((await lireTache(pool, id, org)).tentatives).toBe(REPRISES_MAX);
    await p.tuer();
    const journal: string[] = [];
    const apres: Record<string, Executant> = {
      'essai.epuise': {
        executer: () => {
          journal.push('executer');
          return Promise.resolve();
        },
        compenser: () => {
          journal.push('compenser');
          return Promise.resolve();
        },
      },
    };
    await attendre(async () => (await reprendreOrphelines(pool, apres)).includes(id));
    expect(journal).toEqual(['compenser']);
    expect(await lireTache(pool, id, org)).toMatchObject({ etat: 'COMPENSEE', erreurCode: 'TASK_ORPHANED' });
  }, 60_000);

  it('APP-01 : exécutant mort PENDANT la compensation — la compensation est rejouée jusqu’au bout', async () => {
    const id = await tache('essai.compensation');
    // Panne de l'étape, puis le processus meurt dans la compensation.
    const zombie = creerPool(`${urlApp}?application_name=zombie-compensation`, { journal: () => undefined });
    let dansCompensation = false;
    void executerSuivante(zombie, {
      'essai.compensation': {
        executer: () => Promise.reject(new Error('étape impossible')),
        compenser: () => {
          dansCompensation = true;
          return new Promise<void>(() => undefined);
        },
      },
    }).catch(() => undefined);
    await attendre(() => dansCompensation, 30_000);
    expect(await etat(id)).toBe('COMPENSATION');
    await proprietaire.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'zombie-compensation'",
    );
    let compensee = 0;
    await attendre(async () =>
      (
        await reprendreOrphelines(pool, {
          'essai.compensation': {
            executer: () => Promise.resolve(),
            compenser: () => {
              compensee++;
              return Promise.resolve();
            },
          },
        })
      ).includes(id),
    );
    expect(compensee).toBe(1);
    expect(await etat(id)).toBe('COMPENSEE');
  }, 90_000);

  it('APP-01 : au démarrage, l’exécutant des tâches (demarrerExecutant) reprend lui-même les orphelines', async () => {
    const id = await tache('essai.demarrage');
    const p = processusBloque('essai.demarrage', 'zombie-demarrage');
    await attendre(p.demarre);
    await p.tuer();
    let rejouee = 0;
    const arret = demarrerExecutant(
      pool,
      {
        'essai.demarrage': {
          executer: () => {
            rejouee++;
            return Promise.resolve();
          },
        },
      },
      (e) => {
        throw e;
      },
      50,
    );
    try {
      await attendre(async () => (await etat(id)) === 'REUSSIE');
    } finally {
      await arret();
    }
    expect(rejouee).toBe(1);
  }, 60_000);

  it('APP-01 : deux exécutants vivants ne se disputent pas une tâche (une seule prise, bail tenu pendant l’exécution)', async () => {
    const id = await tache('essai.concurrence');
    let n = 0;
    const lent: Executant = {
      executer: async () => {
        n++;
        await new Promise((ok) => setTimeout(ok, 400));
      },
    };
    const [a, b] = await Promise.all([
      executerSuivante(pool, { 'essai.concurrence': lent }),
      executerSuivante(pool, { 'essai.concurrence': lent }),
    ]);
    expect([a, b].filter((x) => x === id)).toHaveLength(1);
    expect(n).toBe(1);
    expect(await etat(id)).toBe('REUSSIE');
  }, 30_000);
});
