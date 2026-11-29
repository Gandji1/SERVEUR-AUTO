/** JSON canonique (clés triées, récursif) : empreintes indépendantes de l'ordre des clés (E-22). */
export function canonique(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonique).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonique(o[k])}`)
    .join(',')}}`;
}

const MOTS_SECRETS =
  /(mot_?de_?passe|password|passwd|secret|token|jeton|cle_?privee|private_?key|api_?key|cle_?api|credential|authorization|cookie|tsig|signature_?cle|bearer)/i;

/** Valeurs reconnaissables comme secrets quel que soit leur nom de clé. */
const VALEURS_SECRETES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /\bBearer\s+\S{16,}/i,
  /\b(gh[pousr]_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,})\b/,
  /\bAGE-SECRET-KEY-1[0-9A-Z]{50,}\b/,
];

/** ADM-12 : masque, avant stockage, toute valeur dont la clé désigne un secret ou dont la forme en est un. */
export function masquerSecrets(v: unknown): unknown {
  if (typeof v === 'string') return VALEURS_SECRETES.some((m) => m.test(v)) ? '[masqué]' : v;
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(masquerSecrets);
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, MOTS_SECRETS.test(k) ? '[masqué]' : masquerSecrets(x)]),
  );
}

export function estNomDeSecret(nom: string): boolean {
  return MOTS_SECRETS.test(nom);
}
