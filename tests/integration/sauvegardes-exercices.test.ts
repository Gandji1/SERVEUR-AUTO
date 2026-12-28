/**
 * T3-04 — TST-22 (partie logicielle) : restauration automatique d'un échantillon chaque semaine, de chaque classe chaque
 * mois, exercice de perte d'un site chaque semestre, alerte si manqué ou échoué (BAK-06). Banc : PostgreSQL 18.6 RÉEL
 * (sauvegarde pg_dump, restauration isolée, comparaison des données restaurées), age RÉEL, horloge injectée.
 * NON VÉRIFIÉ : la reconstruction d'un site sur machines vierges dans le RTO (TST-22, matériel) : seul l'enregistrement
 * de son résultat et l'alerte de défaut sont éprouvés ici.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { sauvegarder, type Sujet } from '../../apps/api/src/domaine/sauvegardes.js';
import {
  alerterManques,
  bornesPeriode,
  enregistrerExercicePerteDeSite,
  executerExercice,
  periodeDe,
  planifierExercices,
  sauvegardeValidee,
  semaineIso,
  tailleEchantillon,
  type MoteurExercices,
} from '../../apps/api/src/domaine/sauvegardes-exercices.js';
import {
  demarrerExercices,
  tourExercices,
  VERROU_EXERCICES,
} from '../../apps/api/src/domaine/sauvegardes-exercices-fond.js';
import {
  sourcePostgresqlVerifiable,
  type SourceVerifiable,
} from '../../apps/api/src/domaine/sauvegardes-restauration.js';
import { executerLocal, type Executeur } from '../../apps/api/src/domaine/sauvegardes-sources.js';
import { baseDeTest } from './base.js';
import { creerApplicationEtat, DepotMemoire, genererCles, SourcesMemoire } from './sauvegardes-banc.js';
import { pause, retirer } from './sauvegardes-restauration-banc.js';

const PG = `h11-ex-${String(process.pid)}-pg`;
const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
const section = /\[postgresql\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
const IMAGE_PG = `${section?.[1] ?? ''}@${section?.[2] ?? ''}`;
const cles = genererCles();
const pgExec: Executeur = {
  executer: (argv, entree) => executerLocal(['docker', 'exec', '-i', '-e', 'PGUSER=postgres', PG, ...argv], entree),
};
const sql = async (base: string, requete: string): Promise<string> =>
  new TextDecoder().decode(await pgExec.executer(['psql', '-X', '-qAt', '-d', base, '-c', requete])).trim();
const basesIso = async (): Promise<string[]> =>
  (await sql('postgres', "SELECT datname FROM pg_database WHERE datname LIKE 'iso_%'")).split('\n').filter(Boolean);

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let horloge = new Date('2026-03-02T08:00:00Z'); // lundi, semaine 2026-W10
const alertes: { niveau: string; message: string }[] = [];
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
const verifiables = new Map<string, SourceVerifiable>();
const app: Record<string, string> = {};
const sauv: Record<string, string> = {};
let verifFausse = false;

const moteur = (o: Partial<MoteurExercices> = {}): MoteurExercices => ({
  pool,
  depot,
  chiffreur: new ChiffreurAge(),
  destinataire: cles.destinataire,
  identite: () => Promise.resolve(cles.identite),
  sources,
  maintenant: () => horloge,
  alerter: (niveau, message) => alertes.push({ niveau, message }),
  verifiables: {
    pour: (s) => {
      const v = verifiables.get(s);
      if (v === undefined || !verifFausse) return Promise.resolve(v);
      return Promise.resolve({
        ...v,
        verifier: (e) => Promise.resolve({ element: e.nom, conforme: false, detail: 'écart injecté' }),
      });
    },
  },
  fractionEchantillon: 0.34,
  sites: ['paris'],
  ...o,
});
const exercices = async (
  type?: string,
): Promise<{ type: string; periode: string; etat: string; sujet: string; classe: string | null }[]> =>
  (
    await pool.query(
      'SELECT type, periode, etat, sujet, classe FROM exercices_restauration WHERE ($1::text IS NULL OR type = $1) ORDER BY debut, id',
      [type ?? null],
    )
  ).rows as never;

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  retirer(PG);
  execFileSync('docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    PG,
    IMAGE_PG,
    'bash',
    '-c',
    'initdb -D /tmp/d -U postgres --auth=trust --encoding=UTF8 --locale=C >/dev/null && exec postgres -D /tmp/d -c listen_addresses=localhost',
  ]);
  for (let i = 0; i < 60; i++) {
    try {
      await pgExec.executer(['pg_isready', '-h', 'localhost']);
      break;
    } catch {
      await pause(1000);
    }
  }
  const c = await proprietaire.connect();
  try {
    await c.query('SET session_replication_role = replica');
    for (const [nom, classe] of [
      ['a', 'bronze'],
      ['b', 'argent'],
      ['c', 'or'],
    ] as const) {
      app[nom] = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
      await c.query('UPDATE applications SET classe = $2 WHERE id = $1', [app[nom], classe]);
      await sql('postgres', `CREATE DATABASE app_${nom}`);
      await sql(`app_${nom}`, 'CREATE TABLE t (id int PRIMARY KEY, v text)');
      await sql(`app_${nom}`, `INSERT INTO t SELECT g, '${nom}-' || g FROM generate_series(1, 100) g`);
      const v = sourcePostgresqlVerifiable(pgExec, [`app_${nom}`]);
      verifiables.set(`application:${app[nom]}`, v);
      sources.parSujet.set(`application:${app[nom]}`, v);
      sauv[nom] = (
        await sauvegarder(moteur(), `application:${app[nom]}` as Sujet, { declencheur: 'manuelle', auteur: 'essai' })
      ).id;
    }
  } finally {
    c.release();
  }
}, 240_000);
afterAll(async () => {
  retirer(PG);
  await fermer();
});

describe('BAK-06 — périodes', () => {
  it('BAK-06 : semaine ISO, mois, semestre et bornes (UTC)', () => {
    expect(semaineIso(new Date('2026-01-01T00:00:00Z'))).toBe('2026-W01');
    expect(semaineIso(new Date('2025-12-29T00:00:00Z'))).toBe('2026-W01');
    expect(semaineIso(new Date('2027-01-03T23:59:59Z'))).toBe('2026-W53');
    expect(periodeDe('classe_mensuelle', new Date('2026-12-31T23:59:59Z'))).toBe('2026-12');
    expect(periodeDe('perte_de_site', new Date('2026-06-30T23:59:59Z'))).toBe('2026-S1');
    expect(periodeDe('perte_de_site', new Date('2026-07-01T00:00:00Z'))).toBe('2026-S2');
    expect(bornesPeriode('2026-W10')).toEqual({
      debut: new Date('2026-03-02T00:00:00Z'),
      fin: new Date('2026-03-09T00:00:00Z'),
    });
    expect(bornesPeriode('2026-S2').fin).toEqual(new Date('2027-01-01T00:00:00Z'));
    expect(tailleEchantillon(0, 0.1)).toBe(0);
    expect(tailleEchantillon(3, 0.1)).toBe(1);
    expect(tailleEchantillon(25, 0.1)).toBe(3);
  });
});

describe('TST-22 — exercices automatiques de restauration (BAK-06)', () => {
  it('BAK-06 TST-22 : sans exercice enregistré, aucune période passée n’alerte (pas de fausse alerte à la mise en service)', async () => {
    expect(await alerterManques(moteur())).toEqual([]);
  });

  it('BAK-06 TST-22 : le système tourne depuis plus d’une période sans AUCUN exercice : alerte (une fois par semaine), référence = première sauvegarde réussie', async () => {
    alertes.length = 0;
    // Les sauvegardes d'essai datent du 2 mars 08:00 : sept jours plus tard, rien n'est encore dû.
    horloge = new Date('2026-03-09T08:00:00Z');
    expect(await alerterManques(moteur())).toEqual([]);
    horloge = new Date('2026-03-12T09:00:00Z');
    const m = moteur();
    expect(await alerterManques(m)).toEqual(['exercice_manque:jamais_execute:2026-W11']);
    expect(alertes.filter((a) => /jamais tourné/.test(a.message)).length).toBe(1);
    expect(await alerterManques(m)).toEqual([]); // INV-07 : une seule alerte pour la semaine
    expect((await exercices()).length).toBe(0); // l'alerte ne fabrique aucun exercice
    horloge = new Date('2026-03-04T09:00:00Z');
    alertes.length = 0;
  });

  it('BAK-06 TST-22 : la semaine, un échantillon est restauré dans un espace isolé, contrôlé, puis retiré ; les jamais restaurées d’abord', async () => {
    horloge = new Date('2026-03-04T09:00:00Z');
    const m = moteur();
    expect(await sauvegardeValidee(m, sauv['a'] ?? '')).toBe(false); // jamais restaurée : non validée
    const b = await planifierExercices(m);
    const hebdo = b.executes.filter((x) => x.etat === 'REUSSI');
    expect(hebdo.length).toBeGreaterThanOrEqual(2);
    const lignes = await exercices('echantillon_hebdomadaire');
    expect(lignes.length).toBe(2); // ceil(3 × 0,34)
    expect(lignes.every((l) => l.periode === '2026-W10' && l.etat === 'REUSSI')).toBe(true);
    // Chaque restauration a été CONTRÔLÉE élément par élément et l'espace isolé est retiré.
    const r = await pool.query<{ resultat: { verifications: { conforme: boolean; detail: string }[] } }>(
      "SELECT resultat FROM exercices_restauration WHERE type = 'echantillon_hebdomadaire'",
    );
    for (const l of r.rows) {
      expect(l.resultat.verifications.length).toBe(1);
      expect(l.resultat.verifications.every((v) => v.conforme)).toBe(true);
      expect(l.resultat.verifications[0]?.detail).toMatch(/données identiques/);
    }
    expect(await basesIso()).toEqual([]);
    // Rejouer le même tour ne refait rien (INV-07).
    const n = (await exercices()).length;
    await planifierExercices(m);
    expect((await exercices()).length).toBe(n);
    // La sauvegarde restaurée est déclarée valide ; une autre non.
    const valides = [];
    for (const k of ['a', 'b', 'c']) valides.push(await sauvegardeValidee(m, sauv[k] ?? ''));
    expect(valides.filter(Boolean).length).toBeGreaterThanOrEqual(2);
  }, 300_000);

  it('BAK-06 TST-22 : chaque mois, une application de CHAQUE classe est restaurée', async () => {
    const mensuels = await exercices('classe_mensuelle');
    expect(mensuels.map((l) => l.classe).sort()).toEqual(['argent', 'bronze', 'or']);
    expect(mensuels.every((l) => l.periode === '2026-03' && l.etat === 'REUSSI')).toBe(true);
  });

  it('BAK-06 TST-22 : la semaine suivante, la rotation reprend par le sujet restauré le plus anciennement', async () => {
    horloge = new Date('2026-03-10T09:00:00Z'); // W11
    const plusAncien = await pool.query<{ sujet: string }>(
      "SELECT sujet FROM exercices_restauration WHERE etat = 'REUSSI' GROUP BY sujet ORDER BY max(fin) LIMIT 1",
    );
    await planifierExercices(moteur());
    const w11 = (await exercices('echantillon_hebdomadaire')).filter((l) => l.periode === '2026-W11');
    expect(w11.length).toBe(2);
    expect(w11.map((l) => l.sujet)).toContain(plusAncien.rows[0]?.sujet);
    for (const k of ['a', 'b', 'c']) expect(await sauvegardeValidee(moteur(), sauv[k] ?? '')).toBe(true);
  }, 300_000);

  it('BAK-06 TST-22 : un exercice qui échoue (sauvegarde altérée) est alerté UNE fois et la sauvegarde n’est pas validée', async () => {
    horloge = new Date('2026-03-18T09:00:00Z'); // W12
    alertes.length = 0;
    const nouvelle = (
      await sauvegarder(moteur(), `application:${app['a'] ?? ''}` as Sujet, {
        declencheur: 'manuelle',
        auteur: 'essai',
      })
    ).id;
    const l = await pool.query<{ cle_depot: string }>(
      'SELECT cle_depot FROM elements_sauvegarde WHERE sauvegarde_id = $1',
      [nouvelle],
    );
    const cle = l.rows[0]?.cle_depot ?? '';
    const o = depot.objets.get(cle) ?? new Uint8Array();
    const alteree = o.slice();
    alteree[alteree.length - 3] = (alteree[alteree.length - 3] ?? 0) ^ 0xff;
    depot.objets.set(cle, alteree);
    const m = moteur();
    const b = await executerExercice(m, {
      type: 'echantillon_hebdomadaire',
      periode: '2026-W12',
      sujet: `application:${app['a'] ?? ''}` as Sujet,
      sauvegardeId: nouvelle,
    });
    expect(b.etat).toBe('ECHEC');
    expect(await sauvegardeValidee(m, nouvelle)).toBe(false);
    const ex = await pool.query<{ erreur_code: string }>(
      'SELECT erreur_code FROM exercices_restauration WHERE sauvegarde_id = $1',
      [nouvelle],
    );
    expect(ex.rows[0]?.erreur_code).toBe('BACKUP_CORRUPTED');
    expect(alertes.filter((a) => /exercice de restauration échoué/.test(a.message)).length).toBe(1);
    expect(await basesIso()).toEqual([]);
  }, 120_000);

  it('BAK-06 TST-22 : une restauration non conforme (contrôle des données en écart) est un ÉCHEC alerté, jamais un succès', async () => {
    alertes.length = 0;
    verifFausse = true;
    try {
      const b = await executerExercice(moteur(), {
        type: 'echantillon_hebdomadaire',
        periode: '2026-W12',
        sujet: `application:${app['b'] ?? ''}` as Sujet,
        sauvegardeId: sauv['b'] ?? '',
      });
      expect(b.etat).toBe('ECHEC');
    } finally {
      verifFausse = false;
    }
    const ex = await pool.query<{ erreur_code: string }>(
      "SELECT erreur_code FROM exercices_restauration WHERE periode = '2026-W12' AND sujet = $1 AND etat = 'ECHEC'",
      [`application:${app['b'] ?? ''}`],
    );
    expect(ex.rows[0]?.erreur_code).toBe('RESTORE_NON_CONFORME');
    expect(alertes.filter((a) => /non conforme/.test(a.message)).length).toBe(1);
    expect(await basesIso()).toEqual([]);
  }, 120_000);

  it('BAK-06 TST-22 : une semaine close sans exercice réussi alerte une fois (tâche arrêtée), puis plus', async () => {
    horloge = new Date('2026-04-08T09:00:00Z'); // W15 : W14 n'a eu aucun exercice
    alertes.length = 0;
    const m = moteur();
    const premiere = await alerterManques(m);
    expect(premiere).toContain('exercice_manque:echantillon_hebdomadaire:2026-W14');
    expect(alertes.some((a) => /semaine 2026-W14/.test(a.message))).toBe(true);
    expect(await alerterManques(m)).toEqual([]);
  });

  it('BAK-06 TST-22 : un mois clos sans restauration de classe alerte par classe', async () => {
    horloge = new Date('2026-05-05T09:00:00Z'); // avril entièrement sans exercice
    const emises = await alerterManques(moteur());
    expect(emises.filter((c) => c.startsWith('exercice_manque:classe_mensuelle:2026-04:')).sort()).toEqual([
      'exercice_manque:classe_mensuelle:2026-04:argent',
      'exercice_manque:classe_mensuelle:2026-04:bronze',
      'exercice_manque:classe_mensuelle:2026-04:or',
    ]);
    // Mars avait été exercé pour chaque classe : aucune alerte pour mars.
    expect(emises.some((c) => c.includes('2026-03'))).toBe(false);
  });

  it('BAK-06 TST-22 : l’exercice de perte d’un site est ENREGISTRÉ (durée, RTO, preuve) ; un semestre sans exercice réussi alerte', async () => {
    horloge = new Date('2026-07-02T09:00:00Z');
    alertes.length = 0;
    const m = moteur();
    // S1 contient la mise en service des exercices (premier exercice en mars) : il n'est pas exigé.
    expect(await alerterManques(m)).not.toContain('exercice_manque:perte_de_site:2026-S1:paris');
    // Un exercice qui dépasse le RTO est un ÉCHEC, même déclaré réussi : l'enregistrement ne dit pas plus que la mesure.
    const trop = await enregistrerExercicePerteDeSite(m, {
      site: 'paris',
      debut: new Date('2026-07-03T08:00:00Z'),
      fin: new Date('2026-07-04T10:00:00Z'),
      rtoSecondes: 24 * 3600,
      preuve: 'preuves/exercice-paris-2026-s2.sig',
      reussi: true,
      auteur: 'essai',
    });
    expect(trop.etat).toBe('ECHEC');
    expect(alertes.some((a) => /perte du site paris non réussi/.test(a.message))).toBe(true);
    // S2 se termine sans exercice réussi : alerte, une seule fois.
    horloge = new Date('2027-01-05T09:00:00Z');
    expect(await alerterManques(m)).toContain('exercice_manque:perte_de_site:2026-S2:paris');
    expect(await alerterManques(m)).not.toContain('exercice_manque:perte_de_site:2026-S2:paris');
    // S1 2027 : exercice réussi (12 h pour un RTO de 24 h) enregistré ; le semestre suivant ne lui reproche rien.
    const bon = await enregistrerExercicePerteDeSite(m, {
      site: 'paris',
      debut: new Date('2027-02-10T08:00:00Z'),
      fin: new Date('2027-02-10T20:00:00Z'),
      rtoSecondes: 24 * 3600,
      preuve: 'preuves/exercice-paris-2027-s1.sig',
      reussi: true,
      auteur: 'essai',
    });
    expect(bon.etat).toBe('REUSSI');
    horloge = new Date('2027-07-02T09:00:00Z');
    expect(await alerterManques(m)).not.toContain('exercice_manque:perte_de_site:2027-S1:paris');
  });

  it('BAK-06 TST-22 : l’enregistrement d’un exercice de perte de site exige RTO et preuve fournis (aucune valeur par défaut inventée)', async () => {
    const m = moteur();
    const base = {
      site: 'paris',
      debut: new Date('2029-02-10T08:00:00Z'),
      fin: new Date('2029-02-10T10:00:00Z'),
      rtoSecondes: 86_400,
      preuve: 'preuves/x.sig',
      reussi: true,
      auteur: 'essai',
    };
    const avant = (await exercices('perte_de_site')).length;
    for (const [nom, o] of [
      ['RTO absent', { ...base, rtoSecondes: undefined }],
      ['RTO nul', { ...base, rtoSecondes: 0 }],
      ['RTO non fini', { ...base, rtoSecondes: Number.NaN }],
      ['preuve absente', { ...base, preuve: undefined }],
      ['preuve vide', { ...base, preuve: '' }],
    ] as const)
      await expect(enregistrerExercicePerteDeSite(m, o as never), nom).rejects.toMatchObject({
        code: 'EXERCICE_INVALIDE',
      });
    expect((await exercices('perte_de_site')).length).toBe(avant);
  });

  it('BAK-06 TST-22 : la base refuse de réécrire ou d’effacer un exercice (preuve non falsifiable)', async () => {
    await expect(
      pool.query("UPDATE exercices_restauration SET etat = 'ECHEC', erreur_code = 'X_X_X' WHERE etat = 'REUSSI'"),
    ).rejects.toThrow();
    await expect(pool.query('DELETE FROM exercices_restauration')).rejects.toThrow();
  });

  it('BAK-06 TST-22 : parc plus grand que l’échantillon, sans exercice mensuel intermédiaire : la rotation reprend par le sujet restauré le plus anciennement', async () => {
    // Mois propre à cet essai : l'historique est posé par des exercices mensuels datés (un par classe), puis la
    // semaine suivante du MÊME mois (aucun exercice mensuel dû) ne restaure qu'UN sujet sur trois.
    const classes: Record<string, string> = { bronze: 'a', argent: 'b', or: 'c' };
    horloge = new Date('2028-03-01T06:00:00Z');
    for (const k of ['a', 'b', 'c'])
      await sauvegarder(moteur(), `application:${app[k] ?? ''}` as Sujet, { declencheur: 'manuelle', auteur: 'essai' });
    const derniere = async (k: string): Promise<string> =>
      (
        await pool.query<{ id: string }>(
          "SELECT id FROM sauvegardes WHERE sujet = $1 AND etat = 'REUSSIE' ORDER BY fin DESC, id DESC LIMIT 1",
          [`application:${app[k] ?? ''}`],
        )
      ).rows[0]?.id ?? '';
    // Ordre de restauration INVERSE de l'ordre des sujets : un tri figé par sujet choisirait l'autre extrémité.
    const parSujet = ['a', 'b', 'c'].sort((x, y) => ((app[x] ?? '') < (app[y] ?? '') ? -1 : 1));
    const ordreHistorique = [...parSujet].reverse(); // le premier restauré est le plus ancien
    let heure = 7;
    for (const k of ordreHistorique) {
      horloge = new Date(`2028-03-01T${String(heure++).padStart(2, '0')}:00:00Z`);
      const classe = Object.keys(classes).find((c) => classes[c] === k) as 'bronze' | 'argent' | 'or';
      const b = await executerExercice(moteur(), {
        type: 'classe_mensuelle',
        periode: '2028-03',
        classe,
        sujet: `application:${app[k] ?? ''}` as Sujet,
        sauvegardeId: await derniere(k),
      });
      expect(b.etat).toBe('REUSSI');
    }
    const plusAncien = `application:${app[ordreHistorique[0] ?? ''] ?? ''}`;
    const premierDuTri = `application:${app[parSujet[0] ?? ''] ?? ''}`;
    expect(plusAncien).not.toBe(premierDuTri); // le scénario départage la rotation d'un tri figé
    horloge = new Date('2028-03-14T09:00:00Z'); // semaine W11 de 2028, même mois : aucun exercice mensuel dû
    const avant = (await exercices()).length;
    await planifierExercices(moteur({ fractionEchantillon: 0.2 }));
    const nouveaux = (await exercices()).slice(avant);
    expect(nouveaux.map((l) => l.type)).toEqual(['echantillon_hebdomadaire']);
    expect(nouveaux.map((l) => l.sujet)).toEqual([plusAncien]);
    // Semaine suivante : le suivant dans l'ordre d'ancienneté (la rotation avance).
    horloge = new Date('2028-03-21T09:00:00Z');
    await planifierExercices(moteur({ fractionEchantillon: 0.2 }));
    const suivants = (await exercices()).slice(avant + 1);
    expect(suivants.map((l) => l.sujet)).toEqual([`application:${app[ordreHistorique[1] ?? ''] ?? ''}`]);
  }, 300_000);

  it('BAK-06 TST-22 : la tâche de fond ne tourne qu’un tour à la fois dans la plateforme ; intervalle borné', async () => {
    const c = await pool.connect();
    try {
      await c.query('SELECT pg_advisory_lock($1)', [VERROU_EXERCICES]);
      expect(await tourExercices(moteur())).toBeNull();
      await c.query('SELECT pg_advisory_unlock($1)', [VERROU_EXERCICES]);
    } finally {
      c.release();
    }
    horloge = new Date('2027-01-05T09:00:00Z');
    const bilan = await tourExercices(moteur());
    expect(bilan).not.toBeNull();
    expect(() => demarrerExercices(moteur(), 10)).toThrow(/intervalle invalide/);
    const arret = demarrerExercices(moteur(), 3_600_000);
    await arret();
  }, 300_000);
});
