/**
 * T2-12 — CLU-09 sur l'ORDONNANCEUR RÉEL (grappe k3d, nœuds étiquetés en zones fictives) : trois pods portant la
 * contrainte réelle des manifestes (gabarit de pod des applications, grappes PostgreSQL mutualisée et dédiée,
 * MariaDB) atterrissent sur 3 nœuds ET 3 zones distinctes quand 3 zones existent ; avec 2 zones, l'écart reste
 * d'au plus 1 (2 + 1) sans rien bloquer ; avec 1 zone, rien ne bloque ; un nœud sans étiquette de zone n'est pas
 * éligible. Grappe PROPRE à ce ticket (SOUVERAIN_GRAPPE, jamais la grappe par défaut), plage Docker distincte.
 *
 * Lancement : flock /tmp/grappe.lock npx vitest run tests/grappe/placement-zones.test.ts
 * Injection de défaut : SOUVERAIN_DEFAUT=sans-zone retire la contrainte de zone des pods ; les essais « 3 zones »
 * doivent alors ÉCHOUER (c'est ce qui prouve qu'ils mesurent le placement et non la configuration).
 * Limite : l'ordonnanceur de Kubernetes est réel ; les pods sont des pods d'essai (busybox) qui REPRODUISENT la
 * contrainte d'étalement du manifeste et l'exclusion par nœud que les opérateurs (CloudNativePG, mariadb-operator)
 * en déduisent ; les pods réels des opérateurs ne sont pas relus ici. Longhorn : non vérifié (absent du banc).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';
import type { Manifeste } from '../../contracts/src/manifeste.js';
import { ETIQUETTE_APPLICATION, gabaritPod } from '../../contracts/src/placement.js';

const R = new URL('../../', import.meta.url).pathname;
const NOM = process.env['SOUVERAIN_GRAPPE'] ?? 'edmond-t212';
const PAR_DEFAUT = 'souverain-grappe-essai';
const DEFAUT_INJECTE = process.env['SOUVERAIN_DEFAUT'] === 'sans-zone';
const ENV_GRAPPE = {
  ...process.env,
  SOUVERAIN_GRAPPE: NOM,
  SOUVERAIN_SOUS_RESEAU: process.env['SOUVERAIN_SOUS_RESEAU'] ?? '172.29.0.0/16',
  SOUVERAIN_VIP: process.env['SOUVERAIN_VIP'] ?? '172.29.0.250',
};
const CLE_ZONE = 'topology.kubernetes.io/zone';
const NOEUDS = ['server-0', 'server-1', 'server-2', 'agent-0'] as const;
type Noeud = (typeof NOEUDS)[number];
type Disposition = Record<Noeud, string | null>;

const kubectl = (...a: string[]): string =>
  execFileSync('docker', ['exec', `k3d-${NOM}-server-0`, 'kubectl', ...a], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
const appliquer = (doc: unknown): void => {
  const r = spawnSync('docker', ['exec', '-i', `k3d-${NOM}-server-0`, 'kubectl', 'apply', '-f', '-'], {
    input: JSON.stringify(doc),
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`kubectl apply : ${r.stdout}${r.stderr}`);
};
const dormir = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

/** Étiquette (ou retire l'étiquette de) la zone de chaque nœud. */
const zoner = (d: Disposition): void => {
  for (const n of NOEUDS) {
    const z = d[n];
    kubectl('label', 'node', `k3d-${NOM}-${n}`, '--overwrite', z === null ? `${CLE_ZONE}-` : `${CLE_ZONE}=${z}`);
  }
};

interface Spec {
  readonly etiquettes: Record<string, string>;
  readonly affinity?: unknown;
  readonly topologySpreadConstraints?: unknown[];
  readonly priorityClassName?: string;
  readonly resources?: unknown;
}

const au = (d: unknown, chemin: string): unknown =>
  chemin
    .split('.')
    .reduce<unknown>(
      (c, k) => (typeof c === 'object' && c !== null ? (c as Record<string, unknown>)[k] : undefined),
      d,
    );
const exclusionParNoeud = (cle: string, valeur: string): unknown => ({
  podAntiAffinity: {
    requiredDuringSchedulingIgnoredDuringExecution: [
      { topologyKey: 'kubernetes.io/hostname', labelSelector: { matchLabels: { [cle]: valeur } } },
    ],
  },
});

