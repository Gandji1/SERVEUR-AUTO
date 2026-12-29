/**
 * APP-03, APP-05 — CONSTRUCTION D'UNE IMAGE À PARTIR D'UN PAQUET DE SOURCES déposé (depots-sources.ts).
 *
 * COMPOSANT FIXÉ PAR L'UTILISATEUR (décision du 2026-12-29 ; ENG-11 levée ; ADR-55 « Proposée », ratification du MOA
 * attendue) : BuildKit SANS PRIVILÈGES (rootless), dans un espace isolé, SANS secret de production, l'image du constructeur
 * étant désignée par son EMPREINTE (versions.lock, section [buildkit]). Aucun autre composant (Kaniko, Buildah) n'est prévu.
 *
 * Enveloppe d'isolation du Job (prouvée par tests/sources/construction-sources.test.ts, jamais par la seule lecture) :
 *  - aucun secret : ni `envFrom`, ni `secretKeyRef`, ni volume de secret, ni jeton de compte de service ; la seule capacité
 *    qu'il porte est l'URL présignée de LECTURE du paquet (15 minutes au plus, un seul objet) ;
 *  - non root (65532), profil seccomp du runtime, aucune capacité sauf celles que le profil non privilégié de BuildKit
 *    exige : AUCUNE n'est ajoutée ici, `allowPrivilegeEscalation: false`, jamais `privileged` ;
 *  - classe d'exécution gVisor (APP-14) sauf banc, limites de processeur, mémoire, disque et durée ;
 *  - espace dédié au réseau fermé (infra/platform/construction/espace-construction.yaml : DNS, stockage des sources,
 *    registre) ; nom déterministe (INV-07) : rejouer l'étape retrouve le Job.
 * Le code du locataire s'exécute (instructions du Dockerfile) dans ce Job et nulle part ailleurs : c'est une donnée NON FIABLE.
 *
 * Suite d'un Job réussi : l'empreinte est LUE au registre à l'étiquette `src-<sha256 du paquet>`, puis analysée et SIGNÉE
 * (publication-image.ts) ; la clé de publication est une clé du MOA (ENG-10) : sans elle sur le plan de contrôle, l'image reste
 * « A_PUBLIER » et l'opérateur la publie avec l'outil `publier-image` (voir docs/exploitation/depot-de-code.md).
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { auditer } from '../donnees/audit.js';
import { transaction } from '../donnees/base.js';
import type { ObjetKube, OptionsCharge } from './deploiement.js';
import { lireLigneDepot, type PorteDepots, type VueDepotSources, vueDepotSources } from './depots-sources.js';
import { ErreurMetier } from './erreurs.js';
import type { PorteJobs } from './migration-application.js';
import type { Contexte } from './organisations.js';
import { publierImage, type ConfigPublication } from './publication-image.js';
import type { RegistreOci } from './signature-image.js';
import { EXPIRATION_PRESIGNEE_MAX_S } from './urls-presignees.js';

/** Configuration de BuildKit : AUCUNE valeur par défaut pour l'image (elle se fige par empreinte, décision du MOA). */
export interface ConfigBuildkit {
  /** Image BuildKit rootless, désignée par son empreinte. */
  readonly image: string;
  readonly espace: string;
  readonly compte: string;
  readonly delaiS: number;
  readonly memoire: string;
  readonly processeur: string;
  readonly disque: string;
  /** Registre interne en HTTP clair (banc seulement) : BuildKit pousse alors avec `registry.insecure=true`. */
  readonly registreHttp?: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Lit la configuration de BuildKit. Absente (aucune variable) : `undefined`, la construction est refusée en 501 avec
 * « version à figer par le MOA ». Image posée mais pas par empreinte : démarrage refusé (SEC-11).
 */
export function configBuildkitDeLEnvironnement(env: Env): ConfigBuildkit | undefined {
  const image = env['SOUVERAIN_BUILDKIT_IMAGE'];
  if (image === undefined || image === '') return undefined;
  if (!/^[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}$/.test(image))
    throw new Error('SOUVERAIN_BUILDKIT_IMAGE : image désignée par son empreinte exigée (…@sha256:<64 hexadécimaux>)');
  const nom = (n: string, d: string): string => {
    const v = env[n] ?? d;
    if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(v)) throw new Error(`${n} : nom Kubernetes attendu`);
    return v;
  };
  const q = (n: string, d: string): string => {
    const v = env[n] ?? d;
    if (!/^[0-9]+(m|Mi|Gi|Ti)?$/.test(v)) throw new Error(`${n} : quantité Kubernetes attendue`);
    return v;
  };
  const delaiS = Number(env['SOUVERAIN_BUILDKIT_DELAI_S'] ?? '1800');
  if (!Number.isInteger(delaiS) || delaiS < 60 || delaiS > 14_400)
    throw new Error('SOUVERAIN_BUILDKIT_DELAI_S : entier entre 60 et 14400');
  return {
    image,
    espace: nom('SOUVERAIN_BUILDKIT_ESPACE', 'construction-sources'),
    compte: nom('SOUVERAIN_BUILDKIT_COMPTE', 'constructeur'),
    delaiS,
    memoire: q('SOUVERAIN_BUILDKIT_MEMOIRE', '4Gi'),
    processeur: q('SOUVERAIN_BUILDKIT_PROCESSEUR', '2'),
    disque: q('SOUVERAIN_BUILDKIT_DISQUE', '20Gi'),
    ...(env['SOUVERAIN_BUILDKIT_REGISTRE_HTTP'] === 'oui' ? { registreHttp: true } : {}),
  };
}

