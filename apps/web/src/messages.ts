// ADM-07 : interface en français, prête à la traduction — tout libellé passe par ce catalogue.
const fr = {
  'app.titre': 'SouverainNet — Administration',
  'app.evitement': 'Aller au contenu',
  'app.demo':
    'Aperçu — mode démonstration : les règles sont celles du serveur, les saisies restent dans ce navigateur.',
  'nav.tableau': 'Tableau de bord',
  'nav.clients': 'Clients',
  'nav.extensions': 'Extensions',
  'nav.applications': 'Applications',
  'nav.domaines': 'Domaines',
  'nav.infrastructure': 'Infrastructure',
  'nav.sessions': 'Mes sessions',
  'app.deconnexion': 'Se déconnecter',
  'nav.principale': 'Navigation principale',
  'tableau.capacite': 'Capacité après perte du plus grand domaine de panne',
  'tableau.capacite.aide': 'Mémoire encore disponible si le plus grand nœud tombe (CLU-17).',
  'tableau.alertes': 'Alertes ouvertes',
  'tableau.energie': 'Énergie et régions',
  'tableau.expirent': 'Domaines expirant sous 30 jours',
  'tableau.sauvegardes': 'Sauvegardes récentes',
  'tableau.temps_reel': 'Activité en temps réel',
  'tableau.non_mesure': 'Mesurés à partir du lot L2 (grappe, applications, régions) : aucune valeur inventée ici.',
  'actions.titre': 'Actions possibles',
  'actions.aucune': 'Aucune action possible dans cet état.',
  'confirmation.titre': 'Action destructive',
  'confirmation.saisir': 'Pour confirmer, saisissez le nom exact :',
  'confirmation.valider': 'Confirmer',
  'confirmation.annuler': 'Annuler',
  'confirmation.irreversible': 'Cette action ne peut pas être annulée depuis cet écran.',
  'colonne.nom': 'Nom',
  'colonne.etat': 'État',
  'colonne.classe': 'Classe',
  'colonne.region': 'Région',
  'colonne.client': 'Client',
  'colonne.echeance': 'Échéance',
  'colonne.roles': 'Rôles',
  'colonne.memoire': 'Mémoire',
  'etat.envoye': 'Action enregistrée (démonstration) :',
} as const;

export type Cle = keyof typeof fr;

export function t(cle: Cle): string {
  return fr[cle];
}
