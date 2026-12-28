/**
 * T3-08 — coupure totale RÉPÉTÉE sur la grappe k3d simulée PARTAGÉE (AUT-07, CLU-20, AUT-06, AUT-02, INV-04, TST-32). À lancer
 * sous `flock /tmp/grappe.lock npx vitest run tests/grappe/demarrage-froid.test.ts`. La grappe n'est jamais détruite ni recréée :
 * les 4 nœuds, le répartiteur et les sidecars sont tués d'un coup (docker kill = coupure du courant, sans arrêt propre), puis
 * REDÉMARRÉS PAR LE MOTEUR (apps/api/src/domaine/demarrage-froid.ts) selon le graphe, étalés (délai de configuration), sans aucune
 * intervention du test. Tout ce qui est créé est préfixé « h23 » et retiré à la fin ; la grappe est laissée avec ses 4 nœuds Ready.
 *
 * Projection du graphe d'E-06 sur k3d (les arêtes sont vérifiées contre infra/socle/demarrage.yaml) : énergie → réseau → etcd
 * (3 serveurs de contrôle) → bases (nœud de travail et volume : le journal d'écritures) → plan de contrôle (répartiteur) →
 * applications Or → Argent → Bronze. L'ordre MATÉRIEL est une contrainte réelle du banc : les serveurs portent des adresses fixes,
 * le répartiteur résout leurs noms au démarrage ; un nœud de travail démarré avant eux prend l'adresse d'un serveur (constaté :
 * « Address already in use »).
 *
 * Contrôles INDÉPENDANTS du moteur (lus dans Docker et Kubernetes) : instants de démarrage des conteneurs (ordre, étalement ≥ délai
 * − tolérance, rien avant le retour de l'énergie simulée), toutes les écritures confirmées avant la coupure présentes après,
 * sondes des services depuis un nœud (noyau et kube-proxy réels), 4 nœuds Ready, durée de chaque coupure et de chaque étape.
 * La charge de la batterie est SIMULÉE (niveau d'énergie : arrêt les premières secondes puis nominal) ; l'étalement vaut
 * SOUVERAIN_DELAI_S (20 s par défaut, valeur d'essai, décision MOA). NON VÉRIFIÉ : déverrouillage TPM/Tang, socle, Longhorn, bases
 * PostgreSQL (ici un volume local-path), classes démarrées d'elles-mêmes par Kubernetes (l'ordre des classes est mesuré, pas imposé),
 * courant et onduleur réels, cibles de 30/60 min sur matériel (ENG-07).
 * Tours : SOUVERAIN_TOURS (2 par défaut).
 */
import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  demarrerAFroid,
  ordreTopologique,
  type BilanDemarrage,
  type ClasseApp,
  type GrapheDemarrage,
  type PortesDemarrage,
} from '../../apps/api/src/domaine/demarrage-froid.js';
import { baseDeTest } from '../integration/base.js';

const NOM = 'souverain-grappe-essai';
const NS = 'h23-froid';
const TOURS = Number(process.env['SOUVERAIN_TOURS'] ?? '2');
const DELAI_S = Number(process.env['SOUVERAIN_DELAI_S'] ?? '20');
const ENERGIE_ABSENTE_S = 15;
const R = new URL('../../', import.meta.url).pathname;
const execP = promisify(execFile);
const dormir = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const SERVEURS = [0, 1, 2].map((i) => `k3d-${NOM}-server-${String(i)}`);
const VIPS = [0, 1, 2].map((i) => `k3d-${NOM}-vip-${String(i)}`);
const AGENT = `k3d-${NOM}-agent-0`;
const LB = `k3d-${NOM}-serverlb`;
const NOEUDS = [...SERVEURS, AGENT];
const TOUS = [...NOEUDS, LB, ...VIPS];
const IMAGE = 'docker.io/library/busybox:1.37.0';
const APPS: Record<ClasseApp, string[]> = {
  or: ['h23-or-1', 'h23-or-2'],
  argent: ['h23-argent-1', 'h23-argent-2'],
  bronze: ['h23-bronze-1'],
  statique: [],
};

