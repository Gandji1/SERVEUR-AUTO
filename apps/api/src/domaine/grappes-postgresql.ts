/**
 * Attribution d'une base à une grappe PostgreSQL (DAT-01, DAT-02) et seuils de scission (DAT-05) ; MariaDB suit
 * les mêmes règles (DAT-06) : l'appelant fournit les grappes mutualisées du moteur demandé.
 * Fonctions pures : la décision est la même au panneau, à l'API et au moteur de déploiement (INV-05).
 */

import type { ClasseService } from './classes-service.js';

export type { ClasseService };

/** DAT-05 : seuils de scission d'une grappe mutualisée. Le seuil de 100 bases sera ajusté par les essais. */
export const SEUILS_SCISSION = {
  bases: 100,
  partDisque: 0.7,
  /** Objectif de latence du 95e centile, en millisecondes (§8.1 : API d'administration ≤ 400 ms). */
  latenceP95Ms: 400,
} as const;

export interface EtatGrappe {
  readonly nom: string;
  readonly bases: number;
  readonly disqueUtiliseOctets: number;
  readonly disqueTotalOctets: number;
  readonly latenceP95Ms: number;
}

export type MotifScission = 'bases' | 'disque' | 'latence';

/**
 * DAT-05 : une grappe mutualisée est scindée dès qu'elle atteint 100 bases, 70 % de son disque ou ses
 * objectifs de latence. « Dès qu'elle atteint » : le seuil atteint suffit, il n'a pas à être dépassé.
 */
export function motifsDeScission(e: EtatGrappe): MotifScission[] {
  const motifs: MotifScission[] = [];
  if (e.bases >= SEUILS_SCISSION.bases) motifs.push('bases');
  if (e.disqueTotalOctets > 0 && e.disqueUtiliseOctets / e.disqueTotalOctets >= SEUILS_SCISSION.partDisque)
    motifs.push('disque');
  if (e.latenceP95Ms >= SEUILS_SCISSION.latenceP95Ms) motifs.push('latence');
  return motifs;
}

/**
 * DAT-01 et DAT-02 : où va la base d'une application. Les classes Bronze et Argent partagent une grappe
 * mutualisée ; la classe Or reçoit une grappe dédiée. Une grappe mutualisée qui a atteint un seuil
 * n'accueille plus de base : la scission vient d'abord (DAT-05).
 */
export function choisirGrappe(
  classe: ClasseService,
  mutualisees: readonly EtatGrappe[],
): { readonly dediee: true } | { readonly dediee: false; readonly grappe: string } | { readonly refus: string } {
  if (classe === 'or') return { dediee: true };
  if (classe === 'statique') return { refus: 'une application statique ne reçoit pas de base' };
  const libres = mutualisees.filter((g) => motifsDeScission(g).length === 0);
  // La moins chargée d'abord : les bases se répartissent au lieu de remplir une grappe puis la suivante.
  const choisie = [...libres].sort((a, b) => a.bases - b.bases)[0];
  if (choisie === undefined) return { refus: 'toutes les grappes mutualisées ont atteint un seuil de scission' };
  return { dediee: false, grappe: choisie.nom };
}
