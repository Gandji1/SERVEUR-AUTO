import { t } from '../messages.js';
import table from '../../../../contracts/droits.yaml?raw';
import { autoriser, lireTable, type Role } from '../../../../contracts/src/droits-regles.js';

/**
 * Démonstration (ADM-01) : la MÊME table des droits et la MÊME décision que le serveur, appliquées au rôle choisi.
 * Hors démonstration, le serveur décide seul à chaque requête ; l'écran ne fait que refléter ses refus.
 */
const TABLE = lireTable(table);

export const ROLES_PLATEFORME = ['super_administrateur', 'operateur', 'support', 'auditeur'] as const;
export type RolePlateforme = (typeof ROLES_PLATEFORME)[number];
export const LIBELLES_ROLE: Readonly<Record<RolePlateforme, string>> = {
  super_administrateur: t('role.super_administrateur'),
  operateur: t('role.operateur'),
  support: t('role.support'),
  auditeur: t('role.auditeur'),
};

/** Vrai si le rôle peut faire l'action sur la plateforme (portée globale), d'après contracts/droits.yaml. */
export function permis(role: RolePlateforme, action: string): boolean {
  return autoriser([{ role: role satisfies Role, organisationId: null }], action, { organisationId: null }, TABLE)
    .permis;
}

const CLE_ROLE = 'souverainnet.demonstration.role';
/** Rôle simulé mémorisé dans ce navigateur (démonstration seulement). */
export function roleMemorise(): RolePlateforme {
  try {
    const r = localStorage.getItem(CLE_ROLE);
    return ROLES_PLATEFORME.find((x) => x === r) ?? 'super_administrateur';
  } catch {
    return 'super_administrateur';
  }
}
export function memoriserRole(r: RolePlateforme): void {
  try {
    localStorage.setItem(CLE_ROLE, r);
  } catch {
    /* stockage indisponible : le choix vaut pour cette visite */
  }
}

/** Droits d'un rôle d'après la table (lecture seule, même source que le serveur) : action, portée, conditions. */
export function droitsDuRole(role: Role): { action: string; portee: string; conditions: readonly string[] }[] {
  const lignes: { action: string; portee: string; conditions: readonly string[] }[] = [];
  for (const [action, parRole] of TABLE.actions) {
    const r = parRole.get(role);
    if (r !== undefined) lignes.push({ action, portee: r.portee, conditions: r.conditions });
  }
  return lignes.sort((a, b) => a.action.localeCompare(b.action));
}
