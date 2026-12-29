/**
 * APP-06, BAK-02, INV-07 — CHANGER LA BASE SEULE : un export SQL ou un vidage (jusqu'à plusieurs Gio, déposé comme le code :
 * depots-sources.ts, nature « base ») est appliqué par un Job ISOLÉ de l'espace de l'application, puis la paire (code, base) est
 * enregistrée avec la MÊME version du code et un nouveau schéma : la base n'est jamais orpheline d'un code.
 *
 * Décision de l'utilisateur du 2026-12-29, à signer par le MOA : « pour la base de données, on change la base, ça prend ».
 *
 * Isolation du Job (même enveloppe que la migration, migration-application.ts) : espace de l'application, compte de service
 * sans jeton, profil restreint (non root, racine en lecture seule, aucune capacité), gVisor sauf banc ; les identifiants de la
 * base viennent du Secret `services` DE L'APPLICATION (le plan de contrôle ne les lit jamais) ; l'export est lu par une URL
 * présignée de LECTURE (15 minutes au plus) et sa somme est revérifiée dans le Job. Une seule transaction (`--single-transaction`,
 * arrêt à la première erreur) : un export refusé en cours de route ne laisse pas de base à moitié importée.
 * L'image des outils (psql, pg_restore, mariadb) est celle du MOA, PAR EMPREINTE et en configuration : absente, l'import est
 * refusé en 501 « version à figer par le MOA ». Aucune image n'est inventée ici.
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import { compteDe, espaceDe, SECRET_SERVICES, type ObjetKube, type OptionsCharge } from './deploiement.js';
import { lireLigneDepot, vueDepotSources, type PorteDepots, type VueDepotSources } from './depots-sources.js';
import { ErreurMetier } from './erreurs.js';
import type { PorteJobs } from './migration-application.js';
import type { Contexte } from './organisations.js';
import { deployerPaire, paireActive, type EtapesPaire } from './paire-code-base.js';
import { EXPIRATION_PRESIGNEE_MAX_S } from './urls-presignees.js';

export type MoteurBase = 'postgresql' | 'mariadb';

export interface ConfigImportBase {
  /** Image des outils de chaque moteur, par empreinte. Absente : import refusé (501, « version à figer par le MOA »). */
  readonly images: Readonly<Partial<Record<MoteurBase, string>>>;
  readonly delaiS: number;
  readonly disque: string;
  readonly memoire: string;
  readonly processeur: string;
}

type Env = Readonly<Record<string, string | undefined>>;
const PAR_EMPREINTE = /^[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}$/;

export function configImportBaseDeLEnvironnement(env: Env): ConfigImportBase | undefined {
  const images: Partial<Record<MoteurBase, string>> = {};
  for (const [moteur, nom] of [
    ['postgresql', 'SOUVERAIN_IMPORT_BASE_IMAGE_POSTGRESQL'],
    ['mariadb', 'SOUVERAIN_IMPORT_BASE_IMAGE_MARIADB'],
  ] as const) {
    const v = env[nom];
    if (v === undefined || v === '') continue;
    if (!PAR_EMPREINTE.test(v)) throw new Error(`${nom} : image désignée par son empreinte exigée (…@sha256:<64 hex>)`);
    images[moteur] = v;
  }
  if (Object.keys(images).length === 0) return undefined;
  const delaiS = Number(env['SOUVERAIN_IMPORT_BASE_DELAI_S'] ?? '14400');
  if (!Number.isInteger(delaiS) || delaiS < 60 || delaiS > 86_400)
    throw new Error('SOUVERAIN_IMPORT_BASE_DELAI_S : entier entre 60 et 86400');
  const q = (nom: string, d: string): string => {
    const v = env[nom] ?? d;
    if (!/^[0-9]+(m|Mi|Gi|Ti)?$/.test(v)) throw new Error(`${nom} : quantité Kubernetes attendue`);
    return v;
  };
  return {
    images,
    delaiS,
    disque: q('SOUVERAIN_IMPORT_BASE_DISQUE', '50Gi'),
    memoire: q('SOUVERAIN_IMPORT_BASE_MEMOIRE', '1Gi'),
    processeur: q('SOUVERAIN_IMPORT_BASE_PROCESSEUR', '1'),
  };
}