async function docker(...a: string[]): Promise<string> {
  return (await execP('docker', a, { encoding: 'utf8', maxBuffer: 64 << 20 })).stdout.trim();
}
/** kubectl dans un serveur de contrôle EN MARCHE ; les serveurs éteints sont contournés. */
async function kubectl(args: readonly string[], entree?: string): Promise<string> {
  let derniere: unknown;
  for (const s of SERVEURS) {
    try {
      const p = execP(
        'docker',
        ['exec', ...(entree === undefined ? [] : ['-i']), s, 'kubectl', '--request-timeout=10s', ...args],
        { encoding: 'utf8', maxBuffer: 64 << 20 },
      );
      if (entree !== undefined) p.child.stdin?.end(entree);
      return (await p).stdout.trim();
    } catch (e) {
      derniere = e;
    }
  }
  throw derniere;
}

const deploiement = (nom: string): unknown => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: nom, namespace: NS },
  spec: {
    replicas: 1,
    selector: { matchLabels: { app: nom } },
    template: {
      metadata: { labels: { app: nom } },
      spec: {
        containers: [
          {
            name: 'web',
            image: IMAGE,
            imagePullPolicy: 'Never',
            command: ['sh', '-c', 'mkdir -p /www && echo ok > /www/index.html && exec httpd -f -p 8080 -h /www'],
            readinessProbe: { httpGet: { path: '/', port: 8080 }, periodSeconds: 2, failureThreshold: 1 },
            resources: { requests: { cpu: '10m', memory: '8Mi' }, limits: { cpu: '100m', memory: '32Mi' } },
          },
        ],
      },
    },
  },
});
const service = (nom: string): unknown => ({
  apiVersion: 'v1',
  kind: 'Service',
  metadata: { name: nom, namespace: NS },
  spec: { selector: { app: nom }, ports: [{ port: 8080, targetPort: 8080 }] },
});
const journal = (): unknown => ({
  apiVersion: 'apps/v1',
  kind: 'StatefulSet',
  metadata: { name: 'h23-journal', namespace: NS },
  spec: {
    serviceName: 'h23-journal',
    replicas: 1,
    selector: { matchLabels: { app: 'h23-journal' } },
    template: {
      metadata: { labels: { app: 'h23-journal' } },
      spec: {
        containers: [
          {
            name: 'j',
            image: IMAGE,
            imagePullPolicy: 'Never',
            command: ['sh', '-c', 'exec sleep 86400'],
            volumeMounts: [{ name: 'data', mountPath: '/data' }],
            readinessProbe: { exec: { command: ['sh', '-c', 'test -d /data'] }, periodSeconds: 2 },
          },
        ],
      },
    },
    volumeClaimTemplates: [
      {
        metadata: { name: 'data' },
        spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '16Mi' } } },
      },
    ],
  },
});

interface Pod {
  metadata: { name: string; labels?: Record<string, string>; deletionTimestamp?: string };
  status: { phase?: string; conditions?: { type: string; status: string }[] };
}
const pret = (p: Pod): boolean =>
  p.metadata.deletionTimestamp === undefined &&
  p.status.phase === 'Running' &&
  p.status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') === true;
const podsPrets = async (app: string): Promise<number> =>
  (
    JSON.parse(await kubectl(['-n', NS, 'get', 'pods', '-l', `app=${app}`, '-o', 'json'])) as { items: Pod[] }
  ).items.filter(pret).length;
const noeudsPrets = async (): Promise<string[]> =>
  (await kubectl(['get', 'nodes', '--no-headers']))
    .split('\n')
    .filter((l) => / Ready /.test(l))
    .map((l) => l.split(/\s+/)[0] ?? '');
const enMarche = async (c: string): Promise<boolean> =>
  (await docker('inspect', '-f', '{{.State.Running}}', c).catch(() => 'false')) === 'true';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let ips: Record<string, string> = {};
const confirmees: number[] = [];
let prochaine = 1;
const alertes: string[] = [];

/** Écriture CONFIRMÉE = écrite et synchronisée sur le volume (code 0), notée ICI, hors de la grappe. */
async function ecrire(n: number): Promise<number> {
  let ok = 0;
  for (let i = 0; i < n; i++) {
    const id = prochaine++;
    try {
      await kubectl(['-n', NS, 'exec', 'h23-journal-0', '--', 'sh', '-c', `echo ${String(id)} >> /data/w && sync`]);
      confirmees.push(id);
      ok++;
    } catch {
      // non confirmée : non comptée
    }
  }
  return ok;
}
const relire = async (): Promise<Set<number>> =>
  new Set(
    (await kubectl(['-n', NS, 'exec', 'h23-journal-0', '--', 'cat', '/data/w']))
      .split('\n')
      .filter(Boolean)
      .map(Number),
  );

