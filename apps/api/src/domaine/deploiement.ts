import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
import { ETIQUETTE_APPLICATION, gabaritPod, INSTANCES_PAR_CLASSE, type Manifeste } from '@souverainnet/contracts';
import { ErreurMetier } from './erreurs.js';

/**
 * T2-11 : fabrication des objets de la grappe pour une application, et ports vers l'extérieur du moteur.
 * Chaque pod produit ici doit passer la politique d'admission des locataires (infra/platform/admission/
 * politique-locataires.yaml) : elle est la seule juge, ce module ne la réimplémente pas — l'essai de grappe prouve
 * que ce que l'on fabrique est ADMIS, et que le même pod défait est refusé.
 */
export interface ObjetKube {
  readonly apiVersion: string;
  readonly kind: string;
  readonly metadata: {
    readonly name: string;
    readonly namespace?: string;
    readonly labels?: Readonly<Record<string, string>>;
    readonly annotations?: Readonly<Record<string, string>>;
  };
  readonly [cle: string]: unknown;
}

export interface EtatDeploiement {
  readonly generation: number;
  readonly generationObservee: number;
  readonly souhaitees: number;
  readonly presentes: number;
  readonly misesAJour: number;
  readonly disponibles: number;
  readonly delaiDepasse: boolean;
  readonly image: string;
  /** Marque du dernier redémarrage demandé (annotation du gabarit de pod), si elle existe. */
  readonly redemarrage?: string;
}

/** Porte vers la grappe de la région : toutes les opérations sont idempotentes (INV-07). */
export interface PorteEspaces {
  appliquer(objets: readonly ObjetKube[]): Promise<void>;
  supprimer(kind: string, espace: string, nom: string): Promise<void>;
  /** Rend la main seulement quand l'espace a DISPARU (pas « en cours de suppression »). */
  supprimerEspace(nom: string): Promise<void>;
  espaceExiste(nom: string): Promise<boolean>;
  etatDeploiement(espace: string, nom: string): Promise<EtatDeploiement | undefined>;
  /** Adresse IP (ClusterIP) d'un service de l'espace : l'amont d'une route de passerelle (E-14 §1, aucun nom). */
  adresseService(espace: string, nom: string): Promise<string | undefined>;
}

/**
 * Porte vers les services de données (sauvegarde, migration de base). AUCUNE implémentation n'est livrée par
 * ce ticket (T3-03, services de données) : sans elle, une migration ou une suppression est refusée, jamais
 * jouée sans sauvegarde (APP-06, APP-02).
 */
export interface PorteDonnees {
  sauvegarder(application: string): Promise<{ readonly id: string }>;
  migrer(application: string, migration: string): Promise<void>;
  sauvegardeFinale(application: string): Promise<{ readonly id: string }>;
  /**
   * APP-06, BAK-02 : remet la base de l'application dans l'état de la sauvegarde `sauvegardeId` (retour arrière d'une
   * migration NON compatible avec la version précédente du code). RISQUE (INV-04) : les écritures faites depuis la
   * sauvegarde sont perdues ; décision du MOA à signer. Absent : le retour arrière ne touche pas à la base.
   */
  restaurer?(application: string, sauvegardeId: string): Promise<void>;
}

/** Identifiant technique « <nom>-<hex8> » : nom tronqué à 40 caractères, sans tiret final. */
export function identifiantTechnique(nom: string, hex: string = randomBytes(4).toString('hex')): string {
  const base = nom.slice(0, 40).replace(/-+$/, '');
  return `${base}-${hex}`;
}
export const espaceDe = (id: string): string => `t-${id}`;
export const compteDe = (id: string): string => `app-${id}`;
export const NOM_CHARGE = 'app';

export function lireModeleEspace(chemin: string): string {
  return readFileSync(chemin, 'utf8');
}

