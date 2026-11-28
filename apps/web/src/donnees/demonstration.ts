/**
 * Données d'aperçu du profil dev (docs/securite/verrouillage.md) : remplacées par l'API au ticket T1-09.
 * Aucun nom ni chiffre réel ; les états sont ceux des machines du contrat.
 */
export interface Application {
  readonly id: string;
  readonly nom: string;
  readonly client: string;
  readonly classe: 'statique' | 'bronze' | 'argent' | 'or';
  readonly region: string;
  readonly etat: string;
}
export interface Domaine {
  readonly id: string;
  readonly nom: string;
  readonly client: string;
  readonly etat: string;
  readonly echeance: string;
}
export interface Noeud {
  readonly id: string;
  readonly nom: string;
  readonly roles: string;
  readonly etat: string;
  readonly memoireGo: number;
  readonly memoireUtiliseeGo: number;
}

export const CLIENTS = ['Boutique Karim', 'Université du Littoral', 'Mairie de Ouidah', 'Clinique Avenir'];

export const APPLICATIONS: Application[] = [
  { id: 'a1', nom: 'boutiquekarim', client: 'Boutique Karim', classe: 'argent', region: 'mère', etat: 'EN_SERVICE' },
  { id: 'a2', nom: 'universite', client: 'Université du Littoral', classe: 'or', region: 'mère', etat: 'EN_SERVICE' },
  { id: 'a3', nom: 'mairie-ouidah', client: 'Mairie de Ouidah', classe: 'bronze', region: 'mère', etat: 'DEGRADEE' },
  { id: 'a4', nom: 'vitrine-avenir', client: 'Clinique Avenir', classe: 'statique', region: 'mère', etat: 'ARRETEE' },
  {
    id: 'a5',
    nom: 'portail-etudiant',
    client: 'Université du Littoral',
    classe: 'argent',
    region: 'mère',
    etat: 'PROVISIONNEMENT',
  },
];

export const DOMAINES: Domaine[] = [
  { id: 'd1', nom: 'boutiquekarim.bni', client: 'Boutique Karim', etat: 'ACTIF', echeance: '2027-11-02' },
  {
    id: 'd2',
    nom: 'universite.bni',
    client: 'Université du Littoral',
    etat: 'EXPIRATION_PROCHE',
    echeance: '2026-12-19',
  },
  { id: 'd3', nom: 'mairie-ouidah.afriq', client: 'Mairie de Ouidah', etat: 'GRACE', echeance: '2026-11-20' },
  { id: 'd4', nom: 'avenir.souverain', client: 'Clinique Avenir', etat: 'RESERVE', echeance: '2026-12-01' },
];

export const NOEUDS: Noeud[] = [
  { id: 'n1', nom: 'poly-1', roles: 'ctl · wrk · sto · db · gw', etat: 'ACTIF', memoireGo: 128, memoireUtiliseeGo: 61 },
  { id: 'n2', nom: 'poly-2', roles: 'ctl · wrk · sto · db · gw', etat: 'ACTIF', memoireGo: 128, memoireUtiliseeGo: 57 },
  { id: 'n3', nom: 'poly-3', roles: 'ctl · wrk · sto · db', etat: 'CORDONNE', memoireGo: 128, memoireUtiliseeGo: 22 },
  { id: 'n4', nom: 'poly-4', roles: 'wrk', etat: 'INSCRIT', memoireGo: 128, memoireUtiliseeGo: 0 },
];

/** CLU-17 : capacité restante si le plus grand nœud actif tombe (en Go). */
export function capaciteApresPanne(noeuds: readonly Noeud[]): number {
  const actifs = noeuds.filter((n) => n.etat === 'ACTIF' || n.etat === 'CORDONNE');
  const total = actifs.reduce((s, n) => s + n.memoireGo, 0);
  const utilise = actifs.reduce((s, n) => s + n.memoireUtiliseeGo, 0);
  const plusGrand = Math.max(0, ...actifs.map((n) => n.memoireGo));
  return total - plusGrand - utilise;
}

const EVENEMENTS = [
  'application.provisionnee · portail-etudiant',
  'sauvegarde.terminee · universite (4,2 Go)',
  'nom.renouvele · boutiquekarim.bni',
  'noeud.cordonne · poly-3',
  'alerte.ouverte · mairie-ouidah sonde de disponibilité',
];

/** Source temps réel de démonstration : même interface que la connexion WebSocket (ADM-10). */
export function sourceDemonstration(recevoir: (message: string) => void, intervalleMs = 4000): () => void {
  let i = 0;
  const minuterie = setInterval(() => {
    recevoir(EVENEMENTS[i % EVENEMENTS.length] ?? '');
    i += 1;
  }, intervalleMs);
  return () => {
    clearInterval(minuterie);
  };
}
