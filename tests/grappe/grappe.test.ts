/**
 * T1-05 — grappe d'une région en simulation (infra/grappe/simulation.sh : 3 serveurs k3s, etcd intégré,
 * équilibreur devant l'API) : perte d'un serveur de contrôle SOUS CHARGE sans perte d'écriture confirmée
 * (CLU-13), aucun secret en clair au repos (SEC-02), 200 pods et /23 par nœud (CLU-14), plan de contrôle en
 * deux instances avec PostgreSQL dédié (CLU-18), une grappe par région (CLU-01), secrets Git chiffrés par
 * SOPS + age (SEC-02, ADR-40).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { refusSecret } from '../depot/secrets-git.test.js';
import { grappeKubernetes } from '../../apps/api/src/infra/grappe-k8s.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
const OUTILS = join(R, '.outils/bin');
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();
/** Journal complet d'un conteneur : k3s écrit sur la sortie d'erreur, les deux flux sont lus. */
const journalDocker = (n: string): string => {
  const r = spawnSync('docker', ['logs', n], { encoding: 'utf8', maxBuffer: 1 << 30 });
  return `${r.stdout}${r.stderr}`;
};
const kubectl = (...a: string[]): string => docker('exec', `k3d-${NOM}-server-1`, 'kubectl', ...a);

interface Acces {
  readonly serveur: string;
  readonly ca: Buffer;
  readonly cert: Buffer;
  readonly cle: Buffer;
}
let acces: Acces;

