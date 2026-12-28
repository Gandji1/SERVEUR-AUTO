/**
 * INF-10, AUT-06 (T3-07) : politique de délestage — fonctions pures (INV-05 : une seule règle, celle que le moteur applique).
 *
 * Ordre d'ARRÊT explicite (rang 1 = premier arrêté), reprise dans l'ordre INVERSE. Sous le seuil de réduction : seules les
 * charges non prioritaires (transcodage) sont réduites ; sous le seuil d'arrêt : arrêt ordonné de tous les services, les
 * essentiels (plan de contrôle, données, amorçage) toujours APRÈS tous les autres. À la reprise, aucune charge non
 * prioritaire ne démarre tant que l'énergie n'est pas revenue au-dessus du seuil de réduction + hystérésis (AUT-06 ; E-06 :
 * Or et plan de contrôle d'abord, donc les prioritaires reprennent plus tôt). Rien n'est supprimé : arrêter n'est pas effacer.
 * Les valeurs numériques (seuils, hystérésis, délai) viennent de la configuration : aucune valeur par défaut ici.
 */
import type { ClasseService } from './classes-service.js';

export type CategorieDelestage =
  'charge_non_prioritaire' | 'application' | 'passerelle' | 'plan_controle' | 'donnees' | 'amorcage';

/** Ordre de mise à l'arrêt des catégories : l'inverse du graphe de démarrage (E-06, TDR §19.2). */
export const PALIER: Readonly<Record<CategorieDelestage, number>> = {
  charge_non_prioritaire: 0,
  application: 1,
  passerelle: 2,
  plan_controle: 3,
  donnees: 4,
  amorcage: 5,
};
/** Services dont l'arrêt est réservé à la fin : jamais avant les autres. */
export const CATEGORIES_ESSENTIELLES: ReadonlySet<CategorieDelestage> = new Set([
  'plan_controle',
  'donnees',
  'amorcage',
]);
/** Statique d'abord, Or en dernier parmi les applications. */
const RANG_CLASSE: Readonly<Record<ClasseService, number>> = { statique: 0, bronze: 1, argent: 2, or: 3 };

export interface ServiceDelestage {
  service: string;
  categorie: CategorieDelestage;
  classe: ClasseService | null;
  prioritaire: boolean;
  /** Rang d'arrêt : 1 = premier arrêté. */
  rang: number;
  noeud: string;
  /** Services dont celui-ci dépend : arrêtés après lui, redémarrés avant lui. */
  dependDe: readonly string[];
}

export interface ConfigurationDelestage {
  seuilReduction: number;
  seuilArret: number;
  hysteresis: number;
  /** AUT-06 : délai entre deux démarrages. */
  delaiDemarrageMs: number;
}

export type Niveau = 0 | 1 | 2;

/** Violations de l'ordre configuré (liste vide : ordre admis). Le moteur refuse tout geste si elle n'est pas vide. */
export function verifierOrdre(ordre: readonly ServiceDelestage[]): string[] {
  const v: string[] = [];
  const parNom = new Map(ordre.map((s) => [s.service, s]));
  if (parNom.size !== ordre.length) v.push('SERVICE_EN_DOUBLE');
  if (new Set(ordre.map((s) => s.rang)).size !== ordre.length) v.push('RANG_EN_DOUBLE');
  const tri = [...ordre].sort((a, b) => a.rang - b.rang);
  for (let i = 1; i < tri.length; i++) {
    const a = tri[i - 1];
    const b = tri[i];
    if (a === undefined || b === undefined) continue;
    if (PALIER[a.categorie] > PALIER[b.categorie]) {
      v.push(
        CATEGORIES_ESSENTIELLES.has(a.categorie) && !CATEGORIES_ESSENTIELLES.has(b.categorie)
          ? `ESSENTIEL_AVANT_LES_AUTRES:${a.service}`
          : `PALIER_INVERSE:${a.service}>${b.service}`,
      );
    }
    if (
      a.categorie === 'application' &&
      b.categorie === 'application' &&
      a.classe !== null &&
      b.classe !== null &&
      RANG_CLASSE[a.classe] > RANG_CLASSE[b.classe]
    )
      v.push(`CLASSE_INVERSEE:${a.service}>${b.service}`);
  }
  for (const s of ordre) {
    if (CATEGORIES_ESSENTIELLES.has(s.categorie) && !s.prioritaire) v.push(`ESSENTIEL_NON_PRIORITAIRE:${s.service}`);
    if (s.categorie === 'application' && s.classe === 'or' && !s.prioritaire) v.push(`OR_NON_PRIORITAIRE:${s.service}`);
    for (const d of s.dependDe) {
      const dep = parNom.get(d);
      if (dep === undefined) v.push(`DEPENDANCE_INCONNUE:${s.service}->${d}`);
      // Arrêt dans l'ordre INVERSE des dépendances : le dépendant est arrêté avant ce dont il dépend.
      else if (dep.rang <= s.rang) v.push(`DEPENDANCE_ARRETEE_TROP_TOT:${s.service}->${d}`);
      else if (s.prioritaire && !dep.prioritaire) v.push(`PRIORITAIRE_DEPEND_NON_PRIORITAIRE:${s.service}->${d}`);
    }
  }
  return v;
}

