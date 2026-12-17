/**
 * T2-12 — calculateur de capacité, réservations, placement et débit montant : CLU-09, CLU-10, CLU-11, CLU-15,
 * CLU-16, CLU-17, DAT-18, PRF-04 (et E-27). Les bornes sont éprouvées à l'unité près.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  admettreAllocationStockage,
  admettreCreation,
  bilanCapacite,
  chargeDeManifeste,
  niveauOccupation,
  sommePonderee,
  type Charge,
  type NoeudCapacite,
} from '../../contracts/src/capacite.js';
import { validerManifeste, type Manifeste } from '../../contracts/src/manifeste.js';
import { admettreDebit, capaciteMontanteRegion, debitMontantIperf3 } from '../../contracts/src/montant.js';
import { CLE_NOEUD, CLE_ZONE, ETIQUETTE_APPLICATION, gabaritPod, PRIORITES } from '../../contracts/src/placement.js';
import { alphaAdmis, INSTANCES_PAR_CLASSE, type ClasseCharge } from '../../contracts/src/reservation.js';

const GO = 2 ** 30;
const MI = 2 ** 20;
const noeud = (id: string, memGo = 100, cpu = 10_000, extra: Partial<NoeudCapacite> = {}): NoeudCapacite => ({
  id,
  etat: 'ACTIF',
  memoireUtileOctets: memGo * GO,
  cpuUtileMillicoeurs: cpu,
  ...extra,
});
const charge = (classe: ClasseCharge, memOctets: number, cpu = 100, limMem = memOctets, limCpu = cpu): Charge => ({
  classe,
  reservation: { memoireOctets: memOctets, cpuMillicoeurs: cpu },
  limite: { memoireOctets: limMem, cpuMillicoeurs: limCpu },
});
const AUCUNE = { memoireOctets: 0, cpuMillicoeurs: 0 };
const TROIS = [noeud('a'), noeud('b'), noeud('c')];

describe('CLU-16 — somme pondérée par les instances de la classe', () => {
  it('CLU-16 : Bronze compte une fois, Argent deux, Or trois, statique jamais (aucun facteur en plus)', () => {
    expect(INSTANCES_PAR_CLASSE).toEqual({ statique: 0, bronze: 1, argent: 2, or: 3 });
    const m = (c: ClasseCharge): number => sommePonderee([charge(c, 10 * GO, 250)], AUCUNE).reserveMemoire;
    expect(m('bronze')).toBe(10 * GO);
    expect(m('argent')).toBe(20 * GO);
    expect(m('or')).toBe(30 * GO);
    expect(m('statique')).toBe(0);
    expect(sommePonderee([charge('or', 10 * GO, 250)], AUCUNE).reserveCpu).toBe(750);
  });

  it('CLU-16 : les bases et services système s’ajoutent aux réservations ET aux limites', () => {
    const t = sommePonderee([charge('argent', GO, 100)], { memoireOctets: 5 * GO, cpuMillicoeurs: 700 });
    expect(t).toEqual({
      reserveMemoire: 7 * GO,
      reserveCpu: 900,
      limiteMemoire: 7 * GO,
      limiteCpu: 900,
    });
  });

  it('CLU-16 : la somme est additive et indépendante de l’ordre (propriété)', () => {
    const classe = fc.constantFrom<ClasseCharge>('statique', 'bronze', 'argent', 'or');
    const unCharge = fc
      .tuple(classe, fc.integer({ min: 1, max: 1000 }), fc.integer({ min: 1, max: 4000 }))
      .map(([c, m, p]) => charge(c, m * MI, p));
    fc.assert(
      fc.property(fc.array(unCharge, { maxLength: 12 }), (liste) => {
        const a = sommePonderee(liste, AUCUNE);
        const b = sommePonderee([...liste].reverse(), AUCUNE);
        const attendu = liste.reduce((s, c) => s + INSTANCES_PAR_CLASSE[c.classe] * c.reservation.memoireOctets, 0);
        expect(a).toEqual(b);
        expect(a.reserveMemoire).toBe(attendu);
      }),
    );
  });
});

describe('CLU-17 — capacité restante après perte du plus grand domaine de panne', () => {
  it('CLU-17 : trois nœuds de 100 Go, 150 Go réservés : 50 Go restent après la perte d’un nœud', () => {
    const b = bilanCapacite(TROIS, sommePonderee([charge('bronze', 150 * GO)], AUCUNE));
    expect(b.memoire.utile).toBe(300 * GO);
    expect(b.memoire.apresPerte).toBe(200 * GO);
    expect(b.memoire.restanteApresPerte).toBe(50 * GO);
    expect(b.insuffisante).toBe(false);
  });

  it('CLU-17 : le plus grand domaine est retiré, pas le premier nœud', () => {
    const b = bilanCapacite([noeud('petit', 10), noeud('grand', 200), noeud('moyen', 50)], sommePonderee([], AUCUNE));
    expect(b.memoire.plusGrandDomaine).toBe(200 * GO);
    expect(b.memoire.apresPerte).toBe(60 * GO);
  });

  it('CLU-17 et E-27 : pendant une maintenance en plus de la panne, on retire aussi le deuxième domaine', () => {
    const b = bilanCapacite(TROIS, sommePonderee([charge('bronze', 100 * GO)], AUCUNE));
    expect(b.memoire.restanteApresPerte).toBe(100 * GO);
    expect(b.memoire.restanteMaintenance).toBe(0);
  });

  it('CLU-17 et E-27 : le domaine de panne est la zone quand elle existe (deux nœuds d’une zone tombent ensemble)', () => {
    const noeuds = [
      noeud('a', 100, 10_000, { domaine: 'z1' }),
      noeud('b', 100, 10_000, { domaine: 'z1' }),
      noeud('c', 100, 10_000, { domaine: 'z2' }),
    ];
    const b = bilanCapacite(noeuds, sommePonderee([], AUCUNE));
    expect(b.memoire.plusGrandDomaine).toBe(200 * GO);
    expect(b.memoire.apresPerte).toBe(100 * GO);
  });

  it('CLU-17 : seuls les nœuds ACTIF comptent (cordonné, en vidange, quarantaine, inscrit : non)', () => {
    const autres = ['CORDONNE', 'VIDANGE', 'MAINTENANCE', 'INJOIGNABLE', 'QUARANTAINE', 'INSCRIT', 'RETIRE'].map(
      (etat, i) => noeud(`x${String(i)}`, 100, 10_000, { etat }),
    );
    const b = bilanCapacite([...TROIS, ...autres], sommePonderee([], AUCUNE));
    expect(b.memoire.utile).toBe(300 * GO);
  });

  it('CLU-17 : sans nœud actif, rien n’est admis et la capacité restante est négative', () => {
    const b = bilanCapacite([], sommePonderee([charge('bronze', MI)], AUCUNE));
    expect(b.memoire.restanteApresPerte).toBe(-MI);
    expect(b.insuffisante).toBe(true);
    expect(niveauOccupation(0, 0)).toBe('normal');
  });

  it('CLU-17 : une capacité ajoutée ne réduit jamais la capacité restante (propriété)', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 500 }), { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: 1000 }),
        (tailles, ajout, reserveGo) => {
          const noeuds = tailles.map((g, i) => noeud(`n${String(i)}`, g));
          const t = sommePonderee([charge('bronze', reserveGo * GO)], AUCUNE);
          const avant = bilanCapacite(noeuds, t).memoire.restanteApresPerte;
          const apres = bilanCapacite([...noeuds, noeud('nouveau', ajout)], t).memoire.restanteApresPerte;
          expect(apres).toBeGreaterThanOrEqual(avant);
        },
      ),
    );
  });
});

describe('Plan T2-12 — création refusée si la capacité après panne serait insuffisante', () => {
  const dejaLa = [charge('bronze', 150 * GO)]; // reste 50 Go après perte d'un nœud sur trois

  it('CLU-17 : réservation égale à la capacité restante : admise ; un octet de plus : refusée', () => {
    const juste = admettreCreation(TROIS, dejaLa, AUCUNE, charge('bronze', 50 * GO));
    expect(juste.admis).toBe(true);
    expect(juste.bilan.memoire.restanteApresPerte).toBe(0);
    const trop = admettreCreation(TROIS, dejaLa, AUCUNE, charge('bronze', 50 * GO + 1));
    expect(trop.admis).toBe(false);
    expect(trop.motifs).toContain('MEMOIRE_INSUFFISANTE_APRES_PANNE');
  });

  it('CLU-16 : une application Or est comptée trois fois : 16 Go d’Or tiennent (48), 17 Go non (51)', () => {
    expect(admettreCreation(TROIS, dejaLa, AUCUNE, charge('or', 16 * GO)).admis).toBe(true);
    expect(admettreCreation(TROIS, dejaLa, AUCUNE, charge('or', 17 * GO)).admis).toBe(false);
    expect(admettreCreation(TROIS, dejaLa, AUCUNE, charge('or', Math.floor((50 * GO) / 3))).admis).toBe(true);
    expect(admettreCreation(TROIS, dejaLa, AUCUNE, charge('or', Math.floor((50 * GO) / 3) + 1)).admis).toBe(false);
  });

  it('CLU-16 : les charges fixes réduisent d’autant la place', () => {
    const d = admettreCreation(TROIS, dejaLa, { memoireOctets: GO, cpuMillicoeurs: 0 }, charge('bronze', 50 * GO));
    expect(d.admis).toBe(false);
  });

  it('CLU-17 : le processeur est jugé de même, à la valeur près', () => {
    const cpuNoeuds = [noeud('a', 100, 4000), noeud('b', 100, 4000), noeud('c', 100, 4000)]; // 8000 après perte
    const base = [charge('bronze', GO, 7000, GO, 7000)];
    expect(admettreCreation(cpuNoeuds, base, AUCUNE, charge('bronze', GO, 1000, GO, 1000)).admis).toBe(true);
    const d = admettreCreation(cpuNoeuds, base, AUCUNE, charge('bronze', GO, 1001, GO, 1001));
    expect(d.motifs).toContain('PROCESSEUR_INSUFFISANT_APRES_PANNE');
  });

  it('E-27 point 3 : limites mémoire ≤ 1 × capacité après perte ; limites processeur ≤ 2 ×', () => {
    // Réservations faibles, limites élevées : seul le plafond de surallocation joue.
    const memoireOk = charge('bronze', GO, 100, 200 * GO, 100);
    expect(admettreCreation(TROIS, [], AUCUNE, memoireOk).admis).toBe(true);
    const memoireKo = charge('bronze', GO, 100, 200 * GO + 1, 100);
    expect(admettreCreation(TROIS, [], AUCUNE, memoireKo).motifs).toEqual(['LIMITES_MEMOIRE_SURALLOUEES']);
    const cpuOk = charge('bronze', GO, 100, GO, 40_000); // 2 × 20 000
    expect(admettreCreation(TROIS, [], AUCUNE, cpuOk).admis).toBe(true);
    const cpuKo = charge('bronze', GO, 100, GO, 40_001);
    expect(admettreCreation(TROIS, [], AUCUNE, cpuKo).motifs).toEqual(['LIMITES_PROCESSEUR_SURALLOUEES']);
  });

  it('CLU-17 : l’alerte précède le refus : 70 % de la capacité après perte alerte déjà', () => {
    const d = admettreCreation(TROIS, [], AUCUNE, charge('bronze', 140 * GO)); // 70 % de 200 Go
    expect(d.admis).toBe(true);
    expect(d.bilan.niveau).toBe('alerte');
    expect(admettreCreation(TROIS, [], AUCUNE, charge('bronze', 140 * GO - 1)).bilan.niveau).toBe('normal');
  });
});

describe('DAT-18 — alerte à 70 %, blocage à 80 %, urgence à 85 %', () => {
  it.each([
    [0, 'normal'],
    [699, 'normal'],
    [700, 'alerte'],
    [799, 'alerte'],
    [800, 'blocage'],
    [849, 'blocage'],
    [850, 'urgence'],
    [1000, 'urgence'],
  ] as const)('DAT-18 : %i / 1000 → %s', (utilise, niveau) => {
    expect(niveauOccupation(utilise, 1000)).toBe(niveau);
  });

  it('DAT-18 : exact sur de grandes valeurs (100 To) : pas d’erreur d’arrondi flottant', () => {
    const c = 100 * 2 ** 40;
    const u = 70 * 2 ** 40;
    expect(niveauOccupation(u - 1, c)).toBe('normal');
    expect(niveauOccupation(u, c)).toBe('alerte');
    expect(niveauOccupation(80 * 2 ** 40 - 1, c)).toBe('alerte');
    expect(niveauOccupation(80 * 2 ** 40, c)).toBe('blocage');
  });

  it('DAT-18 : une allocation qui atteindrait 80 % est refusée ; une qui reste en dessous passe', () => {
    expect(admettreAllocationStockage(1000, 700, 99)).toEqual({ admis: true, niveauApres: 'alerte' });
    expect(admettreAllocationStockage(1000, 700, 100)).toEqual({
      admis: false,
      niveauApres: 'blocage',
      code: 'STOCKAGE_BLOQUE',
    });
    expect(admettreAllocationStockage(1000, 0, 700).niveauApres).toBe('alerte');
    expect(admettreAllocationStockage(1000, 900, 0).admis).toBe(false);
  });

  it('DAT-18 : entrées invalides refusées (négatif, non entier)', () => {
    expect(() => niveauOccupation(-1, 10)).toThrow(RangeError);
    expect(() => niveauOccupation(1.5, 10)).toThrow(RangeError);
    expect(() => admettreAllocationStockage(10, 0, -1)).toThrow(RangeError);
  });
});

describe('CLU-15 — α < 1 seulement sur mesures observées ; α = 1 pour la classe Or', () => {
  const res = 512 * MI;
  const plafond = GO;
  const mesures = { jours: 14, p95Octets: res, acceptee: true };

  it('CLU-15 : α = 1 est toujours admis, y compris en classe Or', () => {
    expect(alphaAdmis('or', GO, GO)).toEqual({ admis: true });
    expect(alphaAdmis('bronze', GO, GO)).toEqual({ admis: true });
  });

  it('CLU-15 : α < 1 sans mesures refusé ; en classe Or refusé même avec de bonnes mesures', () => {
    expect(alphaAdmis('argent', res, plafond)).toEqual({ admis: false, code: 'ALPHA_NON_MESURE' });
    expect(alphaAdmis('or', res, plafond, mesures)).toEqual({ admis: false, code: 'ALPHA_CLASSE_OR' });
  });

  it('CLU-15 et E-27 : 14 jours exactement admis, 13 refusés (le jour compte, pas la fraction)', () => {
    expect(alphaAdmis('argent', res, plafond, mesures)).toEqual({ admis: true });
    expect(alphaAdmis('argent', res, plafond, { ...mesures, jours: 13 })).toEqual({
      admis: false,
      code: 'MESURES_TROP_COURTES',
    });
    expect(alphaAdmis('argent', res, plafond, { ...mesures, jours: 13.99 }).admis).toBe(false);
    expect(alphaAdmis('argent', res, plafond, { ...mesures, jours: Number.NaN }).admis).toBe(false);
  });

  it('CLU-15 et E-27 : p95 = α × plafond admis ; un octet de plus refusé', () => {
    expect(alphaAdmis('bronze', res, plafond, { ...mesures, p95Octets: res }).admis).toBe(true);
    expect(alphaAdmis('bronze', res, plafond, { ...mesures, p95Octets: res + 1 })).toEqual({
      admis: false,
      code: 'P95_SUPERIEUR_RESERVATION',
    });
  });

  it('CLU-15 et E-27 : le propriétaire doit avoir accepté la proposition de la plateforme', () => {
    expect(alphaAdmis('bronze', res, plafond, { ...mesures, acceptee: false })).toEqual({
      admis: false,
      code: 'ALPHA_NON_ACCEPTE',
    });
  });

  const doc = (classe: string, memoire: string): unknown => ({
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: 'boutiquekarim', organization: 'boutique-karim' },
    spec: {
      domain: 'boutiquekarim.bni',
      template: 'web-avec-base',
      class: classe,
      region: 'mere',
      source: { image: `registre.internal/boutique-karim/web@sha256:${'a'.repeat(64)}` },
      port: 8080,
      resources: { requests: { cpu: '500m', memory: memoire }, limits: { cpu: '1', memory: '1Gi' } },
      services: { database: { engine: 'postgresql', quota: '5Gi' }, sessions: 'base' },
      health: { readiness: '/health/ready', liveness: '/health/live' },
      network: { egress: [] },
      offline: { level: 'aucun' },
      backup: { schedule: 'daily', retentionDays: 30 },
    },
  });
  const contexte = (mesuresMemoire?: typeof mesures): Parameters<typeof validerManifeste>[1] => ({
    quotas: { memoireOctets: 2 ** 50, processeurMillicoeurs: 10 ** 9, disqueOctets: 2 ** 60 },
    registreInterne: 'registre.internal',
    ...(mesuresMemoire === undefined ? {} : { mesuresMemoire }),
  });

  it('CLU-15 : le manifeste suit la règle — refusé sans mesures, admis avec, refusé en Or', () => {
    const codes = (d: unknown, c = contexte()): string[] => validerManifeste(d, c).map((e) => e.code);
    expect(codes(doc('argent', '512Mi'))).toEqual(['ALPHA_NON_MESURE']);
    expect(codes(doc('argent', '512Mi'), contexte(mesures))).toEqual([]);
    expect(codes(doc('argent', '512Mi'), contexte({ ...mesures, jours: 13 }))).toEqual(['MESURES_TROP_COURTES']);
    expect(codes(doc('or', '512Mi'), contexte(mesures))).toEqual(['ALPHA_CLASSE_OR']);
    expect(codes(doc('or', '1Gi'))).toEqual([]);
  });
});

describe('CLU-10 — réservations et limites déclarées ; CLU-09 et CLU-11 — placement et priorités', () => {
  const manifeste = (classe: string, extra: Record<string, unknown> = {}): Manifeste => {
    const m = {
      apiVersion: 'souverain/v1',
      kind: 'Application',
      metadata: { name: 'boutiquekarim', organization: 'boutique-karim' },
      spec: {
        domain: 'boutiquekarim.bni',
        class: classe,
        port: 8080,
        resources: { requests: { cpu: '250m', memory: '1Gi' }, limits: { cpu: '1', memory: '1Gi' } },
        ...extra,
      },
    };
    return m as unknown as Manifeste;
  };

  it('CLU-11 : les cinq niveaux sont strictement décroissants et sous les classes système (2 × 10⁹)', () => {
    const v = (['controle-donnees', 'or', 'argent', 'bronze', 'differable'] as const).map((n) => PRIORITES[n].valeur);
    for (let i = 1; i < v.length; i++) expect(v[i - 1]).toBeGreaterThan(v[i] ?? Infinity);
    expect(v[0]).toBeLessThan(2_000_000_000);
    expect(Math.min(...v)).toBeGreaterThan(0);
    expect(new Set(Object.values(PRIORITES).map((p) => p.nom)).size).toBe(5);
  });

  it('CLU-11 : le pod reçoit la priorité de sa classe', () => {
    expect(gabaritPod(manifeste('or')).priorityClassName).toBe(PRIORITES.or.nom);
    expect(gabaritPod(manifeste('argent')).priorityClassName).toBe(PRIORITES.argent.nom);
    expect(gabaritPod(manifeste('bronze')).priorityClassName).toBe(PRIORITES.bronze.nom);
  });

  it('CLU-09 : exclusion STRICTE par nœud pour les instances d’une même application', () => {
    const g = gabaritPod(manifeste('or'));
    const termes = g.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution;
    expect(termes).toEqual([
      { topologyKey: CLE_NOEUD, labelSelector: { matchLabels: { [ETIQUETTE_APPLICATION]: 'boutiquekarim' } } },
    ]);
  });

  it('CLU-09 : étalement sur les zones physiques : écart de 1 au plus, jamais de partage de zone évitable', () => {
    const [c] = gabaritPod(manifeste('argent')).topologySpreadConstraints;
    expect(c).toMatchObject({
      topologyKey: CLE_ZONE,
      maxSkew: 1,
      whenUnsatisfiable: 'DoNotSchedule',
      nodeTaintsPolicy: 'Honor',
    });
  });

  it('CLU-10 : réservations et limites du manifeste recopiées ; réservation absente = limite (α = 1)', () => {
    expect(gabaritPod(manifeste('bronze')).resources).toEqual({
      requests: { cpu: '250m', memory: '1Gi' },
      limits: { cpu: '1', memory: '1Gi' },
    });
    const sans = manifeste('bronze', { resources: { limits: { cpu: '2', memory: '2Gi' } } });
    expect(gabaritPod(sans).resources.requests).toEqual({ cpu: '2', memory: '2Gi' });
    expect(chargeDeManifeste(sans).reservation).toEqual({ memoireOctets: 2 * GO, cpuMillicoeurs: 2000 });
  });

  it('CLU-10 : classe statique sans pod ; ressources absentes ou illisibles refusées', () => {
    expect(() => gabaritPod(manifeste('statique'))).toThrow(RangeError);
    expect(() => gabaritPod(manifeste('bronze', { resources: undefined }))).toThrow(RangeError);
    expect(() => chargeDeManifeste(manifeste('bronze', { resources: undefined }))).toThrow(RangeError);
    expect(() => gabaritPod(manifeste('bronze', { resources: { limits: { cpu: '1', memory: '1G' } } }))).toThrow(
      RangeError,
    );
  });
});

describe('PRF-04 — capacité montante mesurée, prise en compte à la création', () => {
  // Sorties FABRIQUÉES au format d'iperf3 --json : aucune mesure réelle (non vérifié sur matériel).
  const sortie = (recu: number): string => JSON.stringify({ end: { sum_received: { bits_per_second: recu } } });

  it('PRF-04 : lecture du débit reçu en Mbit/s ; sortie en erreur, vide ou illisible refusée', () => {
    expect(debitMontantIperf3(sortie(940_000_000))).toBe(940);
    expect(() => debitMontantIperf3(JSON.stringify({ error: 'unable to connect' }))).toThrow(RangeError);
    expect(() => debitMontantIperf3(JSON.stringify({ end: {} }))).toThrow(RangeError);
    expect(() => debitMontantIperf3(sortie(0))).toThrow(RangeError);
    expect(() => debitMontantIperf3('pas du json')).toThrow(RangeError);
    expect(() => debitMontantIperf3('null')).toThrow(RangeError);
  });

  it('PRF-04 : par liaison le minimum des séries, arrondi à l’entier inférieur ; capacité après perte de la plus grande', () => {
    const c = capaciteMontanteRegion([
      { liaison: 'operateur-a', sorties: [sortie(940_900_000), sortie(930_999_999), sortie(950_000_000)] },
      { liaison: 'operateur-b', sorties: [sortie(600_000_000)] },
    ]);
    expect(c.liaisons).toEqual([
      { liaison: 'operateur-a', mbps: 930 },
      { liaison: 'operateur-b', mbps: 600 },
    ]);
    expect(c.totalMbps).toBe(1530);
    expect(c.apresPerteMbps).toBe(600);
    expect(() => capaciteMontanteRegion([])).toThrow(RangeError);
    expect(() => capaciteMontanteRegion([{ liaison: 'x', sorties: [] }])).toThrow(RangeError);
  });

  it('PRF-04 : la somme des plafonds tient dans la capacité (borne incluse), sinon refus', () => {
    expect(admettreDebit(800, [300, 200], 300)).toEqual({ admis: true, evalue: true });
    expect(admettreDebit(800, [300, 200], 301)).toEqual({ admis: false, code: 'DEBIT_INSUFFISANT' });
  });

  it('PRF-04 : sans mesure, une application qui déclare un plafond est refusée ; sans plafond, rien n’est évalué', () => {
    expect(admettreDebit(undefined, [], 10)).toEqual({ admis: false, code: 'MESURE_ABSENTE' });
    expect(admettreDebit(undefined, [], undefined)).toEqual({ admis: true, evalue: false });
    expect(admettreDebit(800, [900], undefined)).toEqual({ admis: true, evalue: false });
  });
});
