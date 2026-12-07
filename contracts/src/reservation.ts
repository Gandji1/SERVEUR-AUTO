/**
 * Règles de réservation de la capacité (CLU-15, CLU-16 ; TDR §7.4, §8.5 ; erratum E-27). Fonctions pures, sans
 * dépendance : le manifeste (validation), le calculateur de capacité et le moteur de déploiement les partagent
 * (INV-05).
 */

export type ClasseCharge = 'or' | 'argent' | 'bronze' | 'statique';

/**
 * CLU-16 et E-27 point 4 : la classe pèse par ses INSTANCES (TDR §8.5 : Bronze 1, Argent 2, Or 3), sans autre
 * facteur — sinon Argent compterait 4 fois et Or 9. La classe statique est mutualisée : aucun pod propre.
 */
export const INSTANCES_PAR_CLASSE: Readonly<Record<ClasseCharge, number>> = {
  statique: 0,
  bronze: 1,
  argent: 2,
  or: 3,
};

/** E-27 point 5 : durée minimale des mesures avant d'admettre α < 1, en jours. */
export const JOURS_MESURE_MINIMUM = 14;

/** Mesures observées de la mémoire d'une application (95e centile) et accord du propriétaire (E-27 point 5). */
export interface MesuresMemoire {
  readonly jours: number;
  readonly p95Octets: number;
  /** Le propriétaire a accepté la réservation réduite proposée par la plateforme. */
  readonly acceptee: boolean;
}

export type CodeAlpha =
  | 'ALPHA_CLASSE_OR'
  | 'ALPHA_NON_MESURE'
  | 'MESURES_TROP_COURTES'
  | 'P95_SUPERIEUR_RESERVATION'
  | 'ALPHA_NON_ACCEPTE';

/**
 * CLU-15 : α = réservation / plafond. α = 1 est toujours admis ; α < 1 seulement hors classe Or, sur au moins
 * 14 jours de mesures dont le 95e centile tient dans la réservation (p95 ≤ α × plafond, borne incluse), et
 * accepté par le propriétaire. Une réservation supérieure au plafond n'est pas l'affaire de cette règle.
 */
export function alphaAdmis(
  classe: ClasseCharge,
  reservationOctets: number,
  plafondOctets: number,
  mesures?: MesuresMemoire,
): { readonly admis: true } | { readonly admis: false; readonly code: CodeAlpha } {
  if (reservationOctets >= plafondOctets) return { admis: true };
  if (classe === 'or') return { admis: false, code: 'ALPHA_CLASSE_OR' };
  if (mesures === undefined) return { admis: false, code: 'ALPHA_NON_MESURE' };
  if (!(mesures.jours >= JOURS_MESURE_MINIMUM)) return { admis: false, code: 'MESURES_TROP_COURTES' };
  if (!(mesures.p95Octets <= reservationOctets)) return { admis: false, code: 'P95_SUPERIEUR_RESERVATION' };
  if (!mesures.acceptee) return { admis: false, code: 'ALPHA_NON_ACCEPTE' };
  return { admis: true };
}