/** Gabarits de Dockerfile par modèle technique, utilisés quand le paquet n'a pas de Dockerfile (APP-09). */
export const GABARITS_DOCKERFILE: Readonly<Record<string, string>> = {
  node: [
    '# Gabarit « node » (APP-09) : le paquet contient package.json ; ses dépendances sont fournies (node_modules) :',
    "# l'espace de construction n'a pas d'accès au registre npm.",
    'FROM mirror.gcr.io/library/node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5',
    'WORKDIR /app',
    'COPY . /app',
    'ENV NODE_ENV=production',
    'USER 65532',
    'EXPOSE 8080',
    'CMD ["node", "."]',
    '',
  ].join('\n'),
  php: [
    '# Gabarit « php » (APP-09) : le paquet contient index.php.',
    'FROM mirror.gcr.io/library/php:8.4-cli',
    'RUN docker-php-ext-install -j2 mysqli >/dev/null && rm -rf /tmp/pear /usr/src/php.tar.xz',
    'WORKDIR /app',
    'COPY . /app',
    'USER 65532',
    'EXPOSE 8080',
    'CMD ["php", "-S", "0.0.0.0:8080", "-t", "/app"]',
    '',
  ].join('\n'),
};
export const NOM_DOCKERFILE_GABARIT = 'Dockerfile.souverain';

/** Étiquette de l'image construite : l'empreinte SHA-256 du paquet, pour que la relecture retrouve CE paquet. */
export const etiquettePaquet = (sha256: string): string => `src-${sha256}`;

/**
 * Script du Job : récupère le paquet par l'URL présignée, VÉRIFIE sa somme, l'extrait (le paquet est déjà validé : aucun lien,
 * aucun chemin sortant), puis construit et pousse. `set -eu` : la moindre erreur arrête le Job (jamais d'image « à moitié »).
 */
