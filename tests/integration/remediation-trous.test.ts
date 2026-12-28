/**
 * T3-10 — trous de test relevés par les vérificateurs sur la remédiation (AUT-08, AUT-09, AUT-10, E-05) :
 * les valeurs attendues sont écrites en LITTÉRAL ici (jamais importées du code ou des contrats), pour qu'un seuil
 * modifié ne se confonde pas avec lui-même. PostgreSQL réel ; horloge injectée ; exécutants doublures.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ACTIONS_REMEDIATION } from '@souverainnet/contracts';
import {
  mettreAEchelle,
  rearmerRessource,
  remedier,
  signalerPanne,
  signalerRetourEnergie,
  type Deps,
  type Executants,
} from '../../apps/api/src/domaine/remediation.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let maintenant = new Date('2027-03-01T10:00:00Z');
const deps: Deps = { horloge: () => maintenant, emettre: () => undefined };
const avance = (ms: number): void => {
  maintenant = new Date(maintenant.getTime() + ms);
};
const MIN = 60_000;
const appels: string[] = [];
const toujoursOk: Executants = Object.fromEntries(
  Object.keys(ACTIONS_REMEDIATION).map((a) => [
    a,
    (c: { ressource: string }) => {
      appels.push(`${a}:${c.ressource}`);
      return Promise.resolve({ ok: true });
    },
  ]),
);
const toujoursKo: Executants = Object.fromEntries(
  Object.keys(ACTIONS_REMEDIATION).map((a) => [a, () => Promise.resolve({ ok: false, detail: 'panne injectée' })]),
);
const panne = (ressource: string, region: string, domaine: string, domaineEnPanne = false) =>
  signalerPanne(pool, { ressource, region, domaine, domaineEnPanne }, deps);
const repare = (ressource: string, action = 'redemarrer_instance') =>
  remedier(pool, { ressource, action, acteur: 'boucle' }, toujoursOk, deps);
const issue = (r: Awaited<ReturnType<typeof repare>>): string => (r.statut === 'refusee' ? r.code : r.statut);

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
}, 120_000);
afterAll(async () => {
  await fermer();
}, 60_000);

describe('AUT-09 — la pause de 10 minutes après escalade vaut 600 000 ms', () => {
  it('AUT-09 : la reprise est refusée 1 ms avant 600 000 ms, permise à 600 000 ms ; la date de fin de pause est posée à +600 000 ms', async () => {
    await panne('p-1', 'region-pause', 'd1');
    const t0 = maintenant.getTime();
    for (let i = 0; i < 3; i++)
      await remedier(pool, { ressource: 'p-1', action: 'redemarrer_instance', acteur: 'b' }, toujoursKo, deps);
    const l = await proprietaire.query<{ etat: string; pause_jusqua: Date }>(
      "SELECT etat, pause_jusqua FROM remediation_ressources WHERE ressource = 'p-1'",
    );
    expect(l.rows[0]?.etat).toBe('ESCALADEE');
    expect(l.rows[0]?.pause_jusqua.getTime()).toBe(t0 + 600_000);
    avance(599_999);
    await expect(rearmerRessource(pool, 'p-1', 'operateur-1', deps)).rejects.toMatchObject({ code: 'PAUSE_EN_COURS' });
    avance(1);
    await rearmerRessource(pool, 'p-1', 'operateur-1', deps);
    const e = await proprietaire.query("SELECT etat, tentatives FROM remediation_ressources WHERE ressource = 'p-1'");
    expect(e.rows[0]).toEqual({ etat: 'EN_PANNE', tentatives: 0 });
  });
});

describe('E-05 pt 3 — fenêtre du disjoncteur : 10 minutes, ni plus ni moins', () => {
  it('E-05 AUT-09 : deux domaines touchés à 11 min d’écart ne gèlent pas ; à 9 min d’écart, ils gèlent', async () => {
    await panne('w-a1', 'region-w11', 'noeud-1', true);
    avance(11 * MIN);
    const espace = await panne('w-b1', 'region-w11', 'noeud-2', true);
    expect(espace.disjoncteurOuvert).toBe(false);
    expect(issue(await repare('w-a1'))).toBe('reussie');
    await panne('w-a2', 'region-w9', 'noeud-1', true);
    avance(9 * MIN);
    const proche = await panne('w-b2', 'region-w9', 'noeud-2', true);
    expect(proche.disjoncteurOuvert).toBe(true);
    expect(issue(await repare('w-a2'))).toBe('DISJONCTEUR_OUVERT');
  });

  it('E-05 AUT-09 : 12 actions hors domaines en panne réparties en deux salves espacées de plus de 10 min ne gèlent pas', async () => {
    for (let i = 0; i < 12; i++) await panne(`r-${String(i)}`, 'region-salves', 'noeud-sain');
    const issues: string[] = [];
    for (let i = 0; i < 6; i++) issues.push(issue(await repare(`r-${String(i)}`)));
    avance(11 * MIN);
    for (let i = 6; i < 12; i++) issues.push(issue(await repare(`r-${String(i)}`)));
    expect(issues).toEqual(Array.from({ length: 12 }, () => 'reussie'));
    const dj = await proprietaire.query<{ etat: string }>(
      "SELECT etat FROM remediation_disjoncteur WHERE region = 'region-salves'",
    );
    expect(dj.rows[0]?.etat).toBe('FERME');
  });

  it('E-05 AUT-09 : 11 actions en 6 min (dans la fenêtre de 10 min) gèlent à la 11e : la fenêtre n’est pas plus courte', async () => {
    for (let i = 0; i < 11; i++) await panne(`c-${String(i)}`, 'region-courte', 'noeud-sain');
    const issues: string[] = [];
    for (let i = 0; i < 6; i++) issues.push(issue(await repare(`c-${String(i)}`)));
    avance(6 * MIN);
    for (let i = 6; i < 11; i++) issues.push(issue(await repare(`c-${String(i)}`)));
    expect(issues.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 'reussie'));
    expect(issues[10]).toBe('DISJONCTEUR_OUVERT');
  });
});

describe('E-05 pt 4 — démarrage à froid : seules les relances, action par action', () => {
  // Table attendue écrite en littéral : vrai = relance pure, permise ; faux = refusée pendant les 60 min.
  const ATTENDU: Readonly<Record<string, boolean>> = {
    redemarrer_instance: true,
    replacer_sur_autre_noeud: false,
    cordonner_noeud: false,
    redemarrer_service_systeme: true,
    renouveler_certificat: false,
    relancer_tache: true,
  };
  it('E-05 ENG-14 : la liste v1 compte exactement six actions, celles de la table attendue', () => {
    expect(Object.keys(ACTIONS_REMEDIATION).sort()).toEqual(Object.keys(ATTENDU).sort());
    expect(Object.fromEntries(Object.entries(ACTIONS_REMEDIATION).map(([k, v]) => [k, v.relance]))).toEqual(ATTENDU);
  });

  it.each(Object.entries(ATTENDU))(
    'E-05 AUT-09 pt 4 : en démarrage à froid, %s est %s (true = acceptée, false = DEMARRAGE_A_FROID)',
    async (action, permise) => {
      const region = `region-froid-${action}`;
      await signalerRetourEnergie(pool, region, 'supervision', deps);
      await panne(`fr-${action}`, region, 'noeud-1');
      appels.length = 0;
      const r = await repare(`fr-${action}`, action);
      if (permise) {
        expect(r).toMatchObject({ statut: 'reussie' });
        expect(appels).toEqual([`${action}:fr-${action}`]);
      } else {
        expect(r).toEqual({ statut: 'refusee', code: 'DEMARRAGE_A_FROID' });
        expect(appels).toEqual([]);
      }
    },
  );

  it('E-05 AUT-09 pt 4 : la fin des 60 min rouvre toutes les actions (renouveler_certificat devient permise)', async () => {
    await signalerRetourEnergie(pool, 'region-froid-fin', 'supervision', deps);
    await panne('fin-1', 'region-froid-fin', 'noeud-1');
    expect(issue(await repare('fin-1', 'renouveler_certificat'))).toBe('DEMARRAGE_A_FROID');
    avance(3_600_001);
    expect(issue(await repare('fin-1', 'renouveler_certificat'))).toBe('reussie');
  });
});

describe('AUT-09 AUT-10 — le disjoncteur ouvert gèle directement la mise à l’échelle', () => {
  const candidat = {
    id: 'app-gel',
    classe: 'argent' as const,
    instances: 1,
    cible: 3,
    minimum: 1,
    quota: 3,
    memoireOctets: 100,
    cpuMillicoeurs: 100,
  };
  const large = { memoireOctets: 10_000, cpuMillicoeurs: 10_000 };

  it('AUT-09 AUT-10 : état OUVERT posé en base (sans signalerPanne) : aucune instance posée, aucune action « echelle » journalisée ; FERME : appliquée', async () => {
    await proprietaire.query(
      "INSERT INTO remediation_disjoncteur (region, etat, ouvert_le, motif) VALUES ('region-gel', 'OUVERT', $1, 'posé par l’essai')",
      [maintenant],
    );
    const posees: [string, number][] = [];
    const appliquer = (id: string, n: number): Promise<void> => {
      posees.push([id, n]);
      return Promise.resolve();
    };
    const gele = await mettreAEchelle(
      pool,
      { region: 'region-gel', acteur: 'echelle', candidats: [candidat], restante: large },
      appliquer,
      deps,
    );
    expect(gele).toEqual([
      { id: 'app-gel', de: 1, vers: 3, motif: 'monter', applique: false, refus: 'DISJONCTEUR_OUVERT' },
    ]);
    expect(posees).toEqual([]);
    const n = await proprietaire.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM remediation_actions WHERE famille = 'echelle' AND region = 'region-gel'",
    );
    expect(n.rows[0]?.n).toBe(0);
    // Contre-épreuve : la même demande sur une région dont le disjoncteur est fermé s'applique.
    const libre = await mettreAEchelle(
      pool,
      { region: 'region-libre', acteur: 'echelle', candidats: [candidat], restante: large },
      appliquer,
      deps,
    );
    expect(libre[0]).toMatchObject({ applique: true, vers: 3 });
    expect(posees).toEqual([['app-gel', 3]]);
  });
});
