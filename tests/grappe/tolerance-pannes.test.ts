/**
 * T3-02 — tolérance aux pannes sur la grappe k3d simulée PARTAGÉE (CLU-12, CLU-21, INV-04, TST-16). À lancer sous
 * `flock /tmp/grappe.lock npx vitest run tests/grappe/tolerance-pannes.test.ts` : l'essai éteint brutalement des
 * nœuds (docker kill) et les rallume ; la grappe n'est jamais détruite ni recréée, tout ce qui est créé est
 * préfixé « h14 » et retiré à la fin.
 *
 * Chaque tour (SOUVERAIN_TOURS, 3 par défaut = arrêts répétés) éteint le nœud qui porte le PRIMAIRE d'une grappe
 * PostgreSQL (CloudNativePG, 3 instances, réplication synchrone) sous écritures continues, en même temps que
 * des instances des classes Bronze (1), Argent (2) et Or (3), placées de préférence sur ce nœud. Sont mesurés :
 *  - INV-04 / TST-16 : chaque écriture CONFIRMÉE est notée hors de la grappe, puis relue : aucune ne manque ;
 *  - CLU-12 : délai de détection du nœud (≤ 60 s) et RTO par classe (TDR §8.5, perte d'un nœud : Argent ≤ 60 s,
 *    Bronze ≤ 5 min, Or ≤ 30 s, base d'Or comprise) — plafonds du TDR, jamais élargis ici ;
 *  - CLU-21 : sans intervention, le nœud est écarté des points d'accès et les instances sont replacées sur
 *    d'autres nœuds.
 * RTO d'une classe = durée entre l'arrêt et la dernière sonde en échec (la classe répond ensuite sans interruption),
 * sondée par l'adresse du service depuis un autre nœud (noyau et kube-proxy réels). RTO de la base = durée entre
 * l'arrêt et la fin de la plus longue interruption des écritures confirmées.
 *
 * Injection de défaut (SOUVERAIN_DEFAUT), l'essai concerné doit ÉCHOUER :
 *  - sans-tolerance-base : la grappe PostgreSQL n'a pas les tolérances courtes du manifeste de référence ;
 *  - failover-lent : la grappe PostgreSQL attend 120 s avant de basculer (RTO d'Or) ;
 *  - endpoints-fantomes : les services gardent les instances d'un nœud tombé (RTO d'Argent et d'Or) ;
 *  - tolerance-300 : les instances de Bronze tolèrent 300 s un nœud injoignable (RTO de Bronze) ;
 *  - ecriture-perdue : une écriture confirmée est effacée avant la relecture (INV-04).
 * NON VÉRIFIÉ ici (matériel, ENG-07) : panne électrique réelle, durée de 72 h, passerelles HTTPS (contrôles de santé),
 * classe Statique (mutualisée, non déployée sur ce banc), alerte OBS-01 au-delà de la capacité de réserve.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const NOM = 'souverain-grappe-essai';
const NS = 'h14-pannes';
const PG = 'h14-pg';
const PORT_NODE = 30614;
const DEFAUT = process.env['SOUVERAIN_DEFAUT'] ?? '';
const TOURS = Number(process.env['SOUVERAIN_TOURS'] ?? '3');
const R = new URL('../../', import.meta.url).pathname;
const SERVEURS = [0, 1, 2].map((i) => `k3d-${NOM}-server-${String(i)}`);
const NOEUDS = [...SERVEURS, `k3d-${NOM}-agent-0`];
const execP = promisify(execFile);
const dormir = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
// RTO plafonds du TDR §8.5 (perte d'un nœud), en secondes.
const RTO_MAX_S = { bronze: 300, argent: 60, or: 30 } as const;
const DETECTION_MAX_S = 60; // CLU-12 : nœud injoignable écarté au plus tard 60 s après son dernier signe de vie

async function docker(...a: string[]): Promise<string> {
  return (await execP('docker', a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })).stdout.trim();
}
const PANNE_API =
  /connect|refused|is not running|No such container|timeout|deadline|Unable to|Unavailable|EOF|restarting|paused|Gateway/i;
/** kubectl dans un serveur de contrôle ; un serveur éteint est contourné par le suivant. */
async function kubectl(args: readonly string[], entree?: string): Promise<string> {
  let derniere: unknown;
  for (const s of SERVEURS) {
    try {
      const p = execP(
        'docker',
        ['exec', ...(entree === undefined ? [] : ['-i']), s, 'kubectl', '--request-timeout=20s', ...args],
        { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
      );
      if (entree !== undefined) p.child.stdin?.end(entree);
      return (await p).stdout.trim();
    } catch (e) {
      derniere = e;
      if (!PANNE_API.test(String((e as { stderr?: string }).stderr ?? e))) throw e;
    }
  }
  throw derniere;
}
const json = async <T>(...a: string[]): Promise<T> => JSON.parse(await kubectl([...a, '-o', 'json'])) as T;
const appliquer = (doc: unknown): Promise<string> => kubectl(['apply', '-f', '-'], JSON.stringify(doc));

async function attendre(quoi: string, ms: number, cond: () => Promise<boolean>): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await cond().catch(() => false)) return;
    await dormir(2000);
  }
  throw new Error(`délai dépassé : ${quoi}`);
}