export const SCRIPT_CONSTRUCTION = [
  'set -eu',
  'mkdir -p "$HOME/.local/tmp" "$HOME/.local/share/buildkit" "$XDG_RUNTIME_DIR"',
  'cd /travail',
  'wget -q -O source "$SOUVERAIN_SOURCE_URL"',
  'echo "$SOUVERAIN_SOURCE_SHA256  source" | sha256sum -c - >/dev/null',
  'mkdir ctx',
  'case "$SOUVERAIN_SOURCE_FORMAT" in',
  '  tar) tar -xf source -C ctx ;;',
  '  tar.gz) tar -xzf source -C ctx ;;',
  '  zip) unzip -q source -d ctx ;;',
  '  *) echo "format inconnu" >&2; exit 2 ;;',
  'esac',
  'cd "ctx/$SOUVERAIN_RACINE"',
  'if [ -n "$SOUVERAIN_DOCKERFILE" ] && [ -f "$SOUVERAIN_DOCKERFILE" ]; then F="$SOUVERAIN_DOCKERFILE";',
  `elif [ -n "$SOUVERAIN_DOCKERFILE_GABARIT" ]; then printf '%s' "$SOUVERAIN_DOCKERFILE_GABARIT" > ${NOM_DOCKERFILE_GABARIT}; F=${NOM_DOCKERFILE_GABARIT};`,
  'else echo "aucun Dockerfile ni modèle technique" >&2; exit 3; fi',
  'SORTIE="type=image,name=$SOUVERAIN_IMAGE_CIBLE,push=true$SOUVERAIN_SORTIE_OPTIONS"',
  'exec buildctl-daemonless.sh build --frontend dockerfile.v0 --local context=. --local dockerfile=. --opt filename="$F" --output "$SORTIE"',
].join('\n');

export interface DemandeConstruction {
  readonly identifiantOrganisation: string;
  /** Nom de l'image dans le dépôt de l'organisation : « <organisation>/<nom> ». */
  readonly depotImage: string;
  readonly sha256: string;
  readonly format: 'zip' | 'tar' | 'tar.gz';
  readonly racine: string;
  readonly dockerfile?: string;
  readonly modele?: string;
  readonly urlSource: string;
  readonly tentative: number;
}

export function nomJobBuildkit(organisation: string, sha256: string, tentative: number): string {
  const h = createHash('sha256')
    .update(`${organisation}\n${sha256}\n${String(tentative)}`)
    .digest('hex');
  return `source-${h.slice(0, 16)}`;
}

/** L'image construite est dans le dépôt de l'organisation (SEC-11) ; nom : segments OCI en minuscules. */
export const DEPOT_IMAGE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

