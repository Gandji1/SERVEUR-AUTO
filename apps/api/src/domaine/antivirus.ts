/**
 * Port d'analyse antivirus (DAT-11, SEC-13, ADR-34 en brouillon). Le domaine ne connaît pas ClamAV : il
 * connaît ce contrat. L'adaptateur clamd est dans infra/clamd.ts.
 *
 * REFUS PAR DÉFAUT : un fichier qui n'a pas pu être analysé n'est pas un fichier sain. Analyseur absent,
 * injoignable, en erreur ou trop lent : l'envoi est refusé (code ANALYSE_INDISPONIBLE), jamais accepté « en
 * attendant ». Un antivirus tombé ne doit pas devenir une porte ouverte.
 */
export type ResultatAnalyse =
  | { readonly etat: 'sain' }
  | { readonly etat: 'infecte'; readonly signature: string }
  | { readonly etat: 'indisponible'; readonly raison: string };

export interface AnalyseurAntivirus {
  analyser(octets: Uint8Array): Promise<ResultatAnalyse>;
}

/** Analyseur par défaut quand aucun n'est configuré : tout est refusé, rien n'est jugé sain sans analyse. */
export const analyseurAbsent: AnalyseurAntivirus = {
  analyser: () => Promise.resolve({ etat: 'indisponible', raison: 'aucun analyseur configuré' }),
};

/** Analyse bornée : toute exception de l'analyseur vaut « indisponible », jamais « sain ». */
export async function analyserOuRefuser(
  analyseur: AnalyseurAntivirus | undefined,
  octets: Uint8Array,
): Promise<ResultatAnalyse> {
  try {
    const r = await (analyseur ?? analyseurAbsent).analyser(octets);
    // Une réponse hors contrat (valeur inconnue venue d'un adaptateur défaillant) ne vaut pas « sain ».
    switch (r.etat as string) {
      case 'sain':
      case 'infecte':
      case 'indisponible':
        return r;
      default:
        return { etat: 'indisponible', raison: 'réponse de l’analyseur hors contrat' };
    }
  } catch (e) {
    return { etat: 'indisponible', raison: e instanceof Error ? e.message : 'erreur de l’analyseur' };
  }
}
