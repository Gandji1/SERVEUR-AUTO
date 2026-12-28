/**
 * Perte du quorum du plan de contrôle (CLU-22, TST-36 ; INV-04). Fonctions pures partagées par le plan de contrôle,
 * l'outil d'exploitation et les essais (INV-05) :
 *  - la machine d'état de reconstruction (contracts/machines/reconstruction-quorum.json) ;
 *  - la garde d'INTÉGRITÉ AVANT ÉCRITURE : l'écriture ne reprend qu'après un verdict d'intégrité POSITIF et COMPLET.
 *    Tout contrôle absent, impossible ou négatif refuse (échec fermé) ; aucun défaut n'est jamais supposé sain.
 */
import { appliquer, MACHINES, type Resultat } from './machines.js';
import { quorum } from './maintenance-noeuds.js';

export type EtatReconstruction = 'ECRITURE' | 'QUORUM_PERDU' | 'RECONSTRUCTION' | 'LECTURE_SEULE' | 'INTEGRITE_REFUSEE';
export type EvenementReconstruction =
  'perdre_quorum' | 'demarrer_reconstruction' | 'reconstruction_terminee' | 'integrite_verifiee' | 'integrite_refusee';

const machine = MACHINES.reconstructionQuorum;

/** Seul l'état ECRITURE accepte les écritures ; un état inconnu les refuse (échec fermé). */
export const ecritureAutorisee = (etat: string): boolean => machine.etats[etat]?.['ecriture'] === true;
/** Lecture : hors reconstruction et perte du quorum (la lecture seule précède l'écriture, CLU-22). */
export const lectureAutorisee = (etat: string): boolean => machine.etats[etat]?.['lecture'] === true;

/** Résultat d'un contrôle : absent (undefined) = non exécuté, donc jamais « sain ». */
export type ResultatControle = { readonly ok: true } | { readonly ok: false; readonly detail: string };

/** Empreinte d'un élément de sauvegarde : celle du catalogue (attendue) et celle recalculée sur l'objet lu (observée). */
export interface EmpreinteElement {
  readonly element: string;
  readonly attendue: string;
  readonly observee: string;
}

/** Dernier état CONFIRMÉ, lu HORS de la grappe (ancre du site de sauvegarde, ADM-06) : rang scellé et empreinte. */
export interface EtatConfirme {
  readonly rang: number;
  readonly empreinte: string;
}

/** Ce que la base reconstruite montre au rang confirmé : son dernier rang et l'empreinte qu'elle porte à ce rang. */
export interface EtatReconstruit {
  readonly dernierRang: number;
  readonly empreinteAuRangConfirme: string | undefined;
}

/** Etcd rétabli : membres attendus et sains, et empreinte de l'instantané restauré. */
export interface ConstatEtcd {
  readonly membresAttendus: number;
  readonly membresSains: number;
  readonly instantane: EmpreinteElement;
}

export interface ConstatIntegrite {
  /** Chaîne des sceaux du journal d'audit (ADM-06, verifierChaine). */
  readonly chaine: ResultatControle | undefined;
  /** Comparaison de la base à l'ancre hors site (ADM-06, verifierAncre). */
  readonly ancre: ResultatControle | undefined;
  /** Empreintes (catalogue contre objets lus) de TOUS les éléments de la sauvegarde restaurée. */
  readonly empreintesSauvegarde: readonly EmpreinteElement[] | undefined;
  /** Dernier état confirmé avant la perte ; sans lui, rien ne permet de dire qu'aucune écriture n'est perdue. */
  readonly dernierConfirme: EtatConfirme | undefined;
  readonly reconstruit: EtatReconstruit | undefined;
  /** Constat d'etcd ; exigé si `exigerEtcd`. */
  readonly etcd?: ConstatEtcd | undefined;
}

