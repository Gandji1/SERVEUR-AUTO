/**
 * T3-01 — lecture de l'état réel d'une grappe par kubectl et gestes de maintenance (CLU-05, CLU-06). Les sorties
 * JSON ci-dessous reproduisent la forme de celles de kubectl ; l'essai sur grappe réelle est
 * tests/grappe/noeuds.test.ts. Garage, Valkey et MariaDB ne sont lus ici que sur ces formes : non vérifié sur
 * une grappe qui les exécute.
 */
import { describe, expect, it } from 'vitest';
import { evaluerRetrait } from '../../contracts/src/maintenance-noeuds.js';
import {
  grappeKubectl,
  noeudDeKubernetes,
  podsSurNoeud,
  quantite,
  type ActionsMachine,
} from '../../apps/api/src/infra/maintenance-kubectl.js';

const noeudK = (
  nom: string,
  o: { serveur?: boolean; pret?: boolean; cordonne?: boolean; zone?: string; role?: string } = {},
) => ({
  metadata: {
    name: nom,
    labels: {
      ...(o.serveur === true
        ? { 'node-role.kubernetes.io/etcd': 'true', 'node-role.kubernetes.io/control-plane': 'true' }
        : {}),
      ...(o.zone !== undefined ? { 'topology.kubernetes.io/zone': o.zone } : {}),
      ...(o.role !== undefined ? { 'souverain.internal/role': o.role } : {}),
    },
  },
  spec: { ...(o.cordonne === true ? { unschedulable: true } : {}) },
  status: {
    allocatable: { memory: '16254320Ki', cpu: '4' },
    conditions: [{ type: 'Ready', status: o.pret === false ? 'False' : 'True' }],
  },
});
const pod = (ns: string, nom: string, noeud: string | undefined, labels: Record<string, string>, pret = true) => ({
  metadata: { name: nom, namespace: ns, labels },
  spec: {
    ...(noeud !== undefined ? { nodeName: noeud } : {}),
    containers: [{ resources: { requests: { memory: '256Mi', cpu: '100m' } } }],
  },
  status: { phase: pret ? 'Running' : 'Pending', conditions: [{ type: 'Ready', status: pret ? 'True' : 'False' }] },
});
const machine: ActionsMachine = {
  mettreAJour: () => Promise.resolve(),
  revenir: () => Promise.resolve(),
  revoquer: () => Promise.resolve(),
  retirer: () => Promise.resolve(),
  effacer: () => Promise.resolve({ preuve: 'a_fournir_sur_materiel' }),
  ecrituresPerdues: () => Promise.resolve(0),
};

function faux(reponses: Record<string, unknown>): {
  kubectl: (a: readonly string[]) => Promise<string>;
  appels: string[][];
} {
  const appels: string[][] = [];
  return {
    appels,
    kubectl: (a) => {
      appels.push([...a]);
      const cle = a.filter((x) => x !== '-o' && x !== 'json').join(' ');
      if (a[0] !== 'get' && !a.includes('get')) return Promise.resolve('');
      const r = reponses[cle];
      if (r === undefined) return Promise.reject(new Error(`error: the server doesn't have a resource type "${cle}"`));
      return Promise.resolve(typeof r === 'string' ? r : JSON.stringify(r));
    },
  };
}

