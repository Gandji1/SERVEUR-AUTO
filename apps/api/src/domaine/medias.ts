/**
 * Contrôles des fichiers reçus (DAT-11, DAT-12). Fonctions pures : le même contrôle au dépôt, à l'API et au
 * panneau (INV-05). Le TYPE RÉEL est lu dans les octets, jamais dans le nom ni dans l'en-tête déclaré — un
 * envoi hostile déclare ce qu'il veut.
 *
 * DAT-11 : « les fichiers reçus ne sont jamais exécutés » se tient à deux niveaux. Ici, à l'entrée : un
 * exécutable est refusé quoi qu'il déclare. Et au service : les objets sont servis avec un type sûr et une
 * disposition de téléchargement, jamais interprétés (service-medias.ts). Les contrôles sont appliqués au dépôt
 * par depot-medias.ts, avant toute écriture, avec l'analyse antivirus (antivirus.ts).
 */

export type TypeMedia =
  | 'image/jpeg'
  | 'image/png'
  | 'image/gif'
  | 'image/webp'
  | 'application/pdf'
  | 'video/mp4'
  | 'video/webm'
  | 'text/plain';

/** Signatures d'octets des types admis, et des exécutables à refuser. */
const SIGNATURES: readonly {
  readonly type: TypeMedia;
  readonly octets: readonly number[];
  readonly decalage?: number;
}[] = [
  { type: 'image/jpeg', octets: [0xff, 0xd8, 0xff] },
  { type: 'image/png', octets: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { type: 'image/gif', octets: [0x47, 0x49, 0x46, 0x38] },
  { type: 'image/webp', octets: [0x57, 0x45, 0x42, 0x50], decalage: 8 },
  { type: 'application/pdf', octets: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { type: 'video/mp4', octets: [0x66, 0x74, 0x79, 0x70], decalage: 4 },
  { type: 'video/webm', octets: [0x1a, 0x45, 0xdf, 0xa3] },
];

/** Exécutables et scripts : refusés quel que soit le type déclaré (DAT-11). */
const EXECUTABLES: readonly { readonly nom: string; readonly octets: readonly number[] }[] = [
  { nom: 'ELF', octets: [0x7f, 0x45, 0x4c, 0x46] },
  { nom: 'Mach-O', octets: [0xcf, 0xfa, 0xed, 0xfe] },
  { nom: 'script', octets: [0x23, 0x21] }, // « #! »
  { nom: 'archive Java', octets: [0x50, 0x4b, 0x03, 0x04] },
];

const commence = (o: Uint8Array, s: readonly number[], decalage = 0): boolean =>
  o.length >= decalage + s.length && s.every((x, i) => o[decalage + i] === x);

/** Type réel lu dans les octets ; `null` si aucun type admis ne correspond. */
export function typeReel(octets: Uint8Array): TypeMedia | null {
  for (const s of SIGNATURES) if (commence(octets, s.octets, s.decalage)) return s.type;
  // Texte brut : aucun octet de contrôle hors tabulation, retour chariot et fin de ligne.
  if (octets.length > 0 && octets.every((b) => b >= 0x20 || b === 0x09 || b === 0x0a || b === 0x0d))
    return 'text/plain';
  return null;
}

/**
 * Exécutable Windows (PE) : « MZ » ne suffit pas (un texte « MZ-100 manuel » n'est pas un exécutable). L'en-tête DOS
 * porte à l'offset 0x3C (e_lfanew, entier 32 bits petit-boutiste) la position de la signature « PE\0\0 ».
 */
function estPe(o: Uint8Array): boolean {
  if (!commence(o, [0x4d, 0x5a]) || o.length < 0x40) return false;
  const pe = (o[0x3c] ?? 0) + (o[0x3d] ?? 0) * 0x100 + (o[0x3e] ?? 0) * 0x10000 + (o[0x3f] ?? 0) * 0x1000000;
  return commence(o, [0x50, 0x45, 0x00, 0x00], pe);
}

/** Nom d'un format exécutable reconnu dans les octets, `null` sinon. */
export function executable(octets: Uint8Array): string | null {
  if (estPe(octets)) return 'PE';
  for (const e of EXECUTABLES) if (commence(octets, e.octets)) return e.nom;
  return null;
}

/**
 * Contenu ACTIF déguisé en texte brut (DAT-11) : HTML, SVG, XML, JavaScript. Un navigateur qui sniffe, ou un
 * client qui ouvre le fichier, l'interpréterait ; « text/plain » n'est donc admis que pour du texte inerte.
 * Retourne la famille reconnue, `null` si le texte est inerte. Heuristique PRUDENTE (elle refuse dans le doute
 * sur les balises) : un texte légitime qui cite « <script> » est refusé, c'est le prix du refus par défaut.
 *
 * RÉDUCTION DE SURFACE SEULEMENT, JAMAIS UNE DÉFENSE : une liste de motifs se contourne (`alert(1)`,
 * `self["ale"+"rt"](1)`, `location="//x"`, `java&#x73;cript:`, concaténations…) et ne le sera jamais moins.
 * Ce qui garantit que le texte reçu n'est pas exécuté, c'est le service (service-medias.ts) : `text/plain` ou
 * octet-stream, `Content-Disposition: attachment`, `nosniff`, CSP `sandbox`, et une liste blanche des seuls
 * types d'images servis « inline ». Aucun raisonnement de sécurité ne doit s'appuyer sur cette fonction.
 */
export function contenuActif(octets: Uint8Array): string | null {
  const t = new TextDecoder('utf-8', { fatal: false }).decode(octets).replace(/^\uFEFF/, '');
  if (/<\s*(!doctype|html|head|body|svg|script|iframe|object|embed|style|link|meta|form|img|math|\?xml)\b/i.test(t))
    return 'HTML, SVG ou XML';
  if (/<\s*[a-z][a-z0-9-]*\b[^>]*\bon[a-z]+\s*=/i.test(t) || /\bjavascript\s*:/i.test(t)) return 'HTML, SVG ou XML';
  if (
    /^\s*(const|let|var)\s+[\w$]+\s*=|^\s*(async\s+)?function\s*[\w$]*\s*\(|^\s*(import|export)\s+(.+\sfrom\s|default\b|[{*])|\b(eval|require)\s*\(|\b(document|window|globalThis)\.[a-z]|=>\s*[{(]|^\s*\(function\b/im.test(
      t,
    )
  )
    return 'JavaScript';
  return null;
}

export interface Limites {
  /** DAT-12 : taille maximale d'un fichier. */
  readonly fichierOctets: number;
  /** DAT-12 : total déjà stocké et plafond de l'application. */
  readonly applicationUtiliseOctets: number;
  readonly applicationOctets: number;
  /** DAT-12 : total déjà stocké et plafond du locataire, toutes applications confondues. */
  readonly locataireUtiliseOctets: number;
  readonly locataireOctets: number;
  /** Types que l'application déclare accepter ; vide = tous les types admis de la plateforme. */
  readonly typesAdmis?: readonly TypeMedia[];
}

export type RefusEnvoi =
  | { readonly code: 'TYPE_INCONNU' }
  | { readonly code: 'TYPE_EXECUTABLE'; readonly format: string }
  | { readonly code: 'CONTENU_ACTIF'; readonly famille: string }
  | { readonly code: 'TYPE_NON_ADMIS'; readonly type: TypeMedia }
  | { readonly code: 'TYPE_DECLARE_FAUX'; readonly declare: string; readonly reel: TypeMedia }
  | { readonly code: 'FICHIER_TROP_GRAND'; readonly limite: number }
  | { readonly code: 'QUOTA_APPLICATION'; readonly limite: number }
  | { readonly code: 'QUOTA_LOCATAIRE'; readonly limite: number };

/**
 * Contrôle d'un envoi. Rend le type retenu, ou le refus — jamais une approximation : un refus porte son
 * motif, pour que l'usager sache quoi corriger.
 */
export function controlerEnvoi(
  octets: Uint8Array,
  typeDeclare: string,
  limites: Limites,
): { readonly type: TypeMedia } | { readonly refus: RefusEnvoi } {
  // L'exécutable d'abord : un fichier ELF qui se déclare image ne doit pas être jugé sur sa déclaration.
  const exe = executable(octets);
  if (exe !== null) return { refus: { code: 'TYPE_EXECUTABLE', format: exe } };
  const reel = typeReel(octets);
  if (reel === null) return { refus: { code: 'TYPE_INCONNU' } };
  if (reel === 'text/plain') {
    const actif = contenuActif(octets);
    if (actif !== null) return { refus: { code: 'CONTENU_ACTIF', famille: actif } };
  }
  const admis = limites.typesAdmis ?? [];
  if (admis.length > 0 && !admis.includes(reel)) return { refus: { code: 'TYPE_NON_ADMIS', type: reel } };
  // Le type déclaré doit correspondre au réel : sinon l'objet serait servi sous un type qui n'est pas le sien.
  if (typeDeclare !== reel) return { refus: { code: 'TYPE_DECLARE_FAUX', declare: typeDeclare, reel } };
  if (octets.length > limites.fichierOctets)
    return { refus: { code: 'FICHIER_TROP_GRAND', limite: limites.fichierOctets } };
  if (limites.applicationUtiliseOctets + octets.length > limites.applicationOctets)
    return { refus: { code: 'QUOTA_APPLICATION', limite: limites.applicationOctets } };
  if (limites.locataireUtiliseOctets + octets.length > limites.locataireOctets)
    return { refus: { code: 'QUOTA_LOCATAIRE', limite: limites.locataireOctets } };
  return { type: reel };
}

/** DAT-12 : âge au-delà duquel un envoi fractionné inachevé est abandonné, et un préfixe temporaire effacé. */
export const EXPIRATION_ENVOI_INACHEVE_H = 24;

/** Envois inachevés à abandonner : ceux commencés avant la limite. Fonction pure, essayée seulement sur des listes
 * fabriquées (tests/contracts) : elle n'a jamais été jouée sur Garage. Le nettoyage effectif sur Garage est assuré
 * par la règle de cycle de vie de compartiment (cycle-de-vie.ts, DAT-12), pas par cette fonction. */
export function envoisAAbandonner(
  envois: readonly { readonly cle: string; readonly identifiant: string; readonly debut: Date }[],
  maintenant: Date,
  expirationH = EXPIRATION_ENVOI_INACHEVE_H,
): { readonly cle: string; readonly identifiant: string }[] {
  const limite = maintenant.getTime() - expirationH * 3600_000;
  return envois.filter((e) => e.debut.getTime() <= limite).map((e) => ({ cle: e.cle, identifiant: e.identifiant }));
}