/** Appel de l'API Kubernetes par l'équilibreur (adresse unique de l'API, CLU-13). */
function kube(
  methode: string,
  chemin: string,
  corps?: unknown,
  serveur = acces.serveur,
): Promise<{ statut: number; corps: string }> {
  return new Promise((ok, ko) => {
    const u = new URL(chemin, serveur);
    const req = request(
      {
        method: methode,
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        ca: acces.ca,
        cert: acces.cert,
        key: acces.cle,
        headers: { 'content-type': 'application/json' },
        timeout: 2000, // délai d'un client d'API ordinaire ; au-delà, nouvelle tentative
      },
      (rep) => {
        let t = '';
        rep.on('data', (m: Buffer) => (t += m.toString()));
        rep.on('end', () => {
          ok({ statut: rep.statusCode ?? 0, corps: t });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('délai')));
    req.on('error', ko);
    if (corps !== undefined) req.write(JSON.stringify(corps));
    req.end();
  });
}

beforeAll(async () => {
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 400_000 });
  const conf = parse(execFileSync(join(OUTILS, 'k3d'), ['kubeconfig', 'get', NOM], { encoding: 'utf8' })) as {
    clusters: { cluster: { server: string; 'certificate-authority-data': string } }[];
    users: { user: { 'client-certificate-data': string; 'client-key-data': string } }[];
  };
  const c = conf.clusters[0]?.cluster;
  const u = conf.users[0]?.user;
  acces = {
    serveur: (c?.server ?? '').replace('0.0.0.0', '127.0.0.1'),
    ca: Buffer.from(c?.['certificate-authority-data'] ?? '', 'base64'),
    cert: Buffer.from(u?.['client-certificate-data'] ?? '', 'base64'),
    cle: Buffer.from(u?.['client-key-data'] ?? '', 'base64'),
  };
  for (let i = 0; i < 120; i++) {
    const ok = await kube('GET', '/readyz').then(
      (r) => r.statut === 200,
      () => false,
    );
    if (ok) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}, 450_000);
afterAll(() => {
  // La grappe est gardée pour les essais suivants ; un serveur arrêté par un essai est toujours relancé.
  docker('start', `k3d-${NOM}-server-0`);
});

describe('T1-05 — grappe d’une région (simulation)', () => {
  it('CLU-14 : 200 pods par nœud et un /23 par nœud ; trois serveurs de contrôle', () => {
    const n = JSON.parse(kubectl('get', 'nodes', '-o', 'json')) as {
      items: {
        metadata: { labels: Record<string, string> };
        spec: { podCIDR: string };
        status: { capacity: { pods: string } };
      }[];
    };
    // Trois serveurs de contrôle et un agent : 200 pods et un /23 sur TOUS les nœuds (E-34).
    expect(n.items).toHaveLength(4);
    for (const x of n.items) {
      expect(x.status.capacity.pods).toBe('200');
      expect(x.spec.podCIDR).toMatch(/^10\.42\.\d+\.0\/23$/);
    }
    expect(n.items.filter((x) => x.metadata.labels['node-role.kubernetes.io/control-plane'] === 'true')).toHaveLength(
      3,
    );
    // Les serveurs tournent avec la configuration du banc (lab/banc/k3s-config.yaml), aux seuls écarts Docker
    // près : le fichier monté est celui que dérive config-simulation.mjs du fichier de référence ACTUEL.
    const dossier = mkdtempSync(join(tmpdir(), 'cfg-'));
    execFileSync('node', [
      join(R, 'infra/grappe/config-simulation.mjs'),
      join(dossier, 'c.yaml'),
      join(dossier, 'a.yaml'),
    ]);
    const attendu = readFileSync(join(dossier, 'c.yaml'), 'utf8');
    const attenduAgent = readFileSync(join(dossier, 'a.yaml'), 'utf8');
    rmSync(dossier, { recursive: true });
    expect(docker('exec', `k3d-${NOM}-agent-0`, 'cat', '/etc/rancher/k3s/config.yaml')).toBe(attenduAgent.trim());
    const refAgent = parse(readFileSync(join(R, 'lab/banc/k3s-agent-config.yaml'), 'utf8')) as Record<string, unknown>;
    const simAgent = parse(attenduAgent) as Record<string, unknown>;
    expect(
      Object.keys(refAgent)
        .filter((k) => JSON.stringify(refAgent[k]) !== JSON.stringify(simAgent[k]))
        .sort(),
    ).toEqual(['kubelet-arg', 'server', 'token-file']);
    expect(simAgent['kubelet-arg']).toContain('max-pods=200');
    for (const s of [0, 1, 2])
      expect(docker('exec', `k3d-${NOM}-server-${String(s)}`, 'cat', '/etc/rancher/k3s/config.yaml')).toBe(
        attendu.trim(),
      );
    const ref = parse(readFileSync(join(R, 'lab/banc/k3s-config.yaml'), 'utf8')) as Record<string, unknown>;
    const sim = parse(attendu) as Record<string, unknown>;
    const ecarts = Object.keys(ref).filter((k) => JSON.stringify(ref[k]) !== JSON.stringify(sim[k]));
    expect(ecarts.sort()).toEqual(
      [
        'cluster-cidr',
        'flannel-backend',
        'kube-controller-manager-arg',
        'kubelet-arg',
        'service-cidr',
        'token-file',
        'tls-san',
      ].sort(),
    );
    expect(sim['kube-controller-manager-arg']).toContain('node-cidr-mask-size-ipv4=23');
    expect(sim['kubelet-arg']).toContain('max-pods=200');
  });

  it('CLU-14 : en charge, un nœud de travail porte 200 pods en marche, adresses dans son /23 ; le 201e est refusé', () => {
    const cible = `k3d-${NOM}-agent-0`;
    const image = 'docker.io/rancher/mirrored-pause:3.10.2';
    const ns = `charge-clu14-${randomBytes(3).toString('hex')}`;
    kubectl('create', 'namespace', ns);
    try {
      const deja = kubectl('get', 'pods', '-A', '--field-selector', `spec.nodeName=${cible}`, '--no-headers')
        .split('\n')
        .filter((l) => l.trim() !== '' && !/Completed|Succeeded|Failed/.test(l)).length;
      const n = 200 - deja;
      const modele = (nom: string, repliques: number): string => `apiVersion: apps/v1
kind: Deployment
metadata: { name: ${nom}, namespace: ${ns} }
spec:
  replicas: ${String(repliques)}
  selector: { matchLabels: { app: ${nom} } }
  template:
    metadata: { labels: { app: ${nom} } }
    spec:
      nodeSelector: { kubernetes.io/hostname: ${cible} }
      terminationGracePeriodSeconds: 0
      containers: [{ name: p, image: ${image}, imagePullPolicy: Never, resources: { requests: { cpu: 1m, memory: 1Mi } } }]
`;
      execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], {
        input: modele('charge', n),
      });
      execFileSync(
        'docker',
        [
          'exec',
          `k3d-${NOM}-server-1`,
          'kubectl',
          '-n',
          ns,
          'rollout',
          'status',
          'deployment/charge',
          '--timeout=600s',
        ],
        { stdio: 'pipe' },
      );
      const pods = JSON.parse(kubectl('-n', ns, 'get', 'pods', '-o', 'json')) as {
        items: { spec: { nodeName: string }; status: { phase: string; podIP: string } }[];
      };
      expect(pods.items.filter((p) => p.status.phase === 'Running')).toHaveLength(n);
      const cidr = kubectl('get', 'node', cible, '-o', 'jsonpath={.spec.podCIDR}');
      const [base] = cidr.split('/');
      const [a, b, c] = (base ?? '').split('.').map(Number);
      for (const p of pods.items) {
        expect(p.spec.nodeName).toBe(cible);
        const [x, y, z] = p.status.podIP.split('.').map(Number);
        expect([x, y]).toEqual([a, b]);
        expect(z === c || z === (c ?? 0) + 1).toBe(true);
      }
      // Témoin de la limite : un pod de plus sur ce nœud n'est pas placé (« Too many pods »).
      execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], {
        input: modele('de-trop', 1),
      });
      let motif = '';
      for (let i = 0; i < 30 && !motif.includes('Too many pods'); i++) {
        execFileSync('sleep', ['2']);
        motif = kubectl(
          '-n',
          ns,
          'get',
          'events',
          '--field-selector',
          'reason=FailedScheduling',
          '-o',
          'jsonpath={.items[*].message}',
        );
      }
      expect(motif).toContain('Too many pods');
    } finally {
      kubectl('delete', 'namespace', ns, '--wait=false');
    }
  }, 900_000);

  it('SEC-02 : un secret de la grappe n’est jamais en clair dans etcd (chiffrement au repos)', () => {
    const marque = `SECRET-EN-CLAIR-${randomBytes(8).toString('hex')}`;
    const temoin = `TEMOIN-EN-CLAIR-${randomBytes(8).toString('hex')}`;
    const suffixe = randomBytes(3).toString('hex');
    kubectl('create', 'secret', 'generic', `essai-${suffixe}`, `--from-literal=valeur=${marque}`);
    // Témoin positif : une ConfigMap n'est pas chiffrée — la recherche DOIT la trouver en clair.
    kubectl('create', 'configmap', `temoin-${suffixe}`, `--from-literal=valeur=${temoin}`);
    execFileSync('sleep', ['2']);
    expect(docker('exec', `k3d-${NOM}-server-0`, 'k3s', 'secrets-encrypt', 'status')).toMatch(
      /Encryption Status: Enabled/,
    );
    const trouve = (texte: string): boolean =>
      docker(
        'exec',
        `k3d-${NOM}-server-1`,
        'sh',
        '-c',
        `grep -rlF "${texte}" /var/lib/rancher/k3s/server/db/etcd/member >/dev/null && echo oui || echo non`,
      ) === 'oui';
    expect(trouve(temoin)).toBe(true);
    expect(trouve(marque)).toBe(false);
  }, 240_000);

  it('CLU-13 : perte brutale du meneur etcd sous charge — l’API reste servie par l’équilibreur, aucune écriture confirmée perdue', async () => {
    // Meneur etcd : métrique etcd_server_is_leader de chaque serveur (port local des métriques d'etcd).
    const estMeneur = (i: number): boolean => {
      try {
        return /^etcd_server_is_leader 1$/m.test(
          docker('exec', `k3d-${NOM}-server-${String(i)}`, 'wget', '-qO-', 'http://127.0.0.1:2381/metrics'),
        );
      } catch {
        return false;
      }
    };
    const meneur = [0, 1, 2].findIndex(estMeneur);
    expect(meneur).toBeGreaterThanOrEqual(0);
    const survivant = `k3d-${NOM}-server-${String((meneur + 1) % 3)}`;
    const kc = (...a: string[]): string => docker('exec', survivant, 'kubectl', ...a);
    const espace = `charge-${randomBytes(3).toString('hex')}`;
    kc('create', 'namespace', espace);
    const confirmees: string[] = [];
    const reussites: number[] = []; // instants des écritures confirmées
    const ecrire = async (i: number): Promise<void> => {
      for (let essai = 0; essai < 40; essai++) {
        try {
          const r = await kube('POST', `/api/v1/namespaces/${espace}/configmaps`, {
            metadata: { name: `e-${String(i)}` },
            data: { i: String(i) },
          });
          if (r.statut === 201 || r.statut === 409) {
            confirmees.push(`e-${String(i)}`);
            reussites.push(Date.now());
            return;
          }
        } catch {
          /* reprise */
        }
        await new Promise((ok) => setTimeout(ok, 250));
      }
    };
    let arret = 0;
    const charge = (async () => {
      for (let i = 0; i < 120; i++) {
        await ecrire(i);
        await new Promise((ok) => setTimeout(ok, 50));
      }
    })();
    await new Promise((ok) => setTimeout(ok, 1500));
    arret = Date.now();
    docker('kill', `k3d-${NOM}-server-${String(meneur)}`); // perte brutale du meneur, en pleine charge
    try {
      await charge;
      expect(confirmees).toHaveLength(120);
      // Toute écriture confirmée est relue sur la grappe à 2 serveurs (quorum etcd 2/3).
      const lus = JSON.parse(kc('get', 'configmaps', '-n', espace, '-o', 'json')) as {
        items: { metadata: { name: string } }[];
      };
      const noms = new Set(lus.items.map((x) => x.metadata.name));
      for (const c of confirmees) expect(noms.has(c), c).toBe(true);
      expect((await kube('GET', '/readyz')).statut).toBe(200);
      // Indisponibilité vue des clients : plus long intervalle sans écriture confirmée autour de l'arrêt (chaque
      // tentative a un délai de 2 s : un refus compte toute sa durée). Borne : 10 s.
      const avant = reussites.filter((t) => t <= arret).at(-1) ?? arret;
      const autour = [avant, ...reussites.filter((t) => t > arret)];
      const indisponibilite = Math.max(...autour.slice(1).map((t, k) => t - (autour[k] ?? t)));
      expect(indisponibilite).toBeLessThanOrEqual(10_000);
      // Un nouveau meneur est élu parmi les survivants.
      await expect.poll(() => [0, 1, 2].filter((i) => i !== meneur).some(estMeneur), { timeout: 30_000 }).toBe(true);
    } finally {
      // Le serveur revient et rejoint la grappe.
      docker('start', `k3d-${NOM}-server-${String(meneur)}`);
      await expect
        .poll(
          () =>
            kc('get', 'nodes', '--no-headers')
              .split('\n')
              .filter((l) => / Ready /.test(l)).length,
          { timeout: 180_000 },
        )
        .toBe(4); // trois serveurs et l'agent
      await expect
        .poll(
          () => {
            try {
              return docker('exec', `k3d-${NOM}-server-${String(meneur)}`, 'kubectl', 'get', '--raw', '/readyz');
            } catch {
              return '';
            }
          },
          { timeout: 180_000 },
        )
        .toBe('ok');
    }
  }, 400_000);

  it('CLU-18 : plan de contrôle en ≥ 2 instances sur nœuds distincts, PostgreSQL dédié — accepté par l’API Kubernetes', () => {
    const docs = readFileSync(join(R, 'infra/grappe/plan-de-controle.yaml'), 'utf8')
      .split(/^---$/m)
      .map((d) => parse(d) as Record<string, unknown> & { kind: string; spec?: Record<string, unknown> });
    const api = docs.find((d) => d.kind === 'Deployment');
    expect(api?.spec?.['replicas']).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(api)).toContain('kubernetes.io/hostname');
    expect(docs.find((d) => d.kind === 'PodDisruptionBudget')?.spec?.['minAvailable']).toBe(1);
    const pg = docs.find((d) => d.kind === 'Cluster');
    expect(pg?.spec?.['instances']).toBeGreaterThanOrEqual(3);
    // Contraintes de répartition strictes (jamais « au mieux »).
    const tsc = JSON.stringify(api);
    expect(tsc).toContain('"whenUnsatisfiable":"DoNotSchedule"');
    expect(tsc).toContain('"maxSkew":1');
    expect(JSON.stringify(pg)).toContain('"podAntiAffinityType":"required"');
    // INV-04 : une réplique confirmée avant de confirmer l'écriture. Sans cette strophe, la bascule du
    // primaire peut perdre une écriture déjà confirmée, et l'essai d'exécution ci-dessous ne s'en apercevrait
    // que par chance (le délai de réplication étant plus court que la suite de l'essai).
    const sync = (pg?.spec?.['postgresql'] as { synchronous?: Record<string, unknown> } | undefined)?.synchronous;
    expect(sync, 'postgresql.synchronous absent du Cluster du plan de contrôle').toBeTruthy();
    expect(sync?.['method']).toBe('any');
    expect(Number(sync?.['number'])).toBeGreaterThanOrEqual(1);
    expect(sync?.['dataDurability'], 'une écriture ne doit jamais être confirmée seule').toBe('required');
    // Déploiement RÉEL du Deployment et du PDB, image de l'API remplacée par l'image de bac à sable figée (l'API
    // n'est publiée qu'en T2-06) : deux instances prêtes sur deux nœuds distincts. Le PostgreSQL dédié exige
    // l'opérateur CloudNativePG (T2-06) : non vérifié ici.
    const ns = 'souverain-controle';
    const sansCnpg = readFileSync(join(R, 'infra/grappe/plan-de-controle.yaml'), 'utf8')
      .split(/^---$/m)
      .filter((t) => !/^kind: Cluster$/m.test(t))
      .join('---\n')
      .replace(
        'image: souverainnet/api:essai',
        'image: docker.io/rancher/mirrored-pause:3.10.2\n          imagePullPolicy: Never',
      )
      .replace(/^\s*readinessProbe:.*$/m, '');
    try {
      // Espace propre : un reste d'un essai précédent est d'abord entièrement supprimé.
      kubectl('delete', 'namespace', ns, '--ignore-not-found', '--wait=true', '--timeout=180s');
      kubectl('create', 'namespace', ns);
      kubectl('-n', ns, 'create', 'secret', 'generic', 'souverain-api', '--from-literal=essai=1');
      execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], { input: sansCnpg });
      execFileSync(
        'docker',
        [
          'exec',
          `k3d-${NOM}-server-1`,
          'kubectl',
          '-n',
          ns,
          'rollout',
          'status',
          'deployment/souverain-api',
          '--timeout=300s',
        ],
        { stdio: 'pipe' },
      );
      const pods = JSON.parse(kubectl('-n', ns, 'get', 'pods', '-l', 'app=souverain-api', '-o', 'json')) as {
        items: { spec: { nodeName: string }; status: { phase: string } }[];
      };
      const prets = pods.items.filter((x) => x.status.phase === 'Running');
      expect(prets).toHaveLength(2);
      expect(new Set(prets.map((x) => x.spec.nodeName)).size).toBe(2);
    } finally {
      kubectl('delete', 'namespace', ns, '--wait=false');
    }
  }, 400_000);

  it('CLU-18 : PostgreSQL dédié du plan de contrôle par CloudNativePG — 3 instances prêtes sur 3 nœuds distincts, écriture confirmée relue après perte du primaire, réplication synchrone effective', async () => {
    const ns = 'souverain-controle';
    const nom = 'souverain-controle-pg';
    // Opérateur RÉEL (ADR-04) : manifeste amont figé par empreinte, images de versions.lock importées dans
    // les nœuds (aucun registre joignable depuis un nœud). Les images sont d'abord RETIRÉES des nœuds : sans
    // cela l'essai réussit sur l'état résiduel d'une exécution précédente et ne détecte plus qu'un import est
    // cassé. La sortie du script est conservée : « Command failed » seul n'apprend rien.
    const simulation = join(R, 'infra/platform/cnpg/simulation.sh');
    execFileSync(simulation, ['purger'], { encoding: 'utf8', timeout: 300_000 });
    try {
      execFileSync(simulation, ['installer'], { encoding: 'utf8', timeout: 900_000, stdio: 'pipe' });
    } catch (e) {
      const r = e as { stdout?: string; stderr?: string; message?: string };
      throw new Error(
        `installation de l’opérateur CloudNativePG : ${r.stderr ?? ''}${r.stdout ?? ''}${r.message ?? ''}`,
        { cause: e },
      );
    }
    const cluster = readFileSync(join(R, 'infra/grappe/plan-de-controle.yaml'), 'utf8')
      .split(/^---$/m)
      .filter((t) => /^kind: Cluster$/m.test(t))
      .join('---\n');
    expect(cluster).toContain(nom);

    interface Pod {
      metadata: { name: string; labels: Record<string, string> };
      spec: { nodeName: string };
      status: { phase: string };
    }
    const instances = (): Pod[] =>
      (JSON.parse(kubectl('-n', ns, 'get', 'pods', '-l', `cnpg.io/cluster=${nom}`, '-o', 'json')) as { items: Pod[] })
        .items;
    const prets = (): number =>
      (
        JSON.parse(kubectl('-n', ns, 'get', 'cluster', nom, '-o', 'json')) as {
          status?: { readyInstances?: number };
        }
      ).status?.readyInstances ?? 0;
    const primaire = (): string | undefined =>
      instances().find((p) => p.metadata.labels['cnpg.io/instanceRole'] === 'primary')?.metadata.name;
    const psql = (pod: string, sql: string): string =>
      docker(
        'exec',
        `k3d-${NOM}-server-1`,
        'kubectl',
        '-n',
        ns,
        'exec',
        pod,
        '--',
        'psql',
        '-U',
        'postgres',
        '-d',
        'app',
        '-t',
        '-A',
        '-c',
        sql,
      );
    const attendre = async (quoi: string, essais: number, cond: () => boolean): Promise<void> => {
      for (let i = 0; i < essais; i++) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 2000));
      }
      throw new Error(`délai dépassé : ${quoi}`);
    };

    try {
      kubectl('delete', 'namespace', ns, '--ignore-not-found', '--wait=true', '--timeout=300s');
      kubectl('create', 'namespace', ns);
      execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], { input: cluster });

      // Trois instances prêtes, une par nœud (anti-affinité stricte par kubernetes.io/hostname).
      await attendre('3 instances prêtes', 450, () => prets() === 3);
      const trois = instances().filter((p) => p.status.phase === 'Running');
      expect(trois).toHaveLength(3);
      expect(new Set(trois.map((p) => p.spec.nodeName)).size).toBe(3);

      // Écriture CONFIRMÉE : la grappe exige une réplique synchrone (INV-04), la confirmation vaut donc
      // présence sur au moins deux instances.
      const avant = primaire();
      expect(avant).toBeTruthy();
      const jeton = randomBytes(12).toString('hex');
      psql(avant ?? '', 'CREATE TABLE preuve_clu18 (id int primary key, valeur text not null)');
      psql(avant ?? '', `INSERT INTO preuve_clu18 VALUES (1, '${jeton}')`);
      expect(psql(avant ?? '', 'SELECT valeur FROM preuve_clu18 WHERE id = 1')).toBe(jeton);

      // La réplication synchrone est EFFECTIVE au moment de l'écriture : sans ce contrôle, l'essai ne
      // distinguerait pas une grappe asynchrone, où la même écriture n'est confirmée par aucune réplique.
      expect(psql(avant ?? '', 'SHOW synchronous_standby_names').trim(), 'aucune réplique synchrone').not.toBe('');
      expect(
        Number(psql(avant ?? '', "SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync','quorum')")),
        'aucune réplique en état synchrone',
      ).toBeGreaterThanOrEqual(1);

      // Perte brutale du primaire (pas un arrêt ordonné) : l'opérateur promeut une réplique.
      kubectl('-n', ns, 'delete', 'pod', avant ?? '', '--grace-period=0', '--force', '--wait=false');
      await attendre('nouveau primaire', 300, () => {
        const p = primaire();
        return p !== undefined && p !== avant;
      });
      const apres = primaire() ?? '';
      expect(apres).not.toBe(avant);

      // L'écriture confirmée avant la panne est relue sur le nouveau primaire.
      await attendre('nouveau primaire accessible', 150, () => {
        try {
          psql(apres, 'SELECT 1');
          return true;
        } catch {
          return false;
        }
      });
      expect(psql(apres, 'SELECT valeur FROM preuve_clu18 WHERE id = 1')).toBe(jeton);

      // La grappe se reconstitue : les trois instances redeviennent prêtes.
      await attendre('3 instances prêtes après bascule', 450, () => prets() === 3);
      expect(new Set(instances().map((p) => p.spec.nodeName)).size).toBe(3);

      // INV-04, ce qui est contrôlé ici : l'opérateur a bien APPLIQUÉ la politique de durabilité, et pas
      // seulement accepté le manifeste. La seconde moitié — privée de ses répliques, la grappe refuse de
      // confirmer au lieu de perdre — demande de tenir les deux répliques à l'écart plus longtemps que le
      // délai de l'essai : un pod supprimé revient en moins de vingt secondes et la confirmation finit par
      // arriver. Essayée ici, cette preuve était instable ; elle est donc NON VÉRIFIÉE et revient au ticket
      // T2-06, qui dispose du banc et peut arrêter des instances durablement (docs/suivi/verification-2026-12-02.md).
      const vivant = JSON.parse(kubectl('-n', ns, 'get', 'cluster', nom, '-o', 'json')) as {
        spec?: { postgresql?: { synchronous?: Record<string, unknown> } };
      };
      const syncVivant = vivant.spec?.postgresql?.synchronous;
      expect(syncVivant?.['dataDurability'], 'politique de durabilité absente de la grappe vivante').toBe('required');
      expect(syncVivant?.['method']).toBe('any');
      expect(Number(syncVivant?.['number'])).toBeGreaterThanOrEqual(1);
    } finally {
      kubectl('delete', 'namespace', ns, '--wait=false');
    }
  }, 2_700_000);

  it('CLU-18 et SEC-11 : les images tierces du plan de contrôle sont figées par l’empreinte de versions.lock', () => {
    const lock = readFileSync(join(R, 'versions.lock'), 'utf8');
    const empreintes = new Map(
      [...lock.matchAll(/^image = (\S+)\nempreinte = (sha256:[0-9a-f]{64})$/gm)].map((m) => [m[1] ?? '', m[2] ?? '']),
    );
    const texte = readFileSync(join(R, 'infra/grappe/plan-de-controle.yaml'), 'utf8');
    const images = [...texte.matchAll(/^\s*(?:image|imageName): (\S+)$/gm)].map((m) => m[1] ?? '');
    const tierces = images.filter((i) => !i.startsWith('souverainnet/'));
    expect(tierces.length).toBeGreaterThan(0);
    for (const i of tierces) {
      const [nom, empreinte] = i.split('@');
      expect(empreinte, i).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(empreintes.get((nom ?? '').replace(/:[^/:]+$/, '')), i).toBe(empreinte);
    }
  });

  it('CLU-01 : une grappe par région, ses serveurs dans un seul site ; la grappe porte la région déclarée', () => {
    const r = parse(readFileSync(join(R, 'infra/grappe/regions.yaml'), 'utf8')) as {
      regions: { nom: string; grappe: string; serveurs: { site: string }[] }[];
    };
    const grappes = r.regions.map((x) => x.grappe);
    expect(new Set(grappes).size).toBe(grappes.length);
    for (const x of r.regions) {
      expect(x.serveurs).toHaveLength(3);
      // Jamais étirée sur un réseau étendu : un seul site, celui de la région.
      expect(new Set(x.serveurs.map((s) => s.site)).size, x.nom).toBe(1);
      for (const s of x.serveurs) expect(s.site.startsWith(`${x.nom}-`), s.site).toBe(true);
    }
    // La simulation (région « mere ») étiquette ses serveurs depuis regions.yaml.
    const mere = r.regions.find((x) => x.nom === 'mere');
    const noeuds = JSON.parse(
      kubectl('get', 'nodes', '-l', 'node-role.kubernetes.io/control-plane=true', '-o', 'json'),
    ) as {
      items: { metadata: { name: string; labels: Record<string, string> } }[];
    };
    expect(noeuds.items).toHaveLength(3);
    for (const x of noeuds.items) {
      const i = Number(/server-(\d+)$/.exec(x.metadata.name)?.[1]);
      expect(x.metadata.labels['topology.kubernetes.io/region']).toBe('mere');
      expect(x.metadata.labels['topology.kubernetes.io/zone']).toBe(mere?.serveurs[i]?.site);
    }
  });

  it('SEC-02 et ADR-40 : un secret versionné est chiffré par SOPS + age ; seul le détenteur de la clé le lit', () => {
    const d = mkdtempSync(join(tmpdir(), 'sops-'));
    try {
      execFileSync(join(OUTILS, 'age-keygen'), ['-o', join(d, 'cle.txt')], { stdio: 'pipe' });
      const publique = /public key: (age1[0-9a-z]+)/.exec(readFileSync(join(d, 'cle.txt'), 'utf8'))?.[1] ?? '';
      const valeur = `valeur-${randomBytes(8).toString('hex')}`;
      writeFileSync(
        join(d, 'api.secret.yaml'),
        `apiVersion: v1\nkind: Secret\nmetadata:\n  name: souverain-api\nstringData:\n  SOUVERAIN_CLE: ${valeur}\n`,
      );
      const env = { ...process.env, SOPS_AGE_RECIPIENTS: publique };
      const chiffre = execFileSync(
        join(OUTILS, 'sops'),
        ['--config', join(R, 'infra/grappe/sops.yaml'), '--encrypt', join(d, 'api.secret.yaml')],
        { encoding: 'utf8', env, cwd: d },
      );
      expect(chiffre).not.toContain(valeur);
      expect(chiffre).toMatch(/SOUVERAIN_CLE: ENC\[AES256_GCM/);
      expect(chiffre).toContain('name: souverain-api'); // seules les valeurs sont chiffrées
      writeFileSync(join(d, 'chiffre.secret.yaml'), chiffre);
      const clair = execFileSync(join(OUTILS, 'sops'), ['--decrypt', join(d, 'chiffre.secret.yaml')], {
        encoding: 'utf8',
        env: { ...process.env, SOPS_AGE_KEY_FILE: join(d, 'cle.txt') },
      });
      expect(clair).toContain(valeur);
      expect(() =>
        execFileSync(join(OUTILS, 'sops'), ['--decrypt', join(d, 'chiffre.secret.yaml')], {
          stdio: 'pipe',
          env: { ...process.env, SOPS_AGE_KEY_FILE: '/dev/null' },
        }),
      ).toThrow();
      // Fichier chiffré conforme à la porte du dépôt (tests/depot/secrets-git.test.ts).
      expect(refusSecret(chiffre)).toEqual([]);
      // Rotation (ADR-40) : nouvelle clé de données, destinataire remplacé ; l'ancienne clé ne lit plus rien.
      execFileSync(join(OUTILS, 'age-keygen'), ['-o', join(d, 'cle2.txt')], { stdio: 'pipe' });
      const publique2 = /public key: (age1[0-9a-z]+)/.exec(readFileSync(join(d, 'cle2.txt'), 'utf8'))?.[1] ?? '';
      execFileSync(
        join(OUTILS, 'sops'),
        ['rotate', '-i', '--add-age', publique2, '--rm-age', publique, join(d, 'chiffre.secret.yaml')],
        { stdio: 'pipe', env: { ...process.env, SOPS_AGE_KEY_FILE: join(d, 'cle.txt') } },
      );
      const tourne = readFileSync(join(d, 'chiffre.secret.yaml'), 'utf8');
      expect(tourne).not.toContain(valeur);
      expect(tourne).not.toBe(chiffre);
      expect(refusSecret(tourne)).toEqual([]);
      const lu = execFileSync(join(OUTILS, 'sops'), ['--decrypt', join(d, 'chiffre.secret.yaml')], {
        encoding: 'utf8',
        env: { ...process.env, SOPS_AGE_KEY_FILE: join(d, 'cle2.txt') },
      });
      expect(lu).toContain(valeur);
      expect(() =>
        execFileSync(join(OUTILS, 'sops'), ['--decrypt', join(d, 'chiffre.secret.yaml')], {
          stdio: 'pipe',
          env: { ...process.env, SOPS_AGE_KEY_FILE: join(d, 'cle.txt') },
        }),
      ).toThrow();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('SEC-02 : rotation de la clé de chiffrement au repos de la grappe ; les secrets restent lisibles', () => {
    // L'état est indisponible par instants pendant la rotation (« secret-encrypt error ») : relu jusqu'à réponse.
    const k3s = (...a: string[]): string => {
      for (let i = 0; ; i++)
        try {
          return docker('exec', `k3d-${NOM}-server-0`, 'k3s', 'secrets-encrypt', ...a);
        } catch (e) {
          if (i >= 20) throw e;
          execFileSync('sleep', ['3']);
        }
    };
    const valeur = `ROTATION-${randomBytes(8).toString('hex')}`;
    const nom = `rotation-${randomBytes(3).toString('hex')}`;
    kubectl('create', 'secret', 'generic', nom, `--from-literal=v=${valeur}`);
    try {
      const avant = k3s('status');
      expect(avant).toContain('Encryption Status: Enabled');
      k3s('rotate-keys');
      let etat = '';
      for (let i = 0; i < 60 && !etat.includes('reencrypt_finished'); i++) {
        execFileSync('sleep', ['2']);
        etat = k3s('status');
      }
      expect(etat).toContain('Current Rotation Stage: reencrypt_finished');
      // Grappe à plusieurs serveurs (procédure k3s, infra/grappe/rotation-secrets.md) : les autres serveurs
      // chargent la nouvelle clé à leur redémarrage, un par un (quorum conservé).
      for (const i of [1, 2]) {
        const n = `k3d-${NOM}-server-${String(i)}`;
        docker('restart', n);
        let pret = false;
        for (let j = 0; j < 60 && !pret; j++) {
          try {
            pret = docker('exec', n, 'kubectl', 'get', '--raw', '/readyz') === 'ok';
          } catch {
            /* serveur en cours de démarrage */
          }
          if (!pret) execFileSync('sleep', ['3']);
        }
        expect(pret, n).toBe(true);
      }
      // Convergence (rotation-secrets.md, étape 4) : mêmes clés sur les trois serveurs, clé active changée,
      // secret lisible par chacun.
      let final = '';
      for (let k = 0; k < 60 && !final.includes('All hashes match'); k++) {
        execFileSync('sleep', ['2']);
        final = k3s('status');
      }
      expect(final).toContain('Server Encryption Hashes: All hashes match');
      const cleActive = (t: string): string => /^\s*\*\s+AES-CBC\s+(\S+)$/m.exec(t)?.[1] ?? '';
      expect(cleActive(final)).not.toBe('');
      expect(cleActive(final)).not.toBe(cleActive(avant));
      for (const i of [0, 1, 2]) {
        const lu = docker(
          'exec',
          `k3d-${NOM}-server-${String(i)}`,
          'kubectl',
          'get',
          'secret',
          nom,
          '-o',
          'jsonpath={.data.v}',
        );
        expect(Buffer.from(lu, 'base64').toString(), `server-${String(i)}`).toBe(valeur);
      }
    } finally {
      kubectl('delete', 'secret', nom);
    }
  }, 300_000);

  it('SEC-02 : un secret est injecté à l’exécution et n’apparaît dans aucun journal', () => {
    const valeur = `INJECTE-${randomBytes(8).toString('hex')}`;
    const ns = `injection-${randomBytes(3).toString('hex')}`;
    kubectl('create', 'namespace', ns);
    try {
      kubectl('-n', ns, 'create', 'secret', 'generic', 'api', `--from-literal=SOUVERAIN_CLE=${valeur}`);
      // Le compte de service par défaut de l'espace de noms est créé de façon asynchrone.
      for (let i = 0; i < 30 && !kubectl('-n', ns, 'get', 'serviceaccounts', '-o', 'name').includes('default'); i++)
        execFileSync('sleep', ['1']);
      const pod = `apiVersion: v1
kind: Pod
metadata: { name: api, namespace: ${ns} }
spec:
  terminationGracePeriodSeconds: 0
  containers:
    - name: api
      image: docker.io/library/busybox:1.37.0
      imagePullPolicy: Never
      envFrom: [{ secretRef: { name: api } }]
      command: ['sh', '-c', 'printf %s "$SOUVERAIN_CLE" | sha256sum; sleep 3600']
`;
      execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], { input: pod });
      kubectl('-n', ns, 'wait', '--for=condition=Ready', 'pod/api', '--timeout=180s');
      const attendu = createHash('sha256').update(valeur).digest('hex');
      let journal = '';
      for (let i = 0; i < 20 && !journal.includes(attendu); i++) {
        execFileSync('sleep', ['1']);
        journal = kubectl('-n', ns, 'logs', 'api');
      }
      // La valeur est bien présente dans le processus (son empreinte), jamais dans un journal ni dans l'objet Pod.
      expect(journal).toContain(attendu);
      expect(journal).not.toContain(valeur);
      expect(kubectl('-n', ns, 'get', 'pod', 'api', '-o', 'yaml')).not.toContain(valeur);
      // Tous les nœuds, agent compris ; témoin : l'empreinte est trouvée par la même recherche sur le nœud du pod.
      const hote = kubectl('-n', ns, 'get', 'pod', 'api', '-o', 'jsonpath={.spec.nodeName}');
      expect(
        docker('exec', hote, 'sh', '-c', `grep -rl ${attendu} /var/log/pods 2>/dev/null | head -1`),
        'témoin',
      ).not.toBe('');
      for (const n of [0, 1, 2].map((i) => `k3d-${NOM}-server-${String(i)}`).concat(`k3d-${NOM}-agent-0`)) {
        const k3sJournal = journalDocker(n);
        expect(k3sJournal.length).toBeGreaterThan(1000); // le journal est bien lu
        expect(k3sJournal.includes(valeur), n).toBe(false);
        expect(
          docker(
            'exec',
            n,
            'sh',
            '-c',
            `grep -rl ${valeur} /var/log /var/lib/rancher/k3s/agent/containerd/io.containerd.grpc.v1.cri 2>/dev/null || true`,
          ),
        ).toBe('');
      }
    } finally {
      kubectl('delete', 'namespace', ns, '--wait=false');
    }
  }, 300_000);
});

