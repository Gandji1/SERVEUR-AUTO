import {
  evaluerSante,
  type EtatGrappe,
  type FamilleReplique,
  type GroupeReplique,
  type NoeudGrappe,
  type PorteMaintenance,
  type Replique,
} from '@souverainnet/contracts';
import type { Totaux } from '@souverainnet/contracts';

/**
 * PorteMaintenance par kubectl (CLU-05, CLU-06) : lit l'état réel de la grappe (nœuds, instances CloudNativePG,
 * StatefulSets déclarés, MariaDB) et agit par cordon, éviction et promotion contrôlée du primaire PostgreSQL.
 * Les actions sur la MACHINE (mise à jour du système, retour arrière, révocation par le plan de contrôle, effacement
 * cryptographique) ne relèvent pas de Kubernetes : elles sont fournies par l'appelant (`machine`). Sur la
 * simulation k3d, elles ne produisent aucune preuve matérielle : l'effacement reste « à fournir sur matériel »
 * (ENG-07).
 */
export interface ActionsMachine {
  /** Applique la version cible sur la machine (redémarrage compris). */
  mettreAJour(nom: string, version: string): Promise<void>;
  /** Remet la machine dans sa version précédente. */
  revenir(nom: string): Promise<void>;
  /** Révocation des identités du nœud par le plan de contrôle (CLU-08, effet `revoquer_identites`). */
  revoquer(nom: string): Promise<void>;
  /** Retire la machine (sortie d'etcd comprise pour un serveur). */
  retirer(nom: string): Promise<void>;
  /** Effacement cryptographique du support ; la preuve n'est `fournie` que sur du matériel réel. */
  effacer(nom: string): Promise<{ readonly preuve: 'a_fournir_sur_materiel' | 'fournie' }>;
  /** Écritures confirmées perdues depuis le début de la charge de contrôle (INV-04). */
  ecrituresPerdues(): Promise<number>;
}

/** Un groupe de répliques porté par un StatefulSet (Garage, Valkey…). */
export interface GroupeStatefulSet {
  readonly famille: FamilleReplique;
  readonly namespace: string;
  readonly nom: string;
}

export interface OptionsKubectl {
  /** Lance `kubectl <args>` sur la grappe et renvoie la sortie standard (échec = exception). */
  readonly kubectl: (args: readonly string[]) => Promise<string>;
  readonly machine: ActionsMachine;
  /** Garage, Valkey… ; PostgreSQL (CloudNativePG) et MariaDB sont découverts par leurs ressources. */
  readonly statefulSets?: readonly GroupeStatefulSet[];
  /** Totaux de réservation (CLU-16) ; à défaut, la somme des réservations des pods en cours. */
  readonly totaux?: Totaux;
  /** Délai d'attente de la stabilité d'un nœud et de ses groupes (défaut : 20 min). */
  readonly delaiStableMs?: number;
  readonly intervalleMs?: number;
}

/** Garage (DAT-09) : StatefulSet `garage` de l'espace `objets` (infra/platform/garage/grappe-objets.yaml). */
export const GROUPES_PAR_DEFAUT: readonly GroupeStatefulSet[] = [
  { famille: 'garage', namespace: 'objets', nom: 'garage' },
];

interface Liste<T> {
  items: T[];
}
interface Meta {
  name: string;
  namespace?: string;
  labels?: Record<string, string>;
}
interface NoeudK {
  metadata: Meta;
  spec?: { unschedulable?: boolean; taints?: { key: string; effect: string }[] };
  status?: { allocatable?: Record<string, string>; conditions?: { type: string; status: string }[] };
}
interface PodK {
  metadata: Meta;
  spec?: {
    nodeName?: string;
    containers?: { resources?: { requests?: Record<string, string> } }[];
  };
  status?: { phase?: string; conditions?: { type: string; status: string }[] };
}