export function objetJobBuildkit(
  d: DemandeConstruction,
  c: ConfigBuildkit,
  registreInterne: string,
  o: OptionsCharge = {},
): ObjetKube {
  if (!/@sha256:[0-9a-f]{64}$/.test(c.image))
    throw new ErreurMetier('IMAGE_NOT_BY_DIGEST', 422, 'SEC-11 : image du constructeur par empreinte');
  if (!DEPOT_IMAGE.test(d.depotImage) || d.depotImage.split('/')[0] !== d.identifiantOrganisation)
    throw new ErreurMetier(
      'IMAGE_NOT_OWNED',
      422,
      'APP-03 : l’image construite doit être dans le dépôt de l’organisation',
    );
  const gabarit = d.modele === undefined ? undefined : GABARITS_DOCKERFILE[d.modele];
  if (d.modele !== undefined && gabarit === undefined)
    throw new ErreurMetier('BUILD_MODEL_UNKNOWN', 422, `APP-09 : modèle technique inconnu « ${d.modele} » (node, php)`);
  const cible = `${registreInterne}/${d.depotImage}:${etiquettePaquet(d.sha256)}`;
  const labels = {
    'souverain.internal/tache': 'construction-sources',
    'souverain.internal/organisation': d.identifiantOrganisation,
  };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: nomJobBuildkit(d.identifiantOrganisation, d.sha256, d.tentative), namespace: c.espace, labels },
    spec: {
      // Une seule exécution : une construction échouée ne se relance pas seule (nouvelle tentative = nouveau Job).
      backoffLimit: 0,
      activeDeadlineSeconds: c.delaiS,
      ttlSecondsAfterFinished: 86_400,
      template: {
        metadata: {
          labels: {
            'souverain.internal/tache': 'construction-sources',
            ...(o.bancSansGvisor === true ? {} : { 'souverain.internal/code': 'non-verifie' }),
          },
        },
        spec: {
          restartPolicy: 'Never',
          serviceAccountName: c.compte,
          // Ni jeton de l'API Kubernetes, ni secret : le code du locataire s'exécute ici (APP-05).
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          ...(o.bancSansGvisor === true ? {} : { runtimeClassName: 'gvisor' }),
          // Utilisateur « user » (1000) de l'image BuildKit rootless : c'est lui qui détient les plages d'identifiants
          // subordonnés (/etc/subuid). Essai réel dans Docker : tests/sources/buildkit-reel.test.ts.
          securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
          volumes: [
            { name: 'travail', emptyDir: { sizeLimit: c.disque } },
            { name: 'tmp', emptyDir: { sizeLimit: '256Mi' } },
            // BuildKit sans privilèges écrit son état (couches, cache) dans le répertoire personnel de l'utilisateur.
            { name: 'home', emptyDir: { sizeLimit: c.disque } },
          ],
          containers: [
            {
              name: 'construction',
              image: c.image,
              imagePullPolicy: 'IfNotPresent',
              command: ['sh', '-c', SCRIPT_CONSTRUCTION],
              // Seules variables : des désignations. L'URL de lecture est une capacité à durée courte sur UN objet.
              env: [
                { name: 'SOUVERAIN_SOURCE_URL', value: d.urlSource },
                { name: 'SOUVERAIN_SOURCE_SHA256', value: d.sha256 },
                { name: 'SOUVERAIN_SOURCE_FORMAT', value: d.format },
                { name: 'SOUVERAIN_RACINE', value: d.racine },
                { name: 'SOUVERAIN_DOCKERFILE', value: d.dockerfile ?? '' },
                { name: 'SOUVERAIN_DOCKERFILE_GABARIT', value: gabarit ?? '' },
                { name: 'SOUVERAIN_IMAGE_CIBLE', value: cible },
                { name: 'SOUVERAIN_SORTIE_OPTIONS', value: c.registreHttp === true ? ',registry.insecure=true' : '' },
                { name: 'BUILDKITD_FLAGS', value: '--oci-worker-no-process-sandbox' },
                { name: 'HOME', value: '/home/user' },
                { name: 'XDG_RUNTIME_DIR', value: '/home/user/.run' },
              ],
              resources: {
                requests: { cpu: '250m', memory: '512Mi' },
                limits: { cpu: c.processeur, memory: c.memoire, 'ephemeral-storage': c.disque },
              },
              volumeMounts: [
                { name: 'travail', mountPath: '/travail' },
                { name: 'tmp', mountPath: '/tmp' },
                { name: 'home', mountPath: '/home/user' },
              ],
              // Profil que BuildKit sans privilèges EXIGE (essais réels : sous le profil seccomp par défaut, sans SETUID/SETGID ou
              // avec no_new_privs, il ne démarre pas : newuidmap) : seccomp et AppArmor non confinés, SETUID et SETGID seuls,
              // élévation permise pour le binaire newuidmap. Jamais `privileged`. Compensé par gVisor (APP-14), l'espace fermé,
              // l'absence de secret et de jeton. Décision du MOA à confirmer (ADR-55) ; sous gVisor : NON VÉRIFIÉ.
              securityContext: {
                privileged: false,
                allowPrivilegeEscalation: true,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'], add: ['SETUID', 'SETGID'] },
                seccompProfile: { type: 'Unconfined' },
                appArmorProfile: { type: 'Unconfined' },
              },
            },
          ],
        },
      },
    },
  };
}

