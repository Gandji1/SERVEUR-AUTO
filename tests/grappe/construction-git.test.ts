/**
 * APP-05, APP-12, APP-13 — enveloppe d'isolation du Job de construction, éprouvée sur la grappe d'essai partagée (à lancer
 * sous `flock /tmp/grappe.lock`) : le Job généré par objetJobConstruction tourne dans l'espace de construction
 * (infra/platform/construction/espace-construction.yaml, noms préfixés h39) avec un processus NEUTRE (busybox) à la place du
 * constructeur, et le test observe DEPUIS le Job : identité non root, aucun jeton de l'API, racine en lecture seule, espace de
 * travail inscriptible, variables sans secret, résolution de noms OK, dépôt Git joignable, autre espace et Internet FERMÉS.
 * NON VÉRIFIÉ : le constructeur réel (composant non fixé, ENG-11), la classe gVisor (aucun nœud runsc : banc sans gVisor),
 * Forgejo et Zot réels comme destinations, l'étiquetage réel de leurs espaces (`souverain.internal/role`).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { objetJobConstruction, type ConfigConstructeur } from '../../apps/api/src/domaine/construction-git.js';

const R = new URL('../../', import.meta.url).pathname;
const GRAPPE = 'souverain-grappe-essai';
const AGENT = process.env['SOUVERAIN_AGENT'] ?? 'a6';
const SERVEUR = `k3d-${GRAPPE}-server-1`;
const NS = `${AGENT}-construction`;
const NS_GIT = `${AGENT}-git`;
const NS_AUTRE = `${AGENT}-autre`;
const IMAGE_BUSYBOX = 'mirror.gcr.io/library/busybox:1.37.0';
const COMMIT = 'a'.repeat(40);

const kubectl = (...a: string[]): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', SERVEUR, 'kubectl', ...a], { encoding: 'utf8' });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
const appliquer = (yaml: string): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', SERVEUR, 'kubectl', 'apply', '-f', '-'], {
    input: yaml,
    encoding: 'utf8',
  });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
const attendre = async (cond: () => boolean, ms: number, quoi: string): Promise<void> => {
  for (const fin = Date.now() + ms; Date.now() < fin; await new Promise((ok) => setTimeout(ok, 1000)))
    if (cond()) return;
  throw new Error(`condition jamais remplie : ${quoi}`);
};

let digestBusybox = '';
let ipGit = '';
let ipAutre = '';

beforeAll(async () => {
  execFileSync('docker', ['pull', '-q', IMAGE_BUSYBOX]);
  digestBusybox = execFileSync('docker', ['inspect', '--format', '{{index .RepoDigests 0}}', IMAGE_BUSYBOX], {
    encoding: 'utf8',
  }).trim();
  expect(digestBusybox).toMatch(/@sha256:[0-9a-f]{64}$/);
  const archive = execFileSync('docker', ['save', digestBusybox.includes('@') ? IMAGE_BUSYBOX : digestBusybox], {
    maxBuffer: 2 ** 30,
  });
  const r = spawnSync('docker', ['exec', '-i', SERVEUR, 'ctr', '-n', 'k8s.io', 'images', 'import', '--digests', '-'], {
    input: archive,
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(r.status, r.stderr.toString()).toBe(0);
  const espace = readFileSync(join(R, 'infra/platform/construction/espace-construction.yaml'), 'utf8')
    .replaceAll('namespace: construction', `namespace: ${NS}`)
    .replace('  name: construction\n  labels:', `  name: ${NS}\n  labels:`);
  const pod = (ns: string, nom: string): string => `
apiVersion: v1
kind: Pod
metadata: { name: ${nom}, namespace: ${ns}, labels: { app: ${nom} } }
spec:
  nodeName: ${SERVEUR}
  containers:
    - name: http
      image: ${IMAGE_BUSYBOX}
      imagePullPolicy: IfNotPresent
      command: ["sh", "-c", "echo ${nom} > /tmp/index.html && exec httpd -f -p 8080 -h /tmp"]
`;
  const ns = (nom: string, role: string): string =>
    `apiVersion: v1\nkind: Namespace\nmetadata: { name: ${nom}, labels: { souverain.internal/role: ${role} } }\n`;
  for (const y of [
    espace,
    `${ns(NS_GIT, 'depot-git')}---\n${pod(NS_GIT, 'git')}`,
    `${ns(NS_AUTRE, 'autre')}---\n${pod(NS_AUTRE, 'autre')}`,
  ]) {
    const a = appliquer(y);
    expect(a.statut, a.sortie).toBe(0);
  }
  for (const [n, p] of [
    [NS_GIT, 'git'],
    [NS_AUTRE, 'autre'],
  ] as const) {
    await attendre(
      () => kubectl('-n', n, 'get', 'pod', p, '-o', 'jsonpath={.status.phase}').sortie === 'Running',
      120_000,
      `pod ${p}`,
    );
  }
  ipGit = kubectl('-n', NS_GIT, 'get', 'pod', 'git', '-o', 'jsonpath={.status.podIP}').sortie;
  ipAutre = kubectl('-n', NS_AUTRE, 'get', 'pod', 'autre', '-o', 'jsonpath={.status.podIP}').sortie;
  expect(ipGit).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  expect(ipAutre).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
}, 600_000);

afterAll(() => {
  for (const n of [NS, NS_GIT, NS_AUTRE]) kubectl('delete', 'namespace', n, '--ignore-not-found', '--wait=false');
});

const SONDES = (ip: string, ipAutreEspace: string): string => `
echo "UID=$(id -u)"
[ -e /var/run/secrets/kubernetes.io/serviceaccount/token ] && echo TOKEN=oui || echo TOKEN=non
touch /ecriture-racine 2>/dev/null && echo RACINE=ecrivable || echo RACINE=lecture-seule
echo x > /travail/f 2>/dev/null && echo TRAVAIL=ecrivable || echo TRAVAIL=ferme
nslookup kubernetes.default.svc.cluster.local >/dev/null 2>&1 && echo DNS=ok || echo DNS=ko
wget -T 6 -q -O - http://${ip}:8080/ >/dev/null 2>&1 && echo GIT=joignable || echo GIT=ferme
wget -T 6 -q -O - http://${ipAutreEspace}:8080/ >/dev/null 2>&1 && echo AUTRE=joignable || echo AUTRE=ferme
wget -T 6 -q -O - http://1.1.1.1/ >/dev/null 2>&1 && echo INTERNET=joignable || echo INTERNET=ferme
echo "VARIABLES=$(env | grep '^SOUVERAIN_' | cut -d= -f1 | sort | tr '\\n' ',')"
echo "SENSIBLES=$(env | grep -ci -E 'pass|token|secret|key')"
echo "CIBLE=$SOUVERAIN_IMAGE_CIBLE"
`;

describe('APP-05 — Job de construction sur la grappe : enveloppe d’isolation', () => {
  it('APP-05, APP-12, APP-13 : le Job tourne en profil restreint, sans jeton, réseau fermé sauf dépôt Git et résolution de noms', async () => {
    const config: ConfigConstructeur = {
      image: digestBusybox,
      commande: ['sh', '-c', SONDES(ipGit, ipAutre)],
      espace: NS,
      compte: 'construction',
      urlGit: 'http://forgejo.interne:3000',
      delaiS: 180,
      memoire: '128Mi',
      processeur: '500m',
      disque: '256Mi',
    };
    const job = objetJobConstruction(
      'h39org',
      { repository: 'h39org/boutique', commit: COMMIT, buildFile: 'Containerfile' },
      config,
      'registre.interne:5000',
      { bancSansGvisor: true },
    );
    // Banc : le nœud est choisi (l'image y a été importée), le reste du Job est celui que produit la plateforme.
    const pod = (job['spec'] as { template: { spec: Record<string, unknown> } }).template.spec;
    pod['nodeName'] = SERVEUR;
    const a = appliquer(JSON.stringify(job));
    expect(a.statut, a.sortie).toBe(0);
    await attendre(
      () =>
        /"(succeeded|failed)":/.test(
          kubectl('-n', NS, 'get', 'job', job.metadata.name, '-o', 'jsonpath={.status}').sortie,
        ),
      240_000,
      'Job terminé',
    );
    expect(kubectl('-n', NS, 'get', 'job', job.metadata.name, '-o', 'jsonpath={.status.succeeded}').sortie).toBe('1');
    const journal = kubectl('-n', NS, 'logs', `job/${job.metadata.name}`).sortie;
    const v = Object.fromEntries(
      journal
        .split('\n')
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    expect(v).toMatchObject({
      UID: '65532',
      TOKEN: 'non',
      RACINE: 'lecture-seule',
      TRAVAIL: 'ecrivable',
      DNS: 'ok',
      GIT: 'joignable',
      AUTRE: 'ferme',
      INTERNET: 'ferme',
      VARIABLES: 'SOUVERAIN_BUILD_FILE,SOUVERAIN_GIT_COMMIT,SOUVERAIN_GIT_URL,SOUVERAIN_IMAGE_CIBLE,',
      SENSIBLES: '0',
      CIBLE: `registre.interne:5000/h39org/boutique:git-${COMMIT}`,
    });
  }, 600_000);

  it('APP-13 : l’espace de construction refuse une charge qui sort du profil restreint (standards de sécurité des pods)', () => {
    const r = appliquer(`apiVersion: v1
kind: Pod
metadata: { name: privilegie, namespace: ${NS} }
spec:
  containers:
    - name: x
      image: ${IMAGE_BUSYBOX}
      securityContext: { privileged: true }
`);
    expect(r.statut).not.toBe(0);
    expect(r.sortie).toMatch(/PodSecurity|violates/i);
  });
});
