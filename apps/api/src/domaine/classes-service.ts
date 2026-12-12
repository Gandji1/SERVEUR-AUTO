/**
 * Règles de stockage et de classe de service (DAT-15, DAT-16, DAT-17). Fonctions pures : la même décision au
 * panneau, à l'API et au moteur de déploiement (INV-05).
 */

export type ClasseService = 'or' | 'argent' | 'bronze' | 'statique';
/** Moteurs de base de données offerts aux applications (contrat : manifeste, services.database.engine). */
export type MoteurBase = 'postgresql' | 'mariadb' | 'sqlite';
/** Nature d'une donnée, qui décide de la couche qui la porte (§6.4). */
export type NatureDonnee = 'base' | 'objet' | 'volume-applicatif' | 'cache';

/**
 * DAT-15 : Longhorn est réservé aux volumes APPLICATIFS ; les bases utilisent du disque local. Empiler
 * PostgreSQL (3 instances) sur Longhorn (3 répliques) ferait neuf copies — ce qu'INV-06 et le §6.4
 * interdisent.
 */
export function classeStockage(nature: NatureDonnee): string {
  switch (nature) {
    case 'base':
      return 'local-path';
    case 'volume-applicatif':
      return 'longhorn';
    case 'objet':
      // Les objets vivent dans Garage, qui réplique lui-même : aucune revendication de volume.
      return 'aucune';
    case 'cache':
      // Le cache vit en mémoire : aucune durabilité exigée (DAT-17).
      return 'aucune';
  }
}

/**
 * Stockage d'une base selon son moteur. PostgreSQL et MariaDB répliquent eux-mêmes (trois instances, trois
 * membres Galera) : disque local (DAT-15). SQLite n'a qu'une instance (DAT-07) : sa durabilité vient du volume
 * Longhorn répliqué — une seule couche de réplication dans tous les cas (INV-06).
 */
export function stockageBase(moteur: MoteurBase): 'local-path' | 'longhorn' {
  return moteur === 'sqlite' ? 'longhorn' : 'local-path';
}

/** Classes de stockage qui répliquent elles-mêmes : jamais sous une donnée qui réplique déjà. */
const CLASSES_REPLIQUEES = new Set(['longhorn']);

/** Une base ne doit jamais reposer sur une classe qui réplique (DAT-15, INV-06). */
export function stockageAdmisPourBase(classe: string): boolean {
  return !CLASSES_REPLIQUEES.has(classe);
}

/** État local déclaré par une application. */
export interface EtatApplication {
  /** L'application écrit dans un volume local partagé entre ses instances. */
  readonly ecritureLocalePartagee: boolean;
  /** Les fichiers sont dans le stockage d'objets. */
  readonly fichiersDansObjet: boolean;
  /** Les sessions sont dans la base ou dans le cache, jamais en mémoire d'instance. */
  readonly sessionsPartagees: boolean;
}

/**
 * DAT-16 : les classes Argent et Or exigent une application SANS état local partagé en écriture — fichiers
 * dans l'objet, sessions dans la base ou le cache. Sinon l'application ne peut pas dépasser Bronze. La
 * fonction ne refuse pas : elle RAMÈNE la classe à ce que l'état permet, et dit pourquoi.
 */
export function classeAdmissible(
  demandee: ClasseService,
  etat: EtatApplication,
): { readonly classe: ClasseService; readonly motif?: string } {
  if (demandee === 'statique' || demandee === 'bronze') return { classe: demandee };
  if (etat.ecritureLocalePartagee)
    return { classe: 'bronze', motif: 'écriture locale partagée entre instances (DAT-16)' };
  if (!etat.fichiersDansObjet) return { classe: 'bronze', motif: 'fichiers hors du stockage d’objets (DAT-16)' };
  if (!etat.sessionsPartagees) return { classe: 'bronze', motif: 'sessions en mémoire d’instance (DAT-16)' };
  return { classe: demandee };
}

/**
 * DAT-17 : isolation du cache. La classe Or reçoit une INSTANCE dédiée ; les autres partagent une instance,
 * séparées par préfixe avec des droits distincts — un locataire ne lit pas le préfixe d'un autre.
 */
export function isolementCache(classe: ClasseService): 'instance-dediee' | 'prefixe' {
  return classe === 'or' ? 'instance-dediee' : 'prefixe';
}

/** Préfixe des clés d'une application dans une instance partagée. */
export function prefixeCache(locataire: string, application: string): string {
  return `t:${locataire}:${application}:`;
}

/**
 * Règle d'accès Valkey d'une application dans une instance partagée (DAT-17) : ses clés et rien d'autre,
 * aucune commande dangereuse (vidage, énumération, administration) — le cache d'un locataire ne peut ni
 * être lu, ni être vidé par un autre.
 */
export function regleAccesCache(locataire: string, application: string): readonly string[] {
  return [
    'reset',
    'on',
    `~${prefixeCache(locataire, application)}*`,
    'resetchannels',
    // E-30 : pub/sub restreint au préfixe du locataire (PUBLISH, SUBSCRIBE hors préfixe refusés).
    `&${prefixeCache(locataire, application)}*`,
    '+@read',
    '+@write',
    '+@keyspace',
    '+@pubsub',
    '-@dangerous',
    '-@admin',
    '-flushall',
    '-flushdb',
    '-keys',
    // E-30 : aucune énumération de l'espace de clés partagé — SCAN et RANDOMKEY renvoient des clés hors du
    // préfixe (constaté par la vérification indépendante), DBSIZE révèle l'activité des autres.
    '-scan',
    '-randomkey',
    '-dbsize',
    '-info',
    '-config',
  ];
}

/**
 * E-30 : réglage de l'instance MUTUALISÉE (jamais d'une instance Or dédiée). La mémoire est bornée et le cache
 * évince les clés les moins utilisées plutôt que de refuser les écritures : rien d'irremplaçable n'y vit
 * (DAT-17). Appliqué par l'exploitant (CONFIG SET), jamais par un locataire (-config).
 */
export const CACHE_PARTAGE = {
  maxmemory: '256mb',
  maxmemoryPolicy: 'allkeys-lru',
  quotaClesParApplication: 10_000,
} as const;

export function reglageCachePartage(): readonly (readonly [string, string])[] {
  return [
    ['maxmemory', CACHE_PARTAGE.maxmemory],
    ['maxmemory-policy', CACHE_PARTAGE.maxmemoryPolicy],
  ];
}

/** E-30 : quota de clés surveillé par la plateforme ; au-delà, alerte (l'éviction protège la mémoire). */
export function quotaClesDepasse(nombreCles: number): boolean {
  return nombreCles > CACHE_PARTAGE.quotaClesParApplication;
}
