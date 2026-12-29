import { ErreurMetier } from './erreurs.js';
import { GIO, LIMITES_ARCHIVE_DEFAUT, type LimitesArchive } from './source-deploiement.js';

/**
 * APP-03 — limites du dépôt de code et de base. Décision de l'utilisateur du 2026-12-29 (à signer par le MOA, voir
 * docs/suivi/decisions-moa-a-signer.md) : « aucune limite fonctionnelle de taille ; 5 Gio, 10 Gio et plus doivent
 * passer ». Les valeurs par défaut sont donc des plafonds de SÉCURITÉ très élevés (20 Gio par archive), tous réglables
 * par l'exploitant (variables ci-dessous) et abaissables par la demande de dépôt (« limites »). Le vrai garde-fou est :
 *
 *  - le QUOTA DE DISQUE de l'organisation (somme des dépôts conservés + dépôt demandé) ;
 *  - le rapport de compression (bombe de décompression), réglable mais plafonné (`rapportPlafond`).
 *
 * Variables (toutes facultatives ; entier d'octets, ou entier suivi de Ki, Mi, Gi, Ti) :
 *   SOUVERAIN_DEPOT_TAILLE_MAX_OCTETS    taille maximale d'une archive déposée (défaut 20 Gio)
 *   SOUVERAIN_DEPOT_TOTAL_MAX_OCTETS     taille décompressée totale maximale (défaut 200 Gio)
 *   SOUVERAIN_DEPOT_FICHIER_MAX_OCTETS   taille maximale d'un fichier de l'archive (défaut 20 Gio)
 *   SOUVERAIN_DEPOT_FICHIERS_MAX         nombre maximal d'entrées (défaut 1 000 000)
 *   SOUVERAIN_DEPOT_RAPPORT_MAX          rapport maximal décompressé / compressé (défaut 100)
 *   SOUVERAIN_DEPOT_RAPPORT_PLAFOND      plafond de ce rapport quand la demande de dépôt le relève (défaut 1000)
 *   SOUVERAIN_DEPOT_PART_OCTETS          taille d'une part d'envoi multipartie (défaut 64 Mio, 5 Mio au moins)
 *   SOUVERAIN_DEPOT_MEMOIRE_FICHIER_MAX_OCTETS  fichier d'un SITE STATIQUE lu en mémoire pour publication (défaut 512 Mio)
 *   SOUVERAIN_DEPOT_QUOTA_ORGANISATION_OCTETS   quota de disque des dépôts d'une organisation sans quota propre
 *                                        (défaut : le quota `disqueOctets` de l'organisation, sinon celui du moteur)
 *   SOUVERAIN_DEPOT_RETENTION_H          conservation d'un dépôt non lié à un déploiement (défaut 168 h)
 */
export interface ReglagesDepot {
  readonly limites: LimitesArchive;
  readonly rapportPlafond: number;
  readonly partOctets: number;
  readonly memoireFichierMax: number;
  readonly quotaOrganisationOctets?: number;
  readonly retentionH: number;
}

export const PART_MIN_OCTETS = 5 * 1024 * 1024;
export const PARTS_MAX = 10_000;
export const REGLAGES_DEPOT_DEFAUT: ReglagesDepot = {
  limites: LIMITES_ARCHIVE_DEFAUT,
  rapportPlafond: 1000,
  partOctets: 64 * 1024 * 1024,
  memoireFichierMax: 512 * 1024 * 1024,
  retentionH: 168,
};

const UNITES: Readonly<Record<string, number>> = { '': 1, Ki: 1024, Mi: 1024 ** 2, Gi: GIO, Ti: GIO * 1024 };

export function lireOctets(nom: string, v: string): number {
  const m = /^([1-9][0-9]{0,15})(Ki|Mi|Gi|Ti)?$/.exec(v.trim());
  const n = m === null ? NaN : Number(m[1]) * (UNITES[m[2] ?? ''] ?? NaN);
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new Error(`${nom} : entier positif d'octets attendu (suffixe Ki, Mi, Gi, Ti admis)`);
  return n;
}

function entier(env: Readonly<Record<string, string | undefined>>, nom: string, defaut: number, min = 1): number {
  const v = env[nom];
  if (v === undefined || v === '') return defaut;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`${nom} : entier >= ${String(min)} attendu`);
  return n;
}

function octets(env: Readonly<Record<string, string | undefined>>, nom: string, defaut: number): number {
  const v = env[nom];
  return v === undefined || v === '' ? defaut : lireOctets(nom, v);
}