// ─── État de la grappe ──────────────────────────────────────────────────────────────────────────────────────────
interface Pod {
  metadata: { name: string; labels?: Record<string, string>; deletionTimestamp?: string };
  spec: { nodeName?: string; tolerations?: { key?: string; tolerationSeconds?: number }[] };
  status: { phase?: string; podIP?: string; conditions?: { type: string; status: string }[] };
}
const pret = (p: Pod): boolean =>
  p.metadata.deletionTimestamp === undefined &&
  p.status.phase === 'Running' &&
  p.status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') === true;
const pods = async (ns: string, selecteur: string): Promise<Pod[]> =>
  (await json<{ items: Pod[] }>('-n', ns, 'get', 'pods', '-l', selecteur)).items;
const noeudsPrets = async (): Promise<string[]> =>
  (await kubectl(['get', 'nodes', '--no-headers']))
    .split('\n')
    .filter((l) => / Ready /.test(l))
    .map((l) => l.split(/\s+/)[0] ?? '');
const pgPrets = async (): Promise<number> =>
  (await json<{ status?: { readyInstances?: number } }>('-n', NS, 'get', `cluster/${PG}`)).status?.readyInstances ?? 0;
const primaireNoeud = async (): Promise<string> => {
  const p = (await pods(NS, `cnpg.io/cluster=${PG},cnpg.io/instanceRole=primary`)).filter(pret)[0];
  return p?.spec.nodeName ?? '';
};
async function grappeSaine(): Promise<boolean> {
  return (await noeudsPrets()).length === NOEUDS.length && (await pgPrets()) === 3;
}

// ─── Charge réelle : écritures PostgreSQL continues, confirmations notées hors de la grappe ────────────────────
const IMAGE_PG =
  'ghcr.io/cloudnative-pg/postgresql:18.6@sha256:899d3ed526b659d77935dde0e6bf2d69dbbf17d3d8c6486ca8cfd04bd3c18533';
let identifiants: { user: string; password: string };
const confirmes: { id: number; t: number }[] = [];
const etat = { charge: false, boucle: Promise.resolve(), derniereErreur: '' };

