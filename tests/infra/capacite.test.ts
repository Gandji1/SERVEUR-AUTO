/**
 * T2-12 — configuration de capacité et de placement : CLU-09, CLU-10, CLU-11, PRF-04. Ces essais contrôlent la
 * COHÉRENCE des fichiers ; l'ordonnancement réel de CLU-09 est exécuté par tests/grappe/placement-zones.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';
import { millicoeurs, octets } from '../../contracts/src/manifeste.js';
import { PRIORITES } from '../../contracts/src/placement.js';

const R = new URL('../../', import.meta.url).pathname;
const lire = (c: string): string => readFileSync(join(R, c), 'utf8');
type Doc = Record<string, unknown>;
type Res = Record<'requests' | 'limits', Record<string, string | undefined>>;
/** Descend dans un document par un chemin « a.b.0.c » ; renvoie undefined si un maillon manque. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- le type est celui que l'appelant attend
function au<T>(d: unknown, chemin: string): T {
  let c: unknown = d;
  for (const k of chemin.split('.')) c = typeof c === 'object' && c !== null ? (c as Doc)[k] : undefined;
  return c as T;
}
const fichiersYaml = (dossier: string): string[] =>
  readdirSync(dossier, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? fichiersYaml(join(dossier, e.name)) : /\.ya?ml$/.test(e.name) ? [join(dossier, e.name)] : [],
  );
const docs = (c: string): Doc[] => parseAllDocuments(lire(c)).map((d) => d.toJSON() as Doc);
const unique = (c: string, kind: string): Doc => {
  const l = docs(c).filter((d) => d['kind'] === kind);
  expect(l, `${c} : ${kind}`).toHaveLength(1);
  return l[0] as Doc;
};

describe('CLU-11 — PriorityClass par niveau', () => {
  const classes = docs('infra/platform/capacite/priorites.yaml');

  it('CLU-11 : une PriorityClass par niveau, noms et valeurs identiques à contracts/src/placement.ts', () => {
    expect(classes.every((d) => d['kind'] === 'PriorityClass')).toBe(true);
    const lues = Object.fromEntries(classes.map((d) => [au<string>(d, 'metadata.name'), d['value'] as number]));
    const attendues = Object.fromEntries(Object.values(PRIORITES).map((p) => [p.nom, p.valeur]));
    expect(lues).toEqual(attendues);
    expect(classes).toHaveLength(5);
  });

  it('CLU-11 : aucune classe par défaut (un pod sans classe ne prend pas la place d’un autre en silence)', () => {
    for (const d of classes) expect(d['globalDefault'], au<string>(d, 'metadata.name')).toBe(false);
  });

  it('CLU-11 : l’ordre du fichier va du plus haut au plus bas niveau', () => {
    const valeurs = classes.map((d) => d['value'] as number);
    expect(valeurs).toEqual([...valeurs].sort((a, b) => b - a));
  });
});

describe('CLU-09 — instances sur des nœuds distincts, dans les modèles de la plateforme', () => {
  const requis = (termes: Doc[] | undefined, cle: string): boolean =>
    (termes ?? []).some((t) => t['topologyKey'] === cle);

  it('CLU-09 : PostgreSQL (mutualisée, dédiée, plan de contrôle) : anti-affinité requise par nœud', () => {
    for (const c of [
      unique('infra/platform/cnpg/grappe-mutualisee.yaml', 'Cluster'),
      unique('infra/platform/cnpg/grappe-dediee.yaml', 'Cluster'),
      docs('infra/grappe/plan-de-controle.yaml').find((d) => d['kind'] === 'Cluster') as Doc,
    ]) {
      const nom = au<string>(c, 'metadata.name');
      const a = au<{ enablePodAntiAffinity?: boolean; podAntiAffinityType?: string; topologyKey?: string }>(
        c,
        'spec.affinity',
      );
      expect(a.enablePodAntiAffinity, nom).toBe(true);
      expect(a.podAntiAffinityType, nom).toBe('required');
      expect(a.topologyKey ?? 'kubernetes.io/hostname', nom).toBe('kubernetes.io/hostname');
    }
  });

  it('CLU-09 : le mutualiseur, Garage et l’API : un nœud par instance', () => {
    const pooler = unique('infra/platform/cnpg/pooler-mutualisee.yaml', 'Pooler');
    expect(
      requis(
        au<Doc[]>(pooler, 'spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution'),
        'kubernetes.io/hostname',
      ),
    ).toBe(true);
    const garage = unique('infra/platform/garage/grappe-objets.yaml', 'StatefulSet');
    expect(
      requis(
        au<Doc[]>(garage, 'spec.template.spec.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution'),
        'kubernetes.io/hostname',
      ),
    ).toBe(true);
    const api = docs('infra/grappe/plan-de-controle.yaml').find((d) => d['kind'] === 'Deployment') as Doc;
    const [etalement] = au<Doc[]>(api, 'spec.template.spec.topologySpreadConstraints');
    expect(etalement).toMatchObject({
      topologyKey: 'kubernetes.io/hostname',
      maxSkew: 1,
      whenUnsatisfiable: 'DoNotSchedule',
    });
  });

  it('CLU-09 : MariaDB (Galera) : anti-affinité activée', () => {
    const m = docs('infra/platform/mariadb/grappe-mutualisee.yaml').find((d) => d['kind'] === 'MariaDB') as Doc;
    expect(au(m, 'spec.affinity.antiAffinityEnabled')).toBe(true);
  });
});

describe('CLU-10 — réservations, limites et quota par espace de noms', () => {
  it('CLU-10 : le quota de chaque espace borne réservations ET limites de processeur et de mémoire', () => {
    const q = unique('infra/platform/admission/espace-locataire.yaml', 'ResourceQuota');
    for (const cle of ['requests.cpu', 'requests.memory', 'limits.cpu', 'limits.memory'])
      expect(au<Doc>(q, 'spec.hard')[cle], cle).toBeDefined();
  });

  it('CLU-10 : la plage de limites par conteneur donne une réservation par défaut, au plus égale à la limite par défaut', () => {
    const l = unique('infra/platform/admission/espace-locataire.yaml', 'LimitRange');
    const c = au<Doc[]>(l, 'spec.limits').find((x) => x['type'] === 'Container');
    const req = au<Record<string, string>>(c, 'defaultRequest');
    const lim = au<Record<string, string>>(c, 'default');
    expect(millicoeurs(req['cpu'] ?? '')).toBeLessThanOrEqual(millicoeurs(lim['cpu'] ?? ''));
    expect(octets(req['memory'] ?? '')).toBeLessThanOrEqual(octets(lim['memory'] ?? ''));
    expect(au(c, 'max')).toBeDefined();
  });

  it('CLU-10 : les bases et le stockage d’objets de la plateforme déclarent réservations et limites', () => {
    const ressources = [
      au<Res>(unique('infra/platform/cnpg/grappe-mutualisee.yaml', 'Cluster'), 'spec.resources'),
      au<Res>(unique('infra/platform/cnpg/grappe-dediee.yaml', 'Cluster'), 'spec.resources'),
      au<Res>(
        unique('infra/platform/garage/grappe-objets.yaml', 'StatefulSet'),
        'spec.template.spec.containers.0.resources',
      ),
      au<Res>(
        unique('infra/platform/cnpg/pooler-mutualisee.yaml', 'Pooler'),
        'spec.template.spec.containers.0.resources',
      ),
    ];
    for (const r of ressources) {
      for (const cote of ['requests', 'limits'] as const)
        for (const dim of ['cpu', 'memory']) expect(r[cote][dim], `${cote}.${dim}`).toBeDefined();
    }
  });

  it('CLU-10 : la politique d’admission exige les limites de chaque conteneur', () => {
    const texte = lire('infra/platform/admission/politique-locataires.yaml');
    expect(texte).toContain("'cpu' in c.resources.limits && 'memory' in c.resources.limits");
  });
});

describe('PRF-04 — dispositif de mesure de la capacité montante', () => {
  const script = 'infra/reseau/mesure-montante.sh';

  it('PRF-04 : le script existe, est exécutable, mesure le sens montant en JSON et se déclare « non vérifié sur matériel »', () => {
    accessSync(join(R, script), constants.X_OK);
    const t = lire(script);
    expect(t).toContain('iperf3 -c');
    expect(t).toContain('--json');
    expect(t).toContain('non vérifié sur matériel');
    expect(t).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/); // aucune adresse écrite en dur
  });

  it('PRF-04 : arguments manquants ou hors format refusés avant toute mesure (code 64)', () => {
    const lancer = (...args: string[]): number | null => spawnSync('bash', [join(R, script), ...args]).status;
    expect(lancer()).toBe(64);
    expect(lancer('Region', 'a', '10.0.0.1', 'srv')).toBe(64); // majuscule
    expect(lancer('mere', 'a', '10.0.0.1', 'srv', 'x')).toBe(64); // séries non entières
    expect(lancer('mere', 'a b', '10.0.0.1', 'srv')).toBe(64);
  });
});

describe('CLU-09 — répliques de volume Longhorn et répartition par zone', () => {
  const reglages = docs('infra/platform/longhorn/reglages.yaml');
  const valeur = (nom: string): unknown => reglages.find((d) => au(d, 'metadata.name') === nom)?.['value'];

  it('CLU-09 : Longhorn interdit deux répliques d’un volume sur le même nœud (anti-affinité stricte)', () => {
    expect(valeur('replica-soft-anti-affinity')).toBe('false');
  });

  it('CLU-09 : répartition par zone de Longhorn : « true » (préférence, repli faute de zones) ; décision MOA en attente', () => {
    // Valeur exacte retenue : « true ». « false » (strict) refuserait un volume dans une région à moins de 3 zones,
    // ce que « lorsqu'elles existent » (TDR) n'impose pas. Changer cette valeur est une décision du MOA.
    expect(valeur('replica-zone-soft-anti-affinity')).toBe('true');
  });

  it('CLU-09 : une seule déclaration de la StorageClass « longhorn » (celle de l’installation), à 3 répliques ; aucune base n’en dépend (DAT-15)', () => {
    const declarations = fichiersYaml(join(R, 'infra'))
      .filter((f) => /kind:\s*StorageClass/.test(readFileSync(f, 'utf8')))
      .flatMap((f) => parseAllDocuments(readFileSync(f, 'utf8')).map((x) => x.toJSON() as Doc | null))
      .filter((d) => d?.['kind'] === 'StorageClass' && au(d, 'metadata.name') === 'longhorn');
    expect(declarations, 'StorageClass « longhorn » déclarée dans le dépôt : l’installation la crée').toHaveLength(0);
    expect(reglages.some((d) => d['kind'] === 'StorageClass')).toBe(false);
    const valeurs = docs('infra/platform/longhorn/valeurs.yaml')[0];
    expect(au(valeurs, 'persistence.defaultClassReplicaCount')).toBe(3);
    for (const f of [
      'infra/platform/cnpg/grappe-mutualisee.yaml',
      'infra/platform/cnpg/grappe-dediee.yaml',
      'infra/platform/mariadb/grappe-mutualisee.yaml',
    ])
      expect(lire(f), f).not.toMatch(/storageClass(Name)?:\s*longhorn/);
  });

  it('CLU-09 : les bases (PostgreSQL, MariaDB) sont aussi réparties par ZONE (DoNotSchedule), pas seulement par nœud', () => {
    const cibles: Array<[string, Doc]> = [
      ['cnpg mutualisée', unique('infra/platform/cnpg/grappe-mutualisee.yaml', 'Cluster')],
      ['cnpg dédiée', unique('infra/platform/cnpg/grappe-dediee.yaml', 'Cluster')],
      ['mariadb', unique('infra/platform/mariadb/grappe-mutualisee.yaml', 'MariaDB')],
    ];
    for (const [nom, d] of cibles) {
      const c = au<Doc[] | undefined>(d, 'spec.topologySpreadConstraints') ?? [];
      const z = c.find((x) => x['topologyKey'] === 'topology.kubernetes.io/zone');
      expect(z, nom).toMatchObject({ maxSkew: 1, whenUnsatisfiable: 'DoNotSchedule', nodeTaintsPolicy: 'Honor' });
    }
  });
});
