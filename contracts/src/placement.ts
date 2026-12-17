/**
 * Placement et priorités des instances d'application (CLU-09, CLU-10, CLU-11). Le moteur de déploiement (T2-11)
 * recopie ce fragment dans chaque pod ; les PriorityClass sont déclarées dans
 * infra/platform/capacite/priorites.yaml, que tests/infra/capacite.test.ts garde identiques à ce module.
 */
import type { Manifeste } from './manifeste.js';
import { octets, millicoeurs } from './unites.js';
import type { ClasseCharge } from './reservation.js';

export type NiveauPriorite = 'controle-donnees' | 'or' | 'argent' | 'bronze' | 'differable';

/**
 * CLU-11, de la plus haute à la plus basse. Les VALEURS numériques ne figurent pas au TDR : seul l'ORDRE est
 * exigé ; elles restent très en dessous des classes système de Kubernetes (2 × 10⁹) — à ratifier par le MOA.
 */
export const PRIORITES: Readonly<Record<NiveauPriorite, { readonly nom: string; readonly valeur: number }>> = {
  'controle-donnees': { nom: 'souverain-controle-donnees', valeur: 1_000_000 },
  or: { nom: 'souverain-or', valeur: 800_000 },
  argent: { nom: 'souverain-argent', valeur: 600_000 },
  bronze: { nom: 'souverain-bronze', valeur: 400_000 },
  differable: { nom: 'souverain-differable', valeur: 200_000 },
};

export const ETIQUETTE_APPLICATION = 'souverain.internal/application';
export const CLE_NOEUD = 'kubernetes.io/hostname';
export const CLE_ZONE = 'topology.kubernetes.io/zone';

/** Fragment de spécification de pod : priorité, étalement, réservations et limites. */
export interface GabaritPod {
  readonly priorityClassName: string;
  readonly affinity: {
    readonly podAntiAffinity: {
      readonly requiredDuringSchedulingIgnoredDuringExecution: readonly {
        readonly topologyKey: string;
        readonly labelSelector: { readonly matchLabels: Readonly<Record<string, string>> };
      }[];
    };
  };
  readonly topologySpreadConstraints: readonly {
    readonly maxSkew: number;
    readonly topologyKey: string;
    readonly whenUnsatisfiable: 'DoNotSchedule';
    readonly nodeTaintsPolicy: 'Honor';
    readonly labelSelector: { readonly matchLabels: Readonly<Record<string, string>> };
  }[];
  readonly resources: {
    readonly requests: { readonly cpu: string; readonly memory: string };
    readonly limits: { readonly cpu: string; readonly memory: string };
  };
}

/**
 * CLU-09 : deux instances d'une même application ne partagent jamais un nœud (exclusion STRICTE, par le nom
 * d'hôte) ; elles s'étalent en outre sur les zones physiques : « DoNotSchedule » avec un écart maximal de 1
 * impose des zones DISTINCTES tant qu'il y a des zones libres (3 instances, 3 zones : une par zone) et tolère
 * moins de zones que d'instances (2 zones : au plus 2 + 1 ; 1 zone : aucun blocage). « nodeTaintsPolicy: Honor » :
 * une zone dont tous les nœuds sont injoignables ne compte plus, sans quoi l'instance perdue ne serait jamais
 * remplacée. Un nœud SANS étiquette de zone n'est pas éligible (le TDR l'exige à l'inscription : CLU-01).
 * Ordonnancement réel : tests/grappe/placement-zones.test.ts. CLU-10 : réservations et limites recopiées du manifeste ; CLU-11 : la
 * priorité suit la classe. La classe statique n'a pas de pod propre.
 */
export function gabaritPod(m: Manifeste): GabaritPod {
  const classe: ClasseCharge = m.spec.class;
  if (classe === 'statique') throw new RangeError('la classe statique est mutualisée : aucun pod propre');
  const r = m.spec.resources;
  if (r === undefined) throw new RangeError('CLU-10 : limites requises');
  const selecteur = { matchLabels: { [ETIQUETTE_APPLICATION]: m.metadata.name } };
  const requests = r.requests ?? r.limits;
  // Valide les quantités : une valeur illisible ne doit jamais atteindre la grappe.
  octets(requests.memory);
  millicoeurs(requests.cpu);
  return {
    priorityClassName: PRIORITES[classe].nom,
    affinity: {
      podAntiAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: [{ topologyKey: CLE_NOEUD, labelSelector: selecteur }],
      },
    },
    topologySpreadConstraints: [
      {
        maxSkew: 1,
        topologyKey: CLE_ZONE,
        whenUnsatisfiable: 'DoNotSchedule',
        nodeTaintsPolicy: 'Honor',
        labelSelector: selecteur,
      },
    ],
    resources: { requests: { ...requests }, limits: { ...r.limits } },
  };
}