async function ipsNoeuds(): Promise<string[]> {
  const ips: string[] = [];
  for (const n of NOEUDS) {
    const ip = await docker('inspect', '-f', `{{(index .NetworkSettings.Networks "k3d-${NOM}").IPAddress}}`, n).catch(
      () => '',
    );
    if (ip !== '') ips.push(ip);
  }
  return ips;
}
const connecter = async (ip: string): Promise<pg.Client> => {
  const c = new pg.Client({
    host: ip,
    port: PORT_NODE,
    user: identifiants.user,
    password: identifiants.password,
    database: 'app',
    ssl: { rejectUnauthorized: false }, // certificat interne de la grappe d'essai
    connectionTimeoutMillis: 3000,
    statement_timeout: 6000,
    query_timeout: 8000, // un primaire éteint ne répond jamais : sans cela la requête resterait pendante
  });
  c.on('error', () => undefined);
  await c.connect();
  return c;
};
async function depuisUnNoeud<T>(f: (c: pg.Client) => Promise<T>): Promise<T> {
  let derniere: unknown;
  for (let essai = 0; essai < 40; essai++) {
    for (const ip of await ipsNoeuds()) {
      let c: pg.Client | undefined;
      try {
        c = await connecter(ip);
        return await f(c);
      } catch (e) {
        derniere = e;
      } finally {
        await c?.end().catch(() => undefined);
      }
    }
    await dormir(1000);
  }
  throw derniere;
}
function demarrerCharge(): void {
  etat.charge = true;
  etat.boucle = (async () => {
    let id = 0;
    let c: pg.Client | undefined;
    while (etat.charge) {
      try {
        if (c === undefined) {
          for (const ip of await ipsNoeuds()) {
            c = await connecter(ip).catch(() => undefined);
            if (c !== undefined) break;
          }
          if (c === undefined) throw new Error('aucun nœud joignable');
        }
        id++;
        await c.query('INSERT INTO charge_t302 (id, ecrit_le) VALUES ($1, now())', [id]);
        confirmes.push({ id, t: Date.now() }); // confirmée par la base : durabilité synchrone exigée
      } catch (e) {
        etat.derniereErreur = `${new Date().toISOString()} ${String(e)}`;
        await c?.end().catch(() => undefined);
        c = undefined;
        await dormir(300);
      }
      await dormir(20);
    }
    await c?.end().catch(() => undefined);
  })();
}
/** Écritures confirmées qui manquent à la base : INV-04 exige 0. Une base injoignable n'est jamais « 0 perdue ». */
async function perdues(): Promise<number> {
  const ids = confirmes.map((x) => x.id);
  const trouvees = await depuisUnNoeud(async (c) =>
    Number(
      (await c.query<{ n: string }>('SELECT count(*) AS n FROM charge_t302 WHERE id = ANY($1::int[])', [ids])).rows[0]
        ?.n,
    ),
  );
  return ids.length - trouvees;
}
/** RTO de la base : de l'arrêt (tKill) à la fin de la plus longue interruption des confirmations qui le suit. */
export function rtoEcritures(ts: readonly number[], tKill: number): number {
  const t = [...ts].sort((a, b) => a - b);
  const avant = t.filter((x) => x <= tKill).at(-1) ?? tKill;
  const serie = [avant, ...t.filter((x) => x > tKill)];
  let finGrand = tKill;
  let grand = -1;
  for (let i = 1; i < serie.length; i++) {
    const ecart = (serie[i] ?? 0) - (serie[i - 1] ?? 0);
    if (ecart > grand) {
      grand = ecart;
      finGrand = serie[i] ?? tKill;
    }
  }
  return Math.max(0, finGrand - tKill);
}

// ─── Charges des classes de service et sondes ───────────────────────────────────────────────────────────────────
type Classe = keyof typeof RTO_MAX_S;
const INSTANCES: Record<Classe, number> = { bronze: 1, argent: 2, or: 3 };
const CLASSES = Object.keys(INSTANCES) as Classe[];
const deploiement = (classe: Classe, noeud: string): unknown => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: `h14-${classe}`, namespace: NS },
  spec: {
    replicas: INSTANCES[classe],
    selector: { matchLabels: { app: `h14-${classe}` } },
    template: {
      metadata: { labels: { app: `h14-${classe}` } },
      spec: {
        // Défaut injecté : Bronze tolère 300 s un nœud injoignable (sinon le défaut du serveur d'API, 60 s, s'applique).
        ...(DEFAUT === 'tolerance-300' && classe === 'bronze'
          ? {
              tolerations: ['node.kubernetes.io/unreachable', 'node.kubernetes.io/not-ready'].map((key) => ({
                key,
                operator: 'Exists',
                effect: 'NoExecute',
                tolerationSeconds: 300,
              })),
            }
          : {}),
        affinity: {
          // Une instance par nœud (CLU-09) ; de préférence sur le nœud qui sera éteint ce tour-ci.
          podAntiAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: [
              { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { app: `h14-${classe}` } } },
            ],
          },
          nodeAffinity: {
            preferredDuringSchedulingIgnoredDuringExecution: [
              {
                weight: 100,
                preference: { matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: [noeud] }] },
              },
            ],
          },
        },
        containers: [
          {
            name: 'web',
            image: 'docker.io/library/busybox:1.37.0',
            imagePullPolicy: 'Never',
            command: ['sh', '-c', 'mkdir -p /www && echo ok > /www/index.html && exec httpd -f -p 8080 -h /www'],
            readinessProbe: { httpGet: { path: '/', port: 8080 }, periodSeconds: 1, failureThreshold: 1 },
            resources: { requests: { cpu: '10m', memory: '8Mi' }, limits: { cpu: '100m', memory: '32Mi' } },
          },
        ],
      },
    },
  },
});
const service = (classe: Classe): unknown => ({
  apiVersion: 'v1',
  kind: 'Service',
  metadata: { name: `h14-${classe}`, namespace: NS },
  spec: {
    selector: { app: `h14-${classe}` },
    ports: [{ port: 8080, targetPort: 8080 }],
    // Défaut injecté : le service garde l'instance d'un nœud tombé tant que le pod existe.
    ...(DEFAUT === 'endpoints-fantomes' ? { publishNotReadyAddresses: true } : {}),
  },
});

