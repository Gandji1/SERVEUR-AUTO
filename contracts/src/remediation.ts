/**
 * Remédiation automatique (AUT-08, AUT-09, AUT-10, ENG-14 ; erratum E-05 ; modèle M5). Fonctions pures et
 * constantes : le moteur de l'API et le panneau lisent la même liste fermée et les mêmes seuils (INV-05).
 */
import type { ClasseCharge } from './reservation.js';

/** ENG-14 : version de la liste fermée. Toute action ajoutée exige un ADR (ENG-01) et un test d'injection de panne. */
export const VERSION_LISTE_REMEDIATION = 1;

export interface DefinitionAction {
  /** Relance pure (redémarrage d'un composant qui existe) : seule famille permise en démarrage à froid (E-05 pt 4). */
  readonly relance: boolean;
  /** E-05 pt 5 : le cordon d'un nœud n'est jamais gelé par le disjoncteur. */
  readonly jamaisGelee: boolean;
  /** AUT-09 : aucune action de la liste ne supprime une donnée ou un volume. */
  readonly supprime: false;
}

/** AUT-08 : la liste fermée. Toute autre action exige un humain. */
export const ACTIONS_REMEDIATION = Object.freeze({
  redemarrer_instance: Object.freeze({ relance: true, jamaisGelee: false, supprime: false }),
  replacer_sur_autre_noeud: Object.freeze({ relance: false, jamaisGelee: false, supprime: false }),
  cordonner_noeud: Object.freeze({ relance: false, jamaisGelee: true, supprime: false }),
  redemarrer_service_systeme: Object.freeze({ relance: true, jamaisGelee: false, supprime: false }),
  renouveler_certificat: Object.freeze({ relance: false, jamaisGelee: false, supprime: false }),
  relancer_tache: Object.freeze({ relance: true, jamaisGelee: false, supprime: false }),
} as const satisfies Record<string, DefinitionAction>);

export type ActionRemediation = keyof typeof ACTIONS_REMEDIATION;

/** Vrai seulement pour une action de la liste fermée (« toString », « __proto__ » et tout autre nom : faux). */
export function estActionAutorisee(nom: string): nom is ActionRemediation {
  return Object.hasOwn(ACTIONS_REMEDIATION, nom);
}

/** AUT-09. */
export const TENTATIVES_MAX = 3;
export const PAUSE_MS = 10 * 60_000;
/** E-05 pt 3. */
export const FENETRE_DISJONCTEUR_MS = 10 * 60_000;
export const DOMAINES_TOUCHES_SEUIL = 2;
export const ACTIONS_ANORMALES_SEUIL = 10;
/** E-05 pt 4. */
export const DEMARRAGE_A_FROID_MS = 60 * 60_000;

/** AUT-10 : application candidate à la mise à l'échelle. Charges par INSTANCE. */
export interface CandidatEchelle {
  readonly id: string;
  readonly classe: ClasseCharge;
  readonly instances: number;
  /** Instances voulues par la mesure de charge. */
  readonly cible: number;
  readonly minimum: number;
  /** Quota d'instances de l'application (jamais dépassé). */
  readonly quota: number;
  readonly memoireOctets: number;
  readonly cpuMillicoeurs: number;
}

export interface DecisionEchelle {
  readonly id: string;
  readonly de: number;
  readonly vers: number;
  readonly motif: 'monter' | 'descendre' | 'quota' | 'capacite' | 'inchange';
}

const RANG: Readonly<Record<ClasseCharge, number>> = { or: 0, argent: 1, bronze: 2, statique: 3 };

/**
 * AUT-10 : nombre d'instances voulu, borné par le quota de l'application, par son minimum et par la capacité
 * restante après perte du plus grand domaine (CLU-17), jamais au-delà ; les classes supérieures priment
 * (CLU-11) : elles puisent dans la capacité avant les autres. Une réduction libère la capacité avant tout ajout.
 */
export function decisionsEchelle(
  candidats: readonly CandidatEchelle[],
  restante: { readonly memoireOctets: number; readonly cpuMillicoeurs: number },
): DecisionEchelle[] {
  let mem = restante.memoireOctets;
  let cpu = restante.cpuMillicoeurs;
  const sortie = new Map<string, DecisionEchelle>();
  for (const c of candidats) {
    const voulu = Math.max(c.minimum, Math.min(c.cible, c.quota));
    if (voulu < c.instances) {
      mem += (c.instances - voulu) * c.memoireOctets;
      cpu += (c.instances - voulu) * c.cpuMillicoeurs;
      sortie.set(c.id, { id: c.id, de: c.instances, vers: voulu, motif: 'descendre' });
    }
  }
  const montants = [...candidats].sort((a, b) => RANG[a.classe] - RANG[b.classe] || a.id.localeCompare(b.id));
  for (const c of montants) {
    if (sortie.has(c.id)) continue;
    const voulu = Math.max(c.minimum, Math.min(c.cible, c.quota));
    if (voulu <= c.instances) {
      sortie.set(c.id, {
        id: c.id,
        de: c.instances,
        vers: c.instances,
        motif: c.cible > c.quota && c.instances >= c.quota ? 'quota' : 'inchange',
      });
      continue;
    }
    let n = c.instances;
    while (n < voulu && mem >= c.memoireOctets && cpu >= c.cpuMillicoeurs) {
      n += 1;
      mem -= c.memoireOctets;
      cpu -= c.cpuMillicoeurs;
    }
    sortie.set(c.id, {
      id: c.id,
      de: c.instances,
      vers: n,
      motif: n === voulu ? (c.cible > c.quota ? 'quota' : 'monter') : 'capacite',
    });
  }
  return candidats.map((c) => sortie.get(c.id) as DecisionEchelle);
}
