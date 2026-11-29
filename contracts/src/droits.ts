import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';

/**
 * ADM-01 et E-32 : évaluation des droits à partir de contracts/droits.yaml (source unique). Refus par défaut :
 * un rôle, une action ou une portée absents de la table ne donnent aucun droit. La décision est rendue avec ses
 * conditions (double approbation, délégation…), que l'appelant DOIT vérifier avant d'agir.
 */
export type Role = 'super_administrateur' | 'operateur' | 'support' | 'auditeur' | 'proprietaire' | 'developpeur';
export type PorteeDroit = 'globale' | 'organisation' | 'propre';
export type Condition =
  'double_approbation' | 'approbation_distincte' | 'dans_les_quotas' | 'delegation' | 'revue_24h' | 'hors_super_admin';

export const ROLES: readonly Role[] = [
  'super_administrateur',
  'operateur',
  'support',
  'auditeur',
  'proprietaire',
  'developpeur',
];
const PORTEES_DROIT: readonly PorteeDroit[] = ['globale', 'organisation', 'propre'];
const CONDITIONS: readonly Condition[] = [
  'double_approbation',
  'approbation_distincte',
  'dans_les_quotas',
  'delegation',
  'revue_24h',
  'hors_super_admin',
];
const REALM: Readonly<Record<Role, 'plateforme' | 'locataires'>> = {
  super_administrateur: 'plateforme',
  operateur: 'plateforme',
  support: 'plateforme',
  auditeur: 'plateforme',
  proprietaire: 'locataires',
  developpeur: 'locataires',
};

export interface Regle {
  readonly portee: PorteeDroit;
  readonly conditions: readonly Condition[];
}

export interface TableDroits {
  readonly version: number;
  readonly actions: ReadonlyMap<string, ReadonlyMap<Role, Regle>>;
}

/** Lecture stricte : rôle, portée, condition ou clé inconnus, ou rôle locataire à portée globale, refusés. */
export function lireTable(source: string): TableDroits {
  const d = parse(source) as {
    version?: unknown;
    roles?: Record<string, { realm?: unknown }>;
    actions?: Record<string, Record<string, unknown>>;
  };
  const erreurs: string[] = [];
  if (d.version !== 1) erreurs.push('version attendue : 1');
  const roles = Object.keys(d.roles ?? {});
  if (roles.join() !== ROLES.join()) erreurs.push(`rôles attendus : ${ROLES.join(', ')}`);
  for (const r of ROLES) if (d.roles?.[r]?.realm !== REALM[r]) erreurs.push(`${r} : realm attendu ${REALM[r]}`);
  const actions = new Map<string, Map<Role, Regle>>();
  for (const [action, parRole] of Object.entries(d.actions ?? {})) {
    if (!/^[a-z_]+\.[a-z_]+$/.test(action)) erreurs.push(`action mal nommée : ${action}`);
    const m = new Map<Role, Regle>();
    for (const [role, brut] of Object.entries(parRole)) {
      if (!(ROLES as readonly string[]).includes(role)) {
        erreurs.push(`${action} : rôle inconnu ${role}`);
        continue;
      }
      const r =
        typeof brut === 'string'
          ? { portee: brut, conditions: [] }
          : (brut as { portee?: unknown; conditions?: unknown });
      const cles = typeof brut === 'object' && brut !== null ? Object.keys(brut) : [];
      if (cles.some((k) => k !== 'portee' && k !== 'conditions')) erreurs.push(`${action}/${role} : clé inconnue`);
      if (!(PORTEES_DROIT as readonly unknown[]).includes(r.portee))
        erreurs.push(`${action}/${role} : portée inconnue`);
      const conditions = Array.isArray(r.conditions) ? (r.conditions as unknown[]) : [];
      if (r.conditions !== undefined && !Array.isArray(r.conditions))
        erreurs.push(`${action}/${role} : conditions mal formées`);
      for (const c of conditions)
        if (!(CONDITIONS as readonly unknown[]).includes(c))
          erreurs.push(`${action}/${role} : condition inconnue ${String(c)}`);
      if (REALM[role as Role] === 'locataires' && r.portee === 'globale')
        erreurs.push(`${action}/${role} : un rôle locataire n'a jamais de portée globale`);
      m.set(role as Role, { portee: r.portee as PorteeDroit, conditions: conditions as Condition[] });
    }
    actions.set(action, m);
  }
  if (erreurs.length > 0) throw new Error(`table des droits invalide :\n${erreurs.join('\n')}`);
  return { version: 1, actions };
}

// Depuis les sources (src/) comme depuis la compilation (dist/src/) : le fichier est à la racine du paquet.
const SOURCE_TABLE = [new URL('../droits.yaml', import.meta.url), new URL('../../droits.yaml', import.meta.url)].find(
  (u) => existsSync(u),
);
if (SOURCE_TABLE === undefined) throw new Error('contracts/droits.yaml introuvable');
export const TABLE_DROITS: TableDroits = lireTable(readFileSync(SOURCE_TABLE, 'utf8'));

/** Rôle tenu par un principal : rôle plateforme (organisation null) ou rôle dans une organisation. */
export interface Attribution {
  readonly role: Role;
  readonly organisationId: string | null;
}

export interface Cible {
  /** Organisation de l'objet visé ; null pour un objet de la plateforme. */
  readonly organisationId: string | null;
  /** Vrai si l'objet appartient à l'utilisateur lui-même (ses sessions). */
  readonly propre?: boolean;
}

export type Decision =
  | { readonly permis: true; readonly role: Role; readonly conditions: readonly Condition[] }
  | { readonly permis: false };

/**
 * Décision : la première attribution qui couvre la cible sans condition l'emporte ; sinon, celle qui a le moins
 * de conditions. Un rôle locataire ne vaut que dans SON organisation ; un rôle plateforme n'a pas d'organisation.
 */
export function autoriser(
  attributions: readonly Attribution[],
  action: string,
  cible: Cible,
  t: TableDroits = TABLE_DROITS,
): Decision {
  const regles = t.actions.get(action);
  if (regles === undefined) return { permis: false };
  let meilleure: { role: Role; conditions: readonly Condition[] } | undefined;
  for (const a of attributions) {
    const r = regles.get(a.role);
    if (r === undefined) continue;
    const plateforme = REALM[a.role] === 'plateforme';
    if (plateforme !== (a.organisationId === null)) continue;
    const couvre =
      r.portee === 'globale'
        ? plateforme
        : r.portee === 'organisation'
          ? !plateforme && cible.organisationId !== null && cible.organisationId === a.organisationId
          : cible.propre === true;
    if (!couvre) continue;
    if (meilleure === undefined || r.conditions.length < meilleure.conditions.length)
      meilleure = { role: a.role, conditions: r.conditions };
  }
  return meilleure === undefined ? { permis: false } : { permis: true, ...meilleure };
}