/** Sondes depuis un nœud vivant : une requête par demi-seconde et par classe, horodatées dans le nœud (ns). */
function demarrerSondes(
  depuis: string,
  ips: Record<Classe, string>,
): { sondes: Map<Classe, [number, boolean][]> } & {
  arreter: () => Promise<void>;
} {
  const sondes = new Map<Classe, [number, boolean][]>(CLASSES.map((c) => [c, []]));
  const boucles = CLASSES.map(
    (c) =>
      `( while [ ! -f /tmp/h14-arret ]; do if wget -q -T 1 -O /dev/null http://${ips[c]}:8080/; then r=ok; else r=ko; fi; ` +
      `echo "$(date +%s%N) $r ${c}"; sleep 0.5; done ) &`,
  ).join(' ');
  // Le fichier d'arrêt d'un tour précédent est retiré AVANT le lancement des boucles (sinon elles s'arrêtent aussitôt).
  execFileSync('docker', ['exec', depuis, 'rm', '-f', '/tmp/h14-arret']);
  const p = spawn('docker', ['exec', depuis, 'timeout', '1500', 'sh', '-c', `${boucles} wait`]);
  let reste = '';
  p.stdout.on('data', (d: Buffer) => {
    const lignes = (reste + d.toString()).split('\n');
    reste = lignes.pop() ?? '';
    for (const l of lignes) {
      const [ns, r, c] = l.split(' ');
      if (ns !== undefined && c !== undefined)
        sondes.get(c as Classe)?.push([Number(BigInt(ns) / 1_000_000n), r === 'ok']);
    }
  });
  const fini = new Promise<void>((ok) =>
    p.on('close', () => {
      ok();
    }),
  );
  return {
    sondes,
    arreter: async () => {
      await docker('exec', depuis, 'touch', '/tmp/h14-arret').catch(() => undefined);
      await fini;
    },
  };
}
/** RTO d'une classe : de l'arrêt à la dernière sonde en échec ; Infinity si elle ne répond pas de façon stable. */
export function rtoSondes(s: readonly [number, boolean][], tKill: number): number {
  const apres = s.filter(([t]) => t >= tKill);
  if (apres.length === 0 || !apres.slice(-6).every(([, ok]) => ok)) return Infinity;
  const dernierKo = apres.filter(([, ok]) => !ok).at(-1)?.[0];
  return dernierKo === undefined ? 0 : (dernierKo - tKill) / 1000;
}

/** Tolérances des instances de base, lues dans les manifestes de référence (mutualisé et dédié identiques). */
function tolerancesDeReference(): unknown[] {
  const lire = (f: string): unknown[] => {
    const d = parse(readFileSync(`${R}infra/platform/cnpg/${f}`, 'utf8')) as {
      spec: { affinity: { tolerations?: unknown[] } };
    };
    return d.spec.affinity.tolerations ?? [];
  };
  const m = lire('grappe-mutualisee.yaml');
  expect(m, 'tolérances absentes du manifeste de référence').not.toHaveLength(0);
  expect(lire('grappe-dediee.yaml')).toEqual(m);
  return m;
}

// ─── Essai ──────────────────────────────────────────────────────────────────────────────────────────────────────
interface Mesure {
  tour: number;
  noeud: string;
  detectionS: number;
  rtoS: Record<Classe, number> & { base: number };
  replacees: Record<Classe, string[]>;
}
const mesures: Mesure[] = [];
const deploiements: string[] = [];

