/**
 * E-30 / DAT-17 : quota de cache MESURÉ par la plateforme sur une instance Valkey mutualisée. La plateforme
 * (compte d'exploitation, jamais un locataire) énumère, dans TOUTES les bases de l'instance (INFO keyspace), les
 * clés du préfixe de l'application (SCAN), mesure leur mémoire (MEMORY USAGE) et, au-delà du quota, met l'utilisateur en lecture seule (ACL) et lève une alerte ;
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
  /** Bases où des clés du préfixe ont été trouvées (un locataire n'a accès qu'à la base 0 : toute autre = anomalie). */
  readonly bases: readonly number[];
}

export interface ControleQuota extends MesureCache {
  readonly etat: 'normal' | 'lecture-seule';
  /** Vrai quand l'état vient de passer à « lecture-seule » : la plateforme doit alerter. */
  readonly alerte: boolean;
}

const echapperMotif = (p: string): string => p.replace(/[\\*?[\]]/g, (c) => `\\${c}`);

/** Bases non vides de l'instance (section « keyspace » : « db3:keys=47,… »). */
export async function basesNonVides(admin: Redis): Promise<number[]> {
  const info = await admin.info('keyspace');
  const bases = [...info.matchAll(/^db(\d+):keys=(\d+)/gm)].filter((m) => Number(m[2]) > 0).map((m) => Number(m[1]));
  return bases.sort((x, y) => x - y);
}

