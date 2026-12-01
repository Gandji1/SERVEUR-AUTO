/**
 * ADM-12 — règles de reconnaissance des secrets (source unique : API, contrats, panneau), jumelles de la
 * fonction SQL `sans_secret`
 * (apps/api/migrations/0001_socle.sql). Un test de propriétés vérifie que les deux implémentations rendent le
 * même verdict (tests/integration/secrets.test.ts). Toute modification se fait des deux côtés.
 *
 * 1. Une clé JSON est un identifiant ASCII (`^[A-Za-z0-9_.-]{1,64}$`) : ni homoglyphe, ni caractère invisible,
 *    ni espace — la reconnaissance des noms ne peut pas être déjouée par l'écriture.
 * 2. La clé est découpée en mots (camelCase, `_`, `.`, `-`). Elle désigne un secret si un mot est un nom de
 *    secret, si le dernier mot est une abréviation (pass, pwd, pw), ou si elle contient une locution
 *    (api key, private key, cle privee, cle api, mot de passe, client secret, access key).
 * 3. Exception typée : si le dernier mot nomme une métadonnée (id, ref, max, empreinte, expiration…), la clé ne
 *    désigne pas le secret lui-même — à condition que la valeur ait le type de cette métadonnée (un nombre pour
 *    `_max`, un UUID pour `_id`, une référence « schéma:chemin » pour `_ref`…). `password_id: "hunter2"` reste
 *    un secret.
 * 4. Une valeur (ou une clé) qui a la forme d'un secret connu l'est, quel que soit son nom.
 */
export const MASQUE = '[masqué]';

export const CLE_AUTORISEE = /^[A-Za-z0-9_.-]{1,64}$/;

export const NOMS_SECRETS: ReadonlySet<string> = new Set([
  'password',
  'passwords',
  'passwd',
  'passphrase',
  'passwort',
  'motdepasse',
  'mdp',
  'secret',
  'secrets',
  'token',
  'tokens',
  'jeton',
  'jetons',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'cookies',
  'bearer',
  'tsig',
  'apikey',
  'privatekey',
  'clepriv',
  'secrete',
  'secretes',
]);
export const ABREVIATIONS_FINALES: ReadonlySet<string> = new Set(['pass', 'pwd', 'pw']);
export const LOCUTIONS =
  /(^| )(api key|private key|cle privee|cle api|mot de passe|client secret|access key|pass word|pass phrase|encryption key|signing key|secret key|master key|auth key|cle secrete|cle de chiffrement|cle chiffrement|cle maitresse|cle de signature|cle signature)( |$)/;

