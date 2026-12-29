import type { PorteRedemarrage, ServiceRedemarrable, VersionsDeployees } from '../domaine/maintenance.js';
import { executerKubectl } from './maintenance-env.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Back-office de maintenance — réglages lus de l'ENVIRONNEMENT, jamais de valeur inventée :
 *
 *  - SOUVERAIN_REDEMARRAGE_SERVICES : tableau JSON, LISTE BLANCHE des services que la console peut redémarrer
 *    (`[{"nom":"api","description":"API du plan de contrôle","genre":"deployment","namespace":"plateforme","ressource":"api"}]`).
 *    Absent : aucun redémarrage (503, rien n'est simulé). Exige SOUVERAIN_MAINTENANCE_KUBECTL (chemin absolu de kubectl) ;
 *    le compte de service doit avoir le droit `patch` sur les ressources listées (à accorder par l'exploitation).
 *    NON VÉRIFIÉ sur une grappe réelle : l'essai remplace kubectl par un script qui enregistre ses arguments.
 *  - SOUVERAIN_VERSIONS_DEPLOYEES : objet JSON `{"api":"…","panneau":"…","commit":"…"}` posé par le déploiement ; sert au
 *    tableau de maintenance. Absent : la version de l'API vient du paquet, celle du panneau est « non déclarée ».
 */
const NOM = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const ESPACE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const RESSOURCE = /^[a-z0-9][a-z0-9.-]{0,252}$/;
const VERSION = /^[A-Za-z0-9._+:/@-]{1,100}$/;

export function redemarrageDeLEnvironnement(
  env: Env,
  kubectl: (a: readonly string[]) => Promise<string> = (a) => {
    const binaire = env['SOUVERAIN_MAINTENANCE_KUBECTL'] ?? '';
    return executerKubectl(binaire)(a);
  },
): PorteRedemarrage | undefined {
  const brut = env['SOUVERAIN_REDEMARRAGE_SERVICES'];
  if (brut === undefined || brut === '') return undefined;
  const bin = env['SOUVERAIN_MAINTENANCE_KUBECTL'];
  if (bin === undefined || !bin.startsWith('/'))
    throw new Error('SOUVERAIN_REDEMARRAGE_SERVICES : SOUVERAIN_MAINTENANCE_KUBECTL (chemin absolu) requis');
  let c: unknown;
  try {
    c = JSON.parse(brut);
  } catch {
    throw new Error('SOUVERAIN_REDEMARRAGE_SERVICES : tableau JSON attendu');
  }
  if (!Array.isArray(c) || c.length === 0) throw new Error('SOUVERAIN_REDEMARRAGE_SERVICES : tableau non vide attendu');
  const cibles = new Map<string, { genre: string; namespace: string; ressource: string }>();
  const services: ServiceRedemarrable[] = [];
  for (const e of c as unknown[]) {
    const o = (typeof e === 'object' && e !== null ? e : {}) as Record<string, unknown>;
    const { nom, description, genre, namespace, ressource } = o;
    if (
      typeof nom !== 'string' ||
      !NOM.test(nom) ||
      typeof description !== 'string' ||
      description.length < 1 ||
      description.length > 200 ||
      (genre !== 'deployment' && genre !== 'statefulset') ||
      typeof namespace !== 'string' ||
      !ESPACE.test(namespace) ||
      typeof ressource !== 'string' ||
      !RESSOURCE.test(ressource)
    )
      throw new Error(
        'SOUVERAIN_REDEMARRAGE_SERVICES : chaque service a un nom, une description, un genre (deployment ou statefulset), un namespace et une ressource',
      );
    if (cibles.has(nom)) throw new Error(`SOUVERAIN_REDEMARRAGE_SERVICES : nom en double : ${nom}`);
    cibles.set(nom, { genre, namespace, ressource });
    services.push({ nom, description });
  }
  return {
    services,
    redemarrer: async (nom) => {
      const t = cibles.get(nom);
      if (t === undefined) throw new Error('service inconnu');
      // Arguments passés sans shell : aucune valeur n'est interprétée.
      await kubectl(['rollout', 'restart', `${t.genre}/${t.ressource}`, '-n', t.namespace]);
    },
  };
}

export function versionsDeLEnvironnement(env: Env): VersionsDeployees | undefined {
  const brut = env['SOUVERAIN_VERSIONS_DEPLOYEES'];
  if (brut === undefined || brut === '') return undefined;
  let o: unknown;
  try {
    o = JSON.parse(brut);
  } catch {
    throw new Error('SOUVERAIN_VERSIONS_DEPLOYEES : objet JSON attendu');
  }
  const r = (typeof o === 'object' && o !== null ? o : {}) as Record<string, unknown>;
  const api = r['api'];
  const panneau = r['panneau'];
  const commit = r['commit'];
  if (
    typeof api !== 'string' ||
    !VERSION.test(api) ||
    typeof panneau !== 'string' ||
    !VERSION.test(panneau) ||
    (commit !== undefined && (typeof commit !== 'string' || !VERSION.test(commit)))
  )
    throw new Error('SOUVERAIN_VERSIONS_DEPLOYEES : api et panneau (texte simple) requis, commit facultatif');
  return { api, panneau, ...(commit !== undefined ? { commit } : {}) };
}
