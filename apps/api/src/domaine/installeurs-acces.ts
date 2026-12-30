/**
 * T4-03, T4-06 — installateurs légers servis par l'accès sans installation (CLI-18, CLI-19, CLI-29, INV-03, INV-09).
 *
 * L'administrateur dépose, avec `clients/agent/installateur-leger/publier.sh`, les installateurs légers (quelques Kio) et,
 * si la plateforme les sert elle-même, les paquets de l'agent dans le dossier de `SOUVERAIN_INSTALLEURS_DIR`, avec un
 * inventaire `installeurs.json`. Règles :
 *
 *  - dossier absent ou inventaire absent / invalide : rien n'est proposé (`disponible: false`), le reste de l'accès est inchangé ;
 *  - JAMAIS un fichier non contrôlé : à chaque lecture, la taille et la somme SHA-256 sont RECALCULÉES sur les octets lus ;
 *    ce sont ces octets-là, et eux seuls, qui sont servis. Une somme ou une taille qui diffère de l'inventaire : le fichier
 *    n'est ni proposé ni servi ;
 *  - jamais un fichier hors inventaire : le nom demandé est comparé, tel quel, aux noms de l'inventaire (jeu de caractères
 *    restreint, aucun séparateur de chemin) ; lien symbolique et fichier non ordinaire refusés ;
 *  - aucune installation n'est déclenchée ici : ce module ne fait que lire et rendre des octets (CLI-19, INV-03).
 */
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SYSTEMES = ['linux-deb', 'linux-rpm', 'windows', 'macos-arm64', 'macos-amd64'] as const;
export type Systeme = (typeof SYSTEMES)[number];
/** Android : pas d'installateur natif (application non compilée) ; l'accès passe par la passerelle et l'application web. */
export type SystemeDetecte = Systeme | 'android';

export const LIBELLES: Readonly<Record<SystemeDetecte, string>> = {
  'linux-deb': 'Linux (Debian, Ubuntu)',
  'linux-rpm': 'Linux (Fedora, Red Hat, AlmaLinux)',
  windows: 'Windows',
  'macos-arm64': 'Mac (puce Apple)',
  'macos-amd64': 'Mac (processeur Intel)',
  android: 'Android',
};
export const NOTE_ANDROID =
  'Pas d’installateur natif : accès par la passerelle et l’application web (PWA), sans téléchargement.';

/** « moins d'un Mio » (CLI-08, installateur léger). */
export const TAILLE_MAX_INSTALLATEUR = 1_048_575;
/** Paquet de l'agent servi par la plateforme (2 à 3 Mo mesurés) ; au-delà, refusé (lu en entier avant d'être servi). */
export const TAILLE_MAX_PAQUET = 64 * 1024 * 1024;
const TAILLE_MAX_INVENTAIRE = 65_536;
export const FICHIER_INVENTAIRE = 'installeurs.json';
const NOM_FICHIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SOMME = /^[0-9a-f]{64}$/;

export interface EntreeFichier {
  readonly fichier: string;
  readonly taille: number;
  readonly sha256: string;
}
export interface Installateur extends EntreeFichier {
  readonly systeme: Systeme;
}
export interface Inventaire {
  readonly installateurs: readonly Installateur[];
  readonly paquets: readonly EntreeFichier[];
}
export type LectureInventaire =
  | { readonly etat: 'absent' }
  | { readonly etat: 'invalide'; readonly raison: string }
  | { readonly etat: 'ok'; readonly inventaire: Inventaire };

const objet = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function entree(x: unknown, avecSysteme: boolean, plafond: number): Installateur | EntreeFichier | string {
  if (!objet(x)) return 'entrée : objet attendu';
  const cles = Object.keys(x).sort().join(',');
  if (cles !== (avecSysteme ? 'fichier,sha256,systeme,taille' : 'fichier,sha256,taille'))
    return `entrée : clés exactes attendues (${avecSysteme ? 'systeme, ' : ''}fichier, taille, sha256)`;
  const { fichier, taille, sha256, systeme } = x;
  if (
    typeof fichier !== 'string' ||
    !NOM_FICHIER.test(fichier) ||
    fichier.includes('..') ||
    fichier === FICHIER_INVENTAIRE
  )
    return 'entrée : nom de fichier refusé';
  if (typeof taille !== 'number' || !Number.isInteger(taille) || taille < 1 || taille > plafond)
    return `entrée ${fichier} : taille hors limite`;
  if (typeof sha256 !== 'string' || !SOMME.test(sha256))
    return `entrée ${fichier} : somme SHA-256 (64 hexadécimaux minuscules) exigée`;
  if (!avecSysteme) return { fichier, taille, sha256 };
  if (typeof systeme !== 'string' || !(SYSTEMES as readonly string[]).includes(systeme))
    return `entrée ${fichier} : système inconnu`;
  return { systeme: systeme as Systeme, fichier, taille, sha256 };
}