export interface PorteConstructionSources {
  readonly config: ConfigBuildkit;
  readonly jobs: PorteJobs;
  readonly registre: Pick<RegistreOci, 'manifeste'>;
  readonly registreInterne: string;
  /** Analyse puis signature (clé du MOA) ; absente : l'image reste « A_PUBLIER » (publication par l'opérateur). */
  readonly publication?: Omit<ConfigPublication, 'pool'>;
  readonly options?: OptionsCharge;
}

export type EtatConstruction = 'EN_COURS' | 'A_PUBLIER' | 'PRETE';
export interface ResultatConstruction {
  readonly etat: EtatConstruction;
  readonly depot: VueDepotSources;
  readonly image?: { readonly depot: string; readonly empreinte: string; readonly reference: string };
  /** Étape suivante pour l'opérateur quand la publication n'est pas faite par le plan de contrôle. */
  readonly commande?: string;
}

const MOT_IMAGE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

/**
 * Fait AVANCER la construction d'un dépôt vérifié. Chaque appel est idempotent (INV-07) : pas de Job → il est créé ;
 * Job en cours → EN_COURS ; Job échoué → BUILD_FAILED (422) ; Job réussi → l'empreinte est lue au registre, analysée et
 * signée (ou « A_PUBLIER »), puis inscrite sur le dépôt. Un dépôt déjà construit rend son image sans rien relancer.
 */
