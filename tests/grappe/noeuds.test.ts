/**
 * T3-01 — ajout, retrait et mises à jour de nœuds SOUS CHARGE, sur une grappe k3d réelle PRIVÉE (CLU-05, CLU-06,
 * TST-15). Une charge réelle écrit en continu dans PostgreSQL (CloudNativePG, 3 instances, réplication
 * synchrone) par le réseau de la grappe ; chaque écriture CONFIRMÉE est notée hors de la grappe, puis relue : aucune
 * ne doit manquer (INV-04). Preuves :
 *  - retrait dangereux REFUSÉ sur état réel, avant tout effet : aucune place pour reconstruire (REPLICAS_SANS_ACCUEIL),
 *    serveur etcd perdu (QUORUM_ETCD, MINIMUM_SERVEURS) et instance PostgreSQL perdue (REPLIQUES_SOUS_QUORUM) ;
 *  - extension : un nœud rejoint par la chaîne d'inscription (jeton propre, teinte de non-admission levée) sans coupure ;
 *  - retrait sûr : cordon, bascule du primaire, vidange, réplique reconstruite sur le nœud ajouté, révocation, retrait ;
 *  - mise à jour progressive : un nœud à la fois, domaine par domaine, grappe saine entre deux nœuds ;
 *  - mise à jour défectueuse (nœud qui ne redémarre pas) : arrêt automatique, retour arrière, nœuds suivants intacts.
 * Limites, écrites : « mettre à jour » un nœud = le redémarrer (aucune nouvelle version du système ni de k3s) ;
 * l'effacement cryptographique et le matériel ne sont pas éprouvés (ENG-07) ; Garage, Valkey et MariaDB ne sont pas
 * déployés sur ce banc (règles éprouvées en unité, tests/contracts/maintenance-noeuds.test.ts).
 *
 * Lancement : flock /tmp/grappe.lock npx vitest run tests/grappe/noeuds.test.ts
 * Grappe PRIVÉE (SOUVERAIN_GRAPPE, défaut h3-t301, réseau 172.30.0.0/16), détruite à la fin ; jamais la grappe partagée.
 */
import { execFile, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deroulerMiseAJour,
  evaluerRetrait,
  retirerNoeud,
  type PorteMaintenance,
} from '../../contracts/src/maintenance-noeuds.js';
import { grappeKubectl, type ActionsMachine } from '../../apps/api/src/infra/maintenance-kubectl.js';

const R = new URL('../../', import.meta.url).pathname;
const NOM = process.env['SOUVERAIN_GRAPPE'] ?? 'h3-t301';
const PAR_DEFAUT = 'souverain-grappe-essai';
if (NOM === PAR_DEFAUT) throw new Error('la grappe d’essai partagée ne doit jamais être modifiée par cet essai');
const ENV = {
  ...process.env,
  SOUVERAIN_GRAPPE: NOM,
  SOUVERAIN_SOUS_RESEAU: process.env['SOUVERAIN_SOUS_RESEAU'] ?? '172.30.0.0/16',
  SOUVERAIN_VIP: process.env['SOUVERAIN_VIP'] ?? '172.30.0.250',
  PATH: `${join(R, '.outils/bin')}:${process.env['PATH'] ?? ''}`,
};
const NS = 'h3-donnees';
const PG = 'pgh3';
const ROLE = 'souverain.internal/role';
const VERSION = 'souverain.internal/version';
const S0 = `k3d-${NOM}-server-0`;
const S1 = `k3d-${NOM}-server-1`;
const S2 = `k3d-${NOM}-server-2`;
const A0 = `k3d-${NOM}-agent-0`;
const N5 = 'k3d-h3n1-0'; // nœud ajouté (k3d nomme le conteneur k3d-<nom>-0)
const execP = promisify(execFile);
const dormir = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

async function docker(...a: string[]): Promise<string> {
  return (await execP('docker', a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })).stdout.trim();
}
const PANNE_API =
  /connect|refused|is not running|No such container|timeout|deadline|Unable to|Unavailable|EOF|restarting|paused/i;
