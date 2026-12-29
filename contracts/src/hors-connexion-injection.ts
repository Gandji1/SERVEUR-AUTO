/**
 * Enregistrement AUTOMATIQUE du service worker : pour un site dont le locataire a activé le hors connexion, la plateforme
 * ajoute elle-même, dans chaque page HTML, la balise qui charge `/_souverain/hors-connexion-auto.js`. Le site n'a aucun
 * code à écrire. La balise est la seule modification ; elle est reconnaissable (marqueur) donc retirable à l'identique.
 *
 *  - option désactivée : aucune balise (et une balise posée par la plateforme est retirée) ;
 *  - un site qui charge déjà la bibliothèque lui-même n'est pas modifié ;
 *  - rien n'est ajouté à une réponse dynamique ou privée : seule la publication d'un site STATIQUE (fichiers publics) passe ici.
 */
import { CHEMIN_AUTO } from './hors-connexion.js';

export const MARQUEUR_AUTO = 'data-souverain-hc="auto"';
export const BALISE_AUTO = `<script src="${CHEMIN_AUTO}" defer ${MARQUEUR_AUTO}></script>`;
const RETRAIT = new RegExp(
  `\\n?<script src="${CHEMIN_AUTO.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}" defer ${MARQUEUR_AUTO}></script>`,
  'g',
);

/** Le site charge déjà la bibliothèque de la plateforme (ou l'enregistrement) : on n'y touche pas. */
const DEJA = /\/_souverain\/hors-connexion(?:-auto)?\.js|SouverainHorsConnexion/;

export function injecterEnregistrement(html: string, actif: boolean): string {
  const propre = html.replace(RETRAIT, '');
  if (!actif) return propre;
  if (DEJA.test(propre)) return propre;
  const tete = /<\/head\s*>/i.exec(propre);
  if (tete !== null) return `${propre.slice(0, tete.index)}${BALISE_AUTO}\n${propre.slice(tete.index)}`;
  const corps = /<\/body\s*>/i.exec(propre);
  if (corps !== null) return `${propre.slice(0, corps.index)}${BALISE_AUTO}\n${propre.slice(corps.index)}`;
  return `${propre}\n${BALISE_AUTO}`;
}
