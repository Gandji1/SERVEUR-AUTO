/**
 * DNS-18 et DNS-19 (E-21 §2, E-07) : garde-fous contre l'hameçonnage des extensions alignées. Fonctions pures,
 * partagées par l'API (refus à la réservation) et le panneau (contrôle immédiat) : une seule règle (INV-05).
 *
 * « Notoire » : liste DATÉE. La source vivante est la table administrable `noms_notoires` (migration 0033) ; la
 * constante NOMS_NOTOIRES n'en est que l'AMORÇAGE, et un essai (noms-hameconnage.test.ts) vérifie qu'elle égale les
 * lignes d'amorçage de la table. Les fonctions ci-dessous exigent la liste en paramètre : aucune liste implicite.
 * « Proche » : distance de Damerau-Levenshtein (variante à
 * transpositions adjacentes) ≤ 1. « Confusable » : égal après repli de la table de confusions ASCII d'E-21 :
 * `0`/`o`, `1`/`l`/`i`, `rn`/`m`, `vv`/`w`. Les tirets sont ignorés pour la comparaison (`pay-pal` = `paypal`) :
 * lecture prudente d'« identique », ajoutée ici et signalée au MOA.
 */

export type CategorieNotoire = 'marque' | 'domaine_mondial' | 'banque' | 'administration';

export interface NomNotoire {
  readonly nom: string;
  readonly categorie: CategorieNotoire;
}

/** Date de la liste ci-dessous (AAAA-MM-JJ) : toute modification de la liste la met à jour. */
export const DATE_NOMS_NOTOIRES = '2026-12-12';

const n = (categorie: CategorieNotoire, ...noms: string[]): NomNotoire[] => noms.map((nom) => ({ nom, categorie }));

/**
 * Liste initiale d'AMORÇAGE (grandes marques, moyens de paiement, services publics courants) : elle sème la table
 * `noms_notoires` (migration 0033), SEULE liste vivante et administrable (`ajouterNomNotoire`, `retirerNomNotoire`,
 * audités). Elle n'est pas exhaustive ; toute modification ici met à jour DATE_NOMS_NOTOIRES et exige une nouvelle
 * migration d'amorçage, l'égalité avec la table étant testée.
 */
export const NOMS_NOTOIRES: readonly NomNotoire[] = [
  ...n(
    'marque',
    'google',
    'youtube',
    'facebook',
    'instagram',
    'whatsapp',
    'twitter',
    'linkedin',
    'tiktok',
    'telegram',
    'microsoft',
    'outlook',
    'apple',
    'icloud',
    'amazon',
    'netflix',
    'github',
    'yahoo',
    'mtn',
    'moov',
    'orange',
    'celtiis',
  ),
  ...n('banque', 'paypal', 'visa', 'mastercard', 'westernunion', 'moneygram', 'ecobank'),
  ...n('administration', 'gouv', 'impots', 'douane', 'police'),
  ...n('domaine_mondial', 'wikipedia', 'wikimedia', 'cloudflare', 'icann', 'iana'),
];

/** Extensions mondiales que les extensions alignées imitent (TDR §9.5, DNS-17). */
export const EXTENSIONS_IMITEES: ReadonlySet<string> = new Set(['com', 'net', 'org', 'info', 'biz', 'edu']);

/** Une extension est « alignée » si elle est à une lettre près d'une extension mondiale imitée (`nete`, `orga`). */
export function estExtensionAlignee(voisines: readonly string[]): boolean {
  return voisines.some((v) => EXTENSIONS_IMITEES.has(v));
}

