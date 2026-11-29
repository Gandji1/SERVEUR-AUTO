import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ErreurMetier } from '../domaine/erreurs.js';
import { canonique } from '../donnees/json.js';

/**
 * API-03 et E-22 : pagination par curseur opaque, signé (HMAC-SHA-256), lié au filtre, au tri et à l'appelant,
 * et daté. Un curseur altéré, expiré, d'un autre appelant, d'un autre filtre ou d'un autre tri : 400.
 * Le curseur ne contient que des empreintes du principal et du filtre, jamais leurs valeurs.
 */
export interface TrousseauCurseurs {
  /** Clé de signature courante ; ≥ 32 octets (secret du déploiement, SOPS). */
  readonly courante: { readonly id: string; readonly cle: Buffer };
  /** Clés précédentes encore acceptées en lecture pendant une rotation. */
  readonly precedentes?: readonly { readonly id: string; readonly cle: Buffer }[];
}

export interface LienCurseur {
  readonly principal: string;
  readonly filtre: Readonly<Record<string, unknown>>;
  readonly tri: string;
}

export const DUREE_CURSEUR_S = 24 * 3600;

const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64url');
const empreinte = (v: unknown): string => createHash('sha256').update(canonique(v)).digest('base64url').slice(0, 22);
const mac = (cle: Buffer, donnees: string): Buffer => createHmac('sha256', cle).update(donnees).digest();

export function controlerTrousseau(t: TrousseauCurseurs): void {
  for (const k of [t.courante, ...(t.precedentes ?? [])]) {
    if (!/^[a-z0-9]{1,16}$/.test(k.id)) throw new Error('identifiant de clé de curseur invalide');
    if (k.cle.length < 32) throw new Error('clé de curseur trop courte (32 octets au moins)');
  }
}

const invalide = (): ErreurMetier =>
  new ErreurMetier('CURSOR_INVALID', 400, 'curseur invalide, expiré ou d’une autre requête');

export function signerCurseur(
  t: TrousseauCurseurs,
  lien: LienCurseur,
  position: readonly (string | number)[],
  maintenant = Date.now(),
): string {
  const charge = b64(
    JSON.stringify({
      p: empreinte(lien.principal),
      f: empreinte(lien.filtre),
      t: lien.tri,
      x: position,
      e: Math.floor(maintenant / 1000) + DUREE_CURSEUR_S,
    }),
  );
  const tete = `v1.${t.courante.id}.${charge}`;
  return `${tete}.${b64(mac(t.courante.cle, tete))}`;
}

export function lireCurseur(
  t: TrousseauCurseurs,
  curseur: string,
  lien: LienCurseur,
  maintenant = Date.now(),
): (string | number)[] {
  if (curseur.length > 1024) throw invalide();
  const parties = curseur.split('.');
  if (parties.length !== 4 || parties[0] !== 'v1') throw invalide();
  const [, kid, charge, signature] = parties as [string, string, string, string];
  const cle = [t.courante, ...(t.precedentes ?? [])].find((k) => k.id === kid)?.cle;
  if (cle === undefined) throw invalide();
  const attendu = mac(cle, `v1.${kid}.${charge}`);
  const recu = Buffer.from(signature, 'base64url');
  if (recu.length !== attendu.length || !timingSafeEqual(recu, attendu)) throw invalide();
  let d: unknown;
  try {
    d = JSON.parse(Buffer.from(charge, 'base64url').toString('utf8'));
  } catch {
    throw invalide();
  }
  const o = d as { p?: unknown; f?: unknown; t?: unknown; x?: unknown; e?: unknown };
  if (
    o.p !== empreinte(lien.principal) ||
    o.f !== empreinte(lien.filtre) ||
    o.t !== lien.tri ||
    typeof o.e !== 'number' ||
    o.e < Math.floor(maintenant / 1000) ||
    !Array.isArray(o.x) ||
    !o.x.every((v) => typeof v === 'string' || typeof v === 'number')
  )
    throw invalide();
  return o.x;
}