/** Violations de la configuration numérique. */
export function verifierConfiguration(c: ConfigurationDelestage): string[] {
  const v: string[] = [];
  if (!(c.seuilArret > 0 && c.seuilArret < c.seuilReduction && c.seuilReduction <= 100)) v.push('SEUILS_INCOHERENTS');
  if (!(c.hysteresis >= 0 && c.hysteresis < 100)) v.push('HYSTERESIS_INVALIDE');
  if (c.seuilReduction + c.hysteresis > 100) v.push('REPRISE_INATTEIGNABLE');
  if (!Number.isInteger(c.delaiDemarrageMs) || c.delaiDemarrageMs < 1) v.push('DELAI_DEMARRAGE_INVALIDE');
  return v;
}

/**
 * Niveau de délestage voulu pour une charge de batterie, avec hystérésis (on ne redescend d'un niveau qu'au-dessus du
 * seuil + marge) : 0 normal, 1 charges non prioritaires réduites, 2 arrêt ordonné.
 */
export function niveauCible(charge: number, actuel: Niveau, c: ConfigurationDelestage): Niveau {
  if (charge < c.seuilArret) return 2;
  if (actuel === 2 && charge < c.seuilArret + c.hysteresis) return 2;
  if (charge < c.seuilReduction) return 1;
  if (actuel >= 1 && charge < c.seuilReduction + c.hysteresis) return 1;
  return 0;
}

/** Services à arrêter au niveau voulu, dans l'ordre d'arrêt (rang croissant), hors ceux déjà arrêtés. */
export function aArreter(
  ordre: readonly ServiceDelestage[],
  arretes: ReadonlySet<string>,
  niveau: Niveau,
): ServiceDelestage[] {
  if (niveau === 0) return [];
  return [...ordre]
    .filter((s) => !arretes.has(s.service) && (niveau === 2 || s.categorie === 'charge_non_prioritaire'))
    .sort((a, b) => a.rang - b.rang);
}

/**
 * AUT-06 : un service arrêté peut redémarrer si l'énergie le permet (prioritaire : niveau ≤ 1 ; non prioritaire : niveau 0)
 * et si tout ce dont il dépend tourne.
 */
export function peutRedemarrer(s: ServiceDelestage, arretes: ReadonlySet<string>, niveau: Niveau): boolean {
  if (niveau === 2 || (!s.prioritaire && niveau !== 0)) return false;
  return s.dependDe.every((d) => !arretes.has(d));
}

/** Services arrêtés, dans l'ordre de reprise : l'inverse de l'ordre d'arrêt (ce dont on dépend d'abord). */
export function ordreReprise(ordre: readonly ServiceDelestage[], arretes: ReadonlySet<string>): ServiceDelestage[] {
  return [...ordre].filter((s) => arretes.has(s.service)).sort((a, b) => b.rang - a.rang);
}
