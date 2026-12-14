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

/*
 * DAT-16 (applications Argent et Or sans état local partagé en écriture) n'est PAS décidée ici : la règle unique
 * vit dans le manifeste (contracts/src/manifeste.ts : ETAT_LOCAL_PARTAGE, SESSIONS_NON_DECLAREES,
 * SESSIONS_EN_MEMOIRE, SESSIONS_SANS_SERVICE), appliquée à la validation. Une seconde règle ici (INV-05) a été
 * retirée.
 */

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

/** Droits de base d'une application sur son préfixe (DAT-17). */
const DROITS_CACHE = ['+@read', '+@write', '+@keyspace', '+@pubsub'] as const;
/** Refus appliqués APRÈS les droits (l'ordre compte dans une ACL Valkey). */
const REFUS_CACHE = [
  '-@dangerous',
  '-@admin',
  '-flushall',
  '-flushdb',
  '-keys',
  // Inter-bases (inventaire des commandes de Valkey 9.2.1 : COPY … DB n et MOVE sont les seules commandes de
  // clés qui prennent un numéro de base). Un locataire y recopierait ses clés dans une base que la mesure du
  // quota ne parcourait pas. SELECT et SWAPDB sont refusées explicitement, même si les catégories accordées ne
  // les couvrent pas : la règle ne dépend pas de ce détail.
  '-copy',
  '-move',
  '-select',
  '-swapdb',
  // Hors préfixe : les fonctions (FUNCTION LOAD/FLUSH/DELETE/RESTORE) forment un registre unique de
  // l'instance, partagé par tous les locataires ; CLUSTERSCAN énumère les clés du cluster comme SCAN.
  '-@scripting',
  '-function',
  '-clusterscan',
  '-lolwut',
  '-object|help',
  // E-30 : aucune énumération de l'espace de clés partagé — SCAN et RANDOMKEY renvoient des clés hors du
  // préfixe (constaté par la vérification indépendante), DBSIZE révèle l'activité des autres.
  '-scan',
  '-randomkey',
  '-dbsize',
  '-info',
  '-config',
  // E-30 : « +@pubsub » laisse passer les sous-commandes d'introspection, qui listent les canaux ACTIFS de
  // TOUS les locataires (constaté par la vérification indépendante) : refusées une à une.
  '-pubsub|channels',
  '-pubsub|numsub',
  '-pubsub|numpat',
  '-pubsub|shardchannels',
  '-pubsub|shardnumsub',
] as const;

/**
 * Règle d'accès Valkey d'une application dans une instance partagée (DAT-17) : ses clés et ses canaux, rien
 * d'autre, aucune commande dangereuse (vidage, énumération, administration, introspection pub/sub) — le cache
 * d'un locataire ne peut ni être lu, ni être vidé par un autre.
 */
export function regleAccesCache(locataire: string, application: string): readonly string[] {
  const p = prefixeCache(locataire, application);
  // E-30 : pub/sub restreint au préfixe du locataire (PUBLISH, SUBSCRIBE hors préfixe refusés).
  return ['reset', 'on', `~${p}*`, 'resetchannels', `&${p}*`, ...DROITS_CACHE, ...REFUS_CACHE];
}

/**
 * Règles appliquées par la plateforme à un utilisateur existant (sans « reset » : mot de passe et abonnements
 * conservés). Quota dépassé : lecture et suppression seulement, comme la base en lecture seule d'E-30 ; retour
 * sous le quota : écriture rétablie.
 */
export function regleQuotaCache(etat: 'normal' | 'lecture-seule'): readonly string[] {
  const base = [...DROITS_CACHE, ...REFUS_CACHE];
  // Supprimer reste permis : c'est ce qui permet de revenir sous le quota.
  return etat === 'lecture-seule' ? [...base, '-@write', '+del', '+unlink'] : base;
}

/**
 * PROPOSITION, À VALIDER PAR LE MOA : ni le TDR ni E-30 ne fixent ces valeurs (E-30 exige seulement « maxmemory
 * par instance mutualisée » et un quota surveillé). La politique d'éviction et la taille sont des choix
 * d'exploitation à confirmer. Le quota par application, lui, n'est pas inventé : c'est `services.cache.memory`
 * du manifeste. Appliqué par l'exploitant (CONFIG SET), jamais par un locataire (-config).
 */
export const CACHE_PARTAGE = {
  /** PROPOSITION, à valider par le MOA. */
  maxmemory: '256mb',
  /** PROPOSITION, à valider par le MOA. Alternative : noeviction (écritures refusées plutôt que clés perdues). */
  maxmemoryPolicy: 'allkeys-lru',
} as const;

export function reglageCachePartage(): readonly (readonly [string, string])[] {
  return [
    ['maxmemory', CACHE_PARTAGE.maxmemory],
    ['maxmemory-policy', CACHE_PARTAGE.maxmemoryPolicy],
  ];
}
