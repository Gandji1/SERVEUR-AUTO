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
  /(mot_?de_?passe|password|passwd|secret|token|jeton|cle_?privee|private_?key|api_?key|cle_?api|credential|identifiant_?secret)/i;

/** ADM-12 : masque toute valeur dont la clé désigne un secret, à toute profondeur, avant stockage. */
export function masquerSecrets(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(masquerSecrets);
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, MOTS_SECRETS.test(k) ? '[masqué]' : masquerSecrets(x)]),
  );
}

export function estNomDeSecret(nom: string): boolean {
  return MOTS_SECRETS.test(nom);
}
