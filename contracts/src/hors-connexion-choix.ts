/**
 * Le CHOIX du locataire « mon site s'ouvre-t-il sans Internet ? » (décision du MOA du 2026-12-29), au déploiement.
 *
 * Une seule option, `horsConnexion`, à quatre valeurs lisibles ; UNE seule table de correspondance vers le bloc
 * `spec.offline` du manifeste (APP-17, CLI-30). Aucune logique n'est dupliquée : le portail, la console, le client
 * `souverain-agent`, les routes de dépôt et les modèles de sites s'appuient sur ce fichier. Le résultat est validé par
 * le schéma existant du manifeste (`validerManifeste`) ; les valeurs par défaut (100 Mo, 35 jours…) restent celles de
 * hors-connexion.ts.
 *
 *   desactive                  niveau `aucun` : aucun service worker, rien en cache (défaut)
 *   lecture                    niveau L : le site déclaré s'ouvre sans Internet après une première visite en ligne
 *   lecture_ecriture_differee  niveau A : comme L, plus les écritures différées (SDK de synchronisation)
 *   ilot_local                 niveau N : îlot local (T4-08, NON LIVRÉ : refus clair)
 */
import {
  cheminSur,
  motifValide,
  QUOTA_MAX_MO,
  SDK_SYNCHRONISATION,
  type BlocOffline,
  type NiveauHorsConnexion,
} from './hors-connexion.js';

export const MODES_HORS_CONNEXION = ['desactive', 'lecture', 'lecture_ecriture_differee', 'ilot_local'] as const;
export type ModeHorsConnexion = (typeof MODES_HORS_CONNEXION)[number];

/** LA table de correspondance (la seule) : mode choisi par le locataire → niveau du manifeste. */
export const NIVEAU_DU_MODE: Readonly<Record<ModeHorsConnexion, NiveauHorsConnexion>> = {
  desactive: 'aucun',
  lecture: 'L',
  lecture_ecriture_differee: 'A',
  ilot_local: 'N',
};

/** Valeur par défaut du choix : DÉSACTIVÉ tant que le MOA n'a pas décidé du contraire (coordination.md). */
export const MODE_PAR_DEFAUT: ModeHorsConnexion = 'desactive';

/** T4-08 (îlot local) n'est pas livré : le mode `ilot_local` est refusé avec un message clair, jamais simulé. */
export const ILOT_LOCAL_LIVRE = false;

/** Pour un site statique, « tout le site » : le motif `/*` couvre chaque chemin du site. */
export const ROUTES_SITE_ENTIER: readonly string[] = ['/*'];

export interface ChoixHorsConnexion {
  readonly mode: ModeHorsConnexion;
  /** Motifs de chemin (`/catalogue`, `/produit/*`). Absent : tout le site pour un site statique, sinon liste obligatoire. */
  readonly routes?: readonly string[];
  /** Quota en Mo (1 à 1024) ; absent : 100 Mo (CLI-22). */
  readonly quotaMb?: number;
}

export type RefusChoix =
  'OFFLINE_CHOICE_INVALID' | 'OFFLINE_ISLAND_NOT_DELIVERED' | 'OFFLINE_ROUTES_REQUIRED' | 'OFFLINE_CHOICE_INCOHERENT';

export type ResultatChoix<T> =
  | { readonly ok: true; readonly valeur: T }
  | { readonly ok: false; readonly code: RefusChoix; readonly statut: 400 | 422 | 501; readonly message: string };

const refus = (code: RefusChoix, statut: 400 | 422 | 501, message: string): ResultatChoix<never> => ({
  ok: false,
  code,
  statut,
  message,
});

const MAX_ROUTES = 200;

/** Forme du choix reçu (corps de requête, option de la ligne de commande, formulaire) : rien n'est présumé. */
export function validerChoix(brut: unknown): ResultatChoix<ChoixHorsConnexion> {
  if (typeof brut !== 'object' || brut === null || Array.isArray(brut))
    return refus('OFFLINE_CHOICE_INVALID', 400, 'horsConnexion : objet attendu { mode, routes?, quotaMb? }');
  const o = brut as Record<string, unknown>;
  const inconnue = Object.keys(o).find((k) => !['mode', 'routes', 'quotaMb'].includes(k));
  if (inconnue !== undefined)
    return refus('OFFLINE_CHOICE_INVALID', 400, `horsConnexion : champ inconnu « ${inconnue.slice(0, 40)} »`);
  const mode = o['mode'];
  if (typeof mode !== 'string' || !(MODES_HORS_CONNEXION as readonly string[]).includes(mode))
    return refus(
      'OFFLINE_CHOICE_INVALID',
      400,
      `horsConnexion.mode : une valeur parmi ${MODES_HORS_CONNEXION.join(', ')}`,
    );
  let routes: string[] | undefined;
  if (o['routes'] !== undefined) {
    const r = o['routes'];
    if (
      !Array.isArray(r) ||
      r.length === 0 ||
      r.length > MAX_ROUTES ||
      !r.every((m) => typeof m === 'string' && motifValide(m) && cheminSur(m.replace(/\*$/, '')))
    )
      return refus(
        'OFFLINE_CHOICE_INVALID',
        400,
        `horsConnexion.routes : 1 à ${String(MAX_ROUTES)} motifs de chemin valides (/page, /dossier/*)`,
      );
    routes = [...new Set(r as string[])];
  }
  let quotaMb: number | undefined;
  if (o['quotaMb'] !== undefined) {
    const q = o['quotaMb'];
    if (typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > QUOTA_MAX_MO)
      return refus('OFFLINE_CHOICE_INVALID', 400, `horsConnexion.quotaMb : entier de 1 à ${String(QUOTA_MAX_MO)}`);
    quotaMb = q;
  }
  const m = mode as ModeHorsConnexion;
  return {
    ok: true,
    valeur: { mode: m, ...(routes !== undefined ? { routes } : {}), ...(quotaMb !== undefined ? { quotaMb } : {}) },
  };
}