describe('CLU-05 — état de la grappe lu par kubectl', () => {
  it('CLU-05 : quantités Kubernetes en octets et millicœurs', () => {
    expect(quantite('16254320Ki', false)).toBe(16254320 * 1024);
    expect(quantite('256Mi', false)).toBe(256 * 2 ** 20);
    expect(quantite('4', true)).toBe(4000);
    expect(quantite('250m', true)).toBe(250);
    expect(quantite(undefined, true)).toBe(0);
  });

  it('CLU-05 : un nœud cordonné, ou teinté, n’est plus ordonnançable ; le serveur est membre d’etcd ; la zone est le domaine', () => {
    expect(noeudDeKubernetes(noeudK('s1', { serveur: true, zone: 'mere-a' }))).toMatchObject({
      serveur: true,
      planifiable: true,
      domaine: 'mere-a',
      pret: true,
    });
    expect(noeudDeKubernetes(noeudK('a1', { cordonne: true }))).toMatchObject({ serveur: false, planifiable: false });
    const teinte = {
      ...noeudK('a2'),
      spec: { taints: [{ key: 'souverain.internal/non-admis', effect: 'NoExecute' }] },
    };
    expect(noeudDeKubernetes(teinte).planifiable).toBe(false);
    expect(noeudDeKubernetes(noeudK('a3', { pret: false })).pret).toBe(false);
  });

  it('CLU-05 : PostgreSQL (CloudNativePG), Garage (StatefulSet) et MariaDB : groupes, répliques et nœuds lus ; refus dérivé de cet état', async () => {
    const { kubectl } = faux({
      'get nodes': {
        items: [
          noeudK('s1', { serveur: true }),
          noeudK('s2', { serveur: true }),
          noeudK('s3', { serveur: true }),
          noeudK('a1', { role: 'sto' }),
        ],
      },
      'get pods -A': {
        items: [
          pod('bases', 'pg-1', 's1', { 'cnpg.io/cluster': 'pg' }),
          pod('bases', 'pg-2', 's2', { 'cnpg.io/cluster': 'pg' }),
          pod('bases', 'pg-3', 'a1', { 'cnpg.io/cluster': 'pg' }, false),
          pod('objets', 'garage-0', 's1', { app: 'garage' }),
          pod('objets', 'garage-1', 's2', { app: 'garage' }),
          pod('objets', 'garage-2', 'a1', { app: 'garage' }),
          pod('bases', 'maria-0', 's1', { 'app.kubernetes.io/instance': 'maria' }),
          pod('bases', 'maria-1', 's2', { 'app.kubernetes.io/instance': 'maria' }),
          pod('bases', 'maria-2', undefined, { 'app.kubernetes.io/instance': 'maria' }, false),
        ],
      },
      'get clusters.postgresql.cnpg.io -A': {
        items: [
          {
            metadata: { name: 'pg', namespace: 'bases' },
            spec: { instances: 3, affinity: { nodeSelector: { 'souverain.internal/role': 'sto' } } },
          },
        ],
      },
      'get mariadbs.k8s.mariadb.com -A': {
        items: [{ metadata: { name: 'maria', namespace: 'bases' }, spec: { replicas: 3 } }],
      },
      'get statefulset garage -n objets': { spec: { replicas: 3, selector: { matchLabels: { app: 'garage' } } } },
    });
    const e = await grappeKubectl({ kubectl, machine }).etat();
    expect(e.noeuds.map((n) => n.nom)).toEqual(['s1', 's2', 's3', 'a1']);
    expect(e.groupes.map((g) => `${g.famille}:${g.groupe}:${String(g.souhaitees)}`).sort()).toEqual([
      'garage:objets/garage:3',
      'mariadb:bases/maria:3',
      'postgresql:bases/pg:3',
    ]);
    expect(e.groupes.find((g) => g.famille === 'postgresql')?.selecteurNoeuds).toEqual({
      'souverain.internal/role': 'sto',
    });
    expect(e.repliques.filter((r) => r.groupe === 'bases/maria' && r.saine)).toHaveLength(2);
    expect(e.repliques.find((r) => r.groupe === 'bases/maria' && r.noeud === null)).toBeDefined();
    expect(e.totaux.reserveMemoire).toBe(9 * 256 * 2 ** 20);
    // Vidanger s1 : PostgreSQL a déjà une instance en attente (1 saine après s1) → refus ; Galera : 1 saine après s1 → refus.
    const codes = evaluerRetrait(e, 's1', 'vidange').map((r) => r.code);
    expect(codes).toContain('REPLIQUES_SOUS_QUORUM');
    expect(evaluerRetrait(e, 's3', 'vidange')).toEqual([]);
  });

  it('CLU-05 : sans opérateur installé (ressource inconnue), aucun groupe de cette famille — sans masquer une autre erreur', async () => {
    const ok = faux({ 'get nodes': { items: [noeudK('a1')] }, 'get pods -A': { items: [] } });
    expect((await grappeKubectl({ kubectl: ok.kubectl, machine }).etat()).groupes).toEqual([]);
    const ko = {
      kubectl: (a: readonly string[]): Promise<string> =>
        a.includes('clusters.postgresql.cnpg.io')
          ? Promise.reject(new Error('Unable to connect to the server'))
          : ok.kubectl(a),
    };
    await expect(grappeKubectl({ kubectl: ko.kubectl, machine }).etat()).rejects.toThrow('Unable to connect');
  });
});

