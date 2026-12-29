/** Formes des réponses de l'API utilisées par les écrans (contracts/openapi.yaml, schémas du même nom). */
export interface Organisation {
  readonly id: string;
  readonly nom: string;
  readonly identifiant: string;
  readonly etat: string;
  readonly creeLe: string;
  readonly quotas?: Readonly<Record<string, number>>;
}
export interface Domaine {
  readonly id: string;
  readonly etiquette: string;
  readonly extension: string;
  readonly organisationId: string;
  readonly etat: string;
  readonly generation: number;
  readonly echeance?: string;
  readonly origineN0?: string;
  readonly version: string;
}
export interface Enregistrement {
  readonly id: string;
  readonly nom: string;
  readonly type: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT';
  readonly valeur: string;
  readonly priorite?: number;
  readonly ttl: number;
  readonly desactiveLe?: string;
}
export interface Extension {
  readonly id: string;
  readonly nom: string;
  readonly etat: string;
}
export interface Application {
  readonly id: string;
  readonly organisationId: string;
  readonly nom: string;
  readonly domaine?: string;
  readonly classe: string;
  readonly region: string;
  readonly etat: string;
  readonly versionDesiree?: string;
}
export interface DepotArchive {
  readonly id: string;
  readonly sha256: string;
  readonly taille: number;
  readonly etat: 'DEMANDE' | 'VERIFIE' | 'REFUSE' | 'EXPIRE';
  readonly expireLe: string;
  readonly url?: string;
  readonly refus?: { readonly code: string };
  readonly inventaire?: { readonly sha256: string; readonly fichiers: number; readonly octets: number };
}
export interface ElementSauvegarde {
  readonly nom: string;
  readonly nature: string;
  readonly tailleChiffree: number;
  readonly sha256Chiffre: string;
}
export interface Sauvegarde {
  readonly id: string;
  readonly declencheur: string;
  readonly reference: boolean;
  readonly etat: string;
  readonly erreur?: string;
  readonly debut: string;
  readonly fin?: string;
  readonly retentionJusquA?: string;
  readonly validee: boolean;
  readonly elements?: readonly ElementSauvegarde[];
}
export interface Noeud {
  readonly id: string;
  readonly etat: string;
  readonly region: string;
  readonly roles: readonly string[];
  readonly nomHote: string | null;
  readonly dernierSignal: string | null;
  readonly secretsARenouveler: boolean;
  readonly effacement: string | null;
}
export interface CapaciteRegion {
  readonly region: string;
  readonly totalMbps: number;
  readonly apresPerteMbps: number;
  readonly mesureLe: string;
  readonly liaisons: readonly { readonly liaison: string; readonly mbps: number }[];
}
export interface EntreeAudit {
  readonly id: string;
  readonly auteur: string;
  readonly action: string;
  readonly ressource: string;
  readonly adresse?: string;
  readonly date: string;
  readonly empreinte: string;
  readonly empreintePrecedente: string;
}
export interface SessionCompte {
  readonly id: string;
  readonly creeLe: string;
  readonly derniereActivite: string;
  readonly expireMax: string;
  readonly adresse: string | null;
  readonly agent: string | null;
  readonly courante: boolean;
}
export interface RegleSortie {
  readonly id: string;
  readonly applicationId: string;
  readonly hote: string;
  readonly port: number;
  readonly motif: string;
  readonly etat: string;
  readonly demandeLe: string;
  readonly decidePar?: string;
  readonly decideLe?: string;
  readonly motifDecision?: string;
  readonly expireLe?: string;
  readonly quotaRequetesHeure: number;
  readonly quotaOctetsJour: number;
}
export interface EntreeJournalSortie {
  readonly id: string;
  readonly instant: string;
  readonly applicationId?: string;
  readonly hote: string;
  readonly port?: number;
  readonly methode: string;
  readonly decision: 'AUTORISEE' | 'REFUSEE';
  readonly motif?: string;
  readonly octetsEnvoyes: number;
  readonly octetsRecus: number;
  readonly region: string;
}
export interface ServiceTransverse {
  readonly code: string;
  readonly region: string;
  readonly applicationId: string;
  readonly etat: 'INACTIF' | 'ACTIF';
  readonly resultatTests?: string;
  readonly testsLe?: string;
  readonly testsReference?: string;
  readonly testsCouverts: readonly string[];
  readonly activeLe?: string;
}
export interface VueService {
  readonly code: string;
  readonly titre: string;
  readonly ticket: string;
  readonly essaisRequis: readonly string[];
  readonly etat: 'NON_ENREGISTRE' | 'INACTIF' | 'ACTIF';
  readonly service?: ServiceTransverse;
}
export interface ActionAutomatique {
  readonly id: string;
  readonly famille: 'remediation' | 'echelle';
  readonly ressource: string;
  readonly action: string;
  readonly tentative: number;
  readonly resultat: string;
  readonly acteur: string;
  readonly debut: string;
}
export interface Changement {
  readonly id: string;
  readonly titre: string;
  readonly description?: string;
  readonly cible: string;
  readonly demandeur: string;
  readonly urgent: boolean;
  readonly risque?: string | null;
  readonly etat: string;
  readonly creeLe: string;
}
export interface Tache {
  readonly id: string;
  readonly type: string;
  readonly etat: string;
  readonly tentatives: number;
  readonly creeLe: string;
}

/** P0-1 : réglage de la plateforme modifiable à chaud (GET /settings). */
export interface Reglage {
  readonly cle: string;
  readonly groupe: string;
  readonly type: 'entier' | 'enumeration';
  readonly min?: number;
  readonly max?: number;
  readonly valeurs?: readonly string[];
  readonly unite?: string;
  readonly effet: string;
  readonly defaut: number | string;
  readonly valeur: number | string;
  /** 0 : jamais modifié. */
  readonly version: number;
  readonly modifiePar: string | null;
  readonly modifieLe: string | null;
}

/** P0-1 : entrée de l'historique en ajout seul (GET /settings/{cle}/historique). */
export interface ReglageHistorique {
  readonly version: number;
  readonly ancienneValeur: number | string | null;
  readonly nouvelleValeur: number | string;
  readonly auteur: string;
  readonly motif: string;
  readonly restaureDepuis: number | null;
  readonly creeLe: string;
}
