/**
 * T3-08 — démarrage à froid après coupure totale : ordonnancement (AUT-02, CLU-20), étalement (AUT-06), cibles (AUT-07), régime
 * de 60 minutes d'E-05 (cordon refusé), repli de Shamir journalisé (AUT-05, SEC-14). Banc : PostgreSQL 18.6 RÉEL (cycles, traces,
 * journal d'audit, remédiation) ; le monde est SIMULÉ par des ports à horloge virtuelle (durées de mise en service ÉCRITES dans le
 * test, sans source TDR) : ces essais prouvent la LOGIQUE d'ordonnancement, pas la durée d'un démarrage réel. Les essais sur la
 * grappe k3d (tests/grappe/demarrage-froid.test.ts) et le matériel (onduleur, TPM, Tang, BMC) sont à part ; matériel : NON VÉRIFIÉ.
 * Mutations jouées (infra/demarrage/mutations.sh) : ordre des dépendances ignoré, étalement supprimé, chronomètre non posé,
 * relance illimitée, énergie ignorée, verdict complaisant, repli à moins de 3 parts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CIBLE_PARTIELLE_MS,
  DELAI_SONDE_MS,
  PAS_MS,
  demarrerAFroid,
  lireDernierCycle,
  ordreTopologique,
  verdictCibles,
  type BilanDemarrage,
  type ClasseApp,
  type GrapheDemarrage,
  type PortesDemarrage,
} from '../../apps/api/src/domaine/demarrage-froid.js';
import {
  creerRepli,
  renouvelerRepli,
  reposARenouveler,
  utiliserRepli,
} from '../../apps/api/src/domaine/deverrouillage.js';
import { remedier, signalerPanne, type Deps, type Executants } from '../../apps/api/src/domaine/remediation.js';
import { baseDeTest } from './base.js';

const R = new URL('../../', import.meta.url).pathname;
const graphe = parse(readFileSync(join(R, 'infra/socle/demarrage.yaml'), 'utf8')) as GrapheDemarrage;
const S = 1000;
const MIN = 60 * S;
const T_DEPART = Date.parse('2027-03-01T10:00:00Z');
/** Valeurs d'essai (décision MOA en attente : délai entre deux mises sous tension). */
const DELAI_S = 60;

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let region = 0;

/** Durées de mise en service ÉCRITES (secondes) : non issues du TDR. */
const DUREE_S: Record<string, number> = {
  energie: 0,
  reseau: 10,
  'socle.temps': 60,
  'socle.dns': 60,
  'socle.tang': 60,
  'socle.miroir-images': 60,
  'socle.miroir-forgejo': 60,
  'socle.miroir-paquets': 60,
  'socle.step-ca-intermediaire': 60,
  deverrouillage: 90,
  etcd: 120,
  longhorn: 180,
  bases: 240,
  'stockage-objet': 120,
  admission: 60,
  'plan-de-controle': 60,
  passerelles: 30,
  'applications.or': 0,
  'applications.argent': 0,
  'applications.bronze': 0,
  'applications.statique': 0,
};
const MACHINES: Record<string, string[]> = {
  'socle.temps': ['socle-a', 'socle-b'],
  deverrouillage: ['n1', 'n2', 'n3', 'n4'],
};

interface Monde {
  t: number;
  niveaux: (t: number) => 0 | 1 | 2;
  durees: Record<string, number>;
  /** Application → délai de mise en service en secondes (null : jamais). */
  apps: Record<ClasseApp, Record<string, number | null>>;
  /** Étapes qui ne deviennent jamais vertes. */
  mortes: Set<string>;
  /** Une étape verte seulement après N relances. */
  relancesRequises: Record<string, number>;
  journal: { appel: string; t: number; niveau: number }[];
}
const monde = (surcharge: Partial<Monde> = {}): Monde => ({
  t: T_DEPART,
  niveaux: () => 0,
  durees: DUREE_S,
  apps: {
    or: { 'or-1': 120, 'or-2': 120 },
    argent: { 'ar-1': 120, 'ar-2': 120 },
    bronze: { 'br-1': 120 },
    statique: { 'st-1': 60 },
  },
  mortes: new Set(),
  relancesRequises: {},
  journal: [],
  ...surcharge,
});

