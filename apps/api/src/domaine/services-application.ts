/**
 * APP-07, §10.4 — catalogue des services offerts aux applications. Chaque service a des variables d'environnement
 * (le NOM des variables est un contrat stable), un quota (champ du manifeste, ou limite de la plateforme), une
 * documentation et un exemple exécutable livrés dans modeles/services/. Le catalogue est la source unique : le test
 * (tests/sites/services.test.ts) vérifie que chaque entrée est complète et que les fichiers existent.
 */
export interface ServiceApplication {
  readonly id: 'bd' | 'objets' | 'cache' | 'file' | 'temps-reel' | 'transcodage' | 'courriel';
  readonly titre: string;
  /** Variables d'environnement injectées (§10.4) : contrat stable. */
  readonly variables: readonly string[];
  /** Chemin du quota dans le manifeste (`spec.services…`), absent si la limite est celle de la plateforme. */
  readonly quotaManifeste?: string;
  /** Limite posée par la plateforme (texte), quand le manifeste ne porte pas de quota. */
  readonly quotaPlateforme?: string;
  readonly documentation: string;
  readonly exemple: string;
}

export const SERVICES_APPLICATION: readonly ServiceApplication[] = [
  {
    id: 'bd',
    titre: 'Base de données',
    variables: ['DATABASE_URL'],
    quotaManifeste: 'services.database.quota',
    documentation: 'modeles/services/bd.md',
    exemple: 'modeles/services/exemples/bd.mjs',
  },
  {
    id: 'objets',
    titre: 'Objets (S3, compartiment privé, URL présignées)',
    variables: ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'],
    quotaManifeste: 'services.objects.quota',
    documentation: 'modeles/services/objets.md',
    exemple: 'modeles/services/exemples/objets.mjs',
  },
  {
    id: 'cache',
    titre: 'Cache (Valkey)',
    variables: ['CACHE_URL'],
    quotaManifeste: 'services.cache.memory',
    documentation: 'modeles/services/cache.md',
    exemple: 'modeles/services/exemples/cache.mjs',
  },
  {
    id: 'file',
    titre: 'File applicative',
    variables: ['QUEUE_URL'],
    quotaPlateforme: 'file Valkey sous le quota de cache, ou tables de la base sous le quota de base',
    documentation: 'modeles/services/file.md',
    exemple: 'modeles/services/exemples/file.mjs',
  },
  {
    id: 'temps-reel',
    titre: 'Temps réel (WebSocket)',
    variables: [],
    quotaPlateforme: 'connexions limitées par le débit et les processus déclarés (spec.limits)',
    documentation: 'modeles/services/temps-reel.md',
    exemple: 'modeles/services/exemples/temps-reel.mjs',
  },
  {
    id: 'transcodage',
    titre: 'Transcodage (FFmpeg)',
    variables: ['MEDIA_API_URL', 'MEDIA_TOKEN'],
    quotaPlateforme: `${String(CONCURRENCE_TRANSCODAGE_DEFAUT())} transcodages simultanés au plus pour toute la plateforme, priorité basse`,
    documentation: 'modeles/services/transcodage.md',
    exemple: 'modeles/services/exemples/transcodage.mjs',
  },
  {
    id: 'courriel',
    titre: 'Courriel (relais interne de notification)',
    variables: ['SMTP_URL'],
    quotaPlateforme: 'débit limité contre le spam et l’abus (EXP-04, PKI-08)',
    documentation: 'modeles/services/courriel.md',
    exemple: 'modeles/services/exemples/courriel.mjs',
  },
];

/** Concurrence maximale du transcodage (APP-07) : valeur de départ, à ajuster par les essais de charge. */
function CONCURRENCE_TRANSCODAGE_DEFAUT(): number {
  return 2;
}
