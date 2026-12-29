/**
 * T4-07 — navigation hors connexion par site (TDR §14.6, APP-17, CLI-22 à CLI-24, CLI-30 ; E-16, E-23).
 *
 * Tout ce qui décide est ICI, une seule fois : le niveau choisi par le locataire dans le bloc `offline` du manifeste,
 * les routes qu'il a déclarées, le quota, les réponses qui n'ont JAMAIS le droit d'être mises en cache. Le service
 * worker et la bibliothèque du client (hors-connexion-sources.ts) sont générés à partir de cette politique : à
 * l'installation, il n'y a rien à écrire, seulement un manifeste à déployer.
 *
 * Le contenu mis en cache est limité à ce que le locataire a déclaré (CLI-23) : une route absente de `offline.routes`
 * n'est ni interceptée ni conservée. Une réponse privée, authentifiée ou propre à une session n'est jamais conservée
 * (E-23 §2) ; une réponse qui change de droits (401, 403, 404) retire la copie qu'on avait.
 */
import { createHash } from 'node:crypto';

export const NIVEAUX_HORS_CONNEXION = ['aucun', 'L', 'A', 'N'] as const;
export type NiveauHorsConnexion = (typeof NIVEAUX_HORS_CONNEXION)[number];

/** CLI-22 : quota par défaut d'un site (100 Mo = 100 × 1024 × 1024 octets, comme les autres quotas du manifeste). */
export const QUOTA_DEFAUT_MO = 100;
export const OCTETS_PAR_MO = 1024 * 1024;
/** Borne du schéma du manifeste (`quotaMb`, 1 à 1024). */
export const QUOTA_MAX_MO = 1024;
/** E-23 §3 : seul le SDK de synchronisation de la plateforme porte les écritures différées. */
export const SDK_SYNCHRONISATION = 'souverain-sync/v1';
/**
 * Durée de conservation d'une copie : au-delà, elle n'est plus servie ni gardée. TST-44 porte l'essai hors Internet à
 * 31 jours (E-23) ; 35 jours laissent une marge. Valeur sans source : décision du MOA (coordination.md).
 */
export const DUREE_CONSERVATION_JOURS = 35;
/** Une écriture différée plus ancienne que cela est refusée par le serveur (signalée au client, jamais perdue). */
export const AGE_MAX_ACTION_JOURS = 90;

/** CLI-24 : libellé exact exigé par le TDR. */
export const MESSAGE_HORS_CONNEXION = 'Hors connexion, données non synchronisées';

export const MESSAGES_HORS_CONNEXION = {
  horsLigneEnAttente: MESSAGE_HORS_CONNEXION,
  horsLigne: 'Hors connexion',
  enAttente: 'actions en attente de synchronisation',
  synchronisation: 'Synchronisation en cours',
  conflits: 'conflit(s) à résoudre : la région source a tranché',
  refusees: 'action(s) refusée(s), non perdues : reconnexion ou correction requise',
  ecrituresNonDeclarees: 'Ce site ne déclare pas d’écriture hors connexion',
} as const;

export interface BlocOffline {
  readonly level: NiveauHorsConnexion;
  readonly routes?: readonly string[];
  readonly quotaMb?: number;
  readonly syncSdk?: string;
}

export interface PolitiqueHorsConnexion {
  readonly niveau: NiveauHorsConnexion;
  /** Motifs de chemin déclarés (APP-17) ; vide = rien à mettre en cache. */
  readonly routes: readonly string[];
  /** Quota du manifeste, en octets (CLI-22). */
  readonly quotaOctets: number;
  /** A et N avec le SDK de synchronisation : file d'écritures différées (CLI-30, E-23 §3). */
  readonly ecritures: boolean;
  /** N : accès à un îlot local ou à la région par le réseau local (§14.8, E-23 §5) — l'îlot relève de T4-08. */
  readonly reseauLocal: boolean;
  /** Empreinte de la politique : un cache d'une autre version est supprimé en entier à l'activation. */
  readonly version: string;
}