function ports(m: Monde, extra: Partial<PortesDemarrage> = {}): PortesDemarrage {
  const demarre = new Map<string, number>();
  const relances = new Map<string, number>();
  const cle = (e: string, u: string): string => `${e}|${u}`;
  const note = (appel: string): void => {
    m.journal.push({ appel, t: m.t, niveau: m.niveaux(m.t) });
  };
  return {
    horloge: () => m.t,
    pause: (ms) => {
      m.t += ms;
      return Promise.resolve();
    },
    niveauEnergie: () => Promise.resolve(m.niveaux(m.t)),
    noeudsDe: (e) => MACHINES[e] ?? [],
    alimenter: (n) => {
      note(`alimenter:${n}`);
      return Promise.resolve();
    },
    demarrer: (e) => {
      note(`demarrer:${e}`);
      demarre.set(cle(e, ''), m.t);
      return Promise.resolve();
    },
    relancer: (e, u) => {
      note(`relancer:${e}${u === '' ? '' : `/${u}`}`);
      relances.set(cle(e, u), (relances.get(cle(e, u)) ?? 0) + 1);
      // Une relance d'étape repart de zéro ; une application lente garde sa mise en route d'origine (monde d'essai).
      if (u === '') demarre.set(cle(e, u), m.t);
      return Promise.resolve();
    },
    enService: (e, u) => {
      if (u === '') {
        if (m.mortes.has(e)) return Promise.resolve(false);
        const requises = m.relancesRequises[e] ?? 0;
        if ((relances.get(cle(e, '')) ?? 0) < requises) return Promise.resolve(false);
        return Promise.resolve(m.t >= (demarre.get(cle(e, '')) ?? Infinity) + (m.durees[e] ?? 0) * S);
      }
      const classe = /^applications\.(.+)$/.exec(e)?.[1] as ClasseApp;
      const d = m.apps[classe][u];
      if (d === null || d === undefined) return Promise.resolve(false);
      const base = demarre.get(cle(e, u)) ?? demarre.get(cle(e, '')) ?? Infinity;
      return Promise.resolve(m.t >= base + d * S);
    },
    applications: (c) => Promise.resolve(Object.keys(m.apps[c])),
    prioritaire: (c) => c === 'or' || c === 'argent',
    ...extra,
  };
}

const alertes: { niveau: string; message: string }[] = [];
const emettre: Deps['emettre'] = (niveau, message) => {
  alertes.push({ niveau, message });
};
const lancer = (m: Monde, extra: Partial<PortesDemarrage> = {}): Promise<BilanDemarrage> =>
  demarrerAFroid(pool, ports(m, extra), {
    region: `region-df-${String(++region)}`,
    auteur: 'systeme:demarrage',
    graphe,
    emettre,
  });

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  await proprietaire.query(
    `INSERT INTO delestage_configuration (seuil_reduction_pourcent, seuil_arret_pourcent, hysteresis_pourcent, delai_demarrage_secondes)
     VALUES (40, 20, 5, ${String(DELAI_S)})`,
  );
}, 120_000);
afterAll(async () => {
  await fermer();
}, 60_000);

interface LigneTrace {
  etape: string;
  unite: string;
  classe: string | null;
  demarre: number | null;
  service: number | null;
  resultat: string;
}
const traces = async (cycle: string | null): Promise<LigneTrace[]> =>
  (
    await proprietaire.query<{
      etape: string;
      unite: string;
      classe: string | null;
      demarre: string | null;
      service: string | null;
      resultat: string;
    }>(
      `SELECT etape, unite, classe, (EXTRACT(EPOCH FROM demarre_le) * 1000)::bigint::text AS demarre,
              (EXTRACT(EPOCH FROM en_service_le) * 1000)::bigint::text AS service, resultat
         FROM demarrage_froid_traces WHERE cycle = $1 ORDER BY demarre_le, etape`,
      [cycle],
    )
  ).rows.map((l) => ({
    ...l,
    demarre: l.demarre === null ? null : Number(l.demarre),
    service: l.service === null ? null : Number(l.service),
  }));