/** Objets de l'espace (T2-10) : modèle rempli, jamais d'emplacement non résolu. */
export function objetsEspace(modele: string, id: string): ObjetKube[] {
  const texte = modele.replaceAll('@APP@', id);
  if (texte.includes('@APP@') || /@[A-Z]+@/.test(texte.replace(/#.*$/gm, '')))
    throw new Error('modèle d’espace : emplacement non résolu');
  return parseAllDocuments(texte)
    .map((d) => d.toJS() as ObjetKube | null)
    .filter((o): o is ObjetKube => o !== null);
}

export interface OptionsCharge {
  /** Drapeau explicite : le banc n'a pas de nœud gVisor. Absent, le code est non vérifié et sous gVisor (APP-14). */
  readonly bancSansGvisor?: boolean;
  readonly espaceBase?: Readonly<Record<string, BaseAccessible>>;
  /** Nombre d'instances voulu ; 0 pour une application arrêtée. Par défaut : celui de la classe (CLU-16). */
  readonly instances?: number;
  /** Délai de progression de Kubernetes (progressDeadlineSeconds) ; 120 s par défaut. */
  readonly delaiProgressionS?: number;
  /** Horodatage d'un redémarrage demandé : change le gabarit du pod, donc relance les instances une à une. */
  readonly redemarrage?: string;
}
/** Où une application joint sa base : espace, port, ET les pods qui l'exposent (APP-12 : jamais tout l'espace). */
export interface BaseAccessible {
  readonly espace: string;
  readonly port: number;
  /** Étiquettes des SEULS pods joignables : le mutualiseur de connexions, ou les membres de la grappe MariaDB. */
  readonly pods: Readonly<Record<string, string>>;
}
export const BASES_PAR_DEFAUT: Readonly<Record<string, BaseAccessible>> = {
  postgresql: { espace: 'donnees', port: 5432, pods: { 'cnpg.io/poolerName': 'pg-mutualisee-1-pooler-rw' } },
  mariadb: { espace: 'souverain-donnees', port: 3306, pods: { 'app.kubernetes.io/instance': 'mariadb-mutualisee' } },
};
const DELAI_PROGRESSION_DEFAUT_S = 120;
const DEBIT_PAR_DEFAUT_MBPS = 10;
const DEBIT_PLAFOND_MBPS = 100;

/** Nom du Secret de l'espace qui porte les variables des services (§10.4 : DATABASE_URL, S3_*, CACHE_URL…). */
export const SECRET_SERVICES = 'services';

/**
 * Sources de variables d'environnement du conteneur : le Secret `services` (écrit par le provisionnement des
 * services de données, D9 : non livré, donc FACULTATIF : le pod démarre sans, l'application répond « service non
 * configuré ») quand le manifeste déclare un service ; la ConfigMap du proxy de sortie (SVC-11) quand il déclare des sorties.
 */
export function envFrom(m: Manifeste, sorties: boolean): Record<string, unknown>[] {
  const s = m.spec.services;
  const services = s?.database !== undefined || s?.objects !== undefined || s?.cache !== undefined;
  return [
    ...(services ? [{ secretRef: { name: SECRET_SERVICES, optional: true } }] : []),
    ...(sorties ? [{ configMapRef: { name: 'proxy-sortie', optional: true } }] : []),
  ];
}

/** Déploiement, service et politiques réseau d'une application non statique, pour une image désignée par empreinte. */
export function objetsCharge(id: string, m: Manifeste, image: string, o: OptionsCharge = {}): ObjetKube[] {
  if (m.spec.class === 'statique') throw new RangeError('la classe statique n’a pas de pod propre');
  if (!/@sha256:[0-9a-f]{64}$/.test(image))
    throw new ErreurMetier('IMAGE_NOT_BY_DIGEST', 422, 'SEC-11 : image par empreinte');
  const port = m.spec.port;
  const sante = m.spec.health;
  if (port === undefined || sante === undefined)
    throw new ErreurMetier('MANIFEST_INCOMPLETE', 422, 'port et sondes requis');
  const debit = (m.spec['limits'] as { bandwidthMbps?: number } | undefined)?.bandwidthMbps ?? DEBIT_PAR_DEFAUT_MBPS;
  if (debit > DEBIT_PLAFOND_MBPS)
    throw new ErreurMetier(
      'BANDWIDTH_ABOVE_CEILING',
      422,
      `APP-15 : débit de sortie au plus ${String(DEBIT_PLAFOND_MBPS)} Mbit/s`,
    );
  // Le gabarit est calculé sur le nom TECHNIQUE : les sélecteurs d'exclusion visent les pods de CETTE application.
  const gabarit = gabaritPod({ ...m, metadata: { ...m.metadata, name: id } });
  const ns = espaceDe(id);
  const etiquettes: Record<string, string> = {
    [ETIQUETTE_APPLICATION]: id,
    ...(o.bancSansGvisor === true ? {} : { 'souverain.internal/code': 'non-verifie' }),
  };
  const declareDesSorties =
    ((m.spec['network'] as { egress?: readonly unknown[] } | undefined)?.egress?.length ?? 0) > 0;
  const sonde = (chemin: string, periode: number): Record<string, unknown> => ({
    httpGet: { path: chemin, port },
    periodSeconds: periode,
    timeoutSeconds: 2,
    failureThreshold: 3,
  });
  const deploiement: ObjetKube = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: NOM_CHARGE, namespace: ns, labels: { [ETIQUETTE_APPLICATION]: id } },
    spec: {
      replicas: o.instances ?? INSTANCES_PAR_CLASSE[m.spec.class],
      revisionHistoryLimit: 3,
      progressDeadlineSeconds: o.delaiProgressionS ?? DELAI_PROGRESSION_DEFAUT_S,
      selector: { matchLabels: { [ETIQUETTE_APPLICATION]: id } },
      // APP-06 : mise à jour progressive, jamais en dessous du nombre d'instances disponibles.
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      template: {
        metadata: {
          labels: etiquettes,
          // APP-15 : débit de sortie déclaré et plafonné.
          annotations: {
            'kubernetes.io/egress-bandwidth': `${String(debit)}M`,
            ...(o.redemarrage !== undefined ? { 'souverain.internal/redemarrage': o.redemarrage } : {}),
          },
        },
        spec: {
          serviceAccountName: compteDe(id),
          automountServiceAccountToken: false,
          ...(o.bancSansGvisor === true ? {} : { runtimeClassName: 'gvisor' }),
          priorityClassName: gabarit.priorityClassName,
          affinity: gabarit.affinity,
          topologySpreadConstraints: gabarit.topologySpreadConstraints,
          securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
          volumes: [{ name: 'tmp', emptyDir: { sizeLimit: '64Mi' } }],
          containers: [
            {
              name: 'app',
              image,
              imagePullPolicy: 'IfNotPresent',
              ports: [{ containerPort: port }],
              // SVC-11 : une application qui déclare des sorties lit l'adresse du proxy de sa région (écrite par le
              // réconciliateur du proxy une fois la sortie approuvée) ; facultative : sans elle, l'application démarre.
              ...(envFrom(m, declareDesSorties).length > 0 ? { envFrom: envFrom(m, declareDesSorties) } : {}),
              resources: gabarit.resources,
              readinessProbe: { ...sonde(sante.readiness, 2), successThreshold: 1 },
              livenessProbe: { ...sonde(sante.liveness, 10), initialDelaySeconds: 5 },
              volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
            },
          ],
        },
      },
    },
  };
  const service: ObjetKube = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: NOM_CHARGE, namespace: ns, labels: { [ETIQUETTE_APPLICATION]: id } },
    spec: { selector: { [ETIQUETTE_APPLICATION]: id }, ports: [{ port, targetPort: port, protocol: 'TCP' }] },
  };
  // APP-12 : l'espace est fermé par défaut ; on y ouvre l'entrée depuis la passerelle seule, et la sortie vers la
  // base de l'application seule. Rien d'autre.
  const entree: ObjetKube = {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'entree-passerelle', namespace: ns },
    spec: {
      podSelector: { matchLabels: { [ETIQUETTE_APPLICATION]: id } },
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [{ namespaceSelector: { matchLabels: { 'souverain.internal/role': 'passerelle' } } }],
          ports: [{ protocol: 'TCP', port }],
        },
      ],
    },
  };
  const objets = [deploiement, service, entree];
  const moteur = m.spec.services?.database?.engine;
  const base = moteur === undefined ? undefined : (o.espaceBase ?? BASES_PAR_DEFAUT)[moteur];
  if (base !== undefined)
    objets.push({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: 'sortie-base', namespace: ns },
      spec: {
        podSelector: { matchLabels: { [ETIQUETTE_APPLICATION]: id } },
        policyTypes: ['Egress'],
        egress: [
          {
            // Espace ET pods : sans podSelector, la règle ouvrirait le port à tout l'espace de données.
            to: [
              {
                namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': base.espace } },
                podSelector: { matchLabels: { ...base.pods } },
              },
            ],
            ports: [{ protocol: 'TCP', port: base.port }],
          },
        ],
      },
    });
  return objets;
}

