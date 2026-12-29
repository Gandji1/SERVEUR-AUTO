import { ErreurMetier } from './erreurs.js';
import type { Classe } from './facturation-tarifs.js';

/**
 * JUR-07 — gabarit du contrat d'hébergement (docs/juridique/gabarit-contrat-hebergement.md).
 *
 * Deux sortes de champs :
 *  - AUTOMATIQUES : l'engagement de service (annexe A) est GÉNÉRÉ depuis `ENGAGEMENTS_CLASSE`, recopie du tableau §8.5
 *    du TDR (un test compare cette table au TDR lui-même) : le contrat ne peut pas promettre autre chose que le §8.5 ;
 *  - À FOURNIR : tout le reste est une décision du MOA ou du juriste (droit, juridiction, durée, responsabilité…),
 *    sans valeur par défaut. `rendreContrat` refuse (409) tant qu'un champ manque ou reste vide : aucun contrat n'est
 *    produit avec un trou, et une valeur inconnue (faute de frappe) est refusée aussi. Ce n'est pas un avis juridique.
 */
export interface EngagementClasse {
  readonly instances: string;
  readonly base: string;
  readonly rtoPerteNoeud: string;
  readonly rpoPerteNoeud: string;
  readonly disponibilite: string;
  readonly interruptionTolereeMois: string;
  readonly copieSecondeRegion: string;
}
/** Recopie du tableau §8.5 « Classes de service » du TDR. */
export const ENGAGEMENTS_CLASSE: Readonly<Record<Classe, EngagementClasse>> = {
  statique: {
    instances: 'Mutualisées',
    base: 'Aucune',
    rtoPerteNoeud: '≤ 60 s',
    rpoPerteNoeud: '0',
    disponibilite: '99,5 %',
    interruptionTolereeMois: '3 h 36',
    copieSecondeRegion: 'Selon politique',
  },
  bronze: {
    instances: '1',
    base: 'Mutualisée',
    rtoPerteNoeud: '≤ 5 min',
    rpoPerteNoeud: '0',
    disponibilite: '99,0 %',
    interruptionTolereeMois: '7 h 12',
    copieSecondeRegion: 'Non',
  },
  argent: {
    instances: '2',
    base: 'Mutualisée',
    rtoPerteNoeud: '≤ 60 s',
    rpoPerteNoeud: '0',
    disponibilite: '99,5 %',
    interruptionTolereeMois: '3 h 36',
    copieSecondeRegion: 'Option',
  },
  or: {
    instances: '3',
    base: 'Dédiée',
    rtoPerteNoeud: '≤ 30 s',
    rpoPerteNoeud: '0',
    disponibilite: '99,5 %',
    interruptionTolereeMois: '3 h 36',
    copieSecondeRegion: 'Oui (profil P3)',
  },
};

const ORDRE: readonly Classe[] = ['statique', 'bronze', 'argent', 'or'];

export function tableauEngagements(): string {
  const l = (titre: string, f: (e: EngagementClasse) => string): string =>
    `| ${titre} | ${ORDRE.map((c) => f(ENGAGEMENTS_CLASSE[c])).join(' | ')} |`;
  return [
    '| Propriété | Statique | Bronze | Argent | Or |',
    '|---|---|---|---|---|',
    l('Instances applicatives', (e) => e.instances),
    l('Base', (e) => e.base),
    l('RTO, perte d’un nœud', (e) => e.rtoPerteNoeud),
    l('RPO, perte d’un nœud', (e) => e.rpoPerteNoeud),
    l('Disponibilité mensuelle visée, une région', (e) => e.disponibilite),
    l('Interruption mensuelle tolérée (30 j)', (e) => e.interruptionTolereeMois),
    l('Copie vers une seconde région', (e) => e.copieSecondeRegion),
  ].join('\n');
}

const AUTOMATIQUES = ['ENGAGEMENTS_DE_SERVICE'] as const;
const MOTIF = /\{\{([A-Z][A-Z0-9_]*)\}\}/g;

/** Champs du gabarit, dans l'ordre de première apparition, sans doublon. */
export function champsDuGabarit(gabarit: string): string[] {
  return [...new Set([...gabarit.matchAll(MOTIF)].map((m) => m[1] as string))];
}
export const champsAFournir = (gabarit: string): string[] =>
  champsDuGabarit(gabarit).filter((c) => !(AUTOMATIQUES as readonly string[]).includes(c));

export function rendreContrat(gabarit: string, valeurs: Readonly<Record<string, string>>): string {
  const attendus = champsAFournir(gabarit);
  const manquants = attendus.filter((c) => (valeurs[c] ?? '').trim() === '');
  const inconnus = Object.keys(valeurs).filter((k) => !attendus.includes(k));
  if (manquants.length > 0 || inconnus.length > 0)
    throw new ErreurMetier(
      'CONTRACT_FIELDS_INVALID',
      409,
      'contrat non produit : champs manquants ou inconnus (décisions du MOA ou du juriste)',
      [
        ...manquants.map((c) => ({ chemin: c, code: 'MISSING' })),
        ...inconnus.map((c) => ({ chemin: c, code: 'UNKNOWN' })),
      ],
    );
  for (const [k, v] of Object.entries(valeurs))
    if (v.length > 2000 || v.includes('{{'))
      throw new ErreurMetier('CONTRACT_FIELDS_INVALID', 409, 'valeur de champ invalide', [
        { chemin: k, code: 'INVALID' },
      ]);
  return gabarit.replace(MOTIF, (_m, nom: string) =>
    nom === 'ENGAGEMENTS_DE_SERVICE' ? tableauEngagements() : (valeurs[nom] ?? ''),
  );
}