/**
 * Traduit le choix en bloc `spec.offline` (undefined = pas de bloc = niveau `aucun`). `existant` est le bloc déjà écrit
 * à la main dans le manifeste ou `souverain.yaml` : le choix EXPLICITE prime sur lui, sauf pour ce qu'il ne dit pas
 * (routes, quota) qui reste celui du fichier. `statique` : « tout le site » est alors la valeur par défaut des routes.
 */
export function offlineDuChoix(
  choix: ChoixHorsConnexion,
  existant: BlocOffline | undefined,
  statique: boolean,
): ResultatChoix<BlocOffline | undefined> {
  const niveau = NIVEAU_DU_MODE[choix.mode];
  if (choix.mode === 'desactive') {
    if (choix.routes !== undefined || choix.quotaMb !== undefined)
      return refus(
        'OFFLINE_CHOICE_INCOHERENT',
        422,
        'horsConnexion : des routes ou un quota sont donnés alors que le hors connexion est désactivé',
      );
    return { ok: true, valeur: undefined };
  }
  if (choix.mode === 'ilot_local' && !ILOT_LOCAL_LIVRE)
    return refus(
      'OFFLINE_ISLAND_NOT_DELIVERED',
      501,
      'T4-08 : l’îlot local n’est pas livré ; choisir « lecture » ou « lecture_ecriture_differee »',
    );
  const routes = choix.routes ?? existant?.routes ?? (statique ? ROUTES_SITE_ENTIER : undefined);
  if (routes === undefined || routes.length === 0)
    return refus(
      'OFFLINE_ROUTES_REQUIRED',
      422,
      'horsConnexion.routes : un site qui n’est pas statique doit lister les pages disponibles hors connexion',
    );
  const quotaMb = choix.quotaMb ?? existant?.quotaMb;
  return {
    ok: true,
    valeur: {
      level: niveau,
      routes: [...routes],
      ...(quotaMb !== undefined ? { quotaMb } : {}),
      // E-23 §3 : seul le SDK de la plateforme porte les écritures différées ; sans écriture, aucun SDK à déclarer.
      ...(niveau === 'A' || niveau === 'N' ? { syncSdk: SDK_SYNCHRONISATION } : {}),
    },
  };
}

/** Le choix tel que le manifeste le dit (affichage dans la console, `GET`) : la table lue à l'envers. */
export function choixDeLOffline(offline: BlocOffline | undefined): ChoixHorsConnexion {
  const mode =
    (MODES_HORS_CONNEXION.find((m) => NIVEAU_DU_MODE[m] === offline?.level && offline.level !== 'aucun') as
      ModeHorsConnexion | undefined) ?? MODE_PAR_DEFAUT;
  if (mode === 'desactive') return { mode };
  return {
    mode,
    ...(offline?.routes !== undefined ? { routes: [...offline.routes] } : {}),
    ...(offline?.quotaMb !== undefined ? { quotaMb: offline.quotaMb } : {}),
  };
}

/**
 * Fusionne le choix dans un manifeste (copie) : `spec.offline` est remplacé, ajouté ou retiré. La validation du schéma
 * reste celle de `validerManifeste`, appelée par l'appelant sur le résultat.
 */
export function fusionnerChoixDansManifeste<T extends { spec: Record<string, unknown> }>(
  manifeste: T,
  choix: ChoixHorsConnexion,
): ResultatChoix<T> {
  const existant = manifeste.spec['offline'] as BlocOffline | undefined;
  const statique = manifeste.spec['class'] === 'statique';
  const r = offlineDuChoix(choix, existant, statique);
  if (!r.ok) return r;
  const { offline: _retire, ...reste } = manifeste.spec as Record<string, unknown>;
  void _retire;
  return { ok: true, valeur: { ...manifeste, spec: r.valeur === undefined ? reste : { ...reste, offline: r.valeur } } };
}