/** Valide l'inventaire (forme stricte, aucune clé inconnue, aucun doublon). */
export function validerInventaire(brut: unknown): LectureInventaire {
  if (!objet(brut) || Object.keys(brut).sort().join(',').replace(',paquets', '') !== 'installateurs,version')
    return { etat: 'invalide', raison: 'objet { version, installateurs, paquets? } attendu' };
  if (brut['version'] !== 1) return { etat: 'invalide', raison: 'version 1 attendue' };
  const li = brut['installateurs'];
  const lp = brut['paquets'] ?? [];
  if (!Array.isArray(li) || li.length < 1 || li.length > SYSTEMES.length)
    return { etat: 'invalide', raison: 'installateurs : 1 à 5 entrées' };
  if (!Array.isArray(lp) || lp.length > 20) return { etat: 'invalide', raison: 'paquets : 20 entrées au plus' };
  const installateurs: Installateur[] = [];
  const paquets: EntreeFichier[] = [];
  for (const x of li) {
    const e = entree(x, true, TAILLE_MAX_INSTALLATEUR);
    if (typeof e === 'string') return { etat: 'invalide', raison: e };
    installateurs.push(e as Installateur);
  }
  for (const x of lp) {
    const e = entree(x, false, TAILLE_MAX_PAQUET);
    if (typeof e === 'string') return { etat: 'invalide', raison: e };
    paquets.push(e);
  }
  const noms = [...installateurs, ...paquets].map((e) => e.fichier);
  if (new Set(noms).size !== noms.length) return { etat: 'invalide', raison: 'un nom de fichier figure deux fois' };
  if (new Set(installateurs.map((i) => i.systeme)).size !== installateurs.length)
    return { etat: 'invalide', raison: 'un système figure deux fois' };
  return { etat: 'ok', inventaire: { installateurs, paquets } };
}

/** Lit `installeurs.json` ; dossier ou fichier absent : « absent » (comportement d'avant : rien n'est proposé). */
export async function lireInventaire(dossier: string | undefined): Promise<LectureInventaire> {
  if (dossier === undefined) return { etat: 'absent' };
  const chemin = join(dossier, FICHIER_INVENTAIRE);
  let st;
  try {
    st = await lstat(chemin);
  } catch {
    return { etat: 'absent' };
  }
  if (!st.isFile() || st.size > TAILLE_MAX_INVENTAIRE)
    return { etat: 'invalide', raison: 'inventaire : fichier ordinaire de 64 Kio au plus exigé' };
  let brut: unknown;
  try {
    brut = JSON.parse(await readFile(chemin, 'utf8'));
  } catch {
    return { etat: 'invalide', raison: 'inventaire : JSON illisible' };
  }
  return validerInventaire(brut);
}

/**
 * Lit le fichier d'une entrée et le CONTRÔLE : fichier ordinaire (ni lien, ni autre), taille et SHA-256 recalculés sur les
 * octets lus. Rend ces octets, ou `null` (jamais d'octets non contrôlés).
 */
export async function lireControle(dossier: string, e: EntreeFichier): Promise<Buffer | null> {
  if (!NOM_FICHIER.test(e.fichier)) return null;
  const chemin = join(dossier, e.fichier);
  try {
    const st = await lstat(chemin);
    if (!st.isFile() || st.size !== e.taille) return null;
    const octets = await readFile(chemin);
    if (octets.length !== e.taille) return null;
    return createHash('sha256').update(octets).digest('hex') === e.sha256 ? octets : null;
  } catch {
    return null;
  }
}

export interface Proposition {
  readonly installateurs: readonly Installateur[];
  /** Entrées de l'inventaire dont le fichier a été refusé au contrôle (somme, taille, fichier absent) : jamais proposées. */
  readonly refuses: readonly string[];
  readonly invalide?: string;
}