/** Contrainte lue dans le manifeste d'une grappe CloudNativePG ou MariaDB (l'étalement est repris tel quel). */
function depuisManifeste(chemin: string, kind: string, remplacer: [string, string] | null): Spec {
  const brut = readFileSync(join(R, chemin), 'utf8');
  const texte = remplacer === null ? brut : brut.split(remplacer[0]).join(remplacer[1]);
  const d = parseAllDocuments(texte)
    .map((x) => x.toJSON() as Record<string, unknown>)
    .find((x) => x['kind'] === kind);
  const etalement = au(d, 'spec.topologySpreadConstraints') as Array<{
    labelSelector: { matchLabels: Record<string, string> };
  }>;
  const [cle, valeur] = Object.entries(etalement[0]?.labelSelector.matchLabels ?? {})[0] ?? ['', ''];
  // Exclusion par nœud : celle que l'opérateur déduit de la déclaration du manifeste (requise, nom d'hôte).
  const exclusion =
    kind === 'Cluster'
      ? au(d, 'spec.affinity.enablePodAntiAffinity') === true &&
        au(d, 'spec.affinity.podAntiAffinityType') === 'required' &&
        au(d, 'spec.affinity.topologyKey') === 'kubernetes.io/hostname'
      : au(d, 'spec.affinity.antiAffinityEnabled') === true;
  return {
    etiquettes: { [cle]: valeur },
    topologySpreadConstraints: etalement,
    ...(exclusion ? { affinity: exclusionParNoeud(cle, valeur) } : {}),
  };
}

const manifesteApp = {
  apiVersion: 'souverain/v1',
  kind: 'Application',
  metadata: { name: 'boutiquekarim', organization: 'boutique-karim' },
  spec: {
    domain: 'boutiquekarim.bni',
    class: 'or',
    port: 8080,
    resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '200m', memory: '128Mi' } },
  },
} as unknown as Manifeste;

const SOURCES: Array<{ nom: string; spec: () => Spec }> = [
  {
    nom: 'gabarit de pod des applications (contracts/src/placement.ts)',
    spec: () => {
      const g = gabaritPod(manifesteApp);
      return {
        etiquettes: { [ETIQUETTE_APPLICATION]: 'boutiquekarim' },
        affinity: g.affinity,
        topologySpreadConstraints: [...g.topologySpreadConstraints],
        priorityClassName: g.priorityClassName,
        resources: g.resources,
      };
    },
  },
  {
    nom: 'PostgreSQL mutualisée (infra/platform/cnpg/grappe-mutualisee.yaml)',
    spec: () => depuisManifeste('infra/platform/cnpg/grappe-mutualisee.yaml', 'Cluster', null),
  },
  {
    nom: 'PostgreSQL dédiée (infra/platform/cnpg/grappe-dediee.yaml)',
    spec: () => depuisManifeste('infra/platform/cnpg/grappe-dediee.yaml', 'Cluster', ['@APP@', 'essai']),
  },
  {
    nom: 'MariaDB Galera (infra/platform/mariadb/grappe-mutualisee.yaml)',
    spec: () => depuisManifeste('infra/platform/mariadb/grappe-mutualisee.yaml', 'MariaDB', null),
  },
];

interface Resultat {
  readonly nom: string;
  readonly noeud: string | undefined;
  readonly zone: string | undefined;
  readonly phase: string;
}
let compteur = 0;

/** Déploie 3 pods portant `spec`. `bloque` : on attend que 3 pods tournent ; sinon, 25 s d'observation. */
async function deployer(spec: Spec, bloque = false): Promise<Resultat[]> {
  const ns = `placement-${String(++compteur)}-${String(Date.now() % 100000)}`;
  appliquer({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns } });
  const zones: Record<string, string> = {};
  const noeuds = JSON.parse(kubectl('get', 'nodes', '-o', 'json')) as {
    items: Array<{ metadata: { name: string; labels?: Record<string, string> } }>;
  };
  for (const n of noeuds.items) {
    const z = n.metadata.labels?.[CLE_ZONE];
    if (z !== undefined) zones[n.metadata.name] = z;
  }
  const spread = (spec.topologySpreadConstraints ?? []).filter(
    (c) => !(DEFAUT_INJECTE && (c as { topologyKey?: string }).topologyKey === CLE_ZONE),
  );
  for (let i = 0; i < 3; i++) {
    appliquer({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: `instance-${String(i)}`, namespace: ns, labels: spec.etiquettes },
      spec: {
        terminationGracePeriodSeconds: 0,
        containers: [
          {
            name: 'essai',
            image: 'docker.io/library/busybox:1.37.0',
            imagePullPolicy: 'IfNotPresent',
            command: ['sleep', '3600'],
            ...(spec.resources === undefined ? {} : { resources: spec.resources }),
          },
        ],
        ...(spec.priorityClassName === undefined ? {} : { priorityClassName: spec.priorityClassName }),
        ...(spec.affinity === undefined ? {} : { affinity: spec.affinity }),
        ...(spread.length === 0 ? {} : { topologySpreadConstraints: spread }),
      },
    });
  }
  let pods: Resultat[];
  const debut = Date.now();
  for (;;) {
    const liste = JSON.parse(kubectl('-n', ns, 'get', 'pods', '-o', 'json')) as {
      items: Array<{ metadata: { name: string }; spec: { nodeName?: string }; status: { phase: string } }>;
    };
    pods = liste.items.map((p) => ({
      nom: p.metadata.name,
      noeud: p.spec.nodeName,
      zone: p.spec.nodeName === undefined ? undefined : zones[p.spec.nodeName],
      phase: p.status.phase,
    }));
    const duree = Date.now() - debut;
    if (!bloque && pods.length === 3 && pods.every((p) => p.phase === 'Running')) break;
    if (!bloque && duree > 90_000) break;
    if (bloque && duree > 25_000) break;
    await dormir(2000);
  }
  kubectl('delete', 'namespace', ns, '--wait=false');
  return pods;
}
/** Nombre de pods par valeur, décroissant : [2, 1] = deux dans une zone, un dans l'autre. */
const decompte = (valeurs: Array<string | undefined>): number[] => {
  const m = new Map<string, number>();
  for (const v of valeurs) m.set(v ?? '∅', (m.get(v ?? '∅') ?? 0) + 1);
  return [...m.values()].sort((a, b) => b - a);
};

