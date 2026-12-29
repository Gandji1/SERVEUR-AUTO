import { createHash } from 'node:crypto';
import type pg from 'pg';
import { ETIQUETTE_APPLICATION, gabaritPod, type Manifeste } from '@souverainnet/contracts';
import { compteDe, envFrom, espaceDe, type ObjetKube, type OptionsCharge, type PorteDonnees } from './deploiement.js';
import { ErreurMetier } from './erreurs.js';

/**
 * APP-06 — la migration de base d'une application est une ÉTAPE EXPLICITE : un Job Kubernetes, dans l'espace de
 * l'application, qui exécute la commande `spec.release.migrate` du manifeste (annexe A) avec l'image de la NOUVELLE
 * version, et les mêmes variables de service que l'application (DATABASE_URL). Il passe par les mêmes garde-fous que
 * l'application : espace fermé (la seule sortie ouverte est celle vers sa base, APP-12), profil restreint (APP-13),
 * classe gVisor (APP-14), image par empreinte, signée et admise par Kyverno (SEC-11). La sauvegarde qui PRÉCÈDE
 * la migration est faite par le moteur de déploiement (applications.ts) avant l'appel de `migrer`.
 *
 * Idempotence (INV-07) : le Job porte le numéro de la version et l'identifiant de migration ; rejouer l'étape après un
 * arrêt de l'exécutant retrouve le Job : réussi → rien à refaire ; en cours → on l'attend ; échoué → refus définitif
 * (jamais une seconde exécution d'une migration qui a échoué à moitié, ce serait la corrompre davantage).
 * Compatibilité : « compatible avec la version antérieure » est déclarée par le locataire (compatiblePrecedente) ; la
 * plateforme n'inspecte pas le SQL. La preuve de compatibilité des exemples est dans tests/grappe/modeles-dynamiques.test.ts.
 */
export type EtatJob = 'en-cours' | 'reussi' | 'echec';

export interface PorteJobs {
  lire(espace: string, nom: string): Promise<{ etat: EtatJob; raison?: string } | undefined>;
  creer(job: ObjetKube): Promise<void>;
}

/** Délai maximal d'une migration (valeur posée sans source : décision du MOA, coordination h39). */
export const DELAI_MIGRATION_S = 600;
const TTL_JOB_S = 86_400;

/** Nom du Job : version et migration, 63 caractères au plus. */
export function nomJobMigration(numero: number, migration: string): string {
  return `migration-${String(numero)}-${createHash('sha256').update(migration).digest('hex').slice(0, 12)}`;
}

export function objetJobMigration(
  id: string,
  m: Manifeste,
  image: string,
  numero: number,
  migration: string,
  o: OptionsCharge = {},
  delaiS: number = DELAI_MIGRATION_S,
): ObjetKube {
  const commande = (m.spec['release'] as { migrate?: readonly string[] } | undefined)?.migrate;
  if (commande === undefined || commande.length === 0)
    throw new ErreurMetier(
      'MIGRATION_NOT_DECLARED',
      422,
      'APP-06 : le manifeste ne déclare pas de commande de migration (spec.release.migrate)',
    );
  if (!/@sha256:[0-9a-f]{64}$/.test(image))
    throw new ErreurMetier('IMAGE_NOT_BY_DIGEST', 422, 'SEC-11 : image par empreinte');
  const gabarit = gabaritPod({ ...m, metadata: { ...m.metadata, name: id } });
  const etiquettes: Record<string, string> = {
    [ETIQUETTE_APPLICATION]: id,
    'souverain.internal/tache': 'migration',
    ...(o.bancSansGvisor === true ? {} : { 'souverain.internal/code': 'non-verifie' }),
  };
  const declareDesSorties =
    ((m.spec['network'] as { egress?: readonly unknown[] } | undefined)?.egress?.length ?? 0) > 0;
  const sources = envFrom(m, declareDesSorties);
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: nomJobMigration(numero, migration),
      namespace: espaceDe(id),
      labels: { [ETIQUETTE_APPLICATION]: id },
    },
    spec: {
      // Une seule exécution, jamais de reprise automatique : une migration à moitié jouée ne se relance pas seule.
      backoffLimit: 0,
      activeDeadlineSeconds: delaiS,
      ttlSecondsAfterFinished: TTL_JOB_S,
      template: {
        metadata: { labels: etiquettes },
        spec: {
          restartPolicy: 'Never',
          serviceAccountName: compteDe(id),
          automountServiceAccountToken: false,
          ...(o.bancSansGvisor === true ? {} : { runtimeClassName: 'gvisor' }),
          priorityClassName: gabarit.priorityClassName,
          securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
          volumes: [{ name: 'tmp', emptyDir: { sizeLimit: '64Mi' } }],
          containers: [
            {
              name: 'migration',
              image,
              imagePullPolicy: 'IfNotPresent',
              command: [...commande],
              env: [{ name: 'SOUVERAIN_MIGRATION', value: migration }],
              ...(sources.length > 0 ? { envFrom: sources } : {}),
              resources: gabarit.resources,
              volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
            },
          ],
        },
      },
    },
  };
}

export interface ConfigMigration {
  readonly pool: Pick<pg.Pool, 'query'>;
  readonly jobs: PorteJobs;
  readonly options?: OptionsCharge;
  readonly delaiS?: number;
  readonly pasMs?: number;
}

/** L'exécutant de migration que consomme le moteur de déploiement (`PorteDonnees.migrer`). */
export function migrationParJob(c: ConfigMigration): PorteDonnees['migrer'] {
  return async (technique, migration) => {
    const r = await c.pool.query<{ manifeste: Manifeste; image: string; numero: number }>(
      `SELECT a.manifeste, d.image, d.numero FROM applications a JOIN deploiements d ON d.application_id = a.id
        WHERE a.identifiant_technique = $1 AND d.etat = 'PREPARE' ORDER BY d.numero DESC LIMIT 1`,
      [technique],
    );
    const l = r.rows[0];
    if (l === undefined)
      throw new ErreurMetier('DEPLOYMENT_NOT_FOUND', 404, 'APP-06 : aucune version en préparation à migrer');
    const delaiS = c.delaiS ?? DELAI_MIGRATION_S;
    const espace = espaceDe(technique);
    const job = objetJobMigration(technique, l.manifeste, l.image, l.numero, migration, c.options, delaiS);
    const nom = job.metadata.name;
    if ((await c.jobs.lire(espace, nom)) === undefined) await c.jobs.creer(job);
    // Attente bornée, un peu au-delà de la limite posée au Job (qui le tue lui-même) : jamais d'attente sans fin.
    for (const fin = Date.now() + (delaiS + 60) * 1000; ; await new Promise((ok) => setTimeout(ok, c.pasMs ?? 1000))) {
      const e = await c.jobs.lire(espace, nom);
      if (e?.etat === 'reussi') return;
      if (e?.etat === 'echec')
        throw new ErreurMetier(
          'MIGRATION_FAILED',
          422,
          `APP-06 : la migration « ${migration} » a échoué (${e.raison ?? 'sans raison'}) ; la version en service est conservée`,
        );
      if (Date.now() >= fin)
        throw new ErreurMetier(
          'MIGRATION_TIMEOUT',
          422,
          `APP-06 : la migration « ${migration} » n’a pas fini dans le délai`,
        );
    }
  };
}