/** Projection du graphe d'E-06 : mêmes noms, arêtes contrôlées contre le graphe réel (cf. test AUT-02). */
const GRAPHE_K3D: GrapheDemarrage = {
  noeuds: {
    energie: { couche: 'site', depend: [] },
    reseau: { couche: 'site', depend: ['energie'] },
    etcd: { couche: 'grappe', depend: ['reseau'] },
    bases: { couche: 'grappe', depend: ['etcd'] },
    'plan-de-controle': { couche: 'grappe', depend: ['bases'] },
    'applications.or': { couche: 'grappe', depend: ['plan-de-controle'] },
    'applications.argent': { couche: 'grappe', depend: ['applications.or'] },
    'applications.bronze': { couche: 'grappe', depend: ['applications.argent'] },
  },
  ordre: [],
};

interface Tour {
  coupeA: number;
  appels: { appel: string; t: number }[];
  bilan: BilanDemarrage;
  demarresMs: Record<string, number>;
  duree: number;
}

function portes(t0: number, appels: Tour['appels']): PortesDemarrage {
  const note = (appel: string): void => {
    appels.push({ appel, t: Date.now() });
  };
  const sonde = async (app: string): Promise<boolean> => {
    const ip = ips[app];
    if (ip === undefined) return false;
    for (const s of SERVEURS) {
      if (!(await enMarche(s))) continue;
      const r = await execP('docker', [
        'exec',
        s,
        'wget',
        '-q',
        '-T',
        '2',
        '-O',
        '/dev/null',
        `http://${ip}:8080/`,
      ]).then(
        () => true,
        () => false,
      );
      return r;
    }
    return false;
  };
  return {
    horloge: () => Date.now(),
    pause: dormir,
    // Énergie SIMULÉE : absente les premières secondes après la coupure, puis nominale.
    niveauEnergie: () => Promise.resolve(Date.now() - t0 < ENERGIE_ABSENTE_S * 1000 ? 2 : 0),
    noeudsDe: (e) => (e === 'etcd' ? SERVEURS : e === 'bases' ? [AGENT] : e === 'plan-de-controle' ? [LB] : []),
    alimenter: async (n) => {
      note(`alimenter:${n}`);
      await docker('start', n);
      // Les sidecars (keepalived) partagent l'espace réseau du serveur : démarrés juste après lui, sans compter comme machine.
      const i = SERVEURS.indexOf(n);
      if (i >= 0) await docker('start', VIPS[i] as string);
    },
    demarrer: (e) => {
      note(`demarrer:${e}`);
      return Promise.resolve();
    },
    relancer: async (e, u) => {
      note(`relancer:${e}${u === '' ? '' : `/${u}`}`);
      if (u !== '') await kubectl(['-n', NS, 'delete', 'pod', '-l', `app=${u}`, '--wait=false']).catch(() => undefined);
      else for (const n of NOEUDS) await docker('start', n).catch(() => undefined);
    },
    enService: async (e, u) => {
      if (u !== '') return sonde(u);
      switch (e) {
        case 'energie':
          return true; // simulée
        case 'reseau':
          return (await docker('network', 'inspect', `k3d-${NOM}`).then(
            () => true,
            () => false,
          )) as boolean;
        case 'etcd':
          return (await noeudsPrets()).filter((n) => n.includes('-server-')).length === 3;
        case 'bases':
          return (await noeudsPrets()).includes(AGENT) && (await podsPrets('h23-journal')) === 1;
        case 'plan-de-controle': {
          const dem = Number(
            await kubectl(['-n', 'kube-system', 'get', 'deploy', 'coredns', '-o', 'jsonpath={.status.readyReplicas}']),
          );
          return dem >= 1 && (await enMarche(LB));
        }
        default:
          return false;
      }
    },
    applications: (c) => Promise.resolve(APPS[c]),
    prioritaire: () => true,
  };
}

async function demarresDocker(): Promise<Record<string, number>> {
  const sortie: Record<string, number> = {};
  for (const c of [...NOEUDS, LB, ...VIPS])
    sortie[c] = Date.parse(await docker('inspect', '-f', '{{.State.StartedAt}}', c));
  return sortie;
}

