import { cleDesigneSecret } from './secrets.js';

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

export { masquerSecrets } from './secrets.js';

/** ADM-12 : nom (de colonne ou de champ) qui désigne un secret ; mêmes règles que les clés JSON. */
export function estNomDeSecret(nom: string): boolean {
  return cleDesigneSecret(nom);
}
