/**
 * Calculateur de capacité et de placement (CLU-16, CLU-17, DAT-18 ; TDR §7.4, §8.4 ; erratum E-27). Fonctions
 * pures : le panneau, l'API et le moteur de déploiement rendent la même décision (INV-05).
 *
 * Lectures retenues (à ratifier, voir le rapport du ticket T2-12) :
 * - seuls les nœuds ACTIF comptent : un nœud cordonné ou en vidange ne reçoit plus de charge nouvelle ;
 * - un domaine de panne est la zone du nœud, à défaut le nœud lui-même (E-27 point 2) ;
 * - réservations ET limites sont jugées sur la capacité APRÈS perte du plus grand domaine ;
 * - les seuils sont atteints dès qu'ils sont égalés (70 % = alerte, 80 % = blocage, 85 % = urgence).
 */
import type { Manifeste } from './manifeste.js';
import { octets, millicoeurs } from './unites.js';
import { INSTANCES_PAR_CLASSE, type ClasseCharge } from './reservation.js';

/** DAT-18 : seuils d'occupation, en pour cent. */
export const SEUIL_ALERTE_POUR_CENT = 70;
export const SEUIL_BLOCAGE_POUR_CENT = 80;
export const SEUIL_URGENCE_POUR_CENT = 85;

/** E-27 point 3 : surallocation admise sur les LIMITES (jamais sur les réservations). */
export const SURALLOCATION_CPU = 2;
export const SURALLOCATION_MEMOIRE = 1;

export type NiveauOccupation = 'normal' | 'alerte' | 'blocage' | 'urgence';

function entier(valeur: number, nom: string): bigint {
  if (!Number.isSafeInteger(valeur) || valeur < 0) throw new RangeError(`${nom} : entier positif ou nul attendu`);
  return BigInt(valeur);
}

/** DAT-18 : niveau atteint par `utilise` sur `capacite` (arithmétique entière : aucune erreur d'arrondi). */
export function niveauOccupation(utilise: number, capacite: number): NiveauOccupation {
  const u = entier(utilise, 'utilisé') * 100n;
  const c = entier(capacite, 'capacité');
  if (c === 0n) return utilise === 0 ? 'normal' : 'urgence';
  if (u >= c * BigInt(SEUIL_URGENCE_POUR_CENT)) return 'urgence';
  if (u >= c * BigInt(SEUIL_BLOCAGE_POUR_CENT)) return 'blocage';
  if (u >= c * BigInt(SEUIL_ALERTE_POUR_CENT)) return 'alerte';
  return 'normal';
}

export interface ResultatAllocation {
  readonly admis: boolean;
  /** Niveau d'occupation APRÈS l'allocation demandée. */
  readonly niveauApres: NiveauOccupation;
  readonly code?: 'STOCKAGE_BLOQUE';
}

/**
 * DAT-18 : les nouvelles allocations de stockage sont bloquées dès que l'occupation, une fois l'allocation
 * faite, atteint 80 % (lecture protectrice : une allocation ne peut pas franchir le seuil).
 */
export function admettreAllocationStockage(
  capaciteOctets: number,
  utiliseOctets: number,
  ajoutOctets: number,
): ResultatAllocation {
  const niveauApres = niveauOccupation(utiliseOctets + entierNombre(ajoutOctets), capaciteOctets);
  const bloque = niveauApres === 'blocage' || niveauApres === 'urgence';
  return bloque ? { admis: false, niveauApres, code: 'STOCKAGE_BLOQUE' } : { admis: true, niveauApres };
}

function entierNombre(v: number): number {
  entier(v, 'allocation');
  return v;
}

/** Un nœud tel que le plan de contrôle le connaît : capacité UTILE (physique − système − marge, TDR §7.4). */
export interface NoeudCapacite {
  readonly id: string;
  readonly etat: string;
  /** Zone physique ou domaine de panne ; à défaut, le nœud est son propre domaine. */
  readonly domaine?: string;
  readonly memoireUtileOctets: number;
  readonly cpuUtileMillicoeurs: number;
}