/** Compte les clés et la mémoire du préfixe dans UNE base (SCAN + MEMORY USAGE) avec la connexion donnée. */
async function mesurerBase(c: Redis, prefixe: string): Promise<{ cles: number; octets: number }> {
  let curseur = '0';
  let cles = 0;
  let octets = 0;
  do {
    const [suivant, lot] = await c.scan(curseur, 'MATCH', `${echapperMotif(prefixe)}*`, 'COUNT', 500);
    curseur = suivant;
    const sel = lot.filter((k) => k.startsWith(prefixe));
    if (sel.length === 0) continue;
    const reponses = await c.pipeline(sel.map((k) => ['memory', 'usage', k])).exec();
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

/**
 * Compte réellement les clés et la mémoire du préfixe dans TOUTES les bases non vides ; `admin` est le compte
 * plateforme. Une base n'est lue que par une connexion qui lui est propre (jamais SELECT sur la connexion
 * partagée) ; les connexions ouvertes pour l'occasion sont fermées avant le retour.
 */
export async function mesurerCache(admin: Redis, prefixe: string): Promise<MesureCache> {
  const baseAdmin = admin.options.db ?? 0;
  let cles = 0;
  let octets = 0;
  const bases: number[] = [];
  for (const db of await basesNonVides(admin)) {
    const c = db === baseAdmin ? admin : admin.duplicate({ db, lazyConnect: false });
    try {
      const m = await mesurerBase(c, prefixe);
      if (m.cles > 0) bases.push(db);
      cles += m.cles;
      octets += m.octets;
    } finally {
      if (c !== admin) c.disconnect();
    }
  }
  return { cles, octets, bases };
}

/**
 * Mesure puis applique : lecture seule au-delà de `quotaOctets` (services.cache.memory du manifeste). L'utilisateur
 * doit exister : l'ACL n'est jamais créée ici (elle l'est au provisionnement, avec `regleAccesCache`) — SETUSER sur
 * un nom inconnu créerait un compte sans motif de clés.
 */
export async function appliquerQuotaCache(
  admin: Redis,
  cible: { readonly locataire: string; readonly application: string; readonly utilisateur: string },
  quotaOctets: number,
  etatPrecedent: 'normal' | 'lecture-seule' = 'normal',
): Promise<ControleQuota> {
  if ((await admin.call('ACL', 'GETUSER', cible.utilisateur)) === null)
    throw new Error(`cache : utilisateur « ${cible.utilisateur} » inexistant (non provisionné)`);
  const mesure = await mesurerCache(admin, prefixeCache(cible.locataire, cible.application));
  const etat = mesure.octets > quotaOctets ? 'lecture-seule' : 'normal';
  if (etat !== etatPrecedent || etat === 'lecture-seule')
    await admin.acl('SETUSER', cible.utilisateur, ...regleQuotaCache(etat));
  return { ...mesure, etat, alerte: etat === 'lecture-seule' && etatPrecedent === 'normal' };
}

/** Une application dont le cache est dans l'instance partagée, avec son quota (services.cache.memory). */
export interface CibleCache {
  readonly locataire: string;
  readonly application: string;
  readonly utilisateur: string;
  readonly quotaOctets: number;
}

/** Mémoire du passage précédent : états de quota par utilisateur et compteur d'évictions de l'instance. */
export interface SuiviCache {
  readonly etats: Map<string, 'normal' | 'lecture-seule'>;
  evictions: number | undefined;
}

export const nouveauSuiviCache = (): SuiviCache => ({ etats: new Map(), evictions: undefined });

type Alerter = (message: string, champs: Record<string, unknown>) => void;

/**
 * Tour de contrôle des quotas de cache (E-30) : mesure chaque application, applique l'ACL et alerte — passage en
 * lecture seule, clés hors base 0 (impossible pour un locataire : anomalie), utilisateur inexistant, échec, et
 * ÉVICTION d'autrui (`evicted_keys` a augmenté : la limite d'un Valkey partagé, voir plus haut). Ne lève jamais :
 * le tour suivant réessaie, et l'échec d'une application n'arrête pas les autres.
 */
export async function tourQuotaCache(
  admin: Redis,
  cibles: () => Promise<readonly CibleCache[]> | readonly CibleCache[],
  suivi: SuiviCache,
  alerter: Alerter,
): Promise<ControleQuota[] | null> {
  try {
    const rendus: ControleQuota[] = [];
    const presentes = new Set<string>();
    for (const cible of await cibles()) {
      presentes.add(cible.utilisateur);
      try {
        const r = await appliquerQuotaCache(
          admin,
          cible,
          cible.quotaOctets,
          suivi.etats.get(cible.utilisateur) ?? 'normal',
        );
        suivi.etats.set(cible.utilisateur, r.etat);
        rendus.push(r);
        if (r.alerte)
          alerter('Cache : quota dépassé, application en lecture seule', {
            application: cible.application,
            locataire: cible.locataire,
            octets: r.octets,
            quotaOctets: cible.quotaOctets,
          });
        if (r.bases.some((b) => b !== 0))
          alerter('Cache : clés d’un locataire hors de la base 0 (anomalie)', {
            application: cible.application,
            locataire: cible.locataire,
            bases: r.bases,
          });
      } catch (e) {
        alerter('Cache : contrôle du quota en échec', {
          application: cible.application,
          locataire: cible.locataire,
          erreur: e instanceof Error ? e.message : String(e),
        });
      }
    }
    for (const u of [...suivi.etats.keys()]) if (!presentes.has(u)) suivi.etats.delete(u);
    const evictions = Number(/^evicted_keys:(\d+)/m.exec(await admin.info('stats'))?.[1]);
    if (Number.isFinite(evictions)) {
      if (suivi.evictions !== undefined && evictions > suivi.evictions)
        alerter('Cache partagé : des clés ont été évincées (maxmemory atteint), celles d’autrui comprises', {
          evincees: evictions - suivi.evictions,
        });
      suivi.evictions = evictions;
    }
    return rendus;
  } catch (e) {
    alerter('Cache : tour de contrôle en échec', { erreur: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** Contrôle de fond : un tour toutes les `intervalleMs` (30 s par défaut), jamais deux à la fois. */
export function demarrerQuotaCache(
  admin: Redis,
  cibles: () => Promise<readonly CibleCache[]> | readonly CibleCache[],
  alerter: Alerter,
  intervalleMs = 30_000,
): () => Promise<void> {
  const suivi = nouveauSuiviCache();
  let enCours: Promise<unknown> = Promise.resolve();
  const minuterie = setInterval(() => {
    enCours = enCours.then(() => tourQuotaCache(admin, cibles, suivi, alerter));
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    clearInterval(minuterie);
    await enCours;
  };
}
