import * as demonstration from './demonstration.js';

/**
 * T1-10 et docs/securite/verrouillage.md : les données fictives n'existent que dans la construction
 * « demonstration ». Ailleurs, la condition est constante à la construction : le module de démonstration est
 * retiré du paquet, et les écrans que le plan de contrôle ne sert pas encore restent vides (aucune donnée inventée).
 */
export const DEMONSTRATION = import.meta.env.MODE === 'demonstration';
export const APPLICATIONS: readonly demonstration.Application[] = DEMONSTRATION ? demonstration.APPLICATIONS : [];
export const DOMAINES: readonly demonstration.Domaine[] = DEMONSTRATION ? demonstration.DOMAINES : [];
export const NOEUDS: readonly demonstration.Noeud[] = DEMONSTRATION ? demonstration.NOEUDS : [];
export const fluxDemonstration = (recevoir: (m: string) => void): (() => void) | undefined =>
  DEMONSTRATION ? demonstration.sourceDemonstration(recevoir) : undefined;
