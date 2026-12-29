import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { CLE_AUTORISEE, MASQUE, VALEURS_SECRETES, cleDesigneSecret, paireSecrete } from '@souverainnet/contracts';
import { canonique } from '../donnees/json.js';

/**
 * Paquet de diagnostic (back-office de maintenance, assistance par IA) : état et journaux récents, SANS aucun secret.
 *
 * Défense en trois couches, dans cet ordre :
 *  1. LISTE BLANCHE : chaque source ne choisit que des champs nommés (jamais `SELECT *`, jamais un objet entier) ;
 *  2. MASQUAGE structurel : toute clé qui désigne un secret (mêmes règles qu'ADM-12), toute clé hors du jeu de
 *     caractères admis, et toute valeur qui a la forme d'un secret connu sont remplacées par « [masqué] » ;
 *  3. MASQUAGE du texte : à l'intérieur d'une chaîne libre (message, URL, journal), chaque fragment qui a la forme d'un
 *     secret est remplacé sur place (jeton, clé privée, URL à identifiants, en-tête Authorization, paire clé=valeur).
 * Option : les adresses privées (RFC 1918, boucle locale, lien local, ULA IPv6) sont remplacées par « [adresse privée] ».
 * Le paquet est horodaté et porte l'empreinte SHA-256 de son contenu canonique.
 */
export const MASQUE_ADRESSE = '[adresse privée]';

/** Formes propres à la plateforme, en plus des formes d'ADM-12 (VALEURS_SECRETES) : jeton de poste, de secours. */
const FORMES_PLATEFORME: readonly RegExp[] = [
  /pst_[0-9a-f]{72}/gu,
  /sec_[0-9a-f]{64}/gu,
  /snk_[0-9a-f]{64,}/gu,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
  // En-tête ou paire « nom : valeur » dont le nom désigne un secret (texte libre : « password=hunter2 »).
  /\b(?:authorization|cookie|set-cookie|x-api-key|api[_-]?key|apikey|token|access[_-]?token|secret|client[_-]?secret|password|passwd|pwd|mot[_-]?de[_-]?passe|passphrase)\b\s*[:=]\s*(?:Bearer\s+|Basic\s+)?[^\s,;&"'}]+/giu,
];

const global = (r: RegExp): RegExp => new RegExp(r.source, r.flags.includes('g') ? r.flags : `${r.flags}g`);
const TOUTES_FORMES: readonly RegExp[] = [...FORMES_PLATEFORME, ...VALEURS_SECRETES.map(global)];

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6 = /(?<![0-9A-Za-z:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Za-z:])/g;

export function adressePrivee(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a = 0, b = 0] = ip.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (v === 6) {
    const m = ip.toLowerCase();
    const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(m)?.[1];
    if (v4 !== undefined) return adressePrivee(v4);
    return m === '::1' || m === '::' || /^f[cd][0-9a-f]{2}:/.test(m) || /^fe[89ab][0-9a-f]:/.test(m);
  }
  return false;
}

export interface OptionsDiagnostic {
  /** Remplace les adresses IP privées par « [adresse privée] » (partage hors du site). */
  readonly masquerAdressesPrivees: boolean;
}

export interface Compteur {
  masque: number;
}

/** Remplace, dans un texte libre, chaque fragment qui a la forme d'un secret (et, au choix, une adresse privée). */
export function purgerTexte(texte: string, o: OptionsDiagnostic, n: Compteur): string {
  let s = texte;
  for (const f of TOUTES_FORMES)
    s = s.replace(global(f), () => {
      n.masque++;
      return MASQUE;
    });
  if (o.masquerAdressesPrivees) {
    const remplacer = (m: string): string => {
      if (!adressePrivee(m)) return m;
      n.masque++;
      return MASQUE_ADRESSE;
    };
    s = s.replace(IPV4, remplacer).replace(IPV6, remplacer);
  }
  return s;
}

/**
 * Couches 2 et 3 sur une valeur quelconque. Une clé hors du jeu autorisé est ÉCARTÉE (jamais levée : un paquet partiel
 * vaut mieux que pas de paquet), une clé qui désigne un secret porte « [masqué] ».
 */
export function assainir(v: unknown, o: OptionsDiagnostic, n: Compteur): unknown {
  if (typeof v === 'string') return purgerTexte(v, o, n);
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map((x) => assainir(x, o, n));
  const sortie: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (!CLE_AUTORISEE.test(k)) {
      n.masque++;
      continue;
    }
    const cle = purgerTexte(k, o, { masque: 0 });
    if (cle !== k || cleDesigneSecret(k) || paireSecrete(k, x)) {
      // Une clé de secret ne garde que son nom ; la valeur disparaît, structure comprise.
      if (x !== MASQUE) n.masque++;
      sortie[k] = MASQUE;
      continue;
    }
    sortie[k] = assainir(x, o, n);
  }
  return sortie;
}

export interface SourceDiagnostic {
  readonly nom: string;
  readonly lire: () => Promise<unknown>;
}

export interface PaquetDiagnostic {
  readonly format: 'souverainnet-diagnostic/1';
  readonly genereLe: string;
  readonly adressesPriveesMasquees: boolean;
  /** Nombre de valeurs ou fragments masqués (information : un paquet sans masque n'est pas suspect). */
  readonly masque: number;
  readonly sources: Readonly<Record<string, unknown>>;
  /** Sources illisibles : nommées, jamais le détail de l'erreur (qui pourrait citer une valeur). */
  readonly erreurs: readonly string[];
}

export interface PaquetScelle {
  readonly paquet: PaquetDiagnostic;
  readonly empreinte: string;
  readonly octets: number;
  readonly contenu: string;
}

/** Empreinte du contenu canonique du paquet (clés triées) : `sha256:<hex>`. */
export const empreintePaquet = (p: PaquetDiagnostic): string =>
  `sha256:${createHash('sha256').update(canonique(p), 'utf8').digest('hex')}`;

/**
 * Assemble le paquet : lit chaque source, assainit, horodate, calcule l'empreinte. Le contenu sérialisé est lui-même
 * repassé au texte (dernière barrière) : si un secret survivait à la structure, il serait masqué ici.
 */
export async function assemblerDiagnostic(
  sources: readonly SourceDiagnostic[],
  o: OptionsDiagnostic,
  maintenant: Date,
): Promise<PaquetScelle> {
  const n: Compteur = { masque: 0 };
  const rendu: Record<string, unknown> = {};
  const erreurs: string[] = [];
  for (const s of sources) {
    try {
      rendu[s.nom] = assainir(await s.lire(), o, n);
    } catch {
      erreurs.push(s.nom);
    }
  }
  const brut: PaquetDiagnostic = {
    format: 'souverainnet-diagnostic/1',
    genereLe: maintenant.toISOString(),
    adressesPriveesMasquees: o.masquerAdressesPrivees,
    masque: 0,
    sources: rendu,
    erreurs,
  };
  // Dernière barrière : le JSON entier, chaîne par chaîne, après que les clés sont figées.
  const dernier = assainir(brut, o, n) as PaquetDiagnostic;
  const paquet: PaquetDiagnostic = { ...dernier, masque: n.masque };
  const contenu = JSON.stringify(paquet, null, 2);
  return { paquet, empreinte: empreintePaquet(paquet), octets: Buffer.byteLength(contenu, 'utf8'), contenu };
}
