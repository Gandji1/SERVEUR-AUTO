import type pg from 'pg';
import { RESSOURCES, UNITE_DE, type Ressource, type UnitePrix } from './facturation-montants.js';
import { CLASSES, parametresEnVigueur, planEnVigueur, type Classe } from './facturation-tarifs.js';

/**
 * FIN-01 — tarifs EN VIGUEUR présentés à un client avant et après son inscription (portail, lecture seule). UNE seule source de
 * vérité (INV-05) : les plans publiés par le MOA dans « Facturation » ; AUCUN tarif par défaut n'est codé ici. Ne sortent ni
 * coût interne (modèles de coûts, coûts réels), ni plan d'une autre organisation (les plans sont ceux de la plateforme, les
 * mêmes pour tous), ni identifiant interne. Une classe sans plan en vigueur est dite telle : aucun montant n'est inventé.
 */
export interface LigneTarifPublique {
  readonly ressource: Ressource;
  readonly unite: UnitePrix;
  /** Montant décimal exact dans la devise (jamais un flottant), par unité de facturation. */
  readonly prix: string;
}
export interface TarifClasse {
  readonly classe: Classe;
  readonly enVigueur: boolean;
  readonly libelle?: string;
  readonly effetLe?: string;
  /** Vrai si toutes les lignes valent zéro : le client utilise gratuitement (facture à zéro émise normalement). */
  readonly gratuit?: boolean;
  readonly lignes?: readonly LigneTarifPublique[];
}
export interface TarifsPublics {
  /** Devise des paramètres de facturation en vigueur ; absente tant que le MOA ne les a pas publiés. */
  readonly devise: string | null;
  readonly classes: readonly TarifClasse[];
}

/** Millionièmes d'unité → décimal exact (« 1 », « 0.5 », « 0.000001 »). */
export function decimalDepuisMicro(micro: number): string {
  const n = BigInt(Math.trunc(micro));
  const entiere = n / 1_000_000n;
  const reste = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return reste === '' ? entiere.toString() : `${entiere.toString()}.${reste}`;
}

export async function tarifsPublics(pool: pg.Pool, instant: Date): Promise<TarifsPublics> {
  const params = await parametresEnVigueur(pool, instant);
  const classes: TarifClasse[] = [];
  for (const classe of CLASSES) {
    const plan = await planEnVigueur(pool, classe, instant);
    if (plan === null) {
      classes.push({ classe, enVigueur: false });
      continue;
    }
    const lignes = RESSOURCES.map((ressource) => ({
      ressource,
      unite: UNITE_DE[ressource],
      prix: decimalDepuisMicro(plan.prix[ressource]),
    }));
    classes.push({
      classe,
      enVigueur: true,
      libelle: plan.libelle,
      effetLe: plan.effetLe.toISOString(),
      gratuit: lignes.every((l) => l.prix === '0'),
      lignes,
    });
  }
  return { devise: params?.devise ?? null, classes };
}
