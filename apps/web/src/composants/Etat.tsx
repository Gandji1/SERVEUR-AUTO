import type { ReactElement } from 'react';
import { tSi } from '../messages.js';

const TON: Readonly<Record<string, 'ok' | 'alerte' | 'danger' | 'neutre'>> = {
  EN_SERVICE: 'ok',
  ACTIF: 'ok',
  REUSSIE: 'ok',
  DEGRADEE: 'alerte',
  EXPIRATION_PROCHE: 'alerte',
  GRACE: 'alerte',
  CORDONNE: 'alerte',
  PROVISIONNEMENT: 'alerte',
  MISE_A_JOUR: 'alerte',
  RETOUR_ARRIERE: 'alerte',
  VIDANGE: 'alerte',
  INSCRIT: 'alerte',
  RESERVE: 'alerte',
  REVUE: 'alerte',
  ECHEC: 'danger',
  QUARANTAINE: 'danger',
  SUSPENDU: 'danger',
  SUSPENDUE: 'danger',
  BLOQUE: 'danger',
  INJOIGNABLE: 'danger',
};

/** Pastille d'état : le texte porte le sens, la couleur ne fait que le souligner (accessibilité). */
export function Etat(props: { readonly valeur: string }): ReactElement {
  const ton = TON[props.valeur] ?? 'neutre';
  return <span className={`etat etat-${ton}`}>{tSi(`etat.${props.valeur}`) ?? props.valeur}</span>;
}