/** Une application : sa classe, et ses réservations et limites PAR INSTANCE. */
export interface Charge {
  readonly classe: ClasseCharge;
  readonly reservation: { readonly memoireOctets: number; readonly cpuMillicoeurs: number };
  readonly limite: { readonly memoireOctets: number; readonly cpuMillicoeurs: number };
}

/** Bases et services système : ajoutés tels quels au calcul (CLU-16, dernière phrase). */
export interface ChargesFixes {
  readonly memoireOctets: number;
  readonly cpuMillicoeurs: number;
}

/** Charge d'un manifeste validé ; les réservations absentes valent les limites (α = 1). */
export function chargeDeManifeste(m: Manifeste): Charge {
  const r = m.spec.resources;
  if (r === undefined) throw new RangeError('CLU-10 : ressources absentes (classe statique)');
  const req = r.requests ?? r.limits;
  return {
    classe: m.spec.class,
    reservation: { memoireOctets: octets(req.memory), cpuMillicoeurs: millicoeurs(req.cpu) },
    limite: { memoireOctets: octets(r.limits.memory), cpuMillicoeurs: millicoeurs(r.limits.cpu) },
  };
}

export interface Totaux {
  readonly reserveMemoire: number;
  readonly reserveCpu: number;
  readonly limiteMemoire: number;
  readonly limiteCpu: number;
}

/** CLU-16 : somme pondérée par les instances de la classe (Bronze 1, Argent 2, Or 3), plus les charges fixes. */
export function sommePonderee(charges: readonly Charge[], fixes: ChargesFixes): Totaux {
  let t: Totaux = {
    reserveMemoire: fixes.memoireOctets,
    reserveCpu: fixes.cpuMillicoeurs,
    limiteMemoire: fixes.memoireOctets,
    limiteCpu: fixes.cpuMillicoeurs,
  };
  for (const c of charges) {
    const k = INSTANCES_PAR_CLASSE[c.classe];
    t = {
      reserveMemoire: t.reserveMemoire + k * c.reservation.memoireOctets,
      reserveCpu: t.reserveCpu + k * c.reservation.cpuMillicoeurs,
      limiteMemoire: t.limiteMemoire + k * c.limite.memoireOctets,
      limiteCpu: t.limiteCpu + k * c.limite.cpuMillicoeurs,
    };
  }
  return t;
}

export interface Dimension {
  /** Capacité utile des nœuds actifs. */
  readonly utile: number;
  /** Capacité du plus grand domaine de panne. */
  readonly plusGrandDomaine: number;
  /** Capacité utile après perte du plus grand domaine. */
  readonly apresPerte: number;
  readonly reserve: number;
  /** CLU-17 : capacité restante après perte du plus grand domaine (négative = insuffisante). */
  readonly restanteApresPerte: number;
  /** E-27 point 1 : restante pendant une maintenance (le deuxième domaine) en plus de la panne. */
  readonly restanteMaintenance: number;
  /** Occupation des réservations sur la capacité après perte (DAT-18 / EXP-07). */
  readonly niveau: NiveauOccupation;
  /** Σ limites ≤ s × capacité après perte (E-27 point 3). */
  readonly limitesTenues: boolean;
}

export interface Bilan {
  readonly memoire: Dimension;
  readonly cpu: Dimension;
  /** Pire niveau des deux dimensions. */
  readonly niveau: NiveauOccupation;
  /** Vrai si la capacité restante après perte du plus grand domaine est négative (l'alerte précède ce cas). */
  readonly insuffisante: boolean;
}

const ORDRE: readonly NiveauOccupation[] = ['normal', 'alerte', 'blocage', 'urgence'];

