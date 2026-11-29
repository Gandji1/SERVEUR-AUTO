import { controlerEtiquette, type RefusEtiquette } from './etiquette.js';

/**
 * DNS-02, DNS-17, DNS-18 et décision D1 : création d'une extension du réseau souverain (ex. `.bni`). Fonction
 * pure, partagée par l'API (refus) et le panneau (contrôle immédiat à la saisie) : une seule règle (INV-05).
 *
 * Refusées : une étiquette invalide ; une extension déléguée dans la racine publique (instantané IANA versionné,
 * contracts/racine-publique.txt, rafraîchi par le contrôle hebdomadaire E-13) ; un nom à usage spécial
 * (RFC 6761, 6762, 7686, 9476, `.internal` réservé par l'ICANN et utilisé par la plateforme, noms bloqués
 * pour collision par l'ICANN) ; une extension déjà créée. Une variante à une lettre d'une extension publique
 * n'est pas refusée : elle est signalée pour la charte (DNS-18 a).
 */
export const NOMS_SPECIAUX: ReadonlySet<string> = new Set([
  'test',
  'example',
  'invalid',
  'localhost',
  'local',
  'onion',
  'alt',
  'internal',
  'arpa',
  'corp',
  'home',
  'mail',
  'lan',
  'intranet',
  'private',
]);

export type RefusExtension = RefusEtiquette | 'RACINE_PUBLIQUE' | 'NOM_SPECIAL' | 'EXISTE_DEJA';

export interface VerdictExtension {
  readonly refus: RefusExtension | null;
  /** Extensions publiques à une lettre près (DNS-18 a) : à examiner, pas un refus. */
  readonly voisines: readonly string[];
}

/** Lit l'instantané IANA (une extension par ligne, en majuscules, lignes « # » ignorées). */
export function lireRacinePublique(texte: string): Set<string> {
  return new Set(
    texte
      .split('\n')
      .map((l) => l.trim().toLowerCase())
      .filter((l) => l !== '' && !l.startsWith('#')),
  );
}

function aUneLettrePres(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let ecarts = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++ecarts > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return ecarts + (a.length - i) + (b.length - j) <= 1;
}

export function controlerExtension(
  brute: string,
  publiques: ReadonlySet<string>,
  existantes: ReadonlySet<string> = new Set(),
): VerdictExtension {
  const nom = brute.trim().toLowerCase().replace(/^\./, '');
  const etiquette = controlerEtiquette(nom);
  if (etiquette !== null) return { refus: etiquette, voisines: [] };
  if (NOMS_SPECIAUX.has(nom)) return { refus: 'NOM_SPECIAL', voisines: [] };
  if (publiques.has(nom)) return { refus: 'RACINE_PUBLIQUE', voisines: [] };
  if (existantes.has(nom)) return { refus: 'EXISTE_DEJA', voisines: [] };
  return { refus: null, voisines: [...publiques].filter((p) => aUneLettrePres(nom, p)).sort() };
}

export const MESSAGES_REFUS_EXTENSION: Readonly<Record<RefusExtension, string>> = {
  LONGUEUR: 'de 2 à 63 caractères',
  CARACTERE: 'lettres minuscules, chiffres et tirets seulement',
  TIRET_BORD: 'pas de tiret au début ni à la fin',
  DOUBLE_TIRET: 'pas de double tiret',
  SANS_LETTRE: 'au moins une lettre',
  RESERVE: 'nom réservé',
  RACINE_PUBLIQUE: 'déjà déléguée dans la racine publique d’Internet : collision interdite (DNS-02)',
  NOM_SPECIAL: 'nom à usage spécial (localhost, test, internal…) : interdit',
  EXISTE_DEJA: 'cette extension existe déjà',
};
