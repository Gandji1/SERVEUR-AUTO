import { bilanCapacite, type Bilan } from '../../../../contracts/src/capacite.js';
import {
  capaciteMontanteRegion,
  type CapaciteMontante,
  type MesureLiaison,
} from '../../../../contracts/src/montant.js';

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

const GO = 2 ** 30;

/**
 * CLU-17 : bilan de capacité mémoire de la démonstration, calculé par la règle du serveur
 * (contracts/src/capacite.ts) : la mémoire utilisée sert ici de réservation fictive.
 */
export function bilanDemonstration(noeuds: readonly Noeud[]): Bilan {
  const utilise = noeuds.filter((n) => n.etat === 'ACTIF').reduce((s, n) => s + n.memoireUtiliseeGo * GO, 0);
  return bilanCapacite(
    noeuds.map((n) => ({ id: n.id, etat: n.etat, memoireUtileOctets: n.memoireGo * GO, cpuUtileMillicoeurs: 0 })),
    { reserveMemoire: utilise, reserveCpu: 0, limiteMemoire: utilise, limiteCpu: 0 },
  );
}

/** CLU-17 : capacité mémoire restante après perte du plus grand nœud actif, en Go (peut être négative). */
export function capaciteApresPanne(noeuds: readonly Noeud[]): number {
  return Math.floor(bilanDemonstration(noeuds).memoire.restanteApresPerte / GO);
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

/** Sortie `iperf3 --json` FABRIQUÉE (démonstration) : seul le champ lu par montant.ts y figure. */
function iperf3Fabrique(mbps: number): string {
  return JSON.stringify({ end: { sum_received: { bits_per_second: mbps * 1e6 } } });
}

/**
 * PRF-04 : mesures montantes FABRIQUÉES de la démonstration, par région ; une région sans mesure est une liste
 * vide (jamais un zéro). Le calcul est celui du serveur (contracts/src/montant.ts).
 */
export const MESURES_MONTANTES_DEMONSTRATION: readonly {
  readonly region: string;
  readonly mesures: readonly MesureLiaison[];
}[] = [
  {
    region: 'mère',
    mesures: [
      { liaison: 'operateur-a', sorties: [iperf3Fabrique(941.7), iperf3Fabrique(938.2)] },
      { liaison: 'operateur-b', sorties: [iperf3Fabrique(487.9)] },
    ],
  },
  { region: 'région-nord', mesures: [] },
];

/** Capacité montante d'une région de la démonstration ; undefined si aucune liaison n'a été mesurée. */
export function montanteRegion(mesures: readonly MesureLiaison[]): CapaciteMontante | undefined {
  return mesures.length === 0 ? undefined : capaciteMontanteRegion(mesures);
}
