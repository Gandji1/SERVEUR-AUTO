import { createHash } from 'node:crypto';
import type pg from 'pg';
import { ErreurMetier } from './erreurs.js';
import type { ObjetKube, OptionsCharge } from './deploiement.js';
import type { PorteJobs } from './migration-application.js';
import { publierImage, type ConfigPublication, type Publication } from './publication-image.js';

/**
 * APP-03 (source Git avec fichier de construction) et APP-05 (construction isolée, sans secret de production,
 * analyse puis signature, image désignée par son empreinte).
 *
 * CE QUI EST FIXÉ PAR LE DÉPÔT : le dépôt Git interne est Forgejo (ADR-19), le registre est Zot ; l'image construite
 * est analysée et signée par `publierImage` AVANT d'être déployable ; le déploiement ne voit que l'image par son
 * empreinte (une source `git` est résolue en image, voir `resoudreSourceGit`).
 * CE QUI NE L'EST PAS (ENG-01, ENG-11) : le COMPOSANT qui construit (BuildKit, Kaniko, Buildah… : aucun ADR, aucune ligne
 * de versions.lock). Ce module n'en choisit donc aucun : l'image du constructeur et sa commande sont une CONFIGURATION
 * sans valeur par défaut (`ConfigConstructeur`), et le module prouve l'ENVELOPPE d'isolation du Job, pas la construction.
 *
 * Enveloppe d'isolation du Job : aucun secret (ni envFrom, ni volume de secret, ni jeton de compte de service),
 * profil restreint (non root, système de fichiers racine en lecture seule, aucune capacité), classe gVisor (APP-14)
 * sauf banc, limites de ressources et de durée imposées, nom déterministe (idempotence, INV-07), et un espace dédié
 * (infra/platform/construction/espace-construction.yaml) dont le réseau est fermé sauf le dépôt Git, le registre et la
 * résolution de noms. Le code source du locataire est une donnée NON FIABLE : il s'exécute (instructions du fichier de
 * construction) dans ce Job et nulle part ailleurs.
 */
export interface SourceGit {
  /** « <organisation>/<dépôt> » du dépôt Git interne. */
  readonly repository: string;
  readonly commit: string;
  readonly buildFile: string;
}

const SEGMENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const DEPOT = new RegExp(`^(${SEGMENT})/(${SEGMENT})$`);
const COMMIT = /^[0-9a-f]{40}$/;
const FICHIER = /^[A-Za-z0-9._/-]{1,200}$/;
export const FICHIER_PAR_DEFAUT = 'Containerfile';

/** Valide la source `git` du manifeste ; le dépôt est celui de l'organisation (jamais le dépôt d'un autre locataire). */
export function lireSourceGit(source: unknown, identifiantOrganisation: string): SourceGit {
  const g = (source as { git?: { repository?: unknown; commit?: unknown; buildFile?: unknown } | null } | null)?.git;
  if (typeof g !== 'object' || g === null)
    throw new ErreurMetier('SOURCE_INVALID', 422, 'APP-03 : source git attendue');
  const repository = g.repository;
  const commit = g.commit;
  const buildFile = g.buildFile ?? FICHIER_PAR_DEFAUT;
  const m = typeof repository === 'string' ? DEPOT.exec(repository) : null;
  if (m === null)
    throw new ErreurMetier('SOURCE_INVALID', 422, 'APP-03 : dépôt Git « <organisation>/<dépôt> » attendu');
  if (m[1] !== identifiantOrganisation)
    throw new ErreurMetier('GIT_REPOSITORY_NOT_OWNED', 422, 'APP-03 : le dépôt Git doit appartenir à l’organisation');
  if (typeof commit !== 'string' || !COMMIT.test(commit))
    throw new ErreurMetier(
      'SOURCE_INVALID',
      422,
      'APP-03 : commit désigné par son empreinte SHA-1 complète (40 hexadécimaux)',
    );
  // Une branche ou une étiquette bougent ; seul le commit complet désigne ce qui est construit (reproductibilité).
  if (
    typeof buildFile !== 'string' ||
    !FICHIER.test(buildFile) ||
    buildFile.startsWith('/') ||
    buildFile.includes('//') ||
    buildFile.split('/').some((s) => s === '..' || s === '.' || s === '')
  )
    throw new ErreurMetier('SOURCE_INVALID', 422, 'APP-03 : fichier de construction relatif au dépôt, sans « .. »');
  return { repository: m[0], commit, buildFile };
}

/** Image construite et publiée pour un commit : (organisation, dépôt Git, commit, fichier) → image par empreinte. */
export interface PorteConstructions {
  resoudre(o: {
    organisationId: string;
    repository: string;
    commit: string;
    buildFile: string;
  }): Promise<{ depot: string; empreinte: string } | undefined>;
}