describe('AUT-02 CLU-20 — le démarrage suit le graphe : une étape après ses dépendances', () => {
  it('AUT-02 : le graphe de démarrage du site est sans cycle et porte les 21 étapes (témoin de cycle)', () => {
    expect(ordreTopologique(graphe.noeuds)).toHaveLength(Object.keys(graphe.noeuds).length);
    expect(() => ordreTopologique({ a: { couche: 'x', depend: ['b'] }, b: { couche: 'x', depend: ['a'] } })).toThrow(
      /cycle/,
    );
  });

  it('CLU-20 AUT-02 : chaque étape démarre APRÈS la mise en service de toutes ses dépendances (lu dans la trace en base)', async () => {
    const m = monde();
    const b = await lancer(m);
    expect(b.refus).toEqual([]);
    const t = await traces(b.cycle);
    const etapes = t.filter((l) => l.unite === '' && l.etape !== 'alimenter');
    expect(etapes.map((l) => l.etape).sort()).toEqual(Object.keys(graphe.noeuds).sort());
    for (const [nom, def] of Object.entries(graphe.noeuds)) {
      const x = etapes.find((l) => l.etape === nom);
      expect(x?.resultat, nom).toBe('en_service');
      for (const d of def.depend) {
        const dep = etapes.find((l) => l.etape === d);
        expect(x?.demarre ?? 0, `${nom} après ${d}`).toBeGreaterThanOrEqual(dep?.service ?? Infinity);
      }
    }
    // L'ordre des appels aux actionneurs est lui aussi celui du graphe (déverrouillage avant etcd, etc.).
    const ordreAppels = m.journal.filter((j) => j.appel.startsWith('demarrer:')).map((j) => j.appel.slice(9));
    for (const [nom, def] of Object.entries(graphe.noeuds))
      for (const d of def.depend)
        expect(ordreAppels.indexOf(d), `${d} avant ${nom}`).toBeLessThan(ordreAppels.indexOf(nom));
    expect(b.actionManuelleRequise).toBe(false);
  });

  it('AUT-02 : une dépendance en échec bloque ses dépendantes (jamais démarrées) et exige un humain, avec alerte', async () => {
    alertes.length = 0;
    const m = monde({ mortes: new Set(['longhorn']) });
    const b = await lancer(m);
    expect(b.etapes['longhorn']).toBe('echec');
    for (const e of ['bases', 'stockage-objet', 'admission', 'plan-de-controle', 'passerelles', 'applications.or'])
      expect(b.etapes[e], e).toBe('bloque');
    expect(m.journal.some((j) => j.appel === 'demarrer:bases')).toBe(false);
    expect(b.actionManuelleRequise).toBe(true);
    // E-05 pt 4 : relances seulement, 3 tentatives au plus (la première mise en route plus 2 relances).
    expect(m.journal.filter((j) => j.appel === 'relancer:longhorn')).toHaveLength(2);
    expect(alertes.some((a) => /longhorn.*escalade/.test(a.message))).toBe(true);
    const c = await proprietaire.query<{ etat: string }>('SELECT etat FROM demarrage_froid_cycles WHERE id = $1', [
      b.cycle,
    ]);
    expect(c.rows[0]?.etat).toBe('ECHEC');
  });

  it('CLU-20 : une étape lente est relancée après le délai de sonde puis passe ; sans aucune action manuelle', async () => {
    const m = monde({ relancesRequises: { etcd: 1 } });
    const b = await lancer(m);
    const relance = m.journal.find((j) => j.appel === 'relancer:etcd');
    const demarre = m.journal.find((j) => j.appel === 'demarrer:etcd');
    expect(relance).toBeDefined();
    expect((relance?.t ?? 0) - (demarre?.t ?? 0)).toBeGreaterThanOrEqual(DELAI_SONDE_MS);
    expect(b.etapes['etcd']).toBe('en_service');
    expect(b.actionManuelleRequise).toBe(false);
  });
});

