/**
 * Enregistrement AUTOMATIQUE du service worker : pour un site dont le locataire a activé le hors connexion, la plateforme
 * ajoute elle-même, dans chaque page HTML publiée, la balise qui charge `/_souverain/hors-connexion.js` marquée « auto ».
 * La bibliothèque (hors-connexion-sources.ts) s'initialise alors seule après le chargement de la page : enregistrement du
 * service worker et préchargement des routes dès la première visite en ligne. Le site n'a aucun code à écrire. La balise est
 * la seule modification ; elle est reconnaissable (marqueur), donc retirable à l'identique.
 *
 *  - option désactivée : aucune balise (et une balise posée par la plateforme est retirée) ;
 *  - un site qui charge déjà la bibliothèque lui-même n'est pas modifié ;
 *  - seule la publication d'un site STATIQUE (fichiers publics) passe ici : jamais une réponse dynamique ou privée.
 */
export const MARQUEUR_AUTO = 'data-souverain-hc="auto"';
const CHEMIN_BIBLIOTHEQUE = '/_souverain/hors-connexion.js';
export const BALISE_AUTO = `<script src="${CHEMIN_BIBLIOTHEQUE}" defer ${MARQUEUR_AUTO}></script>`;

/** La balise posée par la plateforme, suivie de son saut de ligne : retrait exact. */
const RETRAIT = new RegExp(`${BALISE_AUTO.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\n?`, 'g');

/** Le site charge déjà la bibliothèque de la plateforme lui-même : on n'y touche pas. */
const DEJA = /\/_souverain\/hors-connexion\.js|SouverainHorsConnexion/;

export function injecterEnregistrement(html: string, actif: boolean): string {
  const propre = html.replace(RETRAIT, '');
  if (!actif) return propre;
  if (DEJA.test(propre)) return propre;
  const tete = /<\/head\s*>/i.exec(propre);
  if (tete !== null) return `${propre.slice(0, tete.index)}${BALISE_AUTO}\n${propre.slice(tete.index)}`;
  const corps = /<\/body\s*>/i.exec(propre);
  if (corps !== null) return `${propre.slice(0, corps.index)}${BALISE_AUTO}\n${propre.slice(corps.index)}`;
  return `${propre}${BALISE_AUTO}\n`;
}