/** kubectl dans un serveur de contrôle ; un serveur arrêté ou en redémarrage est contourné par le suivant. */
async function kubectl(args: readonly string[], entree?: string): Promise<string> {
  let derniere: unknown;
  for (const s of [0, 1, 2]) {
    try {
      const p = execP(
        'docker',
        [
          'exec',
          ...(entree === undefined ? [] : ['-i']),
          `k3d-${NOM}-server-${String(s)}`,
          'kubectl',
          '--request-timeout=30s',
          ...args,
        ],
        {
          encoding: 'utf8',
          maxBuffer: 256 * 1024 * 1024,
        },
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

async function attendre(quoi: string, ms: number, cond: () => Promise<boolean>): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await cond().catch(() => false)) return;
    await dormir(3000);
  }
  throw new Error(`délai dépassé : ${quoi}`);
}

// ─── Charge réelle : écritures PostgreSQL continues, confirmations notées hors de la grappe ────────────────────────
const IMAGE_PG =
  'ghcr.io/cloudnative-pg/postgresql:18.6@sha256:899d3ed526b659d77935dde0e6bf2d69dbbf17d3d8c6486ca8cfd04bd3c18533';
let identifiants: { user: string; password: string };
const confirmes: { id: number; t: number }[] = [];
const erreurs: number[] = [];
let enCharge = false;
let boucle: Promise<void> = Promise.resolve();
const chargeActive = (): boolean => enCharge;

async function ipsNoeuds(): Promise<string[]> {
  const noms = (await docker('ps', '--format', '{{.Names}}'))
    .split('\n')
    .filter((n) => new RegExp(`^k3d-(${NOM}-(server|agent)-[0-9]+|h3n[0-9]+-0)$`).test(n));
  const ips: string[] = [];
  for (const n of noms) {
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
    port: 30543,
    user: identifiants.user,
    password: identifiants.password,
    database: 'app',
    ssl: { rejectUnauthorized: false }, // certificat interne de la grappe d'essai
    connectionTimeoutMillis: 3000,
    statement_timeout: 6000,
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
  enCharge = true;
  boucle = (async () => {
    let id = 0;
    let c: pg.Client | undefined;
    while (chargeActive()) {
      try {
        if (c === undefined) {
          for (const ip of await ipsNoeuds()) {
            c = await connecter(ip).catch(() => undefined);
            if (c !== undefined) break;
          }
          if (c === undefined) throw new Error('aucun nœud joignable');
        }
        id++;
        await c.query('INSERT INTO charge_t301 (id, ecrit_le) VALUES ($1, now())', [id]);
        confirmes.push({ id, t: Date.now() }); // confirmée par la base : durabilité synchrone exigée
      } catch {
        erreurs.push(Date.now());
        await c?.end().catch(() => undefined);
        c = undefined;
        await dormir(300);
      }
      await dormir(20);
    }
    await c?.end().catch(() => undefined);
  })();
}
async function arreterCharge(): Promise<void> {
  enCharge = false;
  await boucle;
}
/** Écritures confirmées qui manquent à la base : INV-04 exige 0. Une base injoignable n'est jamais « 0 perdue ». */
async function perdues(): Promise<number> {
  const ids = confirmes.map((x) => x.id);
  const trouvees = await depuisUnNoeud(async (c) =>
    Number(
      (await c.query<{ n: string }>('SELECT count(*) AS n FROM charge_t301 WHERE id = ANY($1::int[])', [ids])).rows[0]
        ?.n,
    ),
  );
  return ids.length - trouvees;
}
/** Plus longue interruption des confirmations dans [de, a], en ms (0 si la charge n'a jamais cessé de confirmer). */
function ecartMax(de: number, a: number): number {
  const ts = [de, ...confirmes.map((x) => x.t).filter((t) => t >= de && t <= a), a].sort((x, y) => x - y);
  return Math.max(...ts.slice(1).map((t, i) => t - (ts[i] ?? t)));
}

// ─── Machines de la simulation ─────────────────────────────────────────────────────────────────────────────────────
const versions = new Map<string, string>();
const precedentes = new Map<string, string>();
let echecSur: string | undefined;
const journal: string[] = [];
const machine: ActionsMachine = {
  async mettreAJour(n, v) {
    journal.push(`maj ${n} ${v}`);
    precedentes.set(n, versions.get(n) ?? 'v1');
    if (echecSur === n) {
      await docker('stop', n); // mise à jour défectueuse : la machine ne redémarre pas
      return;
    }
    await docker('restart', n);
    await kubectl(['label', 'node', n, '--overwrite', `${VERSION}=${v}`]);
    versions.set(n, v);
  },
  async revenir(n) {
    journal.push(`retour ${n}`);
    const avant = precedentes.get(n) ?? 'v1';
    if ((await docker('inspect', '-f', '{{.State.Running}}', n)) === 'true') await docker('restart', n);
    else await docker('start', n);
    await attendre(`${n} de retour`, 300_000, async () =>
      (await kubectl(['get', 'node', n, '--no-headers'])).includes(' Ready '),
    );
    await kubectl(['label', 'node', n, '--overwrite', `${VERSION}=${avant}`]);
    versions.set(n, avant);
  },
  async revoquer(n) {
    // CLU-08 : la liste de révocation lue par la politique d'admission (le plan de contrôle la réécrit en production).
    await kubectl([
      '-n',
      'kube-system',
      'patch',
      'configmap',
      'souverain-identites-revoquees',
      '--type=merge',
      '-p',
      JSON.stringify({ data: { [n]: 'retrait T3-01' } }),
    ]);
  },
  async retirer(n) {
    await execP(join(R, '.outils/bin/k3d'), ['node', 'delete', n], { env: ENV });
  },
  effacer: () => Promise.resolve({ preuve: 'a_fournir_sur_materiel' as const }),
  ecrituresPerdues: perdues,
};
const porteDe = (delaiStableMs: number): PorteMaintenance => {
  const p = grappeKubectl({ kubectl: (a) => kubectl(a), machine, delaiStableMs, intervalleMs: 3000 });
  // Le journal des gestes permet de vérifier qu'aucun nœud n'est touché avant la fin du précédent.
  return {
    ...p,
    cordonner: (n) => {
      journal.push(`cordonner ${n}`);
      return p.cordonner(n);
    },
    decordonner: (n) => {
      journal.push(`decordonner ${n}`);
      return p.decordonner(n);
    },
  };
};
const PG_PRETS = async (): Promise<number> =>
  (await json<{ status?: { readyInstances?: number } }>('-n', NS, 'get', `cluster/${PG}`)).status?.readyInstances ?? 0;
const nœudsDePg = async (): Promise<string[]> =>
  (
    await json<{ items: { spec: { nodeName?: string }; status: { phase: string } }[] }>(
      '-n',
      NS,
      'get',
      'pods',
      '-l',
      `cnpg.io/cluster=${PG}`,
    )
  ).items
    .filter((p) => p.status.phase === 'Running')
    .map((p) => p.spec.nodeName ?? '');
const pretsTous = async (n: number): Promise<boolean> =>
  (await kubectl(['get', 'nodes', '--no-headers'])).split('\n').filter((l) => / Ready /.test(l)).length === n;

beforeAll(async () => {
  const sim = join(R, 'infra/grappe/simulation.sh');
  // Hôte partagé et chargé : « creer » est idempotent (grappe présente = réutilisée, images réimportées) ; relancé
  // si un nœud met plus de 2 min à démarrer son containerd.
  for (let essai = 1; ; essai++) {
    try {
      execFileSync(sim, ['creer'], { env: ENV, stdio: 'pipe', timeout: 1_200_000 });
      break;
    } catch (e) {
      if (essai >= 3) throw e;
    }
  }
  execFileSync(join(R, 'infra/platform/cnpg/simulation.sh'), ['installer'], {
    env: ENV,
    stdio: 'pipe',
    timeout: 900_000,
  });
  // Rôle « stockage » (TDR §7.1, `sto`) : la base ne se place que sur les nœuds de ce rôle.
  for (const n of [S1, S2, A0]) await kubectl(['label', 'node', n, '--overwrite', `${ROLE}=sto`]);
  await kubectl(['create', 'namespace', NS]);
  await kubectl(
    ['apply', '-f', '-'],
    JSON.stringify({
      apiVersion: 'postgresql.cnpg.io/v1',
      kind: 'Cluster',
      metadata: { name: PG, namespace: NS },
      spec: {
        instances: 3,
        imageName: IMAGE_PG,
        primaryUpdateStrategy: 'unsupervised',
        bootstrap: { initdb: { database: 'app', owner: 'app' } },
        // DAT-03, INV-04 : mêmes réglages que la grappe du plan de contrôle.
        postgresql: { synchronous: { method: 'any', number: 1, dataDurability: 'required' } },
        storage: { size: '1Gi', storageClass: 'local-path' },
        affinity: {
          enablePodAntiAffinity: true,
          topologyKey: 'kubernetes.io/hostname',
          podAntiAffinityType: 'required',
          nodeSelector: { [ROLE]: 'sto' },
        },
      },
    }),
  );
  await kubectl(
    ['apply', '-f', '-'],
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: `${PG}-np`, namespace: NS },
      spec: {
        type: 'NodePort',
        selector: { 'cnpg.io/cluster': PG, 'cnpg.io/instanceRole': 'primary' },
        ports: [{ port: 5432, targetPort: 5432, nodePort: 30543 }],
      },
    }),
  );
  await attendre('3 instances prêtes', 900_000, async () => (await PG_PRETS()) === 3);
  const secret = await json<{ data: { username: string; password: string } }>('-n', NS, 'get', `secret/${PG}-app`);
  identifiants = {
    user: Buffer.from(secret.data.username, 'base64').toString(),
    password: Buffer.from(secret.data.password, 'base64').toString(),
  };
  await depuisUnNoeud((c) =>
    c.query('CREATE TABLE IF NOT EXISTS charge_t301 (id int PRIMARY KEY, ecrit_le timestamptz NOT NULL)'),
  );
  demarrerCharge();
  await attendre('charge établie', 60_000, () => Promise.resolve(confirmes.length >= 20));
  for (const n of [S0, S1, S2, A0]) versions.set(n, 'v1');
}, 2_400_000);