describe('AUT-07 — lecture du dernier cycle', () => {
  it('AUT-07 : le dernier cycle d’une région rend son état, son verdict et sa trace ; une région sans cycle rend null', async () => {
    const b = await lancer(monde());
    const reg = (
      await proprietaire.query<{ region: string }>('SELECT region FROM demarrage_froid_cycles WHERE id = $1', [b.cycle])
    ).rows[0]?.region as string;
    const c = await lireDernierCycle(pool, reg);
    expect(c?.etat).toBe('TERMINE');
    expect(c?.debut).toBe(new Date(T_DEPART).toISOString());
    expect(c?.etapes.filter((e) => e.unite === '' && e.etape !== 'alimenter')).toHaveLength(21);
    expect((c?.verdict as { ok?: boolean } | null)?.ok).toBe(true);
    expect(await lireDernierCycle(pool, 'region-sans-cycle')).toBeNull();
  });

  it('AUT-07 : un cycle laissé ouvert par un arrêt brutal est clos en échec (interrompu) à la reprise ; un seul cycle ouvert par région', async () => {
    const r = 'region-interrompue';
    await proprietaire.query('INSERT INTO demarrage_froid_cycles (region) VALUES ($1)', [r]);
    await expect(proprietaire.query('INSERT INTO demarrage_froid_cycles (region) VALUES ($1)', [r])).rejects.toThrow(
      /unique/,
    );
    await demarrerAFroid(pool, ports(monde()), { region: r, auteur: 'systeme:demarrage', graphe, emettre });
    const c = await proprietaire.query<{ etat: string }>(
      'SELECT etat FROM demarrage_froid_cycles WHERE region = $1 ORDER BY ouvert_le',
      [r],
    );
    expect(c.rows.map((l) => l.etat)).toEqual(['ECHEC', 'TERMINE']);
  });
});

describe('AUT-06 — démarrage étalé', () => {
  it('AUT-06 : deux machines ne sont jamais alimentées à moins du délai de configuration ; socles d’abord, puis les nœuds', async () => {
    const m = monde();
    const b = await lancer(m);
    const al = b.miseSousTension;
    expect(al.map((a) => a.noeud)).toEqual(['socle-a', 'socle-b', 'n1', 'n2', 'n3', 'n4']);
    for (let i = 1; i < al.length; i++)
      expect((al[i]?.ms ?? 0) - (al[i - 1]?.ms ?? 0), `écart ${String(i)}`).toBeGreaterThanOrEqual(DELAI_S * S);
    // La trace en base porte les mêmes instants.
    const t = (await traces(b.cycle)).filter((l) => l.etape === 'alimenter');
    expect(t.map((l) => l.unite)).toEqual(['socle-a', 'socle-b', 'n1', 'n2', 'n3', 'n4']);
    // Les nœuds de grappe ne sont alimentés qu'une fois le Tang et le temps du socle en service (E-06 pt 2).
    const tang = (await traces(b.cycle)).find((l) => l.etape === 'socle.tang');
    expect(t.find((l) => l.unite === 'n1')?.demarre ?? 0).toBeGreaterThanOrEqual(tang?.service ?? Infinity);
  });

  it('AUT-06 : sans configuration de délai (aucune valeur par défaut), rien n’est alimenté : échec fermé', async () => {
    const c = await proprietaire.query('SELECT * FROM delestage_configuration');
    await proprietaire.query('DELETE FROM delestage_configuration');
    try {
      const m = monde();
      const b = await lancer(m);
      expect(b.refus).toContain('CONFIGURATION_ABSENTE');
      expect(m.journal).toEqual([]);
      expect(b.cycle).toBeNull();
    } finally {
      const r = c.rows[0] as Record<string, unknown>;
      await proprietaire.query(
        `INSERT INTO delestage_configuration (seuil_reduction_pourcent, seuil_arret_pourcent, hysteresis_pourcent, delai_demarrage_secondes)
         VALUES ($1, $2, $3, $4)`,
        [
          r['seuil_reduction_pourcent'],
          r['seuil_arret_pourcent'],
          r['hysteresis_pourcent'],
          r['delai_demarrage_secondes'],
        ],
      );
    }
  });

  it('AUT-06 : à l’arrêt (niveau 2) rien ne démarre ; au niveau 1 seuls les prioritaires ; le chronomètre part au niveau 0', async () => {
    const m = monde({ niveaux: (t) => (t < T_DEPART + 10 * MIN ? 2 : t < T_DEPART + 20 * MIN ? 1 : 0) });
    const b = await lancer(m);
    const premier = m.journal.find((j) => j.appel.startsWith('alimenter:'));
    // Hors « energie » (sans effet) rien n'est alimenté avant la fin de l'arrêt.
    expect(premier?.t ?? 0).toBeGreaterThanOrEqual(T_DEPART + 10 * MIN);
    for (const j of m.journal) expect(j.niveau === 2 && j.appel !== 'demarrer:energie', j.appel).toBe(false);
    // Bronze et Statique (non prioritaires) ne démarrent qu'au niveau 0.
    for (const j of m.journal.filter((x) => /^demarrer:applications\.(bronze|statique)$/.test(x.appel)))
      expect(j.niveau, j.appel).toBe(0);
    expect(b.debutMs).toBeGreaterThanOrEqual(T_DEPART + 20 * MIN);
    expect(b.verdict?.ok).toBe(true);
  });
});

