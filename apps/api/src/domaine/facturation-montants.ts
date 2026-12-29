/**
 * FIN-01, FIN-02 — arithmétique monétaire EXACTE (entiers, jamais de flottant) : un montant est un nombre entier de
 * « plus petites unités » de la devise (décimales du paramétrage : 0 pour un franc CFA, 2 pour un euro). Un prix est
 * en millionièmes d'unité par unité de facturation. L'arrondi est celui de la moitié vers le haut, ligne par ligne
 * (valeur non fixée par le TDR : décision MOA, voir docs/suivi/coordination.md).
 */
export type Ressource = 'processeur' | 'memoire' | 'stockage' | 'trafic' | 'sauvegardes';
export const RESSOURCES: readonly Ressource[] = ['processeur', 'memoire', 'stockage', 'trafic', 'sauvegardes'];
export type UnitePrix = 'coeur_mois' | 'gio_mois' | 'gio';
export const UNITE_DE: Readonly<Record<Ressource, UnitePrix>> = {
  processeur: 'coeur_mois',
  memoire: 'gio_mois',
  stockage: 'gio_mois',
  trafic: 'gio',
  sauvegardes: 'gio_mois',
};
/** Grandeur mesurée (ADM-09) → ressource facturée. « sauvegardes » n'a aucune grandeur mesurée (non mesuré). */
export const RESSOURCE_DE_GRANDEUR = {
  processeur: 'processeur',
  memoire: 'memoire',
  stockage: 'stockage',
  trafic: 'trafic',
} as const satisfies Readonly<Record<string, Ressource>>;

const GIO = 1n << 30n;
const MILLION = 1_000_000n;

/** Quotient arrondi à la moitié supérieure (opérandes positifs). */
export function diviserArrondi(numerateur: bigint, denominateur: bigint): bigint {
  if (numerateur < 0n || denominateur <= 0n) throw new RangeError('opérandes positifs requis');
  return (2n * numerateur + denominateur) / (2n * denominateur);
}

const dix = (decimales: number): bigint => 10n ** BigInt(decimales);

/**
 * Montant hors taxes d'une ligne. `mesure` : millicœurs moyens (processeur), octets moyens (mémoire, stockage,
 * sauvegardes) ou octets cumulés (trafic). Exemple : 2 Gio moyens de mémoire à 5 000 000 µ/Gio-mois, 2 décimales
 * → 2 × 5 × 100 = 1 000.
 */
export function montantLigne(ressource: Ressource, mesure: bigint, prixMicro: bigint, decimales: number): bigint {
  const unites = ressource === 'processeur' ? 1000n : GIO;
  return diviserArrondi(mesure * prixMicro * dix(decimales), unites * MILLION);
}

export interface Taxe {
  readonly code: string;
  readonly libelle: string;
  /** Taux en points de base (1 900 = 19,00 %). */
  readonly taux_pb: number;
}
export interface TaxeCalculee extends Taxe {
  readonly base: number;
  readonly montant: number;
}

/** Chaque taxe s'applique au total hors taxes (aucune taxe sur taxe : à qualifier par le MOA, JUR-12). */
export function calculerTaxes(totalHt: bigint, taxes: readonly Taxe[]): TaxeCalculee[] {
  return taxes.map((t) => ({
    ...t,
    base: Number(totalHt),
    montant: Number(diviserArrondi(totalHt * BigInt(t.taux_pb), 10_000n)),
  }));
}

/** Formate un montant entier avec la virgule des décimales du paramétrage (« 1234,56 » → « 1234.56 »). */
export function formaterMontant(montant: number | bigint, decimales: number): string {
  const m = BigInt(montant);
  const signe = m < 0n ? '-' : '';
  const a = m < 0n ? -m : m;
  if (decimales === 0) return `${signe}${a.toString()}`;
  const s = a.toString().padStart(decimales + 1, '0');
  return `${signe}${s.slice(0, -decimales)}.${s.slice(-decimales)}`;
}