/** Même grammaire que le schéma du manifeste (`offline.routes`) : le `*` n'est admis qu'en dernière position. */
const MOTIF = /^\/[A-Za-z0-9._~%!$&'()+,;=:@/-]*\*?$/;
/** Un chemin qui contient un séparateur ou un point encodé peut viser autre chose que ce que le motif dit. */
const SUSPECT = /%2e|%2f|%5c|%00|\\|\/\.\.?(\/|$)|\/\//i;

export const motifValide = (m: string): boolean => MOTIF.test(m) && m.length <= 256 && !/%(2e|2f|5c|00)/i.test(m);

/** Chemin sur lequel on accepte de raisonner : aucun point ni séparateur encodé, aucun segment `.` ou `..`, aucun `//`. */
export const cheminSur = (chemin: string): boolean => chemin.startsWith('/') && !SUSPECT.test(chemin);

/**
 * Un motif sans `*` désigne un chemin exact ; un motif qui finit par `*` désigne tout chemin qui commence par le
 * préfixe qui le précède. La chaîne de requête ne fait pas partie du chemin (une requête avec paramètres n'est pas
 * mise en cache : voir `refusMiseEnCache`).
 */
export function routeCorrespond(motifs: readonly string[], chemin: string): boolean {
  if (!cheminSur(chemin)) return false;
  return motifs.some((m) => {
    if (!MOTIF.test(m)) return false;
    return m.endsWith('*') ? chemin.startsWith(m.slice(0, -1)) : chemin === m;
  });
}

/**
 * Ressource de la plateforme elle-même, jamais du locataire : la bibliothèque du client, sans laquelle la file et l'état
 * ne démarrent pas hors connexion. C'est la SEULE route implicite ; elle ne porte aucune donnée d'un site.
 */
export const CHEMIN_AUTO = '/_souverain/hors-connexion-auto.js';
export const ROUTES_PLATEFORME: readonly string[] = ['/_souverain/hors-connexion.js', CHEMIN_AUTO];
export const routesCachables = (p: PolitiqueHorsConnexion): readonly string[] => [...p.routes, ...ROUTES_PLATEFORME];

/** Routes exactes (sans `*`) : celles que le client peut précharger lors d'une première visite en ligne. */
export const routesExactes = (p: PolitiqueHorsConnexion): readonly string[] =>
  routesCachables(p).filter((m) => !m.endsWith('*') && cheminSur(m));

/** APP-17 : l'absence de bloc équivaut à `aucun`. Un niveau inconnu est traité comme `aucun` (échec fermé). */
export function politiqueHorsConnexion(offline: BlocOffline | undefined): PolitiqueHorsConnexion {
  const niveau: NiveauHorsConnexion =
    offline !== undefined && (NIVEAUX_HORS_CONNEXION as readonly string[]).includes(offline.level)
      ? offline.level
      : 'aucun';
  const routes =
    niveau === 'aucun'
      ? []
      : [...new Set((offline?.routes ?? []).filter((m) => typeof m === 'string' && motifValide(m)))];
  const mo =
    typeof offline?.quotaMb === 'number' && Number.isInteger(offline.quotaMb) && offline.quotaMb >= 1
      ? Math.min(offline.quotaMb, QUOTA_MAX_MO)
      : QUOTA_DEFAUT_MO;
  const quotaOctets = mo * OCTETS_PAR_MO;
  const ecritures = (niveau === 'A' || niveau === 'N') && offline?.syncSdk === SDK_SYNCHRONISATION;
  const reseauLocal = niveau === 'N';
  const version = createHash('sha256')
    .update(JSON.stringify({ niveau, routes, quotaOctets, ecritures, reseauLocal }))
    .digest('hex')
    .slice(0, 16);
  return { niveau, routes, quotaOctets, ecritures, reseauLocal, version };
}

/**
 * CLI-22 : le quota réglé dans le client (en Mo) ne peut que RESTREINDRE celui du manifeste : le client ne dépasse jamais
 * ce que le locataire a déclaré. Un réglage invalide est ignoré. Décision à confirmer par le MOA (coordination.md).
 */
export function quotaEffectif(politique: PolitiqueHorsConnexion, reglageClientMo?: unknown): number {
  if (typeof reglageClientMo !== 'number' || !Number.isFinite(reglageClientMo) || reglageClientMo < 0)
    return politique.quotaOctets;
  return Math.min(politique.quotaOctets, Math.floor(reglageClientMo * OCTETS_PAR_MO));
}

export interface RequeteCache {
  readonly methode: string;
  readonly avecAutorisation: boolean;
  readonly memeOrigine: boolean;
  /** Chaîne de requête de l'URL (avec « ? ») ou chaîne vide. */
  readonly recherche: string;
  readonly chemin: string;
}

export interface ReponseCache {
  readonly statut: number;
  /** Type de réponse du navigateur : « basic » seulement (même origine, non opaque). */
  readonly type: string;
  readonly cacheControl: string | null;
  readonly vary: string | null;
  readonly taille: number | null;
}

export interface ContexteCache {
  /** Une session est ouverte dans le client (déclarée par le site) : seules les réponses « public » sont gardées. */
  readonly sessionOuverte: boolean;
  readonly quotaOctets: number;
}

export type RefusCache =
  | 'METHODE'
  | 'AUTORISATION'
  | 'AUTRE_ORIGINE'
  | 'RECHERCHE'
  | 'NON_DECLAREE'
  | 'STATUT'
  | 'TYPE_REPONSE'
  | 'PRIVE'
  | 'VARY'
  | 'SESSION'
  | 'TROP_GROSSE';

/**
 * CLI-23 et E-23 §2 : null si la réponse PEUT être conservée, sinon la raison du refus. Aucune exception : c'est la
 * seule porte, le service worker (hors-connexion-sources.ts) applique le même texte.
 */
export function refusMiseEnCache(
  politique: PolitiqueHorsConnexion,
  q: RequeteCache,
  r: ReponseCache,
  contexte: ContexteCache,
): RefusCache | null {
  if (politique.niveau === 'aucun' || !routeCorrespond(routesCachables(politique), q.chemin)) return 'NON_DECLAREE';
  if (q.methode !== 'GET') return 'METHODE';
  if (q.avecAutorisation) return 'AUTORISATION';
  if (!q.memeOrigine) return 'AUTRE_ORIGINE';
  if (q.recherche !== '') return 'RECHERCHE';
  if (r.statut !== 200) return 'STATUT';
  if (r.type !== 'basic') return 'TYPE_REPONSE';
  const cc = (r.cacheControl ?? '').toLowerCase();
  if (/(^|[\s,])(private|no-store)([\s,=]|$)/.test(cc)) return 'PRIVE';
  const vary = (r.vary ?? '').toLowerCase();
  if (/(^|[\s,])(\*|cookie|authorization)([\s,]|$)/.test(vary)) return 'VARY';
  if (contexte.sessionOuverte && !/(^|[\s,])public([\s,=]|$)/.test(cc)) return 'SESSION';
  if (r.taille !== null && r.taille > contexte.quotaOctets) return 'TROP_GROSSE';
  return null;
}

/** Une copie est servie hors connexion tant qu'elle n'a pas dépassé la durée de conservation. */
export const copieValide = (ajouteLeMs: number, maintenantMs: number): boolean =>
  maintenantMs >= ajouteLeMs && maintenantMs - ajouteLeMs < DUREE_CONSERVATION_JOURS * 86_400_000;

/** E-16 §2 : la montée de niveau (N1 vers N2) est refusée tant que la file d'écritures n'est pas vide. */
export const peutChangerDeNiveau = (actionsEnFile: number): boolean => actionsEnFile === 0;

// ── Écritures différées : protocole du SDK de synchronisation (E-23 §3, E-16 §1) ─────────────────────────────────

export const TYPES_ACTION = ['document.ecrire', 'document.supprimer'] as const;
export type TypeAction = (typeof TYPES_ACTION)[number];

/** Corps d'une action : la clé d'idempotence est l'en-tête `Idempotency-Key` ; `base` = version que le client avait vue. */
export interface ActionHorsConnexion {
  readonly type: TypeAction;
  readonly cible: string;
  /** Version de la cible lue par le client avant d'écrire ; null = le client croyait la cible absente. */
  readonly base: number | null;
  readonly charge?: unknown;
  /** Date de création côté client (ISO 8601), pour refuser une action trop ancienne. */
  readonly creeLe: string;
}

export type StatutAction = 'appliquee' | 'deja_appliquee' | 'conflit' | 'refusee';

export interface AccuseAction {
  readonly cle: string;
  readonly statut: StatutAction;
  /** Version de la cible APRÈS application (ou version courante en cas de conflit). */
  readonly version: number | null;
  readonly detail?: string;
  /** Valeur courante à la source, rendue avec un conflit pour que l'utilisateur tranche. */
  readonly courant?: unknown;
}

export const CLE_CIBLE = /^[A-Za-z0-9._~:@/-]{1,200}$/;
export const TAILLE_CHARGE_MAX = 256 * 1024;

export function actionValide(a: unknown): a is ActionHorsConnexion {
  if (typeof a !== 'object' || a === null) return false;
  const o = a as Record<string, unknown>;
  const connus = new Set(['type', 'cible', 'base', 'charge', 'creeLe']);
  if (Object.keys(o).some((k) => !connus.has(k))) return false;
  if (!(TYPES_ACTION as readonly unknown[]).includes(o['type'])) return false;
  if (typeof o['cible'] !== 'string' || !CLE_CIBLE.test(o['cible']) || /(^|\/)\.\.?(\/|$)|^\//.test(o['cible']))
    return false;
  if (o['base'] !== null && !(Number.isInteger(o['base']) && (o['base'] as number) >= 1)) return false;
  if (typeof o['creeLe'] !== 'string' || Number.isNaN(Date.parse(o['creeLe']))) return false;
  if (o['type'] === 'document.ecrire' && o['charge'] === undefined) return false;
  return true;
}
