/**
 * E-30 / DAT-17 : quota de cache MESURÉ par la plateforme sur une instance Valkey mutualisée. La plateforme
 * (compte d'exploitation, jamais un locataire) énumère les clés du préfixe de l'application (SCAN), mesure leur
 * mémoire (MEMORY USAGE) et, au-delà du quota, met l'utilisateur en lecture seule (ACL) et lève une alerte ;
 * sous le quota, l'écriture est rétablie.
 *
 * LIMITE (E-30, « éviction partagée ») : le contrôle est périodique. Entre deux passages, un locataire peut
 * encore remplir la mémoire de l'instance, et `maxmemory` évince alors des clés d'AUTRUI (une instance Valkey
 * partagée n'offre aucune réserve de mémoire par locataire). Garantie stricte : instance dédiée (déjà exigée
 * pour la classe Or) — extension à d'autres classes : décision du MOA.
 */
import type { Redis } from 'iovalkey';
import { prefixeCache, regleQuotaCache } from './classes-service.js';

export interface MesureCache {
  readonly cles: number;
  readonly octets: number;
}

export interface ControleQuota extends MesureCache {
  readonly etat: 'normal' | 'lecture-seule';
  /** Vrai quand l'état vient de passer à « lecture-seule » : la plateforme doit alerter. */
  readonly alerte: boolean;
}

const echapperMotif = (p: string): string => p.replace(/[\\*?[\]]/g, (c) => `\\${c}`);

/** Compte réellement les clés et la mémoire du préfixe (SCAN + MEMORY USAGE) ; `admin` est le compte plateforme. */
export async function mesurerCache(admin: Redis, prefixe: string): Promise<MesureCache> {
  let curseur = '0';
  let cles = 0;
  let octets = 0;
  do {
    const [suivant, lot] = await admin.scan(curseur, 'MATCH', `${echapperMotif(prefixe)}*`, 'COUNT', 500);
    curseur = suivant;
    const sel = lot.filter((k) => k.startsWith(prefixe));
    if (sel.length === 0) continue;
    const reponses = await admin.pipeline(sel.map((k) => ['memory', 'usage', k])).exec();
    for (const [err, taille] of reponses ?? []) {
      if (err) throw err;
      // Une clé expirée entre SCAN et MEMORY USAGE répond null : elle ne compte plus.
      if (typeof taille === 'number') {
        cles += 1;
        octets += taille;
      }
    }
  } while (curseur !== '0');
  return { cles, octets };
}

/** Mesure puis applique : lecture seule au-delà de `quotaOctets` (services.cache.memory du manifeste). */
export async function appliquerQuotaCache(
  admin: Redis,
  cible: { readonly locataire: string; readonly application: string; readonly utilisateur: string },
  quotaOctets: number,
  etatPrecedent: 'normal' | 'lecture-seule' = 'normal',
): Promise<ControleQuota> {
  const mesure = await mesurerCache(admin, prefixeCache(cible.locataire, cible.application));
  const etat = mesure.octets > quotaOctets ? 'lecture-seule' : 'normal';
  if (etat !== etatPrecedent || etat === 'lecture-seule')
    await admin.acl('SETUSER', cible.utilisateur, ...regleQuotaCache(etat));
  return { ...mesure, etat, alerte: etat === 'lecture-seule' && etatPrecedent === 'normal' };
}