async function tour(): Promise<Tour> {
  expect((await noeudsPrets()).length).toBe(4);
  await ecrire(15);
  const coupeA = Date.now();
  // COUPURE TOTALE : tout est tué d'un coup, sans arrêt propre.
  await docker('kill', ...TOUS);
  const appels: Tour['appels'] = [];
  const bilan = await demarrerAFroid(pool, portes(coupeA, appels), {
    region: `grappe-h23-${String(Date.now())}`,
    auteur: 'systeme:demarrage',
    graphe: GRAPHE_K3D,
    emettre: (n, m) => {
      alertes.push(`${n}: ${m}`);
    },
  });
  return { coupeA, appels, bilan, demarresMs: await demarresDocker(), duree: Date.now() - coupeA };
}

const tours: Tour[] = [];

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  await proprietaire.query(
    `INSERT INTO delestage_configuration (seuil_reduction_pourcent, seuil_arret_pourcent, hysteresis_pourcent, delai_demarrage_secondes)
     VALUES (40, 20, 5, ${String(DELAI_S)})`,
  );
  // La grappe doit être saine AVANT l'essai (sinon l'essai ne dit rien du démarrage à froid).
  expect((await noeudsPrets()).length, 'grappe non saine au départ').toBe(4);
  await kubectl(['delete', 'ns', NS, '--ignore-not-found', '--wait=true']);
  await kubectl(['create', 'ns', NS]);
  const docs = [
    ...Object.values(APPS)
      .flat()
      .flatMap((a) => [deploiement(a), service(a)]),
    journal(),
  ];
  await kubectl(['apply', '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'List', items: docs }));
  const fin = Date.now() + 240_000;
  for (;;) {
    const attendus = [...Object.values(APPS).flat(), 'h23-journal'];
    const prets = await Promise.all(attendus.map((a) => podsPrets(a).catch(() => 0)));
    if (prets.every((n) => n === 1)) break;
    if (Date.now() > fin) throw new Error('charge d’essai non prête');
    await dormir(3000);
  }
  for (const a of Object.values(APPS).flat())
    ips[a] = await kubectl(['-n', NS, 'get', 'svc', a, '-o', 'jsonpath={.spec.clusterIP}']);
}, 600_000);

afterAll(async () => {
  try {
    // Remise en état : tout redémarre si un tour a échoué en route (jamais de destruction de la grappe).
    for (const n of SERVEURS) if (!(await enMarche(n))) await docker('start', n).catch(() => undefined);
    for (const [i, v] of VIPS.entries())
      if (!(await enMarche(v)) && (await enMarche(SERVEURS[i] as string)))
        await docker('start', v).catch(() => undefined);
    if (!(await enMarche(AGENT))) await docker('start', AGENT).catch(() => undefined);
    if (!(await enMarche(LB))) await docker('start', LB).catch(() => undefined);
    const fin = Date.now() + 240_000;
    while ((await noeudsPrets().catch(() => [])).length < 4 && Date.now() < fin) await dormir(5000);
    await kubectl(['delete', 'ns', NS, '--ignore-not-found', '--wait=false']);
  } finally {
    await fermer();
  }
}, 600_000);

describe('AUT-02 — la projection k3d suit le graphe d’E-06', () => {
  it('AUT-02 : chaque arête de la projection est une dépendance (directe ou indirecte) du graphe réel de démarrage du site', () => {
    const reel = parse(readFileSync(join(R, 'infra/socle/demarrage.yaml'), 'utf8')) as GrapheDemarrage;
    const ordreReel = ordreTopologique(reel.noeuds);
    const ferme = (n: string, vus = new Set<string>()): Set<string> => {
      for (const d of reel.noeuds[n]?.depend ?? []) if (!vus.has(d)) ferme(d, vus.add(d));
      return vus;
    };
    for (const [nom, def] of Object.entries(GRAPHE_K3D.noeuds)) {
      expect(reel.noeuds[nom], `${nom} existe dans le graphe réel`).toBeDefined();
      for (const d of def.depend) expect(ferme(nom).has(d), `${d} précède ${nom} dans le graphe réel`).toBe(true);
    }
    expect(ordreTopologique(GRAPHE_K3D.noeuds).length).toBe(Object.keys(GRAPHE_K3D.noeuds).length);
    expect(ordreReel.indexOf('etcd')).toBeLessThan(ordreReel.indexOf('applications.or'));
  });
});

