import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { DELAI_SOURCE_MS } from '../domaine/horloge-fiable.js';
import { secondesDeLEnvironnement } from '../domaine/minuterie-bornee.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * AUT-15 (T3-12) : garde d'horloge du nœud, FACULTATIVE.
 *  - SOUVERAIN_HORLOGE_NOEUD : nom du nœud (clé du plancher persisté `horloge_reperes`) ; active la garde. Absent : comportement
 *    inchangé (horloge murale seule) ;
 *  - SOUVERAIN_HORLOGE_SOURCE : chemin ABSOLU d'un fichier texte dont l'exploitation (chrony, récepteur GNSS : aucun exécutant livré)
 *    écrit l'écart de l'horloge locale à la source de temps, en millisecondes (un nombre). Fichier absent, illisible, non numérique ou
 *    plus ancien que le silence toléré (5 min) : source COUPÉE. Absent : la source est tenue pour coupée (échec fermé après 72 h) ;
 *  - SOUVERAIN_HORLOGE_INTERVALLE_S : période du tour de la garde (60 s par défaut ; 5 s à 1 h). Valeur sans source : décision MOA.
 * Une valeur invalide refuse le démarrage.
 */
export interface ConfigHorloge {
  readonly noeud: string;
  readonly intervalleMs: number;
  readonly lireSource: () => Promise<number | null>;
}

const NOEUD = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export function horlogeDeLEnvironnement(env: Env, maintenant: () => number = Date.now): ConfigHorloge | undefined {
  const noeud = env['SOUVERAIN_HORLOGE_NOEUD'];
  if (noeud === undefined || noeud === '') return undefined;
  if (!NOEUD.test(noeud)) throw new Error('SOUVERAIN_HORLOGE_NOEUD : nom de nœud invalide');
  const source = env['SOUVERAIN_HORLOGE_SOURCE'];
  if (source !== undefined && source !== '' && !isAbsolute(source))
    throw new Error('SOUVERAIN_HORLOGE_SOURCE : chemin absolu attendu');
  const lireSource = async (): Promise<number | null> => {
    if (source === undefined || source === '') return null;
    try {
      const age = maintenant() - (await stat(source)).mtimeMs;
      if (age > DELAI_SOURCE_MS) return null;
      const texte = (await readFile(source, 'utf8')).trim();
      if (!/^-?\d{1,12}(\.\d{1,6})?$/.test(texte)) return null;
      return Number(texte);
    } catch {
      return null;
    }
  };
  return {
    noeud,
    intervalleMs: secondesDeLEnvironnement(env, 'SOUVERAIN_HORLOGE_INTERVALLE_S', 60, 5, 3600) * 1000,
    lireSource,
  };
}

/**
 * CLU-22 (T3-09) : SOUVERAIN_QUORUM_GARDE=oui active la garde HTTP de reconstruction (503 RECONSTRUCTION_READ_ONLY /
 * RECONSTRUCTION_IN_PROGRESS avant toute route). Absent ou « non » : comportement inchangé ; toute autre valeur refuse le démarrage.
 */
export function quorumGardeActive(env: Env): boolean {
  const v = env['SOUVERAIN_QUORUM_GARDE'];
  if (v === undefined || v === '' || v === 'non') return false;
  if (v === 'oui') return true;
  throw new Error('SOUVERAIN_QUORUM_GARDE : « oui » ou « non »');
}