beforeAll(async () => {
  expect(await noeudsPrets(), 'la grappe partagée doit avoir ses 4 nœuds prêts avant l’essai').toHaveLength(4);
  execFileSync(`${R}infra/platform/cnpg/simulation.sh`, ['installer'], { stdio: 'pipe', timeout: 900_000 });
  await kubectl(['create', 'namespace', NS]).catch(() => undefined);
  await appliquer({
    apiVersion: 'postgresql.cnpg.io/v1',
    kind: 'Cluster',
    metadata: { name: PG, namespace: NS },
    spec: {
      instances: 3,
      imageName: IMAGE_PG,
      primaryUpdateStrategy: 'unsupervised',
      // Défaut injecté : la bascule attend 120 s.
      ...(DEFAUT === 'failover-lent' ? { failoverDelay: 120 } : {}),
      bootstrap: { initdb: { database: 'app', owner: 'app' } },
      // DAT-03, INV-04 : mêmes réglages que la grappe mutualisée de référence (infra/platform/cnpg).
      postgresql: { synchronous: { method: 'any', number: 1, dataDurability: 'required' } },
      storage: { size: '1Gi', storageClass: 'local-path' },
      affinity: {
        enablePodAntiAffinity: true,
        topologyKey: 'kubernetes.io/hostname',
        podAntiAffinityType: 'required',
        // CLU-12 : tolérances du manifeste de référence (infra/platform/cnpg), non redéfinies ici.
        ...(DEFAUT === 'sans-tolerance-base' ? {} : { tolerations: tolerancesDeReference() }),
      },
    },
  });
  await appliquer({
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: `${PG}-np`, namespace: NS },
    spec: {
      type: 'NodePort',
      selector: { 'cnpg.io/cluster': PG, 'cnpg.io/instanceRole': 'primary' },
      ports: [{ port: 5432, targetPort: 5432, nodePort: PORT_NODE }],
    },
  });
  await attendre('3 instances PostgreSQL prêtes', 900_000, async () => (await pgPrets()) === 3);
  const secret = await json<{ data: { username: string; password: string } }>('-n', NS, 'get', `secret/${PG}-app`);
  identifiants = {
    user: Buffer.from(secret.data.username, 'base64').toString(),
    password: Buffer.from(secret.data.password, 'base64').toString(),
  };
  await depuisUnNoeud((c) =>
    c.query('CREATE TABLE IF NOT EXISTS charge_t302 (id int PRIMARY KEY, ecrit_le timestamptz NOT NULL)'),
  );
  demarrerCharge();
  await attendre('charge établie', 60_000, () => Promise.resolve(confirmes.length >= 20));
}, 1_500_000);

afterAll(async () => {
  etat.charge = false;
  await etat.boucle.catch(() => undefined);
  for (const n of NOEUDS) {
    // Un nœud éteint par l'essai est toujours rallumé : la grappe est partagée.
    if ((await docker('inspect', '-f', '{{.State.Running}}', n).catch(() => 'true')) !== 'true') {
      await docker('start', n).catch(() => undefined);
    }
  }
  await kubectl(['-n', NS, 'delete', 'deployment,service', '--all', '--wait=false']).catch(() => undefined);
  await kubectl(['-n', NS, 'delete', 'cluster', '--all', '--timeout=180s']).catch(() => undefined);
  await kubectl(['delete', 'namespace', NS, '--wait=false']).catch(() => undefined);
  process.stdout.write(`T3-02 mesures : ${JSON.stringify(mesures)}\n`);
}, 600_000);