describe('T1-06 — adhésion réelle d’un nœud par jeton d’amorçage propre au nœud (CLU-04, E-20)', () => {
  const k3d = (...a: string[]): string => execFileSync(join(OUTILS, 'k3d'), a, { encoding: 'utf8', stdio: 'pipe' });
  const nomNoeud = (n: string): string => `k3d-${n}-0`;
  const rejoindre = (n: string, jeton: string, noeudId: string): void => {
    k3d(
      'node',
      'create',
      n,
      '--cluster',
      NOM,
      '--role',
      'agent',
      '--token',
      jeton,
      '--wait=false',
      '--k3s-arg',
      '--kubelet-arg=fail-cgroupv1=false',
      '--k3s-arg',
      `--node-label=souverain.internal/noeud=${noeudId}`,
      '--k3s-arg',
      '--node-taint=souverain.internal/non-admis=true:NoExecute',
    );
  };
  const teintesOuAbsent = (n: string): string => {
    try {
      return kubectl('get', 'node', n, '-o', 'jsonpath={.spec.taints[*].key}');
    } catch {
      return 'absent';
    }
  };
  const present = (n: string): boolean => kubectl('get', 'nodes', '-o', 'name').includes(`node/${n}`);
  const attendre = async (cond: () => boolean, ms: number): Promise<boolean> => {
    for (const fin = Date.now() + ms; Date.now() < fin; await new Promise((r) => setTimeout(r, 2000)))
      if (cond()) return true;
    return cond();
  };

  it('CLU-04 et E-20 : jeton émis par la porte de la grappe → le nœud rejoint, étiqueté et teinté ; teinte levée ; rejeu et retrait sans charge', async () => {
    const empreinteAc =
      docker('exec', `k3d-${NOM}-server-0`, 'sha256sum', '/var/lib/rancher/k3s/server/tls/server-ca.crt').split(
        ' ',
      )[0] ?? '';
    const g = grappeKubernetes({ ...acces, empreinteAc });
    const noeudId = randomBytes(8).toString('hex');
    const jeton = await g.creerJetonAmorcage(noeudId, 3600);
    expect(jeton).toMatch(new RegExp(`^K10${empreinteAc}::[a-z0-9]{6}\\.[a-z0-9]{16}$`));
    const n = `adhesion-${randomBytes(2).toString('hex')}`;
    try {
      rejoindre(n, jeton, noeudId);
      expect(await attendre(() => present(nomNoeud(n)), 180_000)).toBe(true);
      await expect
        .poll(async () => (await g.etatNoeud(nomNoeud(n))).pret, { timeout: 180_000, interval: 3000 })
        .toBe(true);
      expect((await g.etatNoeud(nomNoeud(n))).noeudId).toBe(noeudId);
      expect(kubectl('get', 'node', nomNoeud(n), '-o', 'jsonpath={.spec.taints[*].key}')).toContain(
        'souverain.internal/non-admis',
      );
      await g.leverTeinte(nomNoeud(n));
      expect(kubectl('get', 'node', nomNoeud(n), '-o', 'jsonpath={.spec.taints[*].key}')).not.toContain(
        'souverain.internal/non-admis',
      );
      // Rejeu SANS teinte ni étiquette (machine hostile) : refusé à l'enregistrement par la politique
      // d'admission du plan de contrôle (infra/grappe/admission-noeuds.yaml) — jamais présent.
      // Lancée directement avec l'image k3s (« k3d node create » recopie les arguments du dernier agent créé).
      const sauvage = `sauvage-${randomBytes(2).toString('hex')}`;
      try {
        docker(
          'run',
          '-d',
          '--name',
          sauvage,
          '--hostname',
          sauvage,
          '--privileged',
          '--tmpfs',
          '/run',
          '--tmpfs',
          '/var/run',
          '--network',
          `k3d-${NOM}`,
          'mirror.gcr.io/rancher/k3s:v1.36.6-k3s1',
          'agent',
          '--server',
          `https://k3d-${NOM}-serverlb:6443`,
          '--token',
          jeton,
          '--kubelet-arg=fail-cgroupv1=false',
        );
        expect(await attendre(() => present(sauvage), 60_000)).toBe(false);
        expect(journalDocker(sauvage)).toContain('souverain-noeuds-non-admis');
      } finally {
        try {
          docker('rm', '-f', sauvage);
        } catch {
          /* absent */
        }
      }
      // Usage unique : le jeton est supprimé dès l'adhésion. Constat : k3s accepte encore un jeton DÉJÀ utilisé
      // après suppression de son Secret. La machine qui le rejoue rejoint TEINTÉE (aucune charge) et la porte la
      // voit comme un nœud étiqueté inconnu : le réconciliateur la retire (tests/integration/noeuds.test.ts).
      await g.supprimerJetonAmorcage(noeudId);
      const n2 = `rejoue-${randomBytes(2).toString('hex')}`;
      try {
        rejoindre(n2, jeton, noeudId);
        if (await attendre(() => present(nomNoeud(n2)), 60_000)) {
          expect(kubectl('get', 'node', nomNoeud(n2), '-o', 'jsonpath={.spec.taints[*].key}')).toContain(
            'souverain.internal/non-admis',
          );
          expect(await g.listerNoeudsGrappe()).toContainEqual({ nom: nomNoeud(n2), noeudId, serveur: false });
          await g.retirerNoeud(nomNoeud(n2));
          // Retiré, ou réenregistré par son kubelet : jamais avec une charge (teinte de non-admission conservée).
          expect(teintesOuAbsent(nomNoeud(n2))).toMatch(/^(absent|.*souverain\.internal\/(non-admis|quarantaine).*)$/);
        }
      } finally {
        try {
          k3d('node', 'delete', nomNoeud(n2));
        } catch {
          /* absent */
        }
      }
      // Quarantaine : isolé (teinte NoExecute, non ordonnançable) puis supprimé ; s'il se réenregistre, son
      // kubelet le recrée avec les teintes de son inscription (non-admis) : aucune charge.
      await g.retirerNoeud(nomNoeud(n));
      expect(teintesOuAbsent(nomNoeud(n))).toMatch(/^(absent|.*souverain\.internal\/(non-admis|quarantaine).*)$/);
      expect(
        kubectl('get', 'secret', '-n', 'kube-system', '--ignore-not-found', `${nomNoeud(n)}.node-password.k3s`),
      ).toBe('');
    } finally {
      try {
        k3d('node', 'delete', nomNoeud(n));
      } catch {
        /* absent */
      }
      try {
        kubectl('delete', 'node', nomNoeud(n), '--ignore-not-found');
      } catch {
        /* absent */
      }
    }
  }, 600_000);

  it('CLU-04 : un jeton d’amorçage expiré est refusé', async () => {
    const empreinteAc =
      docker('exec', `k3d-${NOM}-server-0`, 'sha256sum', '/var/lib/rancher/k3s/server/tls/server-ca.crt').split(
        ' ',
      )[0] ?? '';
    const g = grappeKubernetes({ ...acces, empreinteAc });
    const noeudId = randomBytes(8).toString('hex');
    const jeton = await g.creerJetonAmorcage(noeudId, 1);
    await new Promise((r) => setTimeout(r, 3000));
    const n = `expire-${randomBytes(2).toString('hex')}`;
    try {
      rejoindre(n, jeton, noeudId);
      expect(await attendre(() => present(nomNoeud(n)), 60_000)).toBe(false);
    } finally {
      try {
        k3d('node', 'delete', nomNoeud(n));
      } catch {
        /* absent */
      }
      // Nettoyage : une indisponibilité passagère de l'API ne doit pas masquer le résultat de l'essai.
      await g.supprimerJetonAmorcage(noeudId).catch(() => undefined);
    }
  }, 300_000);

  it('CLU-08 : identité révoquée — le kubelet du nœud n’écrit plus rien dans la grappe et ne peut plus s’enregistrer', async () => {
    const empreinteAc =
      docker('exec', `k3d-${NOM}-server-0`, 'sha256sum', '/var/lib/rancher/k3s/server/tls/server-ca.crt').split(
        ' ',
      )[0] ?? '';
    const g = grappeKubernetes({ ...acces, empreinteAc });
    const noeudId = randomBytes(8).toString('hex');
    const jeton = await g.creerJetonAmorcage(noeudId, 3600);
    const n = `revoque-${randomBytes(2).toString('hex')}`;
    const hote = nomNoeud(n);
    /** Requête faite par le kubelet LUI-MÊME, avec son propre certificat (identité system:node:<hôte>). */
    const parLeKubelet = (...a: string[]): { statut: number | null; sortie: string } => {
      const r = spawnSync(
        'docker',
        ['exec', hote, 'kubectl', '--kubeconfig', '/var/lib/rancher/k3s/agent/kubelet.kubeconfig', ...a],
        { encoding: 'utf8' },
      );
      return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
    };
    try {
      rejoindre(n, jeton, noeudId);
      expect(await attendre(() => present(hote), 180_000)).toBe(true);
      await expect.poll(async () => (await g.etatNoeud(hote)).pret, { timeout: 180_000, interval: 3000 }).toBe(true);

      // Avant révocation : le kubelet écrit bien sur son propre objet Node (droit normal d'un nœud).
      const avant = parLeKubelet('annotate', 'node', hote, 'souverain.internal/essai-revocation=1', '--overwrite');
      expect(avant.statut, `écriture du kubelet avant révocation : ${avant.sortie}`).toBe(0);

      // Révocation imposée par le plan de contrôle, comme le fait le réconciliateur.
      await g.revoquerIdentites([{ nom: hote, motif: 'quarantaine' }]);
      expect(kubectl('-n', 'kube-system', 'get', 'configmap', 'souverain-identites-revoquees', '-o', 'json')).toContain(
        hote,
      );
      // Idempotence (INV-07) : réécrire la même liste ne change pas la version de l'objet.
      const version = (): string =>
        kubectl(
          '-n',
          'kube-system',
          'get',
          'configmap',
          'souverain-identites-revoquees',
          '-o',
          'jsonpath={.metadata.resourceVersion}',
        );
      const v1 = version();
      await g.revoquerIdentites([{ nom: hote, motif: 'quarantaine' }]);
      expect(version(), 'la liste a été réécrite alors qu’elle était déjà bonne').toBe(v1);

      // Après révocation : la MÊME écriture est refusée par le plan de contrôle, certificat valide ou non.
      // Si elle reste admise, la cause est d'abord à chercher dans l'environnement : le serveur d'API lit la
      // liste par un informateur, qui se périme sur cet hôte (limite inotify, cgroup v1) ; redémarrer les
      // trois serveurs un par un, en attendant chaque fois qu'ils soient Ready, le rétablit (constat du
      // 2026-12-02). Une politique sans paramètre continue, elle, de refuser : c'est le signe du défaut.
      await expect
        .poll(
          () => parLeKubelet('annotate', 'node', hote, 'souverain.internal/essai-revocation=2', '--overwrite').statut,
          {
            timeout: 60_000,
            interval: 2000,
          },
        )
        .not.toBe(0);
      const refus = parLeKubelet('annotate', 'node', hote, 'souverain.internal/essai-revocation=3', '--overwrite');
      expect(refus.sortie).toContain('identité révoquée');

      // La liste est REMPLACÉE, jamais complétée : une liste vide retire la clé. Sans cette assertion, une
      // porte qui fusionnerait au lieu de remplacer passerait inaperçue — une réhabilitation ne lèverait
      // alors jamais la révocation (constat de la vérification du 2026-12-02).
      await g.revoquerIdentites([]);
      expect(
        kubectl('-n', 'kube-system', 'get', 'configmap', 'souverain-identites-revoquees', '-o', 'json'),
        'la liste n’a pas été remplacée : la clé survit à une liste vide',
      ).not.toContain(hote);
      await expect
        .poll(
          () => parLeKubelet('annotate', 'node', hote, 'souverain.internal/essai-revocation=4', '--overwrite').statut,
          {
            timeout: 60_000,
            interval: 2000,
          },
        )
        .toBe(0);
      await g.revoquerIdentites([{ nom: hote, motif: 'quarantaine' }]);

      // Et il ne peut plus se réenregistrer : son objet Node retiré, il ne revient pas.
      await g.retirerNoeud(hote);
      expect(await attendre(() => !present(hote), 60_000)).toBe(true);
      // Secret exposé renouvelé : le mot de passe de nœud k3s, qui permet de reprendre ce nom d'hôte, a
      // disparu avec le nœud (le jeton d'amorçage l'est déjà, usage unique).
      expect(
        kubectl('-n', 'kube-system', 'get', 'secrets', '-o', 'name').includes(`${hote}.node-password.k3s`),
        'le mot de passe de nœud survit au retrait',
      ).toBe(false);
      const revenu = await attendre(() => present(hote), 60_000);
      expect(revenu, 'un nœud révoqué s’est réenregistré').toBe(false);
    } finally {
      // La grappe est partagée : la liste est rendue vide, le conteneur et l'objet Node sont retirés.
      await g.revoquerIdentites([]).catch(() => undefined);
      try {
        k3d('node', 'delete', hote);
      } catch {
        /* absent */
      }
      try {
        kubectl('delete', 'node', hote, '--ignore-not-found');
      } catch {
        /* API indisponible */
      }
      await g.supprimerJetonAmorcage(noeudId).catch(() => undefined);
    }
  }, 600_000);

  it('E-20 : aucun DaemonSet ne tolère la teinte de non-admission (aucun secret sur un nœud non admis)', () => {
    const ds = JSON.parse(kubectl('get', 'daemonsets', '-A', '-o', 'json')) as {
      items: {
        metadata: { name: string };
        spec: { template: { spec: { tolerations?: { key?: string; operator?: string }[] } } };
      }[];
    };
    const fautifs = ds.items
      .filter((d) =>
        (d.spec.template.spec.tolerations ?? []).some(
          (t) => (t.operator === 'Exists' && t.key === undefined) || t.key === 'souverain.internal/non-admis',
        ),
      )
      .map((d) => d.metadata.name);
    expect(fautifs).toEqual([]);
  });
});