describe('AUT-07 — cibles par classe, chronométrées depuis le retour de l’énergie', () => {
  it('AUT-07 : démarrage nominal : plan de contrôle et Or dans les 30 min, toutes les applications dans les 60 ; cycle TERMINE', async () => {
    const m = monde();
    const b = await lancer(m);
    expect(b.verdict?.ok, JSON.stringify(b.verdict)).toBe(true);
    expect(b.verdict?.planDeControleMs ?? Infinity).toBeLessThanOrEqual(CIBLE_PARTIELLE_MS);
    const c = await proprietaire.query<{ etat: string; debut: Date; verdict: { ok: boolean } }>(
      'SELECT etat, debut, verdict FROM demarrage_froid_cycles WHERE id = $1',
      [b.cycle],
    );
    expect(c.rows[0]?.etat).toBe('TERMINE');
    expect(c.rows[0]?.debut.getTime()).toBe(T_DEPART);
    expect(c.rows[0]?.verdict.ok).toBe(true);
  });

  it('AUT-07 : verdict pur — 95 % par classe à 30 min (Or : 100 %), toutes à 60 min, plan de contrôle à 30 min', () => {
    const app = (classe: ClasseApp, i: number, ms: number | null) => ({
      etape: `applications.${classe}`,
      unite: `${classe}-${String(i)}`,
      classe,
      enServiceApresMs: ms,
    });
    const pc = { etape: 'plan-de-controle', unite: '', classe: null, enServiceApresMs: 20 * MIN };
    const vingtBronze = (lentes: number, vers: number | null) =>
      Array.from({ length: 20 }, (_v, i) => app('bronze', i, i < lentes ? vers : 10 * MIN));
    expect(verdictCibles([pc, ...vingtBronze(0, 0)]).ok).toBe(true);
    // 1 sur 20 = 95 % : toléré à 30 min s'il est en service avant 60 min.
    expect(verdictCibles([pc, ...vingtBronze(1, 45 * MIN)]).ok).toBe(true);
    // 2 sur 20 = 90 % : hors cible.
    expect(verdictCibles([pc, ...vingtBronze(2, 45 * MIN)]).motifs).toContain('BRONZE_95_POURCENT_EN_30_MIN');
    // Pile 30 min : dans la cible ; 30 min + 1 ms : hors cible.
    expect(verdictCibles([pc, app('argent', 0, CIBLE_PARTIELLE_MS)]).ok).toBe(true);
    expect(verdictCibles([pc, app('argent', 0, CIBLE_PARTIELLE_MS + 1)]).motifs).toContain(
      'ARGENT_95_POURCENT_EN_30_MIN',
    );
    // Une seule Or en retard sur deux : 50 % ; avec 100 % exigé pour Or, même 1 sur 20 est hors cible.
    const or = Array.from({ length: 20 }, (_v, i) => app('or', i, i === 0 ? 31 * MIN : 5 * MIN));
    expect(verdictCibles([pc, ...or]).motifs).toContain('OR_100_POURCENT_EN_30_MIN');
    // Toutes en 60 min : une application à 60 min + 1 ms ou jamais en service est hors cible.
    expect(verdictCibles([pc, app('statique', 0, 60 * MIN)]).motifs).toContain('STATIQUE_95_POURCENT_EN_30_MIN');
    expect(verdictCibles([pc, app('bronze', 0, 60 * MIN + 1)]).motifs).toContain('BRONZE_TOUTES_EN_60_MIN');
    expect(verdictCibles([pc, app('bronze', 0, null)]).motifs).toContain('BRONZE_TOUTES_EN_60_MIN');
    // Plan de contrôle : à 30 min + 1 ms ou absent, hors cible.
    expect(verdictCibles([{ ...pc, enServiceApresMs: CIBLE_PARTIELLE_MS + 1 }]).motifs).toContain(
      'PLAN_DE_CONTROLE_EN_30_MIN',
    );
    expect(verdictCibles([]).motifs).toContain('PLAN_DE_CONTROLE_EN_30_MIN');
  });

  it('AUT-07 : une application Or jamais verte est relancée 2 fois puis escaladée ; les classes suivantes démarrent ; verdict ECHEC', async () => {
    alertes.length = 0;
    const m = monde({ apps: { ...monde().apps, or: { 'or-1': 120, 'or-2': null } } });
    const b = await lancer(m);
    expect(m.journal.filter((j) => j.appel === 'relancer:applications.or/or-2')).toHaveLength(2);
    expect(b.etapes['applications.argent']).toBe('en_service');
    expect(b.verdict?.motifs).toContain('OR_100_POURCENT_EN_30_MIN');
    expect(b.actionManuelleRequise).toBe(true);
    expect(alertes.some((a) => /applications\.or\/or-2.*escalade/.test(a.message))).toBe(true);
    expect(alertes.some((a) => a.niveau === 'critique' && /hors cible/.test(a.message))).toBe(true);
    const c = await proprietaire.query<{ etat: string }>('SELECT etat FROM demarrage_froid_cycles WHERE id = $1', [
      b.cycle,
    ]);
    expect(c.rows[0]?.etat).toBe('ECHEC');
  });

  it('AUT-07 : une application Argent en service à ~43 min (après la cible de 30 min, avant 60 min) fait échouer le verdict 95 %, sans bloquer le reste', async () => {
    const apps = monde().apps;
    const m = monde({ apps: { ...apps, argent: { 'ar-1': 120, 'ar-2': 120 + 20 * 60 } } });
    const b = await lancer(m);
    expect(b.verdict?.motifs).toContain('ARGENT_95_POURCENT_EN_30_MIN');
    expect(b.verdict?.motifs).not.toContain('ARGENT_TOUTES_EN_60_MIN');
    expect(b.etapes['applications.statique']).toBe('en_service');
  });

  it('AUT-07 : les écritures de trace sont immuables (instant de mise en service, chronomètre, suppression)', async () => {
    const b = await lancer(monde());
    await expect(
      pool.query("UPDATE demarrage_froid_traces SET en_service_le = now() WHERE cycle = $1 AND etape = 'etcd'", [
        b.cycle,
      ]),
    ).rejects.toThrow(/ne se réécrit pas/);
    await expect(
      pool.query('UPDATE demarrage_froid_cycles SET debut = now() WHERE id = $1', [b.cycle]),
    ).rejects.toThrow(/ne se modifie pas|immuable|clos/);
    await expect(proprietaire.query('DELETE FROM demarrage_froid_traces')).rejects.toThrow();
  });
});

