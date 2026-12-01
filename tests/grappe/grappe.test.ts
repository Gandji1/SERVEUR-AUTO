/**
 * T1-05 — grappe d'une région en simulation (infra/grappe/simulation.sh : 3 serveurs k3s, etcd intégré,
 * équilibreur devant l'API) : perte d'un serveur de contrôle SOUS CHARGE sans perte d'écriture confirmée
 * (CLU-13), aucun secret en clair au repos (SEC-02), 200 pods et /23 par nœud (CLU-14), plan de contrôle en
 * deux instances avec PostgreSQL dédié (CLU-18), une grappe par région (CLU-01), secrets Git chiffrés par
 * SOPS + age (SEC-02, ADR-40).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
const OUTILS = join(R, '.outils/bin');
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();
const kubectl = (...a: string[]): string => docker('exec', `k3d-${NOM}-server-1`, 'kubectl', ...a);

interface Acces {
  readonly serveur: string;
  readonly ca: Buffer;
  readonly cert: Buffer;
  readonly cle: Buffer;
}
let acces: Acces;

/** Appel de l'API Kubernetes par l'équilibreur (adresse unique de l'API, CLU-13). */
function kube(methode: string, chemin: string, corps?: unknown): Promise<{ statut: number; corps: string }> {
  return new Promise((ok, ko) => {
    const u = new URL(chemin, acces.serveur);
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
        timeout: 4000,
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
    expect(n.items).toHaveLength(3);
    for (const x of n.items) {
      expect(x.status.capacity.pods).toBe('200');
      expect(x.spec.podCIDR).toMatch(/^10\.42\.\d+\.0\/23$/);
      expect(x.metadata.labels['node-role.kubernetes.io/control-plane']).toBe('true');
    }
    // Les serveurs tournent avec la configuration du banc (lab/banc/k3s-config.yaml), aux seuls écarts Docker
    // près : le fichier monté est celui que dérive config-simulation.mjs du fichier de référence ACTUEL.
    const dossier = mkdtempSync(join(tmpdir(), 'cfg-'));
    execFileSync('node', [join(R, 'infra/grappe/config-simulation.mjs'), join(dossier, 'c.yaml')]);
    const attendu = readFileSync(join(dossier, 'c.yaml'), 'utf8');
    rmSync(dossier, { recursive: true });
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
      ].sort(),
    );
    expect(sim['kube-controller-manager-arg']).toContain('node-cidr-mask-size-ipv4=23');
    expect(sim['kubelet-arg']).toContain('max-pods=200');
  });

  it('CLU-14 : en charge, un nœud porte 200 pods en marche, adresses prises dans son /23 ; le 201e est refusé', () => {
    const cible = `k3d-${NOM}-server-2`;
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
      execFileSync('docker', ['exec', '-i', cible, 'kubectl', 'apply', '-f', '-'], { input: modele('charge', n) });
      execFileSync(
        'docker',
        ['exec', cible, 'kubectl', '-n', ns, 'rollout', 'status', 'deployment/charge', '--timeout=600s'],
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
      execFileSync('docker', ['exec', '-i', cible, 'kubectl', 'apply', '-f', '-'], { input: modele('de-trop', 1) });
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

  it('CLU-13 : perte d’un serveur de contrôle sous charge — l’API reste servie, aucune écriture confirmée perdue', async () => {
    const espace = `charge-${randomBytes(3).toString('hex')}`;
    kubectl('create', 'namespace', espace);
    const confirmees: string[] = [];
    let echecs = 0;
    const ecrire = async (i: number): Promise<void> => {
      for (let essai = 0; essai < 10; essai++) {
        try {
          const r = await kube('POST', `/api/v1/namespaces/${espace}/configmaps`, {
            metadata: { name: `e-${String(i)}` },
            data: { i: String(i) },
          });
          if (r.statut === 201 || r.statut === 409) {
            confirmees.push(`e-${String(i)}`);
            return;
          }
        } catch {
          /* reprise */
        }
        echecs++;
        await new Promise((ok) => setTimeout(ok, 300));
      }
    };
    const charge = (async () => {
      for (let i = 0; i < 120; i++) {
        await ecrire(i);
        await new Promise((ok) => setTimeout(ok, 50));
      }
    })();
    await new Promise((ok) => setTimeout(ok, 1500));
    docker('stop', `k3d-${NOM}-server-0`); // perte d'un serveur de contrôle, en pleine charge
    await charge;
    expect(confirmees).toHaveLength(120);
    // Toute écriture confirmée est relue sur la grappe à 2 serveurs (quorum etcd 2/3).
    const lus = JSON.parse(kubectl('get', 'configmaps', '-n', espace, '-o', 'json')) as {
      items: { metadata: { name: string } }[];
    };
    const noms = new Set(lus.items.map((x) => x.metadata.name));
    for (const c of confirmees) expect(noms.has(c), c).toBe(true);
    expect((await kube('GET', '/readyz')).statut).toBe(200);
    // Le serveur revient et rejoint la grappe.
    docker('start', `k3d-${NOM}-server-0`);
    await expect
      .poll(
        () =>
          kubectl('get', 'nodes', '--no-headers')
            .split('\n')
            .filter((l) => / Ready /.test(l)).length,
        {
          timeout: 120_000,
        },
      )
      .toBe(3);
    expect(echecs).toBeLessThan(60);
  }, 300_000);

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
    // Validation par le serveur Kubernetes réel (sans la ressource CloudNativePG, dont l'opérateur est T2-06).
    const sansCnpg = readFileSync(join(R, 'infra/grappe/plan-de-controle.yaml'), 'utf8')
      .split(/^---$/m)
      .filter((t) => !/^kind: Cluster$/m.test(t))
      .join('---\n');
    const d = mkdtempSync(join(tmpdir(), 'cp-'));
    try {
      writeFileSync(join(d, 'cp.yaml'), sansCnpg);
      docker('cp', join(d, 'cp.yaml'), `k3d-${NOM}-server-1:/tmp/cp.yaml`);
      // L'espace de noms est créé pour de bon (un essai à blanc ne le crée pas pour les objets qui y vivent).
      docker(
        'exec',
        `k3d-${NOM}-server-1`,
        'sh',
        '-c',
        'kubectl create namespace souverain-controle --dry-run=client -o yaml | kubectl apply -f - >/dev/null',
      );
      expect(kubectl('apply', '--dry-run=server', '-f', '/tmp/cp.yaml')).toMatch(
        /deployment\.apps\/souverain-api created \(server dry run\)/,
      );
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('CLU-01 : une grappe par région, ses serveurs dans une seule région', () => {
    const r = parse(readFileSync(join(R, 'infra/grappe/regions.yaml'), 'utf8')) as {
      regions: { nom: string; grappe: string; serveurs: { site: string }[] }[];
    };
    const grappes = r.regions.map((x) => x.grappe);
    expect(new Set(grappes).size).toBe(grappes.length);
    for (const x of r.regions) {
      expect(x.serveurs).toHaveLength(3);
      for (const s of x.serveurs) expect(s.site.startsWith(`${x.nom}-`), s.site).toBe(true);
    }
  });

  it('SEC-02 et ADR-40 : un secret versionné est chiffré par SOPS + age ; seul le détenteur de la clé le lit', () => {
    const d = mkdtempSync(join(tmpdir(), 'sops-'));
    try {
      execFileSync('age-keygen', ['-o', join(d, 'cle.txt')], { stdio: 'pipe' });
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
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