describe('CLU-06 — attente de stabilité', () => {
  const sain = { 'get nodes': { items: [noeudK('a1')] }, 'get pods -A': { items: [] } };

  it('CLU-06 : un nœud « prêt » mais sans nouveau signal de vie n’est pas stable (état périmé après redémarrage)', async () => {
    const { kubectl } = faux({ ...sain, '-n kube-node-lease get lease/a1': { spec: { renewTime: 'T0' } } });
    const t0 = Date.now();
    await grappeKubectl({ kubectl, machine, delaiStableMs: 300, intervalleMs: 20 }).attendreStable('a1');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290); // rend la main au délai, sans avoir déclaré le nœud stable
  });

  it('CLU-06 : dès qu’un nouveau signal de vie est émis et que la grappe est saine, il rend la main aussitôt', async () => {
    let n = 0;
    const base = faux(sain);
    const kubectl = (a: readonly string[]): Promise<string> =>
      a.includes('lease/a1')
        ? Promise.resolve(JSON.stringify({ spec: { renewTime: `T${String(n++ < 2 ? 0 : 1)}` } }))
        : base.kubectl(a);
    const t0 = Date.now();
    await grappeKubectl({ kubectl, machine, delaiStableMs: 5000, intervalleMs: 20 }).attendreStable('a1');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('CLU-05 — gestes de maintenance', () => {
  it('CLU-05 : la vidange en retrait ouvre la fenêtre CloudNativePG sans réutiliser le volume, bascule le primaire puis évince', async () => {
    const { kubectl, appels } = faux({
      'get nodes': { items: [noeudK('s1'), noeudK('s2'), noeudK('a1')] },
      'get pods -A': {
        items: [
          pod('bases', 'pg-1', 'a1', { 'cnpg.io/cluster': 'pg' }),
          pod('bases', 'pg-2', 's1', { 'cnpg.io/cluster': 'pg' }),
          pod('bases', 'pg-3', 's2', { 'cnpg.io/cluster': 'pg' }),
        ],
      },
      'get clusters.postgresql.cnpg.io -A': {
        items: [
          { metadata: { name: 'pg', namespace: 'bases' }, status: { currentPrimary: 'pg-1' }, spec: { instances: 3 } },
        ],
      },
      'get statefulset garage -n objets': 'error',
      '-n bases get clusters.postgresql.cnpg.io/pg': { status: { currentPrimary: 'pg-2' } },
    });
    const wrap = (a: readonly string[]): Promise<string> =>
      a[0] === 'get' && a[1] === 'statefulset'
        ? Promise.reject(new Error("the server doesn't have a resource type"))
        : kubectl(a);
    await grappeKubectl({ kubectl: wrap, machine }).vidanger('a1', 'retrait');
    const textes = appels.map((a) => a.join(' '));
    const fenetre = textes.findIndex((t) => t.includes('nodeMaintenanceWindow'));
    expect(textes[fenetre]).toContain('"reusePVC":false');
    expect(textes[fenetre]).toContain('"inProgress":true');
    const bascule = textes.findIndex((t) => t.includes('targetPrimary'));
    const drain = textes.findIndex((t) => t.startsWith('drain a1'));
    expect(bascule).toBeGreaterThanOrEqual(0);
    expect(fenetre).toBeGreaterThan(bascule); // bascule d'abord : rien n'est ouvert si elle est impossible
    expect(drain).toBeGreaterThan(fenetre);
    expect(textes[bascule]).toMatch(/"targetPrimary":"pg-(2|3)"/);
  });

  it('CLU-06 : en maintenance, le volume est conservé (le nœud revient) ; la remise en service referme la fenêtre', async () => {
    const reponses = {
      'get nodes': { items: [noeudK('a1')] },
      'get pods -A': { items: [pod('bases', 'pg-1', 'a1', { 'cnpg.io/cluster': 'pg' })] },
      'get clusters.postgresql.cnpg.io -A': {
        items: [
          {
            metadata: { name: 'pg', namespace: 'bases' },
            status: { currentPrimary: 'pg-9' },
            spec: { instances: 3, nodeMaintenanceWindow: { inProgress: true } },
          },
        ],
      },
    };
    const { kubectl, appels } = faux(reponses);
    const wrap = (a: readonly string[]): Promise<string> =>
      a[0] === 'get' && a[1] === 'statefulset'
        ? Promise.reject(new Error("the server doesn't have a resource type"))
        : kubectl(a);
    const porte = grappeKubectl({ kubectl: wrap, machine });
    await porte.vidanger('a1', 'maintenance');
    expect(appels.map((a) => a.join(' ')).find((t) => t.includes('nodeMaintenanceWindow'))).toContain(
      '"reusePVC":true',
    );
    await porte.decordonner('a1');
    expect(appels.map((a) => a.join(' ')).filter((t) => t.includes('"inProgress":false'))).toHaveLength(1);
  });

  it('CLU-05 : sans réplique saine ailleurs pour recevoir le primaire, la vidange échoue avant toute éviction', async () => {
    const { kubectl, appels } = faux({
      'get nodes': { items: [noeudK('a1'), noeudK('a2')] },
      'get pods -A': {
        items: [
          pod('bases', 'pg-1', 'a1', { 'cnpg.io/cluster': 'pg' }),
          pod('bases', 'pg-2', 'a2', { 'cnpg.io/cluster': 'pg' }, false),
        ],
      },
      'get clusters.postgresql.cnpg.io -A': {
        items: [
          { metadata: { name: 'pg', namespace: 'bases' }, status: { currentPrimary: 'pg-1' }, spec: { instances: 2 } },
        ],
      },
    });
    const wrap = (a: readonly string[]): Promise<string> =>
      a[0] === 'get' && a[1] === 'statefulset'
        ? Promise.reject(new Error("the server doesn't have a resource type"))
        : kubectl(a);
    await expect(grappeKubectl({ kubectl: wrap, machine }).vidanger('a1', 'maintenance')).rejects.toThrow(
      'aucune réplique saine',
    );
    expect(appels.some((a) => a[0] === 'drain')).toBe(false);
  });

  it('CLU-05 : le retrait supprime le nœud et son mot de passe k3s puis laisse la machine à l’appelant', async () => {
    const { kubectl, appels } = faux({});
    const vus: string[] = [];
    await grappeKubectl({ kubectl, machine: { ...machine, retirer: (n) => (vus.push(n), Promise.resolve()) } }).retirer(
      'a1',
    );
    expect(appels.map((a) => a.join(' '))).toEqual([
      'delete node a1 --ignore-not-found',
      '-n kube-system delete secret a1.node-password.k3s --ignore-not-found',
      'get clusters.postgresql.cnpg.io -A -o json', // referme les fenêtres de maintenance éventuelles
    ]);
    expect(vus).toEqual(['a1']);
  });
});

describe('CLU-05 (S3-3) — pods encore présents sur un nœud vidangé', () => {
  const vivant = (nom: string, noeud: string, o: { proprio?: string; phase?: string; miroir?: boolean } = {}) => ({
    metadata: {
      name: nom,
      namespace: 'blog',
      ...(o.proprio !== undefined ? { ownerReferences: [{ kind: o.proprio }] } : {}),
      ...(o.miroir === true ? { annotations: { 'kubernetes.io/config.mirror': 'x' } } : {}),
    },
    spec: { nodeName: noeud },
    status: { phase: o.phase ?? 'Running' },
  });

  it('CLU-05 : seuls les pods qui ne reviendront pas d’eux-mêmes comptent (ni DaemonSet, ni pod miroir, ni pod terminé, ni autre nœud) ; le filtre est aussi fait côté client', async () => {
    const appels: (readonly string[])[] = [];
    const k = (a: readonly string[]): Promise<string> => {
      appels.push(a);
      return Promise.resolve(
        JSON.stringify({
          items: [
            vivant('web-0', 'n1', { proprio: 'StatefulSet' }),
            vivant('agent', 'n1', { proprio: 'DaemonSet' }),
            vivant('statique', 'n1', { miroir: true }),
            vivant('fini', 'n1', { phase: 'Succeeded' }),
            vivant('ailleurs', 'n2'),
          ],
        }),
      );
    };
    expect(await podsSurNoeud(k, 'n1')).toEqual(['blog/web-0']);
    expect(appels[0]).toContain('--field-selector=spec.nodeName=n1');
    expect(appels[0]?.slice(0, 3)).toEqual(['get', 'pods', '-A']);
  });

  it('CLU-05 : un nom de nœud qui ressemble à une option ou contient des caractères inattendus est refusé avant tout appel', async () => {
    const k = (): Promise<string> => Promise.reject(new Error('ne doit pas être appelé'));
    for (const nom of ['--all', '-A', 'n1;rm', 'N1', ''])
      await expect(podsSurNoeud(k, nom), nom).rejects.toThrow('nom de nœud invalide');
  });
});