afterAll(async () => {
  await arreterCharge().catch(() => undefined);
  await docker('unpause', S2).catch(() => undefined);
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['detruire'], { env: ENV, stdio: 'pipe', timeout: 300_000 });
  await docker('rm', '-f', 'k3d-h3n1-0').catch(() => undefined);
}, 400_000);

describe('T3-01 — nœuds sous charge réelle (CLU-05, CLU-06, TST-15)', () => {
  it('CLU-05 : retrait dangereux refusé sur l’état réel — aucune place pour reconstruire la réplique ; rien n’est cordonné ni vidangé', async () => {
    const porte = porteDe(60_000);
    const e = await porte.etat();
    expect(e.groupes.find((g) => g.groupe === `${NS}/${PG}`)?.souhaitees).toBe(3);
    expect(e.repliques.filter((r) => r.groupe === `${NS}/${PG}` && r.saine)).toHaveLength(3);
    const codes = evaluerRetrait(e, A0, 'retrait').map((r) => r.code);
    expect(codes).toContain('REPLICAS_SANS_ACCUEIL'); // 3 nœuds « sto » pour 3 instances : aucun nœud libre
    journal.length = 0;
    const r = await retirerNoeud(porte, A0);
    expect(r.statut).toBe('refuse');
    expect(journal).toEqual([]);
    const a0 = await json<{ spec: { unschedulable?: boolean } }>('get', 'node', A0);
    expect(a0.spec.unschedulable).not.toBe(true);
    expect(await PG_PRETS()).toBe(3);
  }, 300_000);

  it('CLU-05 : serveur etcd et instance PostgreSQL perdus — vidange et retrait d’un autre serveur refusés avant tout effet', async () => {
    const avant = confirmes.length;
    await docker('pause', S2); // le serveur et son instance PostgreSQL cessent de répondre (brutalement)
    try {
      await attendre(
        'nœud et instance perdus constatés par la grappe',
        240_000,
        async () => (await kubectl(['get', 'node', S2, '--no-headers'])).includes('NotReady') && (await PG_PRETS()) < 3,
      );
      const porte = porteDe(60_000);
      const e = await porte.etat();
      const serveur = evaluerRetrait(e, S1, 'vidange').map((r) => r.code);
      expect(serveur).toContain('QUORUM_ETCD'); // S0 seul sain : 1 membre sur 3, quorum 2
      expect(evaluerRetrait(e, S1, 'retrait').map((r) => r.code)).toEqual(
        expect.arrayContaining(['QUORUM_ETCD', 'MINIMUM_SERVEURS']),
      );
      expect(evaluerRetrait(e, A0, 'vidange').map((r) => r.code)).toContain('REPLIQUES_SOUS_QUORUM'); // une instance déjà perdue
      journal.length = 0;
      const r = await retirerNoeud(porte, S1);
      expect(r.statut).toBe('refuse');
      expect(r.refus?.map((x) => x.code)).toContain('QUORUM_ETCD');
      const m = await deroulerMiseAJour(porte, 'v-refusee');
      expect(m).toMatchObject({ statut: 'arretee', misAJour: 0 }); // grappe déjà dégradée : aucune mise à jour
      expect(journal).toEqual([]);
      expect(await kubectl(['get', 'node', S1, '-o', 'jsonpath={.spec.unschedulable}'])).toBe('');
    } finally {
      await docker('unpause', S2);
    }
    await attendre('grappe rétablie', 600_000, async () => (await pretsTous(4)) && (await PG_PRETS()) === 3);
    expect(confirmes.length).toBeGreaterThan(avant); // la charge a continué : l'écriture n'a jamais été interrompue longtemps
    expect(await perdues()).toBe(0);
  }, 1_200_000);

  it('CLU-05 et TST-15 : ajout d’un nœud en charge — chaîne d’inscription, aucune coupure, moins de 30 min', async () => {
    const t0 = Date.now();
    const e0 = erreurs.length;
    // Asynchrone : la charge tourne dans ce processus et ne doit pas être gelée pendant l'ajout.
    const sortie = (
      await execP(join(R, 'infra/grappe/noeuds-simulation.sh'), ['ajouter', 'h3n1', 'mere-b', `${ROLE}=sto`], {
        env: ENV,
        encoding: 'utf8',
        timeout: 1_700_000,
      })
    ).stdout;
    const t1 = Date.now();
    expect(sortie).toContain(`${N5} admis`);
    expect(t1 - t0).toBeLessThan(30 * 60_000); // TST-15 : ≤ 30 min
    const n = await json<{
      metadata: { labels: Record<string, string> };
      spec: { taints?: { key: string }[] };
      status: { conditions: { type: string; status: string }[] };
    }>('get', 'node', N5);
    expect(n.status.conditions.find((c) => c.type === 'Ready')?.status).toBe('True');
    expect((n.spec.taints ?? []).map((t) => t.key)).not.toContain('souverain.internal/non-admis'); // levée à l'admission
    expect(n.metadata.labels['souverain.internal/noeud']).toMatch(/^[0-9a-f]{16}$/); // identité imposée à l'enregistrement
    expect(await kubectl(['-n', 'kube-system', 'get', 'secrets', '-o', 'name'])).not.toContain('bootstrap-token-'); // jeton à usage unique
    // Le nœud prend de la charge.
    await kubectl([
      'run',
      'sonde-n5',
      '--image=docker.io/library/busybox:1.37.0',
      '--image-pull-policy=Never',
      `--overrides=${JSON.stringify({ spec: { nodeName: N5 } })}`,
      '--restart=Never',
      '--',
      'sleep',
      '600',
    ]);
    await attendre('sonde sur le nouveau nœud', 180_000, async () =>
      (await kubectl(['get', 'pod', 'sonde-n5', '--no-headers'])).includes('Running'),
    );
    await kubectl(['delete', 'pod', 'sonde-n5', '--wait=false']);
    // Aucune coupure : la charge a continué de confirmer pendant tout l'ajout, sans erreur.
    expect(erreurs.slice(e0).filter((t) => t >= t0 && t <= t1)).toEqual([]);
    expect(ecartMax(t0, t1)).toBeLessThan(5000);
    expect(await perdues()).toBe(0);
    process.stdout.write(
      `T3-01 ajout : ${String(Math.round((t1 - t0) / 1000))} s, écart max entre deux écritures confirmées ${String(ecartMax(t0, t1))} ms\n`,
    );
  }, 1_800_000);

  it('CLU-05 : retrait sûr sous charge — cordon, vidange, réplique reconstruite sur le nœud ajouté, révocation, retrait ; aucune écriture confirmée perdue', async () => {
    const porte = porteDe(600_000);
    const e = await porte.etat();
    expect(evaluerRetrait(e, A0, 'retrait')).toEqual([]); // le nœud ajouté offre la place
    expect(await nœudsDePg()).toContain(A0);
    const t0 = Date.now();
    journal.length = 0;
    const r = await retirerNoeud(porte, A0, { delaiReconstructionMs: 900_000, intervalleMs: 5000 });
    const t1 = Date.now();
    expect(r).toMatchObject({ statut: 'retire', effacement: 'a_fournir_sur_materiel' }); // ENG-07 : aucune preuve d'effacement simulée
    expect(journal[0]).toBe(`cordonner ${A0}`);
    const noms = (await kubectl(['get', 'nodes', '-o', 'name'])).split('\n');
    expect(noms).not.toContain(`node/${A0}`);
    expect(await docker('ps', '-a', '--format', '{{.Names}}')).not.toContain(A0);
    await attendre('3 instances prêtes', 600_000, async () => (await PG_PRETS()) === 3);
    const sur = await nœudsDePg();
    expect(sur).not.toContain(A0);
    expect(new Set(sur).size).toBe(3); // nœuds distincts (CLU-09)
    expect(sur).toContain(N5); // reconstruite sur le nœud ajouté
    const liste = await json<{ data: Record<string, string> }>(
      '-n',
      'kube-system',
      'get',
      'configmap/souverain-identites-revoquees',
    );
    expect(Object.keys(liste.data)).toContain(A0); // identités révoquées (CLU-08)
    expect(confirmes.filter((x) => x.t >= t0 && x.t <= t1).length).toBeGreaterThan(0); // la charge a continué
    expect(await perdues()).toBe(0); // INV-04
    process.stdout.write(
      `T3-01 retrait : ${String(Math.round((t1 - t0) / 1000))} s, écart max ${String(ecartMax(t0, t1))} ms, erreurs ${String(erreurs.filter((t) => t >= t0 && t <= t1).length)}\n`,
    );
  }, 2_400_000);

  it('CLU-06 : mise à jour progressive sous charge — un nœud à la fois, domaine par domaine, grappe saine entre deux nœuds', async () => {
    const porte = porteDe(600_000);
    expect((await porte.etat()).noeuds).toHaveLength(4);
    journal.length = 0;
    const t0 = Date.now();
    const r = await deroulerMiseAJour(porte, 'v2');
    const t1 = Date.now();
    expect(r.motifs ?? []).toEqual([]);
    expect(r).toMatchObject({ statut: 'terminee', misAJour: 4 });
    // Chaque nœud : cordon → mise à jour → remise en service, sans qu'un autre nœud soit cordonné entre-temps.
    let cordonne: string | undefined;
    const ordre: string[] = [];
    for (const l of journal) {
      const [geste, n] = l.split(' ');
      if (geste === 'cordonner') {
        expect(cordonne).toBeUndefined();
        cordonne = n;
        ordre.push(n ?? '');
      }
      if (geste === 'decordonner') {
        expect(cordonne).toBe(n);
        cordonne = undefined;
      }
    }
    expect(ordre).toEqual([S0, S1, S2, N5]); // le domaine des serveurs d'abord, puis le nœud de travail
    for (const n of [S0, S1, S2, N5])
      expect(
        await kubectl(['get', 'node', n, '-o', `jsonpath={.metadata.labels.${VERSION.replace(/\./g, '\\.')}}`]),
      ).toBe('v2');
    await attendre('3 instances prêtes', 600_000, async () => (await PG_PRETS()) === 3);
    expect(await perdues()).toBe(0); // INV-04
    process.stdout.write(
      `T3-01 mise à jour : ${String(Math.round((t1 - t0) / 1000))} s, écart max ${String(ecartMax(t0, t1))} ms, erreurs ${String(erreurs.filter((t) => t >= t0 && t <= t1).length)}\n`,
    );
  }, 3_600_000);

  it('CLU-06 : mise à jour défectueuse — arrêt automatique, retour arrière du domaine en cours, nœuds suivants intacts', async () => {
    const porte = porteDe(240_000);
    journal.length = 0;
    echecSur = S1; // la deuxième machine ne redémarre pas après sa « mise à jour »
    let r;
    try {
      r = await deroulerMiseAJour(porte, 'v3');
    } finally {
      echecSur = undefined;
    }
    expect(r.statut).toBe('arretee');
    expect(r.motifs?.join(' ')).toContain(S1);
    expect(r.retablis).toEqual(expect.arrayContaining([S0, S1])); // retour arrière du domaine en cours
    // Les nœuds suivants n'ont jamais été touchés.
    expect(journal.filter((l) => l.startsWith('maj ')).map((l) => l.split(' ')[1])).toEqual([S0, S1]);
    expect(journal.some((l) => l.includes(S2) || l.includes(N5))).toBe(false);
    for (const n of [S0, S1, S2, N5])
      expect(
        await kubectl(['get', 'node', n, '-o', `jsonpath={.metadata.labels.${VERSION.replace(/\./g, '\\.')}}`]),
      ).toBe('v2');
    await attendre(
      'grappe saine et 3 instances',
      600_000,
      async () => (await pretsTous(4)) && (await PG_PRETS()) === 3,
    );
    expect(await perdues()).toBe(0);
  }, 3_600_000);

  it('INV-04 : bilan de la charge — des milliers d’écritures confirmées, toutes relues', async () => {
    await arreterCharge();
    expect(confirmes.length).toBeGreaterThan(500);
    expect(await perdues()).toBe(0);
    process.stdout.write(
      `T3-01 charge : ${String(confirmes.length)} écritures confirmées, ${String(erreurs.length)} refusées (non confirmées), 0 perdue\n`,
    );
  }, 300_000);
});