describe('E-05 AUT-07 — régime de démarrage à froid : 60 min, cordon refusé, relances permises', () => {
  const executants: Executants = {
    cordonner_noeud: () => Promise.resolve({ ok: true }),
    redemarrer_instance: () => Promise.resolve({ ok: true }),
  };
  it('E-05 AUT-07 : le chronomètre ouvre le régime ; cordon refusé 60 min (DEMARRAGE_A_FROID), relance permise ; cordon permis à 60 min + 1 ms', async () => {
    const m = monde();
    const b = await lancer(m);
    const reg = (
      await proprietaire.query<{ region: string }>('SELECT region FROM demarrage_froid_cycles WHERE id = $1', [b.cycle])
    ).rows[0]?.region as string;
    const deps: Deps = { horloge: () => new Date(m.t), emettre };
    await signalerPanne(pool, { ressource: 'n3-cordon', region: reg, domaine: 'n3', domaineEnPanne: false }, deps);
    await signalerPanne(pool, { ressource: 'n3-relance', region: reg, domaine: 'n3', domaineEnPanne: false }, deps);
    const debut = b.debutMs ?? 0;
    m.t = debut + 59 * MIN;
    expect(
      await remedier(pool, { ressource: 'n3-cordon', action: 'cordonner_noeud', acteur: 'boucle' }, executants, deps),
    ).toEqual({
      statut: 'refusee',
      code: 'DEMARRAGE_A_FROID',
    });
    expect(
      (
        await remedier(
          pool,
          { ressource: 'n3-relance', action: 'redemarrer_instance', acteur: 'boucle' },
          executants,
          deps,
        )
      ).statut,
    ).toBe('reussie');
    m.t = debut + 60 * MIN + 1;
    expect(
      (await remedier(pool, { ressource: 'n3-cordon', action: 'cordonner_noeud', acteur: 'boucle' }, executants, deps))
        .statut,
    ).toBe('reussie');
  });

  it('E-05 : sans retour de l’énergie (niveau 2 constant, arrêt demandé), aucun régime de démarrage à froid n’est ouvert', async () => {
    const m = monde({ niveaux: () => 2 });
    let tours = 0;
    const b = await lancer(m, { arret: () => ++tours > 5 });
    expect(b.debutMs).toBeNull();
    const reg = (
      await proprietaire.query<{ region: string }>('SELECT region FROM demarrage_froid_cycles WHERE id = $1', [b.cycle])
    ).rows[0]?.region as string;
    const f = await proprietaire.query('SELECT froid_jusqua FROM remediation_disjoncteur WHERE region = $1', [reg]);
    expect(f.rowCount).toBe(0);
    expect(b.verdict?.ok).toBe(false);
  });
});

