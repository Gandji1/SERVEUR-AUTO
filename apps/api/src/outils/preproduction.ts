import { execFileSync } from 'node:child_process';
import { parseAllDocuments } from 'yaml';
import { empreinteChangement, type PassagePreproduction } from '../domaine/changements.js';

/**
 * EXP-05, TST-39 — mesures d'un essai en pré-production (mini-grappe de trois machines, infra/preprod/preprod.sh).
 * Tout est LU sur la grappe (versions, états, valeurs vues par les pods) : aucune valeur n'est déclarée à la main.
 * Ce module ne parle qu'à la grappe de pré-production dont le nom finit par « preprod » (ENG-10) ; il refuse la
 * grappe d'essai partagée et tout nom qui évoque la production.
 */

/** Exécute kubectl dans la grappe de pré-production et renvoie sa sortie ; `entree` est transmise sur stdin. */
export type Kubectl = (args: readonly string[], entree?: string) => string;

/** Même règle que infra/preprod/preprod.sh (nom_valide) ; un test les confronte. */
export function nomPreproductionValide(nom: string): boolean {
  return (
    /^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/.test(nom) &&
    nom !== 'souverain-grappe-essai' &&
    nom.endsWith('preprod') &&
    !nom.replaceAll('preprod', '').includes('prod')
  );
}

/** kubectl dans le premier serveur de la pré-production `nom` (conteneur k3d-<nom>-server-0). */
export function kubectlPreproduction(nom: string): Kubectl {
  if (!nomPreproductionValide(nom)) throw new Error(`ENG-10 : « ${nom} » n'est pas une grappe de pré-production`);
  return (args, entree) =>
    execFileSync('docker', ['exec', '-i', `k3d-${nom}-server-0`, 'kubectl', ...args], {
      encoding: 'utf8',
      input: entree ?? '',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 300_000,
    });
}

export interface VersionsLock {
  readonly [composant: string]: { readonly version?: string; readonly image?: string; readonly empreinte?: string };
}

/** Lit versions.lock (sections « [composant] » de lignes « clé = valeur »). */
export function lireVersionsLock(texte: string): VersionsLock {
  const r: Record<string, Record<string, string>> = {};
  let section: Record<string, string> | undefined;
  for (const ligne of texte.split('\n')) {
    const s = /^\[([^\]]+)\]\s*$/.exec(ligne);
    if (s?.[1] !== undefined) {
      section = {};
      r[s[1]] = section;
      continue;
    }
    const kv = /^([a-z_]+) = (.*)$/.exec(ligne);
    if (section !== undefined && kv?.[1] !== undefined && kv[2] !== undefined) section[kv[1]] = kv[2].trim();
  }
  return r;
}

export interface Versions {
  readonly k3s: string;
  readonly images: readonly string[];
}

export const empreinteVersions = (v: Versions): string =>
  empreinteChangement({ k3s: v.k3s, images: [...v.images].sort() });

function imagesDe(objets: readonly unknown[]): string[] {
  const images = new Set<string>();
  for (const o of objets) {
    const spec = (o as { spec?: { template?: { spec?: { containers?: { image?: string }[] } } } }).spec;
    for (const c of spec?.template?.spec?.containers ?? []) if (c.image !== undefined) images.add(c.image);
  }
  return [...images].sort();
}

/** Versions de la PRODUCTION : [k3s] de versions.lock et images des manifestes de référence (ceux de la production). */
export function versionsProduction(lock: VersionsLock, manifestes: string): Versions {
  const k3s = lock['k3s']?.version;
  if (k3s === undefined) throw new Error('versions.lock : [k3s] version absente');
  const docs = parseAllDocuments(manifestes).map((d) => d.toJS() as unknown);
  return { k3s, images: imagesDe(docs) };
}

interface Liste {
  readonly items: readonly Record<string, unknown>[];
}
const lister = (k: Kubectl, args: readonly string[]): Liste => JSON.parse(k([...args, '-o', 'json'])) as Liste;

export interface ConstatGrappe {
  readonly noeuds: number;
  readonly noeudsPrets: number;
  readonly versions: Versions;
}

/** Versions CONSTATÉES sur la pré-production : kubelet des machines (une seule valeur admise) et images déployées. */
export function constaterVersions(k: Kubectl, espace: string): ConstatGrappe {
  const noeuds = lister(k, ['get', 'nodes']).items as {
    status: { nodeInfo: { kubeletVersion: string }; conditions: { type: string; status: string }[] };
  }[];
  const kubelets = new Set(noeuds.map((n) => n.status.nodeInfo.kubeletVersion));
  const prets = noeuds.filter((n) => n.status.conditions.some((c) => c.type === 'Ready' && c.status === 'True'));
  const deploiements = lister(k, ['get', 'deployments', '-n', espace]).items;
  return {
    noeuds: noeuds.length,
    noeudsPrets: prets.length,
    versions: {
      k3s: kubelets.size === 1 ? ([...kubelets][0] ?? '') : [...kubelets].sort().join('+'),
      images: imagesDe(deploiements),
    },
  };
}

const ANNOTATIONS_VOLATILES = new Set(['deployment.kubernetes.io/revision']);