/** Quantité Kubernetes (« 16254320Ki », « 4 », « 250m ») en unités de base (octets ; millicœurs pour le CPU). */
export function quantite(q: string | undefined, cpu: boolean): number {
  if (q === undefined) return 0;
  const m = /^([0-9]+(?:\.[0-9]+)?)(m|Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(q);
  if (m?.[1] === undefined) return 0;
  const v = Number(m[1]);
  const u = m[2];
  if (cpu) return u === 'm' ? v : v * 1000;
  const f: Record<string, number> = {
    Ki: 2 ** 10,
    Mi: 2 ** 20,
    Gi: 2 ** 30,
    Ti: 2 ** 40,
    k: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
  };
  return v * (u === undefined ? 1 : (f[u] ?? 1));
}

const prete = (c?: { type: string; status: string }[]): boolean =>
  c?.some((x) => x.type === 'Ready' && x.status === 'True') === true;

export function noeudDeKubernetes(n: NoeudK): NoeudGrappe {
  const l = n.metadata.labels ?? {};
  const domaine = l['topology.kubernetes.io/zone'];
  return {
    nom: n.metadata.name,
    serveur: l['node-role.kubernetes.io/etcd'] === 'true' || l['node-role.kubernetes.io/control-plane'] === 'true',
    pret: prete(n.status?.conditions),
    planifiable:
      n.spec?.unschedulable !== true &&
      !(n.spec?.taints ?? []).some((t) => t.effect === 'NoSchedule' || t.effect === 'NoExecute'),
    ...(domaine !== undefined ? { domaine } : {}),
    etiquettes: l,
    memoireUtileOctets: quantite(n.status?.allocatable?.['memory'], false),
    cpuUtileMillicoeurs: quantite(n.status?.allocatable?.['cpu'], true),
  };
}

const repliqueDePod = (famille: FamilleReplique, groupe: string, p: PodK): Replique => ({
  famille,
  groupe,
  noeud: p.spec?.nodeName ?? null,
  saine: p.status?.phase === 'Running' && prete(p.status.conditions),
});

/** Nom de nœud Kubernetes (nom DNS) : jamais un tiret en tête, qui serait lu comme une option de kubectl (S4-4). */
export const NOM_NOEUD = /^[a-z0-9][a-z0-9.-]{0,252}$/;

/**
 * S3-3 : pods encore présents sur le nœud (« namespace/nom »), hors ce qui ne bloque pas une vidange : pods de
 * DaemonSet (rescheduled par eux-mêmes), pods miroirs (statiques) et pods terminés. Filtré aussi côté client : on
 * ne se fie pas au seul sélecteur du serveur. Une lecture en échec lève : l'appelant refuse par prudence.
 */
export async function podsSurNoeud(
  kubectl: (args: readonly string[]) => Promise<string>,
  nom: string,
): Promise<string[]> {
  if (!NOM_NOEUD.test(nom)) throw new Error(`nom de nœud invalide : ${nom.slice(0, 60)}`);
  const sortie = await kubectl(['get', 'pods', '-A', `--field-selector=spec.nodeName=${nom}`, '-o', 'json']);
  const pods = (
    JSON.parse(sortie) as {
      items: {
        metadata: {
          name: string;
          namespace?: string;
          ownerReferences?: { kind?: string }[];
          annotations?: Record<string, string>;
        };
        spec?: { nodeName?: string };
        status?: { phase?: string };
      }[];
    }
  ).items;
  return pods
    .filter(
      (p) =>
        p.spec?.nodeName === nom &&
        p.status?.phase !== 'Succeeded' &&
        p.status?.phase !== 'Failed' &&
        p.metadata.annotations?.['kubernetes.io/config.mirror'] === undefined &&
        !(p.metadata.ownerReferences ?? []).some((o) => o.kind === 'DaemonSet'),
    )
    .map((p) => `${p.metadata.namespace ?? ''}/${p.metadata.name}`);
}

export function grappeKubectl(o: OptionsKubectl): PorteMaintenance {
  const k = o.kubectl;
  const json = async <T>(...a: string[]): Promise<T> => JSON.parse(await k([...a, '-o', 'json'])) as T;
  const absent = async <T>(...a: string[]): Promise<T | undefined> => {
    try {
      return await json<T>(...a);
    } catch (e) {
      // Ressource inconnue (opérateur non installé) : aucun groupe de cette famille.
      if (/doesn't have a resource type|the server could not find the requested resource/.test(String(e)))
        return undefined;
      throw e;
    }
  };

  async function etat(): Promise<EtatGrappe> {
    const noeuds = (await json<Liste<NoeudK>>('get', 'nodes')).items;
    const pods = (await json<Liste<PodK>>('get', 'pods', '-A')).items;
    const groupes: GroupeReplique[] = [];
    const repliques: Replique[] = [];
    // PostgreSQL : CloudNativePG (DAT-03).
    const cnpg = await absent<
      Liste<{ metadata: Meta; spec?: { instances?: number; affinity?: { nodeSelector?: Record<string, string> } } }>
    >('get', 'clusters.postgresql.cnpg.io', '-A');
    for (const c of cnpg?.items ?? []) {
      const id = `${c.metadata.namespace ?? ''}/${c.metadata.name}`;
      const sel = c.spec?.affinity?.nodeSelector;
      groupes.push({
        famille: 'postgresql',
        groupe: id,
        souhaitees: c.spec?.instances ?? 1,
        ...(sel !== undefined ? { selecteurNoeuds: sel } : {}),
      });
      for (const p of pods)
        if (p.metadata.namespace === c.metadata.namespace && p.metadata.labels?.['cnpg.io/cluster'] === c.metadata.name)
          repliques.push(repliqueDePod('postgresql', id, p));
    }
    // MariaDB : mariadb-operator (Galera).
    const maria = await absent<Liste<{ metadata: Meta; spec?: { replicas?: number } }>>(
      'get',
      'mariadbs.k8s.mariadb.com',
      '-A',
    );
    for (const m of maria?.items ?? []) {
      const id = `${m.metadata.namespace ?? ''}/${m.metadata.name}`;
      groupes.push({ famille: 'mariadb', groupe: id, souhaitees: m.spec?.replicas ?? 1 });
      for (const p of pods)
        if (
          p.metadata.namespace === m.metadata.namespace &&
          p.metadata.labels?.['app.kubernetes.io/instance'] === m.metadata.name
        )
          repliques.push(repliqueDePod('mariadb', id, p));
    }
    // StatefulSets déclarés (Garage, Valkey).
    for (const g of o.statefulSets ?? GROUPES_PAR_DEFAUT) {
      const s = await absent<{ spec?: { replicas?: number; selector?: { matchLabels?: Record<string, string> } } }>(
        'get',
        'statefulset',
        g.nom,
        '-n',
        g.namespace,
      );
      if (s === undefined) continue;
      const id = `${g.namespace}/${g.nom}`;
      const etiq = Object.entries(s.spec?.selector?.matchLabels ?? {});
      groupes.push({ famille: g.famille, groupe: id, souhaitees: s.spec?.replicas ?? 1 });
      for (const p of pods)
        if (
          p.metadata.namespace === g.namespace &&
          etiq.length > 0 &&
          etiq.every(([a, b]) => p.metadata.labels?.[a] === b)
        )
          repliques.push(repliqueDePod(g.famille, id, p));
    }
    let totaux = o.totaux;
    if (totaux === undefined) {
      let mem = 0;
      let cpu = 0;
      for (const p of pods)
        if (p.status?.phase === 'Running' || p.status?.phase === 'Pending')
          for (const c of p.spec?.containers ?? []) {
            mem += quantite(c.resources?.requests?.['memory'], false);
            cpu += quantite(c.resources?.requests?.['cpu'], true);
          }
      totaux = { reserveMemoire: mem, reserveCpu: cpu, limiteMemoire: mem, limiteCpu: cpu };
    }
    return { noeuds: noeuds.map(noeudDeKubernetes), groupes, repliques, totaux };
  }

  /** Primaires PostgreSQL hébergés par ce nœud : bascule contrôlée vers une réplique saine d'un autre nœud. */
  async function promouvoirAilleurs(nom: string): Promise<void> {
    const clusters = (
      await json<Liste<{ metadata: Meta; status?: { currentPrimary?: string } }>>(
        'get',
        'clusters.postgresql.cnpg.io',
        '-A',
      ).catch(() => ({ items: [] }))
    ).items;
    const pods = (await json<Liste<PodK>>('get', 'pods', '-A')).items;
    for (const c of clusters) {
      const primaire = c.status?.currentPrimary;
      if (primaire === undefined) continue;
      const siens = pods.filter(
        (p) =>
          p.metadata.namespace === c.metadata.namespace && p.metadata.labels?.['cnpg.io/cluster'] === c.metadata.name,
      );
      if (siens.find((p) => p.metadata.name === primaire)?.spec?.nodeName !== nom) continue;
      const cible = siens.find(
        (p) =>
          p.metadata.name !== primaire &&
          p.spec?.nodeName !== nom &&
          p.spec?.nodeName !== undefined &&
          repliqueDePod('postgresql', '', p).saine,
      );
      if (cible === undefined)
        throw new Error(`${c.metadata.name} : aucune réplique saine hors de ${nom} pour la bascule`);
      // Même geste que « kubectl cnpg promote » : l'opérateur exécute la bascule.
      await k([
        '-n',
        c.metadata.namespace ?? '',
        'patch',
        `clusters.postgresql.cnpg.io/${c.metadata.name}`,
        '--subresource=status',
        '--type=merge',
        '-p',
        JSON.stringify({ status: { targetPrimary: cible.metadata.name } }),
      ]);
      for (let i = 0; i < 120; i++) {
        const maj = await json<{ status?: { currentPrimary?: string; phase?: string } }>(
          '-n',
          c.metadata.namespace ?? '',
          'get',
          `clusters.postgresql.cnpg.io/${c.metadata.name}`,
        );
        if (maj.status?.currentPrimary === cible.metadata.name) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  /** CloudNativePG : ouvre la fenêtre de maintenance des clusters qui ont une instance sur le nœud. */
  async function ouvrirFenetre(nom: string, reutiliser: boolean): Promise<void> {
    const e = await etat();
    const touches = new Set(
      e.repliques.filter((r) => r.famille === 'postgresql' && r.noeud === nom).map((r) => r.groupe),
    );
    for (const g of touches) {
      const [ns, c] = g.split('/');
      await k([
        '-n',
        ns ?? '',
        'patch',
        `clusters.postgresql.cnpg.io/${c ?? ''}`,
        '--type=merge',
        '-p',
        JSON.stringify({ spec: { nodeMaintenanceWindow: { inProgress: true, reusePVC: reutiliser } } }),
      ]);
    }
  }

  /** Referme toute fenêtre de maintenance ouverte (remise en service ou retrait terminé). */
  async function fermerFenetres(): Promise<void> {
    const cl = await absent<Liste<{ metadata: Meta; spec?: { nodeMaintenanceWindow?: { inProgress?: boolean } } }>>(
      'get',
      'clusters.postgresql.cnpg.io',
      '-A',
    );
    for (const c of cl?.items ?? [])
      if (c.spec?.nodeMaintenanceWindow?.inProgress === true)
        await k([
          '-n',
          c.metadata.namespace ?? '',
          'patch',
          `clusters.postgresql.cnpg.io/${c.metadata.name}`,
          '--type=merge',
          '-p',
          JSON.stringify({ spec: { nodeMaintenanceWindow: { inProgress: false, reusePVC: true } } }),
        ]);
  }

  /** Dernier signal de vie du kubelet (bail du nœud) : un nœud qui redémarre garde longtemps un état « prêt » périmé. */
  const signalDeVie = async (nom: string): Promise<string | undefined> => {
    const b = await absent<{ spec?: { renewTime?: string } }>('-n', 'kube-node-lease', 'get', `lease/${nom}`).catch(
      () => undefined,
    );
    return b?.spec?.renewTime;
  };

  /**
   * Attend que le nœud ait émis un NOUVEAU signal de vie, qu'il soit prêt et que la grappe soit saine. Sans le
   * nouveau signal, l'état « prêt » d'un nœud qui vient de redémarrer, ou qui est tombé, est périmé de 40 s.
   * Au-delà du délai, rend la main : c'est la santé constatée ensuite qui arrête la mise à jour.
   */
  async function attendreStable(nom: string): Promise<void> {
    const fin = Date.now() + (o.delaiStableMs ?? 1_200_000);
    const avant = await signalDeVie(nom);
    while (Date.now() < fin) {
      const e = await etat().catch(() => undefined);
      const n = e?.noeuds.find((x) => x.nom === nom);
      const bail = await signalDeVie(nom);
      if (e !== undefined && n?.pret === true && bail !== avant && evaluerSante(e).length === 0) return;
      await new Promise((r) => setTimeout(r, o.intervalleMs ?? 3000));
    }
  }

  return {
    etat,
    async cordonner(nom) {
      await k(['cordon', nom]);
    },
    async decordonner(nom) {
      await k(['uncordon', nom]);
      await fermerFenetres();
    },
    async vidanger(nom, mode) {
      // Les volumes locaux ne suivent pas : en retrait, la réplique est reconstruite ailleurs ; en maintenance,
      // le volume est gardé et la réplique reste en attente du retour du nœud (E-27 : état dégradé admis).
      await promouvoirAilleurs(nom);
      await ouvrirFenetre(nom, mode === 'maintenance');
      try {
        await k(['drain', nom, '--ignore-daemonsets', '--delete-emptydir-data', '--force', '--timeout=300s']);
      } catch (e) {
        await fermerFenetres();
        throw e;
      }
    },
    appliquerMiseAJour: (nom, version) => o.machine.mettreAJour(nom, version),
    retourArriere: (nom) => o.machine.revenir(nom),
    attendreStable,
    revoquer: (nom) => o.machine.revoquer(nom),
    async retirer(nom) {
      await k(['delete', 'node', nom, '--ignore-not-found']);
      await k(['-n', 'kube-system', 'delete', 'secret', `${nom}.node-password.k3s`, '--ignore-not-found']);
      await o.machine.retirer(nom);
      await fermerFenetres();
    },
    effacer: (nom) => o.machine.effacer(nom),
    ecrituresPerdues: () => o.machine.ecrituresPerdues(),
  };
}