export function constructionsEnBase(pool: Pick<pg.Pool, 'query'>): PorteConstructions {
  return {
    async resoudre(o) {
      const r = await pool.query<{ depot: string; empreinte: string }>(
        `SELECT depot, empreinte FROM constructions
          WHERE organisation_id = $1 AND depot_git = $2 AND commit_git = $3 AND fichier_construction = $4`,
        [o.organisationId, o.repository, o.commit, o.buildFile],
      );
      return r.rows[0];
    },
  };
}

/**
 * Remplace une source `git` du manifeste ou d'une mise à jour par l'IMAGE construite pour ce commit. Sans résolveur
 * configuré, la source reste telle quelle et `analyserSource` la refuse (501 SOURCE_GIT_NOT_VERIFIED) : rien n'est
 * accepté en silence. Avec résolveur mais sans construction connue : refus explicite (BUILD_NOT_FOUND), jamais de
 * construction déclenchée par une demande de déploiement (la construction est une étape séparée et auditée).
 */
export async function resoudreSourceGit(
  q: Pick<pg.Pool, 'query'>,
  m: { readonly constructions?: PorteConstructions; readonly registreInterne: string },
  organisationId: string,
  source: unknown,
): Promise<unknown> {
  if (m.constructions === undefined) return source;
  if (typeof source !== 'object' || source === null || (source as { git?: unknown }).git === undefined) return source;
  const org = await q.query<{ identifiant: string }>(
    'SELECT identifiant FROM organisations WHERE id = $1 AND supprime_le IS NULL',
    [organisationId],
  );
  const identifiant = org.rows[0]?.identifiant;
  if (identifiant === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
  const g = lireSourceGit(source, identifiant);
  const c = await m.constructions.resoudre({ organisationId, ...g });
  if (c === undefined)
    throw new ErreurMetier(
      'BUILD_NOT_FOUND',
      422,
      'APP-03 : aucune image construite pour ce commit ; lancer d’abord la construction (outil construire-depuis-git)',
    );
  return { image: `${m.registreInterne}/${c.depot}@${c.empreinte}` };
}

// ── Job de construction isolé ──────────────────────────────────────────────────────────────────────────

/** Configuration du constructeur : AUCUNE valeur par défaut (le composant n'est pas fixé, ENG-11). */
export interface ConfigConstructeur {
  /** Image du constructeur, par empreinte, du registre interne (signée, admise). */
  readonly image: string;
  /** Commande du constructeur ; il lit les variables SOUVERAIN_* ci-dessous et pousse l'image à SOUVERAIN_IMAGE_CIBLE. */
  readonly commande: readonly string[];
  /** Espace dédié aux constructions (infra/platform/construction/espace-construction.yaml). */
  readonly espace: string;
  readonly compte: string;
  /** URL de base du Forgejo interne : le dépôt est lu à `<urlGit>/<organisation>/<dépôt>.git` (lecture seule). */
  readonly urlGit: string;
  readonly delaiS: number;
  readonly memoire: string;
  readonly processeur: string;
  readonly disque: string;
}

const TTL_JOB_S = 86_400;
/** Étiquette de l'image construite : le commit entier, pour qu'une relecture du registre retrouve CE commit. */
export const etiquetteCommit = (commit: string): string => `git-${commit}`;

export function nomJobConstruction(organisation: string, s: SourceGit): string {
  const h = createHash('sha256').update(`${organisation}\n${s.repository}\n${s.commit}\n${s.buildFile}`).digest('hex');
  return `construction-${h.slice(0, 16)}`;
}

export function objetJobConstruction(
  organisation: string,
  s: SourceGit,
  c: ConfigConstructeur,
  registreInterne: string,
  o: OptionsCharge = {},
): ObjetKube {
  if (!/@sha256:[0-9a-f]{64}$/.test(c.image))
    throw new ErreurMetier('IMAGE_NOT_BY_DIGEST', 422, 'SEC-11 : image du constructeur par empreinte');
  if (c.commande.length === 0) throw new Error('constructeur : commande requise (composant non fixé, ENG-11)');
  const cible = `${registreInterne}/${s.repository}:${etiquetteCommit(s.commit)}`;
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: nomJobConstruction(organisation, s),
      namespace: c.espace,
      labels: { 'souverain.internal/tache': 'construction', 'souverain.internal/organisation': organisation },
    },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: c.delaiS,
      ttlSecondsAfterFinished: TTL_JOB_S,
      template: {
        metadata: {
          labels: {
            'souverain.internal/tache': 'construction',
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
          securityContext: { runAsNonRoot: true, runAsUser: 65532, seccompProfile: { type: 'RuntimeDefault' } },
          volumes: [
            { name: 'travail', emptyDir: { sizeLimit: c.disque } },
            { name: 'tmp', emptyDir: { sizeLimit: '256Mi' } },
          ],
          containers: [
            {
              name: 'construction',
              image: c.image,
              imagePullPolicy: 'IfNotPresent',
              command: [...c.commande],
              // Seules variables : de simples désignations, aucune valeur secrète (la lecture du dépôt est anonyme
              // ou à jeton de lecture porté par le constructeur lui-même, décision du MOA non prise).
              env: [
                { name: 'SOUVERAIN_GIT_URL', value: `${c.urlGit.replace(/\/+$/, '')}/${s.repository}.git` },
                { name: 'SOUVERAIN_GIT_COMMIT', value: s.commit },
                { name: 'SOUVERAIN_BUILD_FILE', value: s.buildFile },
                { name: 'SOUVERAIN_IMAGE_CIBLE', value: cible },
                { name: 'HOME', value: '/tmp' },
              ],
              resources: {
                requests: { cpu: '250m', memory: '256Mi' },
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

export interface ConfigConstruction {
  readonly pool: Pick<pg.Pool, 'query'>;
  readonly jobs: PorteJobs;
  readonly constructeur: ConfigConstructeur;
  /** Analyse puis signature de l'image construite (APP-05) : la même chaîne que la publication par le locataire. */
  readonly publication: Omit<ConfigPublication, 'pool'>;
  readonly options?: OptionsCharge;
  readonly pasMs?: number;
}

export interface Construction extends Pick<Publication, 'depot' | 'empreinte'> {
  readonly dejaConstruite: boolean;
}

/**
 * Construit le commit demandé (étape séparée du déploiement, auditée), publie l'image (analyse, signature) puis
 * inscrit la correspondance commit → empreinte. Rejouable : une construction déjà inscrite n'en relance pas une autre.
 */
export async function construireDepuisGit(
  c: ConfigConstruction,
  o: { organisationId: string; identifiantOrganisation: string; source: unknown; auteur: string },
): Promise<Construction> {
  const s = lireSourceGit(o.source, o.identifiantOrganisation);
  const existante = await constructionsEnBase(c.pool).resoudre({ organisationId: o.organisationId, ...s });
  if (existante !== undefined) return { ...existante, dejaConstruite: true };
  const job = objetJobConstruction(
    o.identifiantOrganisation,
    s,
    c.constructeur,
    c.publication.registreInterne,
    c.options,
  );
  const { espace } = c.constructeur;
  const nom = job.metadata.name;
  if ((await c.jobs.lire(espace, nom)) === undefined) await c.jobs.creer(job);
  for (
    const fin = Date.now() + (c.constructeur.delaiS + 60) * 1000;
    ;
    await new Promise((ok) => setTimeout(ok, c.pasMs ?? 2000))
  ) {
    const e = await c.jobs.lire(espace, nom);
    if (e?.etat === 'reussi') break;
    if (e?.etat === 'echec')
      throw new ErreurMetier(
        'BUILD_FAILED',
        422,
        `APP-05 : la construction du commit ${s.commit.slice(0, 12)} a échoué (${e.raison ?? 'sans raison'}) ; aucune image publiée`,
      );
    if (Date.now() >= fin)
      throw new ErreurMetier('BUILD_TIMEOUT', 422, 'APP-05 : la construction n’a pas fini dans le délai');
  }
  // L'empreinte est lue sur le registre, à l'étiquette du commit : c'est elle qui est analysée, signée, inscrite.
  const manifeste = await c.publication.registre.manifeste(s.repository, etiquetteCommit(s.commit));
  if (manifeste === undefined)
    throw new ErreurMetier(
      'BUILD_NO_IMAGE',
      422,
      'APP-05 : la construction n’a poussé aucune image à l’étiquette du commit',
    );
  const empreinte = `sha256:${createHash('sha256').update(manifeste).digest('hex')}`;
  const p = await publierImage(
    { ...c.publication, pool: c.pool },
    {
      organisationId: o.organisationId,
      identifiantOrganisation: o.identifiantOrganisation,
      depot: s.repository,
      empreinte,
      auteur: o.auteur,
    },
  );
  await c.pool.query(
    `INSERT INTO constructions (organisation_id, depot_git, commit_git, fichier_construction, depot, empreinte, construit_par)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (organisation_id, depot_git, commit_git, fichier_construction) DO NOTHING`,
    [o.organisationId, s.repository, s.commit, s.buildFile, p.depot, p.empreinte, o.auteur],
  );
  return { depot: p.depot, empreinte: p.empreinte, dejaConstruite: false };
}
