import { execFile } from 'node:child_process';
import type { FamilleReplique } from '@souverainnet/contracts';
import type { GardeMaintenance } from '../domaine/noeuds.js';
import { grappeKubectl, podsSurNoeud, type ActionsMachine, type GroupeStatefulSet } from './maintenance-kubectl.js';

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
 *    (`[{"famille":"garage","namespace":"objets","nom":"garage"}]`). Déclaré explicitement : un
 *    groupe oublié serait absent du calcul du quorum. PostgreSQL (CloudNativePG) et MariaDB sont découverts. `[]`
 *    n'est admis qu'au profil `dev` (banc) : en production la liste doit nommer au moins un groupe (S4-5).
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

function lireGroupes(brut: string, profil: string): readonly GroupeStatefulSet[] {
  const nom = 'SOUVERAIN_MAINTENANCE_STATEFULSETS';
  let c: unknown;
  try {
    c = JSON.parse(brut);
  } catch {
    throw new Error(`${nom} : tableau JSON attendu`);
  }
  if (!Array.isArray(c)) throw new Error(`${nom} : tableau JSON attendu`);
  // S4-5 : en production, un groupe de répliques oublié serait absent du calcul du quorum : la liste ne peut pas être vide.
  if (c.length === 0 && profil !== 'dev')
    throw new Error(
      `${nom} : au moins un groupe de répliques exigé hors du profil dev (un groupe oublié échappe au quorum)`,
    );
  return c.map((g: unknown) => {
    const o = (typeof g === 'object' && g !== null ? g : {}) as Record<string, unknown>;
    const { famille, namespace, nom: n } = o;
    if (
      typeof famille !== 'string' ||
      !FAMILLES.includes(famille as FamilleReplique) ||
      typeof namespace !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(namespace) ||
      typeof n !== 'string' ||
      !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(n)
    )
      throw new Error(`${nom} : chaque groupe doit avoir une famille (${FAMILLES.join(', ')}), un namespace et un nom`);
    return { famille: famille as FamilleReplique, namespace, nom: n };
  });
}

const VARIABLES_KUBECTL = ['PATH', 'KUBECONFIG', 'HOME', 'KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT'] as const;
export function environnementKubectl(env: Env): Record<string, string> {
  const r: Record<string, string> = {};
  for (const k of VARIABLES_KUBECTL) {
    const v = env[k];
    if (v !== undefined) r[k] = v;
  }
  return r;
}

/** Lance `kubectl <args>` (sans shell : les arguments ne sont jamais interprétés) et rend sa sortie ; échec = erreur. */
export function executerKubectl(binaire: string, delaiMs = 30_000): (a: readonly string[]) => Promise<string> {
  return (a) =>
    new Promise((ok, ko) => {
      execFile(
        binaire,
        [...a],
        // S3-2 : liste blanche — kubectl ne reçoit aucun secret du plan de contrôle (SOUVERAIN_PG_*, Valkey…).
        // KUBERNETES_SERVICE_* (adresse de l'API, non secrète) est nécessaire à kubectl en grappe ; son jeton vient
        // du compte de service monté, pas de l'environnement.
        { timeout: delaiMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env: environnementKubectl(process.env) },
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
  // Même profil par défaut que demarrer() : sans SOUVERAIN_PROFIL, c'est la production (échec fermé).
  const statefulSets = lireGroupes(
    requise(env, 'SOUVERAIN_MAINTENANCE_STATEFULSETS'),
    env['SOUVERAIN_PROFIL'] ?? 'prod',
  );
  const kubectl = executerKubectl(binaire);
  const porte = grappeKubectl({ kubectl, machine: machineEnLectureSeule, statefulSets });
  return { etatGrappe: () => porte.etat(), podsSurNoeud: (nom) => podsSurNoeud(kubectl, nom) };
}
