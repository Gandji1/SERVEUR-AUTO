import { execFile } from 'node:child_process';
import type { FamilleReplique } from '@souverainnet/contracts';
import type { GardeMaintenance } from '../domaine/noeuds.js';
import { grappeKubectl, type ActionsMachine, type GroupeStatefulSet } from './maintenance-kubectl.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T3-01 (CLU-05, CLU-06, EXP-08) : garde de maintenance des nœuds (état de la grappe lu avant toute vidange ou tout
 * retrait), lue de l'ENVIRONNEMENT. Aucune valeur par défaut n'est inventée :
 *
 *  - aucune variable `SOUVERAIN_MAINTENANCE_*` : garde non configurée ; `vidanger` et `retirer` sont refusés
 *    (CLUSTER_STATE_UNAVAILABLE, échec fermé), rien n'est jamais joué sans avoir lu le quorum ;
 *  - au moins une posée : toutes sont obligatoires, sinon le démarrage est REFUSÉ en nommant la variable.
 *
 * Variables :
 *  - SOUVERAIN_MAINTENANCE_KUBECTL : chemin ABSOLU du binaire `kubectl` (compte de service du pod ; droits de LECTURE
 *    sur les nœuds, les pods, les StatefulSets, les clusters CloudNativePG et les MariaDB — à accorder par
 *    l'exploitation) ;
 *  - SOUVERAIN_MAINTENANCE_STATEFULSETS : tableau JSON des groupes de répliques portés par un StatefulSet
 *    (`[{"famille":"garage","namespace":"objets","nom":"garage"}]`) ; `[]` si aucun. Déclaré explicitement : un
 *    groupe oublié serait absent du calcul du quorum. PostgreSQL (CloudNativePG) et MariaDB sont découverts.
 *
 * La garde ne fait que LIRE : les gestes d'écriture sur la grappe (cordon, éviction, retrait) ne passent pas par ici
 * et les actions de machine (mise à jour, effacement) sont refusées.
 *
 * NON VÉRIFIÉ : kubectl présent dans l'image du plan de contrôle et droits de lecture du compte de service sur une
 * grappe réelle (le banc d'essai remplace kubectl par un script qui répond comme la grappe).
 */
export const PREFIXE_VARIABLES_MAINTENANCE = 'SOUVERAIN_MAINTENANCE_';

const FAMILLES: readonly FamilleReplique[] = ['postgresql', 'garage', 'valkey', 'mariadb'];

const requise = (env: Env, nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`variable d'environnement requise : ${nom}`);
  return v;
};

function lireGroupes(brut: string): readonly GroupeStatefulSet[] {
  const nom = 'SOUVERAIN_MAINTENANCE_STATEFULSETS';
  let c: unknown;
  try {
    c = JSON.parse(brut);
  } catch {
    throw new Error(`${nom} : tableau JSON attendu`);
  }
  if (!Array.isArray(c)) throw new Error(`${nom} : tableau JSON attendu`);
  return c.map((g: unknown) => {
    const o = (typeof g === 'object' && g !== null ? g : {}) as Record<string, unknown>;
    const { famille, namespace, nom: n } = o;
    if (
      typeof famille !== 'string' ||
      !FAMILLES.includes(famille as FamilleReplique) ||
      typeof namespace !== 'string' ||
      !/^[a-z0-9-]{1,63}$/.test(namespace) ||
      typeof n !== 'string' ||
      !/^[a-z0-9.-]{1,253}$/.test(n)
    )
      throw new Error(`${nom} : chaque groupe doit avoir une famille (${FAMILLES.join(', ')}), un namespace et un nom`);
    return { famille: famille as FamilleReplique, namespace, nom: n };
  });
}

/** Lance `kubectl <args>` (sans shell : les arguments ne sont jamais interprétés) et rend sa sortie ; échec = erreur. */
export function executerKubectl(binaire: string, delaiMs = 30_000): (a: readonly string[]) => Promise<string> {
  return (a) =>
    new Promise((ok, ko) => {
      execFile(
        binaire,
        [...a],
        { timeout: delaiMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
        (e, stdout, stderr) => {
          if (e) ko(new Error(`kubectl ${a[0] ?? ''} : ${(stderr || e.message).slice(0, 300)}`));
          else ok(stdout);
        },
      );
    });
}

/** La garde ne détient aucun droit d'agir sur les machines : toute action de machine est refusée. */
const machineEnLectureSeule: ActionsMachine = (() => {
  const refus = (): never => {
    throw new Error('garde de maintenance en lecture seule : aucune action sur la machine');
  };
  return {
    mettreAJour: refus,
    revenir: refus,
    revoquer: refus,
    retirer: refus,
    effacer: refus,
    ecrituresPerdues: refus,
  };
})();

export function maintenanceDeLEnvironnement(env: Env): GardeMaintenance | undefined {
  const posees = Object.keys(env).filter((k) => k.startsWith(PREFIXE_VARIABLES_MAINTENANCE) && (env[k] ?? '') !== '');
  if (posees.length === 0) return undefined;
  const binaire = requise(env, 'SOUVERAIN_MAINTENANCE_KUBECTL');
  if (!binaire.startsWith('/')) throw new Error('SOUVERAIN_MAINTENANCE_KUBECTL : chemin absolu attendu');
  const statefulSets = lireGroupes(requise(env, 'SOUVERAIN_MAINTENANCE_STATEFULSETS'));
  const porte = grappeKubectl({ kubectl: executerKubectl(binaire), machine: machineEnLectureSeule, statefulSets });
  return { etatGrappe: () => porte.etat() };
}