async function deployer(noeud: string): Promise<Record<Classe, string>> {
  // Seulement les charges des classes : le service d'accès à la base (NodePort) reste.
  const noms = CLASSES.map((c) => `h14-${c}`);
  await kubectl(['-n', NS, 'delete', 'deployment', ...noms, '--ignore-not-found', '--wait=true', '--timeout=120s']);
  await kubectl(['-n', NS, 'delete', 'service', ...noms, '--ignore-not-found']);
  for (const c of CLASSES) {
    await appliquer(service(c));
    await appliquer(deploiement(c, noeud));
    deploiements.push(c);
  }
  const pretesToutes = async (): Promise<boolean> => {
    for (const c of CLASSES) {
      if ((await pods(NS, `app=h14-${c}`)).filter(pret).length !== INSTANCES[c]) return false;
    }
    return true;
  };
  await attendre('instances des classes prêtes', 240_000, pretesToutes);
  // La préférence de placement n'est pas une garantie : une classe sans instance sur le nœud à éteindre voit une de
  // ses instances recréée (l'ordonnanceur préfère ce nœud), sinon l'essai ne mesurerait pas la perte d'une instance.
  for (let essai = 0; essai < 5; essai++) {
    let manque = false;
    for (const c of CLASSES) {
      const ps = await pods(NS, `app=h14-${c}`);
      if (ps.some((p) => p.spec.nodeName === noeud)) continue;
      manque = true;
      const autre = ps.find((p) => p.spec.nodeName !== noeud);
      if (autre !== undefined) await kubectl(['-n', NS, 'delete', 'pod', autre.metadata.name, '--wait=true']);
    }
    if (!manque) break;
    await attendre('instances des classes prêtes', 240_000, pretesToutes);
  }
  const ips = {} as Record<Classe, string>;
  for (const c of CLASSES) {
    ips[c] = (await json<{ spec: { clusterIP: string } }>('-n', NS, 'get', `service/h14-${c}`)).spec.clusterIP;
    const surLeNoeud = (await pods(NS, `app=h14-${c}`)).filter((p) => p.spec.nodeName === noeud);
    if (surLeNoeud.length !== 1) throw new Error(`placement : ${c} n'a pas une instance sur ${noeud}`);
  }
  return ips;
}