type Genre = 'nombre' | 'uuid' | 'reference' | 'empreinte' | 'horodatage' | 'booleen' | 'portees';
export const METADONNEES: Readonly<Record<string, Genre>> = {
  id: 'uuid',
  ids: 'uuid',
  ref: 'reference',
  refs: 'reference',
  reference: 'reference',
  max: 'nombre',
  min: 'nombre',
  nombre: 'nombre',
  count: 'nombre',
  longueur: 'nombre',
  length: 'nombre',
  duree: 'nombre',
  seconde: 'nombre',
  secondes: 'nombre',
  minute: 'nombre',
  minutes: 'nombre',
  heure: 'nombre',
  heures: 'nombre',
  jour: 'nombre',
  jours: 'nombre',
  version: 'nombre',
  rotation: 'nombre',
  empreinte: 'empreinte',
  hash: 'empreinte',
  expire: 'horodatage',
  expiration: 'horodatage',
  consentement: 'booleen',
  actif: 'booleen',
  portees: 'portees',
  scopes: 'portees',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REFERENCE = /^(sops|vault|kms):[A-Za-z0-9_.-]+([/#][A-Za-z0-9_.-]+)+$/;
const EMPREINTE = /^(sha256:)?[0-9a-f]{64}$/;
const HORODATAGE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const PORTEE = /^[a-z]+:(lire|ecrire|gerer)$/;

/**
 * Formes reconnaissables (syntaxe commune à JavaScript et aux expressions de PostgreSQL). Les espaces sont
 * énumérés explicitement, Unicode compris : `\s` n'a pas le même sens dans les deux moteurs. Indicateur `u` :
 * les quantificateurs comptent des caractères (points de code), comme PostgreSQL.
 */
export const VALEURS_SECRETES: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/u,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u,
  /[Bb][Ee][Aa][Rr][Ee][Rr][\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]{16,}/u,
  /[Bb]asic[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+(?:[A-Za-z0-9+/]{4}){2,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![A-Za-z0-9+/=])/u,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/:@\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*:[^/@\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+@/u,
  /[?&](access_token|token|api_key|apikey|key|secret|password|passwd|sig|signature)=[^&#\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]{8,}/u,
  /(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}/u,
  /github_pat_[A-Za-z0-9_]{40,}/u,
  /glpat-[A-Za-z0-9_-]{20,}/u,
  /xox[abprs]-[A-Za-z0-9-]{10,}/u,
  /sk-[A-Za-z0-9_-]{20,}/u,
  /sk_(live|test)_[A-Za-z0-9]{16,}/u,
  /AIza[0-9A-Za-z_-]{35}/u,
  /AKIA[0-9A-Z]{16}/u,
  /AGE-SECRET-KEY-1[0-9A-Z]{50,}/u,
  /snk_[0-9a-f]{72}/u,
  /whsec_[A-Za-z0-9+/]{20,}/u,
  // CLU-04, E-20 : jetons d'inscription et identités d'agent des nœuds ; jetons d'amorçage k3s.
  /nod_(ins_)?[A-Za-z0-9_-]{43}/u,
  /K10[0-9a-f]{64}::[a-z0-9]{6}\.[a-z0-9]{16}/u,
];

export function motsDeCle(cle: string): string[] {
  return cle
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([A-Za-z])([0-9])/g, '$1_$2')
    .replace(/([0-9])([A-Za-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((m) => m !== '');
}

export function cleDesigneSecret(cle: string): boolean {
  const m = motsDeCle(cle);
  const dernier = m.at(-1);
  if (dernier === undefined) return false;
  if (m.some((x) => NOMS_SECRETS.has(x)) || ABREVIATIONS_FINALES.has(dernier)) return true;
  return LOCUTIONS.test(m.join(' '));
}

function aLeGenre(v: unknown, g: Genre): boolean {
  switch (g) {
    case 'nombre':
      return typeof v === 'number';
    case 'booleen':
      return typeof v === 'boolean';
    case 'uuid':
      return (
        (typeof v === 'string' && UUID.test(v)) ||
        (Array.isArray(v) && v.every((x) => typeof x === 'string' && UUID.test(x)))
      );
    case 'reference':
      return typeof v === 'string' && REFERENCE.test(v) && !valeurSecrete(v);
    case 'empreinte':
      return typeof v === 'string' && EMPREINTE.test(v);
    case 'horodatage':
      return typeof v === 'string' && HORODATAGE.test(v);
    case 'portees':
      return Array.isArray(v) && v.every((x) => typeof x === 'string' && PORTEE.test(x));
  }
}

/** Vrai si la paire (clé, valeur) porte un secret en clair. `[masqué]` n'en porte jamais. */
export function paireSecrete(cle: string, valeur: unknown): boolean {
  if (valeur === MASQUE || !cleDesigneSecret(cle)) return false;
  const genre = METADONNEES[motsDeCle(cle).at(-1) ?? ''];
  return genre === undefined || !aLeGenre(valeur, genre);
}

export const valeurSecrete = (s: string): boolean => VALEURS_SECRETES.some((r) => r.test(s));

export class CleRefusee extends Error {}

/**
 * ADM-12 : masque, avant stockage, toute valeur dont la paire porte un secret ou dont la forme en est un.
 * Une clé hors du jeu de caractères autorisé est une erreur de programmation : elle est refusée, pas masquée.
 */
export function masquerSecrets(v: unknown): unknown {
  if (typeof v === 'string') return valeurSecrete(v) ? MASQUE : v;
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(masquerSecrets);
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      if (!CLE_AUTORISEE.test(k) || valeurSecrete(k))
        throw new CleRefusee(`clé JSON refusée (ADM-12) : ${k.slice(0, 64)}`);
      return [k, paireSecrete(k, x) ? MASQUE : masquerSecrets(x)];
    }),
  );
}

/** Verdict complet sur un document JSON, jumeau de la fonction SQL `sans_secret`. */
export function sansSecret(v: unknown): boolean {
  if (typeof v === 'string') return !valeurSecrete(v);
  if (v === null || typeof v !== 'object') return true;
  if (Array.isArray(v)) return v.every(sansSecret);
  return Object.entries(v).every(
    ([k, x]) => CLE_AUTORISEE.test(k) && !valeurSecrete(k) && !paireSecrete(k, x) && sansSecret(x),
  );
}