export type MotifIntegrite =
  | 'CHAINE_NON_CONTROLEE'
  | 'CHAINE_ROMPUE'
  | 'ANCRE_NON_CONTROLEE'
  | 'ANCRE_EN_ECART'
  | 'SAUVEGARDE_NON_CONTROLEE'
  | 'SAUVEGARDE_EMPREINTE_DIFFERENTE'
  | 'ETAT_CONFIRME_INCONNU'
  | 'ECRITURE_CONFIRMEE_PERDUE'
  | 'EMPREINTE_CONFIRMEE_DIFFERENTE'
  | 'ETCD_NON_CONTROLE'
  | 'ETCD_QUORUM_NON_RETABLI'
  | 'ETCD_INSTANTANE_DIFFERENT';

export interface VerdictIntegrite {
  readonly ok: boolean;
  readonly motifs: readonly MotifIntegrite[];
}

/**
 * Verdict d'intégrité. Positif seulement si CHAQUE contrôle exigé a été exécuté et réussi :
 *  1. sceaux du journal d'audit intacts ; 2. concordance avec l'ancre hors site ; 3. empreintes de la sauvegarde
 *  restaurée (au moins un élément, tous égaux) ; 4. comparaison au dernier état confirmé : la base reconstruite ne
 *  peut pas s'arrêter avant le dernier rang confirmé (INV-04) et y porte la même empreinte ; 5. etcd, si exigé :
 *  quorum rétabli et instantané conforme.
 */
export function evaluerIntegrite(c: ConstatIntegrite, options: { readonly exigerEtcd: boolean }): VerdictIntegrite {
  const motifs: MotifIntegrite[] = [];
  if (c.chaine === undefined) motifs.push('CHAINE_NON_CONTROLEE');
  else if (!c.chaine.ok) motifs.push('CHAINE_ROMPUE');
  if (c.ancre === undefined) motifs.push('ANCRE_NON_CONTROLEE');
  else if (!c.ancre.ok) motifs.push('ANCRE_EN_ECART');
  if (c.empreintesSauvegarde === undefined || c.empreintesSauvegarde.length === 0)
    motifs.push('SAUVEGARDE_NON_CONTROLEE');
  else if (c.empreintesSauvegarde.some((e) => e.attendue === '' || e.attendue !== e.observee))
    motifs.push('SAUVEGARDE_EMPREINTE_DIFFERENTE');
  if (c.dernierConfirme === undefined || c.reconstruit === undefined) motifs.push('ETAT_CONFIRME_INCONNU');
  else {
    if (c.reconstruit.dernierRang < c.dernierConfirme.rang) motifs.push('ECRITURE_CONFIRMEE_PERDUE');
    else if (c.reconstruit.empreinteAuRangConfirme !== c.dernierConfirme.empreinte)
      motifs.push('EMPREINTE_CONFIRMEE_DIFFERENTE');
  }
  if (options.exigerEtcd) {
    const e = c.etcd;
    if (e === undefined) motifs.push('ETCD_NON_CONTROLE');
    else {
      if (e.membresAttendus < 1 || e.membresSains < quorum(e.membresAttendus)) motifs.push('ETCD_QUORUM_NON_RETABLI');
      if (e.instantane.attendue === '' || e.instantane.attendue !== e.instantane.observee)
        motifs.push('ETCD_INSTANTANE_DIFFERENT');
    }
  }
  return { ok: motifs.length === 0, motifs };
}

/**
 * Applique un événement à la machine de reconstruction. `integrite_verifiee` (retour à l'écriture) exige un verdict
 * POSITIF : sans verdict, ou avec un verdict négatif, la transition est refusée (échec fermé).
 */
export function transiterReconstruction(
  etat: string,
  evenement: EvenementReconstruction,
  verdict?: VerdictIntegrite,
): Resultat {
  if (evenement === 'integrite_verifiee' && (verdict === undefined || !verdict.ok || verdict.motifs.length > 0))
    return {
      ok: false,
      code: 'TRANSITION_INTERDITE',
      detail: `reconstruction-quorum : « ${evenement} » refusé sans verdict d'intégrité positif`,
    };
  return appliquer(machine, etat, evenement);
}