/** Script du Job, par moteur. Le mot de passe ne passe jamais par la ligne de commande (PGPASSWORD / MYSQL_PWD). */
export function scriptImport(moteur: MoteurBase): string {
  const entete = [
    'set -eu',
    'cd /travail',
    'wget -q -O export "$SOUVERAIN_EXPORT_URL"',
    'echo "$SOUVERAIN_EXPORT_SHA256  export" | sha256sum -c - >/dev/null',
  ];
  if (moteur === 'postgresql')
    return [
      ...entete,
      'case "$SOUVERAIN_EXPORT_FORMAT" in',
      '  dump) exec pg_restore --single-transaction --exit-on-error --no-owner --dbname "$DATABASE_URL" export ;;',
      '  sql.gz) gzip -dc export > export.sql; exec psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -q -f export.sql ;;',
      '  sql) exec psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -q -f export ;;',
      '  *) echo "format inconnu" >&2; exit 2 ;;',
      'esac',
    ].join('\n');
  return [
    ...entete,
    '# DATABASE_URL = mysql://utilisateur:mot-de-passe@hôte:port/base',
    'U=${DATABASE_URL#*://}; ID=${U%%@*}; HP=${U#*@}; HOTE=${HP%%/*}; BASE=${HP#*/}',
    'MYSQL_PWD=${ID#*:}; export MYSQL_PWD; UTIL=${ID%%:*}; H=${HOTE%%:*}; P=${HOTE#*:}; [ "$P" = "$HOTE" ] && P=3306',
    'case "$SOUVERAIN_EXPORT_FORMAT" in',
    '  sql.gz) gzip -dc export | exec mariadb -h "$H" -P "$P" -u "$UTIL" "$BASE" ;;',
    '  sql) exec mariadb -h "$H" -P "$P" -u "$UTIL" "$BASE" < export ;;',
    '  *) echo "format non pris en charge pour MariaDB (sql, sql.gz)" >&2; exit 2 ;;',
    'esac',
  ].join('\n');
}

export function nomJobImportBase(technique: string, sha256: string): string {
  return `import-base-${createHash('sha256').update(`${technique}\n${sha256}`).digest('hex').slice(0, 16)}`;
}