function dimension(parDomaine: readonly number[], reserve: number, limite: number, surallocation: number): Dimension {
  const tries = [...parDomaine].sort((a, b) => b - a);
  const utile = tries.reduce((s, v) => s + v, 0);
  const plusGrandDomaine = tries[0] ?? 0;
  const apresPerte = utile - plusGrandDomaine;
  const second = tries[1] ?? 0;
  return {
    utile,
    plusGrandDomaine,
    apresPerte,
    reserve,
    restanteApresPerte: apresPerte - reserve,
    restanteMaintenance: apresPerte - second - reserve,
    niveau: niveauOccupation(reserve, apresPerte),
    limitesTenues: limite <= surallocation * apresPerte,
  };
}

/** CLU-17 : bilan de capacité d'une région. */
export function bilanCapacite(noeuds: readonly NoeudCapacite[], totaux: Totaux): Bilan {
  const actifs = noeuds.filter((n) => n.etat === 'ACTIF');
  const domaines = new Map<string, { memoire: number; cpu: number }>();
  for (const n of actifs) {
    const cle = n.domaine ?? n.id;
    const d = domaines.get(cle) ?? { memoire: 0, cpu: 0 };
    domaines.set(cle, { memoire: d.memoire + n.memoireUtileOctets, cpu: d.cpu + n.cpuUtileMillicoeurs });
  }
  const valeurs = [...domaines.values()];
  const memoire = dimension(
    valeurs.map((d) => d.memoire),
    totaux.reserveMemoire,
    totaux.limiteMemoire,
    SURALLOCATION_MEMOIRE,
  );
  const cpu = dimension(
    valeurs.map((d) => d.cpu),
    totaux.reserveCpu,
    totaux.limiteCpu,
    SURALLOCATION_CPU,
  );
  const niveau = ORDRE[Math.max(ORDRE.indexOf(memoire.niveau), ORDRE.indexOf(cpu.niveau))] ?? 'normal';
  return { memoire, cpu, niveau, insuffisante: memoire.restanteApresPerte < 0 || cpu.restanteApresPerte < 0 };
}

export type CodeRefusCapacite =
  | 'MEMOIRE_INSUFFISANTE_APRES_PANNE'
  | 'PROCESSEUR_INSUFFISANT_APRES_PANNE'
  | 'LIMITES_MEMOIRE_SURALLOUEES'
  | 'LIMITES_PROCESSEUR_SURALLOUEES';

export interface DecisionCreation {
  readonly admis: boolean;
  readonly motifs: readonly CodeRefusCapacite[];
  /** Bilan APRÈS l'ajout de l'application demandée. */
  readonly bilan: Bilan;
}

/**
 * Plan T2-12 : une création est refusée si la capacité restante après perte du plus grand domaine serait
 * négative une fois l'application ajoutée, ou si les limites dépassent la surallocation admise. L'alerte à 70 %
 * n'est pas un refus : elle est portée par `bilan.niveau`.
 */
export function admettreCreation(
  noeuds: readonly NoeudCapacite[],
  existantes: readonly Charge[],
  fixes: ChargesFixes,
  nouvelle: Charge,
): DecisionCreation {
  const bilan = bilanCapacite(noeuds, sommePonderee([...existantes, nouvelle], fixes));
  const motifs: CodeRefusCapacite[] = [];
  if (bilan.memoire.restanteApresPerte < 0) motifs.push('MEMOIRE_INSUFFISANTE_APRES_PANNE');
  if (bilan.cpu.restanteApresPerte < 0) motifs.push('PROCESSEUR_INSUFFISANT_APRES_PANNE');
  if (!bilan.memoire.limitesTenues) motifs.push('LIMITES_MEMOIRE_SURALLOUEES');
  if (!bilan.cpu.limitesTenues) motifs.push('LIMITES_PROCESSEUR_SURALLOUEES');
  return { admis: motifs.length === 0, motifs, bilan };
}