describe('T3-02 — arrêts répétés d’un nœud sous écritures continues (CLU-12, CLU-21, INV-04, TST-16)', () => {
  for (let tour = 1; tour <= TOURS; tour++) {
    it(`tour ${String(tour)} : nœud du primaire éteint — RTO par classe, nœud écarté, instances replacées, aucune écriture confirmée perdue`, async () => {
      await attendre('grappe saine avant l’arrêt', 900_000, grappeSaine);
      const cible = await primaireNoeud();
      expect(NOEUDS).toContain(cible);
      const ips = await deployer(cible);
      // CLU-12 : sans réglage propre, les pods reçoivent la tolérance de 60 s (apiserver) pour les deux teintes.
      for (const p of await pods(NS, 'app=h14-argent')) {
        const tol = p.spec.tolerations ?? [];
        for (const cle of ['node.kubernetes.io/unreachable', 'node.kubernetes.io/not-ready']) {
          expect(tol.find((t) => t.key === cle)?.tolerationSeconds, cle).toBe(60);
        }
      }
      const depuis = NOEUDS.find((n) => n !== cible) ?? '';
      const sondes = demarrerSondes(depuis, ips);
      await dormir(6000);
      const avant = confirmes.length;
      expect(avant).toBeGreaterThan(20);

      const tKill = Date.now();
      await docker('kill', cible); // arrêt brutal : machine, kubelet, instances et volume locaux disparaissent
      let detectionS = Infinity;
      try {
        // Le nœud est constaté injoignable par le plan de contrôle, sans intervention.
        await attendre('nœud constaté injoignable', 240_000, async () => {
          const l = await kubectl(['get', 'node', cible, '--no-headers']);
          if (!/ Ready /.test(l)) detectionS = (Date.now() - tKill) / 1000;
          return !/ Ready /.test(l);
        });
        // Remise en service sans intervention : base, classes et instances replacées (CLU-21).
        const blocage = { raison: '' };
        await attendre('base et classes rétablies', 420_000, async () => {
          const nouveau = await primaireNoeud();
          if (nouveau === '' || nouveau === cible) return !(blocage.raison = `primaire sur « ${nouveau} »`);
          const sansEcriture = Date.now() - (confirmes.at(-1)?.t ?? 0);
          if (sansEcriture > 2000)
            return !(blocage.raison = `écritures interrompues depuis ${String(sansEcriture)} ms`);
          for (const c of CLASSES) {
            const s = sondes.sondes.get(c) ?? [];
            if (s.length < 10 || !s.slice(-8).every(([, ok]) => ok) || (s.at(-1)?.[0] ?? 0) < Date.now() - 4000) {
              return !(blocage.raison = `sondes ${c} : ${String(s.length)}, dernières ${JSON.stringify(s.slice(-8).map(([, ok]) => ok))}`);
            }
            const ps = (await pods(NS, `app=h14-${c}`)).filter(pret);
            if (ps.length !== INSTANCES[c] || ps.some((p) => p.spec.nodeName === cible)) {
              return !(blocage.raison = `${c} prêtes sur ${JSON.stringify(ps.map((p) => p.spec.nodeName))}`);
            }
          }
          return true;
        }).catch(async (e: unknown) => {
          const diag = await kubectl([
            'get',
            'pods,cluster,endpoints',
            '-A',
            '-o',
            'wide',
            '--field-selector=metadata.namespace!=kube-system,metadata.namespace!=kyverno',
          ]).catch((x: unknown) => String(x));
          throw new Error(
            `${String(e)} — ${blocage.raison}\nderniere erreur écrivain : ${etat.derniereErreur}\n${diag}`,
          );
        });
      } finally {
        await sondes.arreter();
        // Un nœud éteint par l'essai est toujours rallumé, même si une attente a échoué (grappe partagée).
        await docker('start', cible).catch(() => undefined);
      }
      const rtoS = {
        base:
          rtoEcritures(
            confirmes.map((x) => x.t),
            tKill,
          ) / 1000,
      } as Mesure['rtoS'];
      const replacees = {} as Record<Classe, string[]>;
      for (const c of CLASSES) {
        rtoS[c] = rtoSondes(sondes.sondes.get(c) ?? [], tKill);
        replacees[c] = (await pods(NS, `app=h14-${c}`)).filter(pret).map((p) => p.spec.nodeName ?? '');
      }
      mesures.push({ tour, noeud: cible, detectionS, rtoS, replacees });
      process.stdout.write(`T3-02 tour ${String(tour)} ${cible} : ${JSON.stringify(mesures.at(-1))}\n`);

      // Le nœud revient (arrêts répétés : la grappe doit redevenir saine avant le suivant).
      await docker('start', cible);
      await attendre('nœud revenu, instances reconstruites', 900_000, grappeSaine);

      // INV-04 : aucune écriture confirmée perdue — avant, pendant et après la bascule.
      if (DEFAUT === 'ecriture-perdue') {
        const id = confirmes.at(-3)?.id ?? 0;
        await depuisUnNoeud((c) => c.query('DELETE FROM charge_t302 WHERE id = $1', [id]));
      }
      expect(confirmes.length).toBeGreaterThan(avant);
      expect(await perdues(), 'des écritures confirmées ont disparu (INV-04)').toBe(0);
      // CLU-12 : détection puis RTO, plafonds du TDR §8.5.
      expect(detectionS, 'nœud injoignable constaté trop tard').toBeLessThanOrEqual(DETECTION_MAX_S);
      // La base sert Argent (≤ 60 s) comme Or : son plafond le plus strict qui s'applique ici est celui d'Argent ;
      // le plafond d'Or (30 s) est jugé à part, après les tours (voir le dernier essai).
      expect(rtoS.base, 'RTO de la base (classe Argent)').toBeLessThanOrEqual(RTO_MAX_S.argent);
      expect(rtoS.argent, 'RTO de la classe argent').toBeLessThanOrEqual(RTO_MAX_S.argent);
      expect(rtoS.bronze, 'RTO de la classe bronze').toBeLessThanOrEqual(RTO_MAX_S.bronze);
      // CLU-21 : aucune instance ne reste sur le nœud tombé, toutes sont replacées ailleurs (réserve de capacité).
      for (const c of CLASSES) {
        expect(replacees[c]).toHaveLength(INSTANCES[c]);
        expect(replacees[c]).not.toContain(cible);
      }
    }, 3_000_000);
  }

  it('CLU-12 : RTO de la classe Or (instances et base) ≤ 30 s, plafond du TDR §8.5 — « à démontrer au lot 3, à défaut révisé par ADR »', () => {
    expect(mesures.length, 'aucun tour mesuré').toBeGreaterThan(0);
    for (const m of mesures) {
      expect(m.rtoS.or, `tour ${String(m.tour)} : instances de la classe Or`).toBeLessThanOrEqual(RTO_MAX_S.or);
      expect(m.rtoS.base, `tour ${String(m.tour)} : base de la classe Or`).toBeLessThanOrEqual(RTO_MAX_S.or);
    }
  });
});