/** Réglages de dépôt lus de l'environnement ; une valeur incohérente refuse le démarrage (échec fermé). */
export function reglagesDepotDeLEnvironnement(env: Readonly<Record<string, string | undefined>>): ReglagesDepot {
  const d = REGLAGES_DEPOT_DEFAUT;
  const limites: LimitesArchive = {
    tailleMax: octets(env, 'SOUVERAIN_DEPOT_TAILLE_MAX_OCTETS', d.limites.tailleMax),
    totalMax: octets(env, 'SOUVERAIN_DEPOT_TOTAL_MAX_OCTETS', d.limites.totalMax),
    fichierMax: octets(env, 'SOUVERAIN_DEPOT_FICHIER_MAX_OCTETS', d.limites.fichierMax),
    fichiersMax: entier(env, 'SOUVERAIN_DEPOT_FICHIERS_MAX', d.limites.fichiersMax),
    rapportMax: entier(env, 'SOUVERAIN_DEPOT_RAPPORT_MAX', d.limites.rapportMax),
  };
  const rapportPlafond = entier(env, 'SOUVERAIN_DEPOT_RAPPORT_PLAFOND', d.rapportPlafond);
  if (limites.rapportMax > rapportPlafond)
    throw new Error('SOUVERAIN_DEPOT_RAPPORT_MAX dépasse SOUVERAIN_DEPOT_RAPPORT_PLAFOND');
  const partOctets = octets(env, 'SOUVERAIN_DEPOT_PART_OCTETS', d.partOctets);
  if (partOctets < PART_MIN_OCTETS)
    throw new Error('SOUVERAIN_DEPOT_PART_OCTETS : 5 Mio au moins (règle de l’envoi multipartie S3)');
  const quota = env['SOUVERAIN_DEPOT_QUOTA_ORGANISATION_OCTETS'];
  return {
    limites,
    rapportPlafond,
    partOctets,
    memoireFichierMax: octets(env, 'SOUVERAIN_DEPOT_MEMOIRE_FICHIER_MAX_OCTETS', d.memoireFichierMax),
    ...(quota !== undefined && quota !== ''
      ? { quotaOrganisationOctets: lireOctets('SOUVERAIN_DEPOT_QUOTA_ORGANISATION_OCTETS', quota) }
      : {}),
    retentionH: entier(env, 'SOUVERAIN_DEPOT_RETENTION_H', d.retentionH),
  };
}

/** Limites que la DEMANDE de dépôt peut fixer (paramètres du manifeste de dépôt) ; absent = limites de la plateforme. */
export interface LimitesDemandees {
  readonly totalMax?: number;
  readonly fichierMax?: number;
  readonly fichiersMax?: number;
  readonly rapportMax?: number;
}

/**
 * Limites effectives d'un dépôt : la demande ne peut qu'ABAISSER les plafonds de la plateforme, sauf le rapport de
 * compression qu'elle peut relever jusqu'à `rapportPlafond` (un export SQL très compressible, par exemple).
 */
export function limitesEffectives(r: ReglagesDepot, d: LimitesDemandees | undefined): LimitesArchive {
  const base = r.limites;
  if (d === undefined) return base;
  const bas = (nom: keyof LimitesDemandees, plafond: number): number => {
    const v = d[nom];
    if (v === undefined) return plafond;
    if (!Number.isSafeInteger(v) || v < 1)
      throw new ErreurMetier('LIMITS_INVALID', 422, `APP-03 : limite « ${nom} » invalide (entier positif attendu)`);
    if (v > plafond)
      throw new ErreurMetier(
        'LIMITS_ABOVE_PLATFORM',
        422,
        `APP-03 : la limite « ${nom} » demandée (${String(v)}) dépasse celle de la plateforme (${String(plafond)})`,
      );
    return v;
  };
  const rapport = d.rapportMax ?? base.rapportMax;
  if (!Number.isSafeInteger(rapport) || rapport < 1 || rapport > r.rapportPlafond)
    throw new ErreurMetier(
      'LIMITS_ABOVE_PLATFORM',
      422,
      `APP-03 : le rapport de compression demandé doit être entre 1 et ${String(r.rapportPlafond)}`,
    );
  return {
    tailleMax: base.tailleMax,
    totalMax: bas('totalMax', base.totalMax),
    fichierMax: bas('fichierMax', base.fichierMax),
    fichiersMax: bas('fichiersMax', base.fichiersMax),
    rapportMax: rapport,
  };
}

/** Taille d'une part : au moins la taille réglée, relevée pour ne jamais dépasser 10 000 parts (règle S3). */
export function taillePart(r: ReglagesDepot, taille: number): number {
  return Math.max(r.partOctets, Math.ceil(taille / PARTS_MAX));
}