/** Installateurs PROPOSABLES : ceux de l'inventaire dont le fichier passe le contrôle à cet instant. */
export async function installeursProposables(dossier: string | undefined): Promise<Proposition> {
  const l = await lireInventaire(dossier);
  if (l.etat === 'absent' || dossier === undefined) return { installateurs: [], refuses: [] };
  if (l.etat === 'invalide') return { installateurs: [], refuses: [], invalide: l.raison };
  const controles = await Promise.all(l.inventaire.installateurs.map((i) => lireControle(dossier, i)));
  return {
    installateurs: l.inventaire.installateurs.filter((_, k) => controles[k] !== null),
    refuses: l.inventaire.installateurs.filter((_, k) => controles[k] === null).map((i) => i.fichier),
  };
}

export interface FichierServi {
  readonly fichier: string;
  readonly octets: Buffer;
  readonly sha256: string;
}

/** Fichier à servir : son nom doit être, tel quel, celui d'une entrée de l'inventaire ; les octets sont ceux qui ont été contrôlés. */
export async function fichierAServir(dossier: string | undefined, nom: string): Promise<FichierServi | null> {
  if (dossier === undefined || !NOM_FICHIER.test(nom)) return null;
  const l = await lireInventaire(dossier);
  if (l.etat !== 'ok') return null;
  const e = [...l.inventaire.installateurs, ...l.inventaire.paquets].find((x) => x.fichier === nom);
  if (e === undefined) return null;
  const octets = await lireControle(dossier, e);
  return octets === null ? null : { fichier: e.fichier, octets, sha256: e.sha256 };
}

/** Système de l'appareil d'après l'en-tête User-Agent : une SUGGESTION, jamais une contrainte. `null` : inconnu. */
export function detecterSysteme(userAgent: string | undefined): SystemeDetecte | null {
  const ua = (userAgent ?? '').slice(0, 512);
  if (/android/i.test(ua)) return 'android'; // avant Linux : l'UA d'Android contient « Linux »
  if (/iphone|ipad|ipod/i.test(ua)) return null; // aucun installateur natif pour iOS
  if (/windows/i.test(ua)) return 'windows';
  if (/macintosh|mac os x/i.test(ua)) return 'macos-arm64'; // l'UA ne distingue pas Intel d'Apple : les deux restent offerts
  if (/fedora|red hat|centos|rhel|suse|alma|rocky/i.test(ua)) return 'linux-rpm';
  if (/linux|x11/i.test(ua)) return 'linux-deb';
  return null;
}

export interface EntreePresentee {
  readonly systeme: SystemeDetecte;
  readonly libelle: string;
  /** Nom du fichier, ou `null` (Android : aucun téléchargement). */
  readonly fichier: string | null;
  readonly taille: number | null;
  readonly sha256: string | null;
  readonly url: string | null;
  readonly recommande: boolean;
  readonly note?: string;
}

/**
 * Liste présentée au visiteur : tous les installateurs proposables (la liste complète reste, quel que soit le système
 * détecté) et Android (sans téléchargement). Le système recommandé n'est qu'une indication.
 */
export function presenter(
  installateurs: readonly Installateur[],
  detecte: SystemeDetecte | null,
): { readonly entrees: readonly EntreePresentee[]; readonly recommande: SystemeDetecte | null } {
  const dispo = (s: SystemeDetecte): boolean => s === 'android' || installateurs.some((i) => i.systeme === s);
  let recommande = detecte !== null && dispo(detecte) ? detecte : null;
  // Mac : si l'architecture proposée n'est pas publiée, l'autre est recommandée (l'installateur refuse une mauvaise architecture).
  if (recommande === null && detecte === 'macos-arm64' && dispo('macos-amd64')) recommande = 'macos-amd64';
  const entrees: EntreePresentee[] = installateurs.map((i) => ({
    systeme: i.systeme,
    libelle: LIBELLES[i.systeme],
    fichier: i.fichier,
    taille: i.taille,
    sha256: i.sha256,
    url: `/installeurs/${i.fichier}`,
    recommande: i.systeme === recommande,
  }));
  entrees.push({
    systeme: 'android',
    libelle: LIBELLES.android,
    fichier: null,
    taille: null,
    sha256: null,
    url: null,
    recommande: recommande === 'android',
    note: NOTE_ANDROID,
  });
  return { entrees, recommande };
}
