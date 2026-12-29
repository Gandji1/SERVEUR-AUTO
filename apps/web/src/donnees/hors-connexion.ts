/**
 * Choix « hors connexion » côté écran (APP-17, CLI-30) : saisie du locataire ↔ corps de requête de l'API.
 * La table mode → niveau du manifeste n'est PAS ici : elle est unique, côté contrat et serveur
 * (contracts/src/hors-connexion-choix.ts) ; l'écran n'envoie que le mode lisible.
 */
export const MODES = ['desactive', 'lecture', 'lecture_ecriture_differee', 'ilot_local'] as const;
export type Mode = (typeof MODES)[number];

export interface ChoixApi {
  readonly mode: Mode;
  readonly routes?: readonly string[];
  readonly quotaMb?: number;
}
export interface ChoixSaisi {
  readonly mode: Mode;
  /** Une route par ligne ; vide = tout le site pour un site statique. */
  readonly routes: string;
  readonly quotaMb: string;
}

/** Défaut : désactivé tant que le locataire n'a pas choisi. */
export const CHOIX_DEFAUT: ChoixSaisi = { mode: 'desactive', routes: '', quotaMb: '' };

export const depuisApi = (c: ChoixApi): ChoixSaisi => ({
  mode: c.mode,
  routes: (c.routes ?? []).join('\n'),
  quotaMb: c.quotaMb === undefined ? '' : String(c.quotaMb),
});

export function versCorps(c: ChoixSaisi): ChoixApi {
  if (c.mode === 'desactive') return { mode: 'desactive' };
  const routes = c.routes
    .split('\n')
    .map((x) => x.trim())
    .filter((x) => x !== '');
  const quota = c.quotaMb.trim() === '' ? undefined : Number(c.quotaMb);
  return {
    mode: c.mode,
    ...(routes.length > 0 ? { routes } : {}),
    ...(quota !== undefined ? { quotaMb: quota } : {}),
  };
}