export type ResultatPret = 'pret' | 'delai' | 'echec';

/**
 * Attend que la version désignée soit seule en service : génération observée, toutes les instances mises à jour
 * ET disponibles (sonde de disponibilité réussie), aucune ancienne instance restante.
 *
 * `delaiDepasse` (Kubernetes a renoncé, ProgressDeadlineExceeded) est un échec immédiat, mais seulement s'il est
 * FRAIS : (1) il porte sur la génération demandée (le contrôleur l'a observée), (2) la condition a été vue
 * « en progression » au moins une fois pendant CETTE attente. Une condition de dépassement laissée par une version
 * précédente (retour arrière juste après un dépassement : constat de la vérification, échec en 3 à 78 ms alors que
 * la version saine devenait prête) n'est pas un verdict sur la version attendue ; faute de verdict frais, c'est le
 * délai de l'appelant qui tranche.
 */
export async function attendrePret(
  grappe: PorteEspaces,
  id: string,
  image: string,
  delaiMs: number,
  pasMs = 1000,
): Promise<ResultatPret> {
  let jugeable = false;
  for (const fin = Date.now() + delaiMs; ; await new Promise((ok) => setTimeout(ok, pasMs))) {
    const e = await grappe.etatDeploiement(espaceDe(id), NOM_CHARGE);
    if (
      e !== undefined &&
      e.image === image &&
      e.generationObservee >= e.generation &&
      e.souhaitees > 0 &&
      e.misesAJour === e.souhaitees &&
      e.disponibles === e.souhaitees &&
      e.presentes === e.souhaitees
    )
      return 'pret';
    if (e !== undefined && e.image === image && e.generationObservee >= e.generation) {
      if (!e.delaiDepasse) jugeable = true;
      else if (jugeable) return 'echec';
    }
    if (Date.now() >= fin) return 'delai';
  }
}
