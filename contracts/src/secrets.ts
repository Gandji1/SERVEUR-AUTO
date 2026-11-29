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
]);
export const ABREVIATIONS_FINALES: ReadonlySet<string> = new Set(['pass', 'pwd', 'pw']);
export const LOCUTIONS = /(^| )(api key|private key|cle privee|cle api|mot de passe|client secret|access key)( |$)/;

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
const REFERENCE = /^[a-z][a-z0-9+.-]{0,15}:[A-Za-z0-9/_.#-]{1,255}$/;
const EMPREINTE = /^(sha256:)?([0-9a-f]{64}|[A-Za-z0-9+/_-]{43}=?)$/;
const HORODATAGE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const PORTEE = /^[a-z]+:(lire|ecrire|gerer)$/;

/** Formes reconnaissables (syntaxe commune à JavaScript et aux expressions de PostgreSQL). */
export const VALEURS_SECRETES: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /[Bb][Ee][Aa][Rr][Ee][Rr]\s+\S{16,}/,
  /Basic\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/,
  /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/,
  /(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{40,}/,
  /glpat-[A-Za-z0-9_-]{20,}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /AGE-SECRET-KEY-1[0-9A-Z]{50,}/,
  /snk_[0-9a-f]{72}/,
  /whsec_[A-Za-z0-9+/]{20,}/,
];

export function motsDeCle(cle: string): string[] {
  return cle
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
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
