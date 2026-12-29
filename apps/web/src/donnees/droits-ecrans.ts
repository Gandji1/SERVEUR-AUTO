/**
 * Droit de la table (contracts/droits.yaml) exigé par chaque action des écrans de la console. Le serveur juge en dernier
 * (ADM-01) ; ces tables disent seulement quelles actions un écran PROPOSE à un rôle donné. Une action absente d'ici n'est
 * jamais proposée (échec fermé).
 */
export type Peut = (action: string) => boolean;

/** Événements de la machine « nom » servis par POST /domains/{id}/actions (les quatre transferts : 501, non livrés). */
export const DROIT_DOMAINE: Readonly<Record<string, readonly string[]>> = {
  attribuer: ['domaine.gerer'],
  liberer: ['domaine.gerer'],
  renouveler: ['domaine.gerer'],
  supprimer: ['domaine.gerer'],
  suspendre: ['domaine.gerer', 'domaine.suspendre'],
  reactiver: ['domaine.gerer', 'domaine.suspendre'],
  supprimer_pour_abus: ['domaine.gerer', 'domaine.suspendre'],
};

/** Événements de la machine « application » servis par POST /applications/{id}/actions (APP-02). */
export const DROIT_APPLICATION: Readonly<Record<string, readonly string[]>> = {
  demarrer: ['application.demarrer_arreter'],
  arreter: ['application.demarrer_arreter'],
  activer: ['application.demarrer_arreter'],
  desactiver: ['application.demarrer_arreter'],
  redemarrer: ['application.redemarrer'],
  revenir: ['application.deployer'],
  restaurer: ['sauvegarde.restaurer'],
  supprimer: ['application.supprimer'],
};

/** Actions d'administration d'un nœud (apps/api/src/domaine/noeuds.ts, ACTIONS_NOEUD). */
export const DROIT_NOEUD: Readonly<Record<string, readonly string[]>> = {
  approuver: ['noeud.approuver'],
  rejeter: ['noeud.approuver'],
  cordonner: ['noeud.maintenance'],
  decordonner: ['noeud.maintenance'],
  vidanger: ['noeud.maintenance'],
  terminer_vidange: ['noeud.maintenance'],
  annuler: ['noeud.maintenance'],
  retirer: ['noeud.retirer'],
  mettre_en_quarantaine: ['noeud.approuver'],
  reinstaller: ['noeud.approuver'],
};

/** Vrai si le rôle a TOUS les droits de la liste (liste absente : action non servie, donc refusée). */
export const tous = (peut: Peut, droits: readonly string[] | undefined): boolean =>
  droits !== undefined && droits.every((d) => peut(d));

/** Filtre d'événements pour le composant Actions. */
export const filtreActions =
  (table: Readonly<Record<string, readonly string[]>>, peut: Peut) =>
  (evenement: string): boolean =>
    Object.hasOwn(table, evenement) && tous(peut, table[evenement]);