/** Distance de Damerau-Levenshtein (insertion, suppression, substitution, transposition adjacente). */
export function distanceDamerauLevenshtein(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  const ligne0 = d[0];
  if (ligne0 === undefined) return 0;
  for (let j = 0; j <= b.length; j++) ligne0[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const ligne = d[i];
    const prec = d[i - 1];
    if (ligne === undefined || prec === undefined) continue;
    for (let j = 1; j <= b.length; j++) {
      const cout = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min((prec[j] ?? 0) + 1, (ligne[j - 1] ?? 0) + 1, (prec[j - 1] ?? 0) + cout);
      const prec2 = d[i - 2];
      if (prec2 !== undefined && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        v = Math.min(v, (prec2[j - 2] ?? 0) + 1);
      ligne[j] = v;
    }
  }
  return d[a.length]?.[b.length] ?? 0;
}

const sansTirets = (s: string): string => s.replaceAll('-', '');

/** Repli de la table de confusions ASCII (E-21 §2) : deux étiquettes confusables ont le même repli. */
export function replierConfusions(etiquette: string): string {
  return sansTirets(etiquette.toLowerCase())
    .replaceAll('rn', 'm')
    .replaceAll('vv', 'w')
    .replaceAll('0', 'o')
    .replaceAll(/[1i]/g, 'l');
}

export type RefusTrompeur = 'NOTOIRE_IDENTIQUE' | 'NOTOIRE_PROCHE' | 'NOTOIRE_CONFUSABLE' | 'EXTENSION_IMITEE';

export interface VerdictTrompeur {
  readonly refus: RefusTrompeur;
  /** Le nom notoire imité (pour le message au demandeur et la procédure de litige). */
  readonly notoire: string;
}

export const MESSAGES_REFUS_TROMPEUR: Readonly<Record<RefusTrompeur, string>> = {
  NOTOIRE_IDENTIQUE: 'identique à une marque ou à un domaine mondial notoire',
  NOTOIRE_PROCHE: 'distante d’une lettre d’une marque ou d’un domaine mondial notoire',
  NOTOIRE_CONFUSABLE: 'confondable (chiffres, lettres voisines) avec une marque ou un domaine mondial notoire',
  EXTENSION_IMITEE:
    'identique ou confondable avec une extension mondiale imitée (com, net, org…) : `x.com.nete` imite `x.com`',
};

/**
 * DNS-18 (a)/(c) : refus d'une étiquette identique, proche ou confusable avec un nom notoire, ou identique/confusable
 * avec une extension mondiale imitée (`com`, `net`, `org`… : sans cela `paypal.com.nete` se bâtirait sous un nom `com`).
 * S'applique à chaque étiquette d'un nom ET de ses sous-domaines sous une extension alignée. `null` : admise.
 * « Proche » se mesure sur la forme sans tirets ET sur la forme repliée par la table de confusions : `rnicrosofl`
 * (rn pour m, l pour t) est à une lettre de `microsoft` une fois les confusions repliées.
 */
export function controlerEtiquetteTrompeuse(etiquette: string, notoires: Iterable<string>): VerdictTrompeur | null {
  const e = etiquette.toLowerCase();
  const plat = sansTirets(e);
  const repli = replierConfusions(e);
  for (const x of EXTENSIONS_IMITEES)
    if (plat === x || repli === replierConfusions(x)) return { refus: 'EXTENSION_IMITEE', notoire: x };
  let proche: string | undefined;
  let confusable: string | undefined;
  let procheReplie: string | undefined;
  for (const nom of notoires) {
    if (e === nom || plat === sansTirets(nom)) return { refus: 'NOTOIRE_IDENTIQUE', notoire: nom };
    const repliNom = replierConfusions(nom);
    if (proche === undefined && distanceDamerauLevenshtein(plat, sansTirets(nom)) <= 1) proche = nom;
    if (confusable === undefined && repli === repliNom) confusable = nom;
    if (procheReplie === undefined && distanceDamerauLevenshtein(repli, repliNom) <= 1) procheReplie = nom;
  }
  if (proche !== undefined) return { refus: 'NOTOIRE_PROCHE', notoire: proche };
  if (confusable !== undefined) return { refus: 'NOTOIRE_CONFUSABLE', notoire: confusable };
  if (procheReplie !== undefined) return { refus: 'NOTOIRE_PROCHE', notoire: procheReplie };
  return null;
}

/**
 * DNS-18 (c)/(d) : noms notoires CONTENUS dans une étiquette qui n'est pas refusée (`paypal-connexion`, `apple-id`,
 * `impots-gouv`, `orangemoney`). Ce n'est PAS un refus : DNS-18 (a) ne refuse que l'identique et l'écart d'une
 * lettre, et `orange-bio-cotonou` ou `visa-voyages` peuvent être légitimes. C'est un signal à examiner par le support
 * (l'imitation d'un service tiers relève de (c) et de la sanction de la charte §5). Un nom notoire est « contenu »
 * s'il est un segment (séparé par des tirets) de l'étiquette, ou, pour un nom d'au moins 5 lettres, une sous-chaîne
 * de sa forme sans tirets ; les confusions sont repliées des deux côtés.
 */
export function nomsNotoiresContenus(etiquette: string, notoires: Iterable<string>): string[] {
  const e = etiquette.toLowerCase();
  const segments = new Set(e.split('-').map(replierConfusions));
  const replie = replierConfusions(e);
  const trouves: string[] = [];
  for (const nom of notoires) {
    const r = replierConfusions(nom);
    if (r === replie) continue; // identique ou confusable : déjà refusé par controlerEtiquetteTrompeuse
    if (segments.has(r) || (r.length >= 5 && replie.includes(r))) trouves.push(nom);
  }
  return trouves.sort();
}

/**
 * DNS-18 (d) : étiquettes DÉJÀ enregistrées proches (distance ≤ 1, tirets ignorés) ou confusables avec `etiquette`.
 * C'est une SURVEILLANCE (signalement à examiner), pas un refus : deux noms voisins peuvent légitimement coexister.
 * La comparaison porte sur les formes normalisées (sans tirets, confusions repliées) : `a-t-elier` ~ `atelier`,
 * `rnarnrna` ~ `mamma`. `inclureIdentique` : le même mot dans une AUTRE extension est l'imitation la plus directe.
 */
export function etiquettesProches(
  etiquette: string,
  existantes: Iterable<string>,
  options: { readonly inclureIdentique?: boolean } = {},
): string[] {
  const plat = sansTirets(etiquette);
  const repli = replierConfusions(etiquette);
  const trouvees = new Set<string>();
  for (const x of existantes) {
    if (x === etiquette && options.inclureIdentique !== true) continue;
    const repliX = replierConfusions(x);
    if (distanceDamerauLevenshtein(plat, sansTirets(x)) <= 1 || distanceDamerauLevenshtein(repli, repliX) <= 1)
      trouvees.add(x);
  }
  return [...trouvees].sort();
}

/**
 * DNS-18 (b), lu selon E-03 §5 : aucun certificat de l'autorité PUBLIQUE n'est demandé pour un NOM d'une extension
 * alignée (le certificat du domaine de contenus ne nomme pas ces extensions et n'est pas concerné). Rend `true`
 * quand la demande doit être refusée.
 */
export function certificatPublicInterdit(nomDns: string, extensionsAlignees: ReadonlySet<string>): boolean {
  const etiquettes = nomDns.trim().toLowerCase().replace(/\.$/, '').split('.');
  const extension = etiquettes[etiquettes.length - 1] ?? '';
  return extensionsAlignees.has(extension);
}