beforeAll(() => {
  if (NOM === PAR_DEFAUT) throw new Error('cet essai refuse la grappe par défaut : définir SOUVERAIN_GRAPPE');
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], {
    stdio: 'ignore',
    timeout: 900_000,
    env: ENV_GRAPPE,
  });
  // Les PriorityClass réelles du dépôt (CLU-11) : le gabarit de pod en référence une.
  const r = spawnSync('docker', ['exec', '-i', `k3d-${NOM}-server-0`, 'kubectl', 'apply', '-f', '-'], {
    input: readFileSync(join(R, 'infra/platform/capacite/priorites.yaml'), 'utf8'),
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(r.stderr);
}, 960_000);

afterAll(() => {
  // Étiquettes de zone remises à l'état de la simulation ; la grappe est détruite par l'appelant.
  try {
    zoner({ 'server-0': 'mere-a', 'server-1': 'mere-a', 'server-2': 'mere-a', 'agent-0': null });
  } catch {
    /* grappe déjà détruite */
  }
});

// 3 zones : le nœud de travail partage la zone de server-0 ; il y a 4 nœuds pour 3 pods, donc un placement qui
// ignore les zones peut choisir 3 nœuds dont deux dans la même zone.
const TROIS_ZONES: Disposition = {
  'server-0': 'zone-a',
  'server-1': 'zone-b',
  'server-2': 'zone-c',
  'agent-0': 'zone-a',
};
const DEUX_ZONES: Disposition = {
  'server-0': 'zone-a',
  'server-1': 'zone-a',
  'server-2': 'zone-b',
  'agent-0': 'zone-b',
};
const UNE_ZONE: Disposition = { 'server-0': 'zone-a', 'server-1': 'zone-a', 'server-2': 'zone-a', 'agent-0': 'zone-a' };

describe.each(SOURCES)('CLU-09 sur la grappe — $nom', ({ spec }) => {
  it('CLU-09 : 3 zones, 3 pods : 3 nœuds distincts ET 3 zones distinctes', async () => {
    zoner(TROIS_ZONES);
    const pods = await deployer(spec());
    expect(pods.map((p) => p.phase)).toEqual(['Running', 'Running', 'Running']);
    expect(new Set(pods.map((p) => p.noeud)).size, 'nœuds distincts').toBe(3);
    expect(new Set(pods.map((p) => p.zone)).size, 'zones distinctes').toBe(3);
  }, 150_000);

  it('CLU-09 : 2 zones seulement : 3 nœuds distincts, répartition 2 + 1 (écart ≤ 1), rien de bloqué', async () => {
    zoner(DEUX_ZONES);
    const pods = await deployer(spec());
    expect(pods.map((p) => p.phase)).toEqual(['Running', 'Running', 'Running']);
    expect(new Set(pods.map((p) => p.noeud)).size, 'nœuds distincts').toBe(3);
    expect(decompte(pods.map((p) => p.zone)), 'pods par zone').toEqual([2, 1]);
  }, 150_000);
});

describe('CLU-09 sur la grappe — cas limites (gabarit de pod des applications)', () => {
  const spec = (): Spec => (SOURCES[0] as (typeof SOURCES)[number]).spec();

  it('CLU-09 : une seule zone : les 3 pods sont placés sur 3 nœuds, la contrainte de zone ne bloque rien', async () => {
    zoner(UNE_ZONE);
    const pods = await deployer(spec());
    expect(pods.map((p) => p.phase)).toEqual(['Running', 'Running', 'Running']);
    expect(new Set(pods.map((p) => p.noeud)).size).toBe(3);
  }, 150_000);

  it('CLU-09 : un nœud sans étiquette de zone n’est pas éligible (2 nœuds étiquetés sur 3 requis : le 3e pod attend)', async () => {
    zoner({ 'server-0': 'zone-a', 'server-1': 'zone-b', 'server-2': null, 'agent-0': null });
    const pods = await deployer(spec(), true);
    expect(pods.filter((p) => p.noeud !== undefined)).toHaveLength(2);
    expect(pods.filter((p) => p.noeud === undefined)).toHaveLength(1);
  }, 120_000);
});
