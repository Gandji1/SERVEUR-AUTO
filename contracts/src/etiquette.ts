import { createHash } from 'node:crypto';

/**
 * Grammaire des étiquettes et des noms (TDR §9.2, corrigée par l'erratum E-21).
 * Le contrôle porte sur l'entrée brute : aucune conversion Unicode n'est faite avant (U+212A ne devient pas « k »).
 * Casse (TDR §9.2 « insensible, stockage en minuscules », E-21 §1 « octet hors [A-Za-z0-9-] refusé ») : les
 * majuscules ASCII sont ADMISES à la saisie et converties en minuscules par `normaliserEtiquette`, APRÈS le contrôle
 * des octets ; `controlerEtiquette` juge la forme stockée (minuscules).
 */
export const LONGUEUR_ETIQUETTE = { min: 2, max: 63 } as const;
export const LONGUEUR_NOM_MAX = 253;
export const LONGUEUR_ORIGINE_N0_MAX = 63;

export type RefusEtiquette = 'LONGUEUR' | 'CARACTERE' | 'TIRET_BORD' | 'DOUBLE_TIRET' | 'SANS_LETTRE' | 'RESERVE';

/**
 * Noms réservés à la plateforme, à toutes les extensions : AMORÇAGE de la table administrable `noms_reserves`
 * (migration 0033), pas la liste vivante. TDR §9.2 (www, admin, api, ns, ns1, ns2, dns, mail, smtp, root, localhost,
 * sonde, activer, support, securite, souverain), complétée par E-21 §1 (acces, id, compte, annuaire, portail,
 * registre, s3, ntfy, turn, wpad, autoconfig, _acme-challenge) et par les noms à usage spécial de la charte §4.
 * Un test compare cette liste au contenu de la table après migration : aucune dérive silencieuse.
 */
export const NOMS_RESERVES_AMORCAGE: readonly string[] = [
  ...['www', 'admin', 'api', 'ns', 'ns1', 'ns2', 'dns', 'mail', 'smtp', 'root', 'localhost'],
  ...['sonde', 'activer', 'support', 'securite', 'souverain'],
  ...['acces', 'id', 'compte', 'annuaire', 'portail', 'registre', 's3', 'ntfy', 'turn', 'wpad', 'autoconfig'],
  '_acme-challenge',
  ...['test', 'example', 'invalid', 'local', 'onion', 'internal', 'home', 'lan'],
];

const ASCII_PERMIS = /^[a-z0-9-]+$/;
const ASCII_SAISIE = /^[A-Za-z0-9-]*$/;

/**
 * Forme STOCKÉE d'une étiquette saisie : refus (null) de tout octet hors [A-Za-z0-9-] (contrôle AVANT conversion :
 * U+212A, « İ », « ß » ne deviennent jamais des lettres ASCII), puis minuscules ASCII. Ne juge pas la grammaire :
 * l'appelant passe le résultat à `controlerEtiquette`.
 */
export function normaliserEtiquette(brute: string): string | null {
  return ASCII_SAISIE.test(brute) ? brute.toLowerCase() : null;
}

export function controlerEtiquette(brute: string, reserves: ReadonlySet<string> = new Set()): RefusEtiquette | null {
  if (brute.length < LONGUEUR_ETIQUETTE.min || brute.length > LONGUEUR_ETIQUETTE.max) return 'LONGUEUR';
  if (!ASCII_PERMIS.test(brute)) return 'CARACTERE';
  if (brute.startsWith('-') || brute.endsWith('-')) return 'TIRET_BORD';
  if (brute.includes('--')) return 'DOUBLE_TIRET';
  if (!/[a-z]/.test(brute)) return 'SANS_LETTRE';
  if (reserves.has(brute)) return 'RESERVE';
  return null;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(octets: Uint8Array): string {
  let sortie = '';
  let tampon = 0;
  let bits = 0;
  for (const o of octets) {
    tampon = (tampon << 8) | o;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      sortie += BASE32.charAt((tampon >> bits) & 31);
    }
  }
  return sortie;
}

/**
 * Étiquette d'origine N0 (erratum E-01) : forme lisible (étiquettes jointes par « -- », génération suffixée
 * au-delà de 1) ; au-delà de 63 octets, origine de repli « h » + 26 caractères base32 de SHA-256(nom|génération).
 * Aucun nom n'est privé d'accès N0 (INV-09). Le repli ne contient jamais « -- » : pas de collision possible.
 */
export function origineN0(etiquettes: readonly string[], extension: string, generation: number): string | null {
  if (etiquettes.length === 0 || !Number.isInteger(generation) || generation < 1) return null;
  const forme = [...etiquettes, extension].join('--') + (generation > 1 ? `--g${String(generation)}` : '');
  if (forme.length <= LONGUEUR_ORIGINE_N0_MAX) return forme;
  const nom = [...etiquettes, extension].join('.');
  return `h${base32(
    createHash('sha256')
      .update(`${nom}|${String(generation)}`)
      .digest(),
  ).slice(0, 26)}`;
}

/** Longueur en octets d'un nom complet (ASCII), étiquettes et points compris. */
export function longueurNom(etiquettes: readonly string[], extension: string): number {
  return [...etiquettes, extension].join('.').length;
}