/** API-03 : horodatage ISO 8601 en UTC, précision milliseconde, suffixe Z (ADM-11). */
export function horodatage(d: Date): string {
  if (Number.isNaN(d.getTime())) throw new Error('date invalide');
  return d.toISOString();
}

export type Requete = Readonly<Record<string, unknown>>;

/** Validateur d'un filtre : renvoie la valeur normalisée, ou undefined si elle est refusée. */
export type Filtre = (brut: string) => string | number | boolean | undefined;

export const filtres = {
  parmi:
    (...valeurs: readonly string[]): Filtre =>
    (b) =>
      valeurs.includes(b) ? b : undefined,
  uuid: (): Filtre => (b) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(b) ? b : undefined,
  motif:
    (re: RegExp): Filtre =>
    (b) =>
      re.test(b) ? b : undefined,
  horodatage: (): Filtre => (b) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(b) && !Number.isNaN(Date.parse(b))
      ? new Date(b).toISOString()
      : undefined,
} as const;

export interface DemandePage {
  readonly limite: number;
  readonly filtre: Readonly<Record<string, string | number | boolean>>;
  readonly position: (string | number)[] | undefined;
}

/**
 * API-03 : filtres explicites — tout paramètre non déclaré est refusé (400 FILTER_UNKNOWN), toute valeur hors
 * domaine aussi (400 VALIDATION_FAILED), un paramètre répété également. `limite` : 1 à 200, 50 par défaut.
 */
export function lirePage(
  requete: Requete,
  declares: Readonly<Record<string, Filtre>>,
  t: TrousseauCurseurs,
  principal: string,
  tri: string,
  maintenant = Date.now(),
): DemandePage {
  const filtre: Record<string, string | number | boolean> = {};
  const erreurs: { chemin: string; code: string; message?: string }[] = [];
  let limite = 50;
  let curseur: string | undefined;
  for (const [nom, brut] of Object.entries(requete)) {
    if (typeof brut !== 'string') {
      erreurs.push({ chemin: nom, code: 'REPEATED_OR_MALFORMED', message: 'paramètre répété ou mal formé' });
      continue;
    }
    if (nom === 'curseur') curseur = brut;
    else if (nom === 'limite') {
      const n = /^\d{1,3}$/.test(brut) ? Number(brut) : NaN;
      if (!(n >= 1 && n <= 200)) erreurs.push({ chemin: nom, code: 'OUT_OF_RANGE', message: 'entre 1 et 200' });
      else limite = n;
    } else {
      const valider = Object.hasOwn(declares, nom) ? declares[nom] : undefined;
      if (valider === undefined)
        throw new ErreurMetier('FILTER_UNKNOWN', 400, `filtre non pris en charge : ${nom.slice(0, 64)}`);
      const v = valider(brut);
      if (v === undefined) erreurs.push({ chemin: nom, code: 'INVALID_VALUE' });
      else filtre[nom] = v;
    }
  }
  if (erreurs.length > 0) throw new ErreurMetier('VALIDATION_FAILED', 400, 'paramètres invalides', erreurs);
  const lien = { principal, filtre, tri };
  return { limite, filtre, position: curseur === undefined ? undefined : lireCurseur(t, curseur, lien, maintenant) };
}

/**
 * Construit la page : la requête SQL lit `limite + 1` lignes triées ; la ligne en trop prouve qu'une page suit,
 * et le curseur porte la position de la dernière ligne rendue (pagination par clé, stable sous insertion).
 */
export function construirePage<L, S>(
  lignes: readonly L[],
  demande: DemandePage,
  t: TrousseauCurseurs,
  principal: string,
  tri: string,
  position: (l: L) => (string | number)[],
  serialiser: (l: L) => S,
  maintenant = Date.now(),
): { elements: S[]; suivant: string | null } {
  const rendues = lignes.slice(0, demande.limite);
  const derniere = rendues.at(-1);
  const suivant =
    lignes.length > demande.limite && derniere !== undefined
      ? signerCurseur(t, { principal, filtre: demande.filtre, tri }, position(derniere), maintenant)
      : null;
  return { elements: rendues.map(serialiser), suivant };
}