export function objetJobImportBase(
  technique: string,
  moteur: MoteurBase,
  format: string,
  sha256: string,
  urlExport: string,
  c: ConfigImportBase,
  o: OptionsCharge = {},
): ObjetKube {
  const image = c.images[moteur];
  if (image === undefined)
    throw new ErreurMetier(
      'BASE_IMPORT_TOOL_NOT_CONFIGURED',
      501,
      `APP-06 : image des outils ${moteur} non figée : version à figer par le MOA (SOUVERAIN_IMPORT_BASE_IMAGE_${moteur.toUpperCase()})`,
    );
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: nomJobImportBase(technique, sha256),
      namespace: espaceDe(technique),
      labels: { 'souverain.internal/application': technique, 'souverain.internal/tache': 'import-base' },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: c.delaiS,
      ttlSecondsAfterFinished: 86_400,
      template: {
        metadata: {
          labels: { 'souverain.internal/application': technique, 'souverain.internal/tache': 'import-base' },
        },
        spec: {
          restartPolicy: 'Never',
          serviceAccountName: compteDe(technique),
          automountServiceAccountToken: false,
          ...(o.bancSansGvisor === true ? {} : { runtimeClassName: 'gvisor' }),
          securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
          volumes: [
            { name: 'travail', emptyDir: { sizeLimit: c.disque } },
            { name: 'tmp', emptyDir: { sizeLimit: '64Mi' } },
          ],
          containers: [
            {
              name: 'import-base',
              image,
              imagePullPolicy: 'IfNotPresent',
              command: ['sh', '-c', scriptImport(moteur)],
              env: [
                { name: 'SOUVERAIN_EXPORT_URL', value: urlExport },
                { name: 'SOUVERAIN_EXPORT_SHA256', value: sha256 },
                { name: 'SOUVERAIN_EXPORT_FORMAT', value: format },
              ],
              // Les identifiants de la base : le Secret de l'application elle-même, lu par le kubelet, jamais par la plateforme.
              envFrom: [{ secretRef: { name: SECRET_SERVICES, optional: true } }],
              resources: {
                requests: { cpu: '100m', memory: '128Mi' },
                limits: { cpu: c.processeur, memory: c.memoire, 'ephemeral-storage': c.disque },
              },
              volumeMounts: [
                { name: 'travail', mountPath: '/travail' },
                { name: 'tmp', mountPath: '/tmp' },
              ],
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

export interface PorteImportBase {
  readonly config: ConfigImportBase;
  readonly jobs: PorteJobs;
  readonly options?: OptionsCharge;
  readonly pasMs?: number;
  /** Sauvegarde AVANT l'import (BAK-02) et restauration en cas d'échec : `PorteDonnees` du moteur. */
  readonly donnees: {
    sauvegarder: (technique: string) => Promise<{ readonly id: string }>;
    restaurer?: (technique: string, sauvegardeId: string) => Promise<void>;
  };
  /** Sonde de l'application après l'import (la même que celle du déploiement). */
  readonly sonde: (technique: string) => Promise<boolean>;
}

interface LigneApplication {
  id: string;
  identifiant_technique: string;
  classe: string;
  manifeste: { spec?: { services?: { database?: { engine?: string } } } };
}

/**
 * Applique un dépôt de base VÉRIFIÉ à une application : paire (code inchangé, nouveau schéma), sauvegarde, Job d'import,
 * sonde, bascule ; échec : la base revient à la sauvegarde et la paire précédente reste en service. Rejouable (INV-07) :
 * le même export déjà appliqué est rendu tel quel, sans second Job.
 */
export async function appliquerBase(
  pool: pg.Pool,
  p: PorteDepots,
  pi: PorteImportBase | undefined,
  x: Contexte,
  o: { organisationId: string; id: string; applicationId: string; maintenant: Date },
): Promise<{ depot: VueDepotSources; paire: number; dejaAppliquee: boolean }> {
  if (pi === undefined)
    throw new ErreurMetier(
      'BASE_IMPORT_NOT_CONFIGURED',
      501,
      'APP-06 : l’import de base n’est pas configuré sur ce plan de contrôle : version des outils à figer par le MOA',
    );
  const l = await lireLigneDepot(pool, o.organisationId, o.id);
  if (l.nature !== 'base')
    throw new ErreurMetier('SOURCE_NOT_BASE', 422, 'APP-06 : ce dépôt est du code, pas une base');
  if (l.etat !== 'VERIFIE' && l.etat !== 'LIE')
    throw new ErreurMetier(
      'SOURCE_NOT_VERIFIED',
      409,
      `APP-06 : le dépôt est à l’état ${l.etat} ; il doit être vérifié d’abord`,
    );
  const a = (
    await pool.query<LigneApplication>(
      `SELECT id, identifiant_technique, classe, manifeste FROM applications
        WHERE id = $1 AND organisation_id = $2 AND etat NOT IN ('SUPPRESSION', 'RETENTION', 'SUPPRIMEE')`,
      [o.applicationId, o.organisationId],
    )
  ).rows[0];
  if (a === undefined) throw new ErreurMetier('APPLICATION_NOT_FOUND', 404, 'application introuvable');
  const moteur = a.manifeste.spec?.services?.database?.engine;
  if (a.classe === 'statique' || (moteur !== 'postgresql' && moteur !== 'mariadb'))
    throw new ErreurMetier(
      'BASE_REFUSED',
      422,
      'APP-06 : l’application n’a pas de base PostgreSQL ou MariaDB déclarée (spec.services.database.engine)',
    );
  if (moteur === 'mariadb' && !['sql', 'sql.gz'].includes(l.format))
    throw new ErreurMetier(
      'BASE_REFUSED',
      422,
      'APP-06 : MariaDB reçoit un export SQL (sql, sql.gz), pas un vidage binaire',
    );
  if (l.application_id !== null && l.application_id !== a.id)
    throw new ErreurMetier('SOURCE_LINKED', 409, 'APP-06 : ce dépôt est déjà lié à une autre application');
  // La base ne change que SOUS un code en service : jamais de base orpheline (décision du 2026-12-29).
  const courante = await paireActive(pool, { applicationId: a.id });
  const code =
    courante?.code ??
    (
      await pool.query<{ empreinte_image: string }>(
        "SELECT empreinte_image FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'",
        [a.id],
      )
    ).rows[0]?.empreinte_image;
  if (code === undefined)
    throw new ErreurMetier(
      'NO_ACTIVE_CODE',
      409,
      'APP-06 : aucune version du code en service : déployer le code d’abord, la base lui est liée',
    );
  const technique = a.identifiant_technique;
  const espace = espaceDe(technique);
  const schema = `import:${l.sha256}`;
  const job = objetJobImportBase(
    technique,
    moteur,
    l.format,
    l.sha256,
    p.stockage.urlLecture(l.cle, EXPIRATION_PRESIGNEE_MAX_S, o.maintenant),
    pi.config,
    pi.options,
  );
  const etapes: EtapesPaire = {
    sauvegarder: () => pi.donnees.sauvegarder(technique),
    migrer: async () => {
      if ((await pi.jobs.lire(espace, job.metadata.name)) === undefined) await pi.jobs.creer(job);
      for (
        const fin = Date.now() + (pi.config.delaiS + 60) * 1000;
        ;
        await new Promise((ok) => setTimeout(ok, pi.pasMs ?? 1000))
      ) {
        const e = await pi.jobs.lire(espace, job.metadata.name);
        if (e?.etat === 'reussi') return;
        if (e?.etat === 'echec') throw new Error(`l’import a échoué (${e.raison ?? 'sans raison'})`);
        if (Date.now() >= fin) throw new Error('l’import n’a pas fini dans le délai');
      }
    },
    demarrer: () => Promise.resolve(),
    sonde: () => pi.sonde(technique),
    retablirCode: () => Promise.resolve(),
    retablirBase: async (_precedente, sauvegardeId) => {
      if (sauvegardeId === null || pi.donnees.restaurer === undefined)
        throw new ErreurMetier(
          'ROLLBACK_BASE_UNAVAILABLE',
          500,
          'APP-06 : restauration impossible (service de sauvegarde absent)',
        );
      await pi.donnees.restaurer(technique, sauvegardeId);
    },
  };
  const r = await deployerPaire(
    pool,
    { organisationId: o.organisationId, applicationId: a.id },
    { code, schema },
    etapes,
    // Un export est appliqué dans UNE transaction : son échec ne laisse rien ; la restauration ne sert qu'à la sonde.
    { depotBaseId: l.id, migrationAtomique: true },
  );
  await transaction(pool, async (c) => {
    await c.query(
      "UPDATE depots_sources SET etat = 'LIE', application_id = $3, lie_le = coalesce(lie_le, $4) WHERE id = $1 AND organisation_id = $2",
      [l.id, o.organisationId, a.id, o.maintenant],
    );
    await auditer(c, {
      auteur: x.auteur,
      action: 'depot.sources.appliquer_base',
      ressource: `depot-sources:${l.id}`,
      apres: { application: a.id, paire: r.paire.numero, schema },
      ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
    });
  });
  return {
    depot: vueDepotSources(await lireLigneDepot(pool, o.organisationId, o.id), o.maintenant),
    paire: r.paire.numero,
    dejaAppliquee: r.dejaActive,
  };
}
