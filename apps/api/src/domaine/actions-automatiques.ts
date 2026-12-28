import { auditer } from '../donnees/audit.js';
import type { Client } from '../donnees/base.js';
import { ErreurMetier } from './erreurs.js';

/**
 * AUT-12 / OBS-12 — journalisation d'une action AUTOMATIQUE (remédiation, mise à l'échelle, délestage, reprise…).
 * Primitive que le moteur de remédiation (T3-10) appellera pour chaque action : l'entrée va au journal d'audit (ADM-06), sous un auteur
 * « systeme:<composant> » (jamais une session humaine) et une action « automatique.<verbe> » ; elle apparaît ensuite dans la vue
 * `supervision_actions` (migration 0056) et dans le tableau de bord « actions automatiques et changements ».
 * Ce module ne décide PAS quelles actions sont permises (liste fermée d'AUT-08, T3-10) : il refuse seulement une entrée mal formée.
 */
export interface ActionAutomatique {
  /** Composant qui agit (« remediation », « delestage »…) : devient l'auteur `systeme:<composant>`. */
  readonly composant: string;
  /** Verbe de l'action : devient l'action `automatique.<verbe>`. */
  readonly verbe: string;
  readonly ressource: string;
  /** Pourquoi : l'alerte ou la règle qui a déclenché l'action. Obligatoire. */
  readonly motif: string;
  readonly resultat: 'reussie' | 'echec' | 'refusee';
  readonly tentative?: number;
  readonly avant?: unknown;
  readonly apres?: Readonly<Record<string, unknown>>;
}

const COMPOSANT = /^[a-z0-9-]{2,40}$/;
const VERBE = /^[a-z_]{2,40}$/;

export async function journaliserActionAutomatique(c: Client, a: ActionAutomatique): Promise<void> {
  if (!COMPOSANT.test(a.composant)) throw new ErreurMetier('AUTO_ACTION_INVALID', 422, 'composant invalide (AUT-12)');
  if (!VERBE.test(a.verbe)) throw new ErreurMetier('AUTO_ACTION_INVALID', 422, 'verbe invalide (AUT-12)');
  if (a.ressource.trim() === '' || a.motif.trim() === '' || a.motif.length > 500)
    throw new ErreurMetier(
      'AUTO_ACTION_INVALID',
      422,
      'ressource et motif (500 caractères au plus) obligatoires (AUT-12)',
    );
  await auditer(c, {
    auteur: `systeme:${a.composant}`,
    action: `automatique.${a.verbe}`,
    ressource: a.ressource,
    ...(a.avant === undefined ? {} : { avant: a.avant }),
    // motif et résultat posés APRÈS le contenu libre : l'appelant ne peut pas les masquer.
    apres: {
      ...(a.apres ?? {}),
      ...(a.tentative === undefined ? {} : { tentative: a.tentative }),
      motif: a.motif,
      resultat: a.resultat,
    },
  });
}
