/**
 * Dépôt d'un fichier reçu (DAT-11, DAT-12, DAT-14) : les contrôles purs de medias.ts sont APPLIQUÉS ici,
 * avant toute écriture. Un envoi refusé n'atteint jamais le dépôt (Garage). Ordre :
 *   1. type réel, taille, quotas (controlerEnvoi) ;
 *   2. analyse antivirus (refus par défaut si l'analyseur est indisponible) ;
 *   3. chiffrement applicatif si le fichier est sensible (DAT-14) ;
 *   4. écriture.
 * Les contrôles 1 et 2 portent sur le CLAIR, avant chiffrement : un fichier chiffré n'est ni typable ni analysable.
 */
import { analyserOuRefuser, type AnalyseurAntivirus } from './antivirus.js';
import { chiffrerObjet, dechiffrerObjet } from './chiffrement-objets.js';
import { controlerEnvoi, type Limites, type RefusEnvoi, type TypeMedia } from './medias.js';

export interface DepotObjets {
  deposer(cle: string, octets: Uint8Array, type: string): Promise<void>;
  lire(cle: string): Promise<Uint8Array | null>;
}

export type RefusDepot =
  | RefusEnvoi
  | { readonly code: 'VIRUS'; readonly signature: string }
  | { readonly code: 'ANALYSE_INDISPONIBLE'; readonly raison: string };

export interface DemandeDepot {
  readonly depot: DepotObjets;
  readonly analyseur: AnalyseurAntivirus | undefined;
  readonly cle: string;
  readonly octets: Uint8Array;
  readonly typeDeclare: string;
  readonly limites: Limites;
  /** Clé de données (32 octets) : présente = fichier sensible, chiffré avant écriture. */
  readonly cleChiffrement?: Uint8Array;
}

/**
 * Contrôles puis préparation, SANS écriture : rend les octets à écrire (chiffrés si sensible) et le type retenu.
 * Le chiffrement lie les octets à la clé d'objet `cle` (données authentifiées) : ils ne se déchiffrent qu'à cette clé.
 * Séparée de l'écriture pour que `promouvoir` n'écrive la clé servie qu'après confirmation du quota.
 */
export async function preparerDepot(
  d: Omit<DemandeDepot, 'depot'>,
): Promise<
  { readonly type: TypeMedia; readonly chiffre: boolean; readonly aEcrire: Uint8Array } | { readonly refus: RefusDepot }
> {
  const c = controlerEnvoi(d.octets, d.typeDeclare, d.limites);
  if ('refus' in c) return c;
  const a = await analyserOuRefuser(d.analyseur, d.octets);
  if (a.etat === 'infecte') return { refus: { code: 'VIRUS', signature: a.signature } };
  if (a.etat === 'indisponible') return { refus: { code: 'ANALYSE_INDISPONIBLE', raison: a.raison } };
  const chiffre = d.cleChiffrement !== undefined;
  const aEcrire = d.cleChiffrement ? chiffrerObjet(d.octets, d.cleChiffrement, d.cle) : d.octets;
  return { type: c.type, chiffre, aEcrire };
}

export async function deposerMedia(
  d: DemandeDepot,
): Promise<{ readonly type: TypeMedia; readonly chiffre: boolean } | { readonly refus: RefusDepot }> {
  const { depot, ...reste } = d;
  const p = await preparerDepot(reste);
  if ('refus' in p) return p;
  await depot.deposer(d.cle, p.aEcrire, p.type);
  return { type: p.type, chiffre: p.chiffre };
}

/** Relecture d'un objet ; déchiffré si une clé de données est fournie. `null` si l'objet n'existe pas. */
export async function lireMedia(
  depot: DepotObjets,
  cle: string,
  cleChiffrement?: Uint8Array,
): Promise<Uint8Array | null> {
  const o = await depot.lire(cle);
  if (o === null || !cleChiffrement) return o;
  return dechiffrerObjet(o, cleChiffrement, cle);
}