describe('CLU-13 — adresse virtuelle redondante (keepalived, ADR-45)', () => {
  const VIP = '172.28.0.250';
  const porte = (i: number): boolean => {
    try {
      return docker('exec', `k3d-${NOM}-vip-${String(i)}`, 'ip', '-4', 'addr', 'show', 'eth0').includes(`${VIP}/`);
    } catch {
      return false; // keepalived arrêté, ou détaché d'un serveur redémarré
    }
  };
  const porteur = (): number => [0, 1, 2].findIndex(porte);

  it('CLU-13 : l’API est jointe par l’adresse virtuelle ; la perte du serveur qui la porte ne perd aucune écriture confirmée', async () => {
    // Simulation : un keepalived partage l'espace réseau de SON serveur ; un serveur redémarré par un essai
    // précédent (rotation, perte du meneur) le laisse sans interface. On les remet en place (idempotent).
    execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 400_000 });
    // Les trois keepalived sont vivants et attachés à l'interface de leur serveur.
    for (const i of [0, 1, 2]) {
      let iface = '';
      try {
        iface = docker('exec', `k3d-${NOM}-vip-${String(i)}`, 'ip', '-o', 'link', 'show', 'eth0');
      } catch {
        /* absent */
      }
      expect(iface, `keepalived du serveur ${String(i)} sans interface eth0`).toContain('eth0');
    }
    // Élection VRRP (quelques secondes après le démarrage des keepalived).
    await expect.poll(porteur, { timeout: 30_000, interval: 1000 }).toBeGreaterThanOrEqual(0);
    const avant = porteur();
    // Une seule instance porte l'adresse à la fois.
    const porteurs = [0, 1, 2].filter(porte);
    expect(porteurs).toEqual([avant]);
    const base = `https://${VIP}:6443`;
    expect((await kube('GET', '/readyz', undefined, base)).statut).toBe(200);
    const espace = `vip-${randomBytes(3).toString('hex')}`;
    expect((await kube('POST', '/api/v1/namespaces', { metadata: { name: espace } }, base)).statut).toBe(201);
    const reussites: number[] = [];
    const confirmees: string[] = [];
    const ecrire = async (i: number): Promise<void> => {
      for (let essai = 0; essai < 40; essai++) {
        try {
          const r = await kube(
            'POST',
            `/api/v1/namespaces/${espace}/configmaps`,
            { metadata: { name: `v-${String(i)}` } },
            base,
          );
          if (r.statut === 201 || r.statut === 409) {
            confirmees.push(`v-${String(i)}`);
            reussites.push(Date.now());
            return;
          }
        } catch {
          /* reprise */
        }
        await new Promise((ok) => setTimeout(ok, 250));
      }
    };
    const charge = (async () => {
      for (let i = 0; i < 120; i++) {
        await ecrire(i);
        await new Promise((ok) => setTimeout(ok, 50));
      }
    })();
    await new Promise((ok) => setTimeout(ok, 1500));
    const arret = Date.now();
    docker('kill', `k3d-${NOM}-server-${String(avant)}`);
    try {
      await charge;
      expect(confirmees).toHaveLength(120);
      await expect.poll(porteur, { timeout: 30_000, interval: 1000 }).toBeGreaterThanOrEqual(0);
      expect(porteur()).not.toBe(avant);
      const debut = reussites.filter((t) => t <= arret).at(-1) ?? arret;
      const autour = [debut, ...reussites.filter((t) => t > arret)];
      expect(Math.max(...autour.slice(1).map((t, k) => t - (autour[k] ?? t)))).toBeLessThanOrEqual(10_000);
      const lus = JSON.parse((await kube('GET', `/api/v1/namespaces/${espace}/configmaps`, undefined, base)).corps) as {
        items: { metadata: { name: string } }[];
      };
      const noms = new Set(lus.items.map((x) => x.metadata.name));
      for (const c of confirmees) expect(noms.has(c), c).toBe(true);
    } finally {
      docker('start', `k3d-${NOM}-server-${String(avant)}`);
      // Le keepalived du serveur relancé reprend sa place (même espace réseau, recréé par la simulation).
      execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 400_000 });
    }
  }, 600_000);
});