describe('AUT-05 SEC-14 — repli de Shamir : usage journalisé, jamais de part ni de phrase en base, renouvellement après usage', () => {
  it('AUT-05 SEC-14 : 3 parts : usage journalisé (nœud, auteur, nombre de parts) et alerte ; rien de secret dans la base', async () => {
    alertes.length = 0;
    const { passphrase, parts } = creerRepli();
    expect(passphrase).toHaveLength(16);
    const rendue = await utiliserRepli(
      pool,
      { noeud: 'noeud-7', auteur: 'admin-2', parts: [parts[4], parts[0], parts[2]] as Buffer[] },
      { emettre },
    );
    expect(rendue.equals(passphrase)).toBe(true);
    expect(alertes.some((a) => a.niveau === 'critique' && /noeud-7.*renouveler/.test(a.message))).toBe(true);
    expect(await reposARenouveler(pool)).toContain('noeud-7');
    const tout = JSON.stringify(
      (
        await proprietaire.query(
          `SELECT (SELECT json_agg(r) FROM deverrouillage_repli r)::text AS r,
                  (SELECT json_agg(a) FROM journal_audit a WHERE action LIKE 'deverrouillage.%')::text AS a`,
        )
      ).rows,
    );
    expect(tout).toContain('deverrouillage.repli_utilise');
    for (const p of parts) expect(tout).not.toContain(p.toString('base64url').slice(1));
    expect(tout).not.toContain(passphrase.toString('hex'));
    expect(tout).not.toContain(passphrase.toString('base64url'));
  });

  it('AUT-05 : moins de 3 parts, parts en double ou mal formées : refus, et rien n’est journalisé comme usage', async () => {
    const { parts } = creerRepli();
    const avant = (await proprietaire.query<{ n: string }>('SELECT count(*)::text AS n FROM deverrouillage_repli'))
      .rows[0]?.n;
    for (const mauvaises of [
      [parts[0], parts[1]],
      [parts[0], parts[0], parts[1]],
      [parts[0], parts[1], parts[2]?.subarray(0, 8)],
    ])
      await expect(
        utiliserRepli(pool, { noeud: 'noeud-8', auteur: 'admin-2', parts: mauvaises as Buffer[] }, { emettre }),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^REPLI_/) as string });
    const apres = (await proprietaire.query<{ n: string }>('SELECT count(*)::text AS n FROM deverrouillage_repli'))
      .rows[0]?.n;
    expect(apres).toBe(avant);
  });

  it('AUT-05 E-04 pt 5 : renouvelé après usage (nouvelle phrase, nouvelles parts) ; si l’application échoue, le nœud reste à renouveler', async () => {
    const { passphrase, parts } = creerRepli();
    await utiliserRepli(pool, { noeud: 'noeud-9', auteur: 'admin-1', parts: parts.slice(0, 3) }, { emettre });
    await expect(
      renouvelerRepli(pool, 'noeud-9', 'admin-1', () => Promise.reject(new Error('luksChangeKey refusé'))),
    ).rejects.toThrow('luksChangeKey refusé');
    expect(await reposARenouveler(pool)).toContain('noeud-9');
    let appliquee: Buffer | null = null;
    const nouvelles = await renouvelerRepli(pool, 'noeud-9', 'admin-1', (p) => {
      appliquee = p;
      return Promise.resolve();
    });
    expect(nouvelles).toHaveLength(5);
    expect((appliquee as Buffer | null)?.equals(passphrase)).toBe(false);
    expect(await reposARenouveler(pool)).not.toContain('noeud-9');
  });
});