/**
 * État normalisé d'un espace de noms : ce qui est DÉSIRÉ (spec, étiquettes, annotations hors compteur de révision) et ce
 * que les pods en marche voient réellement (image, variables). Les champs que la grappe renseigne seule (uid, version
 * de ressource, dates, génération, statut) sont écartés : ils changent sans que l'état change.
 */
export function etatNormalise(k: Kubectl, espace: string): unknown {
  const ns = JSON.parse(k(['get', 'namespace', espace, '-o', 'json'])) as {
    metadata: { name: string; labels?: object };
  };
  const deploiements = lister(k, ['get', 'deployments', '-n', espace]).items as {
    metadata: { name: string; labels?: object; annotations?: Record<string, string> };
    spec: unknown;
  }[];
  const pods = lister(k, ['get', 'pods', '-n', espace]).items as {
    metadata: { labels?: Record<string, string>; deletionTimestamp?: string };
    status: { phase: string };
    spec: { containers: { name: string; image: string; env?: unknown[] }[] };
  }[];
  return {
    namespace: { name: ns.metadata.name, labels: ns.metadata.labels ?? {} },
    deploiements: deploiements
      .map((d) => ({
        name: d.metadata.name,
        labels: d.metadata.labels ?? {},
        annotations: Object.fromEntries(
          Object.entries(d.metadata.annotations ?? {}).filter(([a]) => !ANNOTATIONS_VOLATILES.has(a)),
        ),
        spec: d.spec,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    pods: pods
      .filter((p) => p.metadata.deletionTimestamp === undefined && p.status.phase === 'Running')
      .map((p) => JSON.stringify(p.spec.containers.map((c) => ({ name: c.name, image: c.image, env: c.env ?? [] }))))
      .sort(),
  };
}
export const empreinteEtat = (k: Kubectl, espace: string): string =>
  empreinteChangement(etatNormalise(k, espace) as object);

/** Valeur d'une variable d'environnement telle que le pod en marche la voit (lue DANS le pod, pas dans le manifeste). */
export function valeurVuePar(k: Kubectl, espace: string, deploiement: string, variable: string): string {
  return k(['exec', '-n', espace, `deploy/${deploiement}`, '--', 'printenv', variable]).trim();
}

export function attendreDeploiement(k: Kubectl, espace: string, deploiement: string): void {
  k(['rollout', 'status', `deployment/${deploiement}`, '-n', espace, '--timeout=180s']);
  // Les anciens pods finissent de s'éteindre : l'état n'est mesuré qu'une fois un seul pod en marche.
  for (let i = 0; i < 60; i++) {
    const pods = lister(k, ['get', 'pods', '-n', espace]).items as { metadata: { deletionTimestamp?: string } }[];
    if (pods.length === 1) return;
    execFileSync('sleep', ['2']);
  }
  throw new Error('anciens pods non éteints');
}

export interface EssaiPreproduction {
  readonly grappe: string;
  readonly espace: string;
  readonly deploiement: string;
  readonly variable: string;
  /** Manifestes de référence (production) et du changement : textes YAML tels qu'appliqués. */
  readonly reference: string;
  readonly changement: string;
  /** Manifeste réappliqué pour le retour arrière : la référence, sauf essai volontairement fautif. */
  readonly retourArriere?: string;
  readonly lock: VersionsLock;
}

export interface MesuresEssai extends PassagePreproduction {
  /** Valeur vue par le pod à l'état initial, après le changement et après le retour arrière. */
  readonly valeurs: { readonly initiale: string; readonly changee: string; readonly retour: string };
}

/**
 * TST-39 : installe la référence, mesure l'état initial, applique le changement, mesure, exécute le RETOUR ARRIÈRE
 * (réapplication de la référence, plan de retour arrière du changement) et mesure de nouveau.
 */
export function essayerChangement(k: Kubectl, e: EssaiPreproduction): MesuresEssai {
  // Départ propre : l'état initial est celui d'une installation fraîche de la référence.
  k(['delete', 'namespace', e.espace, '--ignore-not-found', '--wait=true', '--timeout=180s']);
  k(['apply', '-f', '-'], e.reference);
  attendreDeploiement(k, e.espace, e.deploiement);
  const constat = constaterVersions(k, e.espace);
  const initiale = valeurVuePar(k, e.espace, e.deploiement, e.variable);
  const etatInitial = empreinteEtat(k, e.espace);

  k(['apply', '-f', '-'], e.changement);
  attendreDeploiement(k, e.espace, e.deploiement);
  const changee = valeurVuePar(k, e.espace, e.deploiement, e.variable);
  const etatApresChangement = empreinteEtat(k, e.espace);

  k(['apply', '-f', '-'], e.retourArriere ?? e.reference);
  attendreDeploiement(k, e.espace, e.deploiement);
  const retour = valeurVuePar(k, e.espace, e.deploiement, e.variable);
  const etatApresRetour = empreinteEtat(k, e.espace);

  return {
    grappe: e.grappe,
    noeuds: constat.noeuds,
    noeudsPrets: constat.noeudsPrets,
    versionsProduction: empreinteVersions(versionsProduction(e.lock, e.reference)),
    versionsPreprod: empreinteVersions(constat.versions),
    etatInitial,
    etatApresChangement,
    etatApresRetour,
    valeurs: { initiale, changee, retour },
  };
}