export async function avancerConstruction(
  pool: pg.Pool,
  p: PorteDepots,
  pc: PorteConstructionSources | undefined,
  x: Contexte,
  o: {
    organisationId: string;
    id: string;
    nomImage?: string;
    modele?: string;
    tentative?: number;
    maintenant: Date;
    auteur: string;
  },
): Promise<ResultatConstruction> {
  if (pc === undefined)
    throw new ErreurMetier(
      'BUILDER_NOT_CONFIGURED',
      501,
      'APP-05 : le constructeur BuildKit n’est pas configuré sur ce plan de contrôle : version à figer par le MOA (SOUVERAIN_BUILDKIT_IMAGE, ADR-55 proposée)',
    );
  const l = await lireLigneDepot(pool, o.organisationId, o.id);
  if (l.nature !== 'code')
    throw new ErreurMetier('SOURCE_NOT_CODE', 422, 'APP-05 : seul un dépôt de code se construit (la base s’importe)');
  if (l.etat !== 'VERIFIE' && l.etat !== 'LIE')
    throw new ErreurMetier(
      'SOURCE_NOT_VERIFIED',
      409,
      `APP-05 : le dépôt est à l’état ${l.etat} ; il doit être vérifié avant toute construction`,
    );
  if (l.image_depot !== null && l.image_empreinte !== null)
    return {
      etat: 'PRETE',
      depot: vueDepotSources(l, o.maintenant),
      image: imageDe(pc.registreInterne, l.image_depot, l.image_empreinte),
    };
  const inv = l.inventaire as { racine?: string; dockerfile?: string } | null;
  const org = await pool.query<{ identifiant: string }>(
    'SELECT identifiant FROM organisations WHERE id = $1 AND supprime_le IS NULL',
    [o.organisationId],
  );
  const identifiant = org.rows[0]?.identifiant;
  if (identifiant === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
  const nomImage = o.nomImage ?? 'app';
  if (!MOT_IMAGE.test(nomImage))
    throw new ErreurMetier('SOURCE_INVALID', 422, 'APP-03 : nom d’image invalide (minuscules, chiffres, « . _ - »)');
  if (inv?.dockerfile === undefined && o.modele === undefined)
    throw new ErreurMetier(
      'BUILD_NO_DOCKERFILE',
      422,
      'APP-09 : le paquet n’a ni Dockerfile ni Containerfile ; ajouter un Dockerfile ou choisir un modèle technique (node, php)',
    );
  const depotImage = `${identifiant}/${nomImage}`;
  const demande: DemandeConstruction = {
    identifiantOrganisation: identifiant,
    depotImage,
    sha256: l.sha256,
    format: l.format as 'zip' | 'tar' | 'tar.gz',
    racine: inv?.racine ?? '',
    ...(inv?.dockerfile !== undefined ? { dockerfile: inv.dockerfile } : {}),
    ...(o.modele !== undefined && inv?.dockerfile === undefined ? { modele: o.modele } : {}),
    urlSource: p.stockage.urlLecture(l.cle, EXPIRATION_PRESIGNEE_MAX_S, o.maintenant),
    tentative: o.tentative ?? 1,
  };
  const job = objetJobBuildkit(demande, pc.config, pc.registreInterne, pc.options);
  const { espace } = pc.config;
  const nom = job.metadata.name;
  const etat = await pc.jobs.lire(espace, nom);
  if (etat === undefined) {
    await pc.jobs.creer(job);
    await transaction(pool, (c) =>
      auditer(c, {
        auteur: x.auteur,
        action: 'depot.sources.construire',
        ressource: `depot-sources:${l.id}`,
        apres: { sha256: l.sha256, image: depotImage, tentative: demande.tentative },
        ...(x.adresse !== undefined ? { adresse: x.adresse } : {}),
      }),
    );
    return { etat: 'EN_COURS', depot: vueDepotSources(l, o.maintenant) };
  }
  if (etat.etat === 'en-cours') return { etat: 'EN_COURS', depot: vueDepotSources(l, o.maintenant) };
  if (etat.etat === 'echec')
    throw new ErreurMetier(
      'BUILD_FAILED',
      422,
      `APP-05 : la construction a échoué (${etat.raison ?? 'sans raison'}) ; aucune image publiée. Corriger le paquet, ou relancer avec « tentative » + 1`,
    );
  // Job réussi : l'empreinte est lue au registre, à l'étiquette du paquet.
  const manifeste = await pc.registre.manifeste(depotImage, etiquettePaquet(l.sha256));
  if (manifeste === undefined)
    throw new ErreurMetier(
      'BUILD_NO_IMAGE',
      422,
      'APP-05 : la construction n’a poussé aucune image à l’étiquette du paquet',
    );
  const empreinte = `sha256:${createHash('sha256').update(manifeste).digest('hex')}`;
  const publiee = await pool.query('SELECT 1 FROM images_publiees WHERE depot = $1 AND empreinte = $2', [
    depotImage,
    empreinte,
  ]);
  if (publiee.rowCount === 0) {
    if (pc.publication === undefined)
      return {
        etat: 'A_PUBLIER',
        depot: vueDepotSources(l, o.maintenant),
        image: imageDe(pc.registreInterne, depotImage, empreinte),
        commande: `node apps/api/dist/outils/publier-image.js --organisation ${identifiant} --depot ${depotImage} --empreinte ${empreinte}`,
      };
    await publierImage(
      { ...pc.publication, pool },
      {
        organisationId: o.organisationId,
        identifiantOrganisation: identifiant,
        depot: depotImage,
        empreinte,
        auteur: o.auteur,
      },
    );
  }
  const r = await pool.query<typeof l>(
    `UPDATE depots_sources SET image_depot = $3, image_empreinte = $4
      WHERE id = $1 AND organisation_id = $2 AND image_depot IS NULL RETURNING *`,
    [l.id, o.organisationId, depotImage, empreinte],
  );
  const n = r.rows[0] ?? (await lireLigneDepot(pool, o.organisationId, o.id));
  return {
    etat: 'PRETE',
    depot: vueDepotSources(n, o.maintenant),
    image: imageDe(pc.registreInterne, depotImage, empreinte),
  };
}

const imageDe = (
  registre: string,
  depot: string,
  empreinte: string,
): { depot: string; empreinte: string; reference: string } => ({
  depot,
  empreinte,
  reference: `${registre}/${depot}@${empreinte}`,
});