describe(`AUT-07 CLU-20 TST-32 — coupure totale répétée (${String(TOURS)} tours) sur la grappe partagée`, () => {
  for (let i = 1; i <= TOURS; i++) {
    it(`CLU-20 AUT-06 AUT-07 INV-04 : tour ${String(i)} — redémarrage automatique, ordonné, étalé ; aucune écriture confirmée perdue`, async () => {
      const t = await tour();
      tours.push(t);
      const b = t.bilan;
      expect(b.refus).toEqual([]);
      // Redémarrage complet SANS action manuelle, dans les cibles d'AUT-07 (95 % en 30 min, toutes en 60 min).
      expect(b.actionManuelleRequise, JSON.stringify(b.etapes)).toBe(false);
      expect(b.verdict?.ok, JSON.stringify(b.verdict)).toBe(true);
      expect(Object.values(b.etapes).every((e) => e === 'en_service')).toBe(true);
      // Indépendant du moteur : quatre nœuds Ready, charge en service, sondes depuis un nœud.
      expect((await noeudsPrets()).length).toBe(4);
      for (const a of Object.values(APPS).flat()) expect(await podsPrets(a), a).toBe(1);
      for (const a of Object.values(APPS).flat()) {
        const ip = ips[a] as string;
        const r = await execP('docker', [
          'exec',
          SERVEURS[1] as string,
          'wget',
          '-q',
          '-T',
          '3',
          '-O-',
          `http://${ip}:8080/`,
        ]);
        expect(r.stdout.trim(), a).toBe('ok');
      }
      // INV-04 : toutes les écritures confirmées avant la coupure sont là ; le volume accepte de nouvelles écritures.
      const presentes = await relire();
      const manquantes = confirmees.filter((id) => !presentes.has(id));
      expect(manquantes, 'écritures confirmées perdues').toEqual([]);
      expect(await ecrire(5)).toBe(5);
      // Mises sous tension lues dans DOCKER (instants de démarrage des conteneurs), pas dans la trace du moteur.
      const machines = [...SERVEURS, AGENT, LB];
      const dem = machines.map((m) => ({ m, t: t.demarresMs[m] as number })).sort((a, b) => a.t - b.t);
      expect(dem.map((d) => d.m)).toEqual([...SERVEURS, AGENT, LB]); // serveurs (adresses fixes), nœud de travail, répartiteur
      expect(dem[0]?.t ?? 0, 'rien ne démarre avant le retour de l’énergie').toBeGreaterThanOrEqual(
        t.coupeA + ENERGIE_ABSENTE_S * 1000 - 1000,
      );
      for (let k = 1; k < dem.length; k++)
        expect(
          ((dem[k]?.t ?? 0) - (dem[k - 1]?.t ?? 0)) / 1000,
          `étalement ${dem[k - 1]?.m ?? ''} → ${dem[k]?.m ?? ''}`,
        ).toBeGreaterThanOrEqual(DELAI_S - 2);
      // Ordre des étapes dans les appels aux actionneurs (journal du test, horodaté).
      const ordreEtapes = t.appels.filter((a) => a.appel.startsWith('demarrer:')).map((a) => a.appel.slice(9));
      expect(ordreEtapes).toEqual(ordreTopologique(GRAPHE_K3D.noeuds));
      const ligne =
        `tour ${String(i)} : coupure → tout en service en ${(t.duree / 1000).toFixed(0)} s (dont ${String(ENERGIE_ABSENTE_S)} s d'énergie absente simulée) ; ` +
        `plan de contrôle à ${((b.verdict?.planDeControleMs ?? 0) / 1000).toFixed(0)} s du chronomètre ; ` +
        `étalement ${String(DELAI_S)} s ; ${String(confirmees.length)} écritures confirmées relues\n`;
      // Mesures : lisibles même quand l'essai réussit (la sortie standard de vitest n'est pas conservée).
      const sortie = process.env['SOUVERAIN_MESURES'];
      if (sortie !== undefined) appendFileSync(sortie, ligne);
    }, 1_500_000);
  }

  it('TST-32 : à l’issue des tours, les cycles sont clos en base (TERMINE) et la grappe a ses 4 nœuds Ready', async () => {
    const c = await proprietaire.query<{ etat: string }>(
      "SELECT etat FROM demarrage_froid_cycles WHERE region LIKE 'grappe-h23-%'",
    );
    expect(c.rows.map((l) => l.etat)).toEqual(Array.from({ length: tours.length }, () => 'TERMINE'));
    expect((await noeudsPrets()).length).toBe(4);
    expect(alertes.filter((a) => a.startsWith('critique'))).toEqual([]);
  }, 300_000);
});
