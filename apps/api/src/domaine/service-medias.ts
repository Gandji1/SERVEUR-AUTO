/**
 * Service des fichiers reçus (DAT-11 : « ne sont jamais exécutés »). À l'entrée, un exécutable est refusé
 * (medias.ts) ; ici, au service, un objet n'est jamais interprété par le navigateur :
 *  - type SÛR : le type annoncé n'est repris que s'il est un type admis ET confirmé par les octets ; sinon
 *    « application/octet-stream » ;
 *  - Content-Disposition: attachment — téléchargé, jamais affiché dans la page de l'origine de l'application ;
 *    SEULE EXCEPTION : une LISTE BLANCHE de types d'images raster (`AFFICHAGE_INTEGRE`), confirmés par les octets
 *    et demandés explicitement (`integre`), peut être servie « inline » ; tout le reste (PDF, vidéo, texte, tout
 *    type inconnu, falsifié ou démenti par les octets) est servi en attachment, quoi que demande l'appelant ;
 *  - X-Content-Type-Options: nosniff — le navigateur ne « devine » pas un autre type ;
 *  - CSP « sandbox » et « default-src 'none' » — même ouvert, rien ne s'exécute.
 *
 * LA DÉFENSE EST CE SERVICE, PAS UN MOTIF DANS LES OCTETS. `contenuActif` (medias.ts) n'est qu'une RÉDUCTION DE
 * SURFACE à l'entrée : une heuristique par motifs se contourne (`alert(1)`, `self["ale"+"rt"](1)`, entités
 * HTML…) et n'est jamais une garantie. Un texte non reconnu comme actif est servi `text/plain` en attachment,
 * nosniff et sandbox : inerte même s'il contient du script.
 *
 * Politique d'affichage intégré : le TDR ne fixe pas (APP-xx) quels types peuvent s'afficher dans la page ; le
 * choix retenu ici — images raster seulement, ni SVG, ni PDF, ni vidéo — est le plus restrictif qui serve
 * l'usage courant. Décision à ratifier par le MOA.
 */
import { contenuActif, typeReel, type TypeMedia } from './medias.js';
import type { DepotObjets } from './depot-medias.js';
import { dechiffrerObjet } from './chiffrement-objets.js';

const ADMIS: ReadonlySet<string> = new Set<TypeMedia>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'text/plain',
]);

/**
 * LISTE BLANCHE des types servis « inline » (affichés dans le navigateur). Tout type absent d'ici est servi en
 * attachment. Ajouter un type ici est une décision de politique (ADR), jamais un correctif.
 */
export const AFFICHAGE_INTEGRE: ReadonlySet<string> = new Set<TypeMedia>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

/** Nom de fichier proposé au téléchargement : ni séparateur de chemin, ni caractère de contrôle, ni guillemet. */
export function nomSur(nom: string | undefined): string {
  const propre = (nom ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f"\\/;]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return propre === '' ? 'fichier' : propre;
}

export function entetesDeService(
  octets: Uint8Array,
  typeStocke: string,
  nomFichier?: string,
  integre = false,
): Record<string, string> {
  const reel = typeReel(octets);
  // Un texte « actif » (HTML, SVG, JS déguisés) n'est jamais servi comme texte : octet-stream + attachment.
  const sur = ADMIS.has(typeStocke) && reel === typeStocke && (reel !== 'text/plain' || contenuActif(octets) === null);
  const type = sur ? typeStocke : 'application/octet-stream';
  const nom = nomSur(nomFichier);
  const disposition = integre && sur && AFFICHAGE_INTEGRE.has(type) ? 'inline' : 'attachment';
  return {
    'Content-Type': type === 'text/plain' ? 'text/plain; charset=utf-8' : type,
    'Content-Disposition': `${disposition}; filename="${nom.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nom)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Length': String(octets.length),
  };
}

export interface DemandeService {
  readonly depot: DepotObjets;
  readonly cle: string;
  /** Type enregistré à l'écriture ; n'est repris que s'il est admis et confirmé par les octets. */
  readonly typeStocke: string;
  readonly nomFichier?: string;
  /** Clé de données : présente = objet sensible, déchiffré avant service (DAT-14). */
  readonly cleChiffrement?: Uint8Array;
  /** Affichage intégré demandé : n'a d'effet que pour un type de `AFFICHAGE_INTEGRE` confirmé par les octets. */
  readonly integre?: boolean;
}

/**
 * CHEMIN RÉEL DE SERVICE des médias (DAT-11) : l'API lit l'objet dans la zone SERVIE (jamais en quarantaine) et
 * répond avec `entetesDeService`. Rien d'autre ne sert un média : pas d'URL de lecture présignée vers le
 * navigateur (Garage ne peut y poser ni nosniff ni la CSP ; voir `parametresLecture` pour le repli).
 */
export async function servirMedia(
  d: DemandeService,
): Promise<
  | { readonly statut: 200; readonly entetes: Record<string, string>; readonly corps: Uint8Array }
  | { readonly statut: 404 }
> {
  const brut = await d.depot.lire(d.cle);
  if (brut === null) return { statut: 404 };
  const corps = d.cleChiffrement ? dechiffrerObjet(brut, d.cleChiffrement, d.cle) : brut;
  return { statut: 200, entetes: entetesDeService(corps, d.typeStocke, d.nomFichier, d.integre === true), corps };
}

/**
 * Paramètres S3 à SIGNER dans une URL de lecture présignée, pour qu'un client qui lit directement (hors API)
 * reçoive un type inoffensif et une disposition de téléchargement, quoi que porte l'objet. Garage rend ces
 * deux en-têtes (éprouvé) ; il ne peut pas poser nosniff ni la CSP : l'URL de lecture n'est donc destinée
 * qu'aux téléchargements, jamais à l'affichage dans une page.
 */
export function parametresLecture(nomFichier?: string): Record<string, string> {
  const nom = nomSur(nomFichier);
  return {
    'response-content-type': 'application/octet-stream',
    'response-content-disposition': `attachment; filename="${nom.replace(/[^\x20-\x7e]/g, '_')}"`,
  };
}
