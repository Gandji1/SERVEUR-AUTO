/**
 * APP-03, APP-05 — construction d'une image depuis un commit du dépôt Git interne : Job isolé (constructeur CONFIGURÉ,
 * aucun composant par défaut : ENG-11), puis analyse, signature, inscription du commit.
 *
 *   node apps/api/dist/outils/construire-depuis-git.js --organisation <id> --depot <organisation>/<dépôt> --commit <40 hex> [--fichier Containerfile]
 *
 * Environnement : celui de publier-image (base, registre, clé de publication, chaîne d'analyse), plus
 *   SOUVERAIN_CONSTRUCTEUR      fichier JSON { image, commande[], espace, compte, urlGit, delaiS, memoire, processeur, disque }
 *   KUBERNETES_SERVICE_HOST/PORT + compte de service du plan de contrôle (comme le moteur de déploiement)
 *   SOUVERAIN_BANC_SANS_GVISOR=oui (banc seulement, refusé en profil prod par le moteur)
 * Sans SOUVERAIN_CONSTRUCTEUR, l'outil refuse : le composant qui construit n'est pas fixé.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyseOsvHorsLigne, sbomSyft } from '../domaine/construction.js';
import {
  construireDepuisGit,
  FICHIER_PAR_DEFAUT,
  type ConfigConstructeur,
  type Construction,
} from '../domaine/construction-git.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import { signataireCle } from '../domaine/publication-image.js';
import { creerPool } from '../donnees/base.js';
import { jobsKubernetes } from '../infra/jobs-k8s.js';
import { registreHttpEcriture } from '../infra/registre-oci-ecriture.js';

type Env = Readonly<Record<string, string | undefined>>;
const exiger = (env: Env, nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`variable d'environnement requise : ${nom}`);
  return v;
};

export function lireArguments(argv: readonly string[]): {
  organisation: string;
  depot: string;
  commit: string;
  fichier: string;
} {
  const r: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === undefined || !k.startsWith('--') || v === undefined) throw new Error(`argument illisible : ${k ?? ''}`);
    r[k.slice(2)] = v;
  }
  const { organisation, depot, commit, fichier, ...autres } = r;
  if (organisation === undefined || depot === undefined || commit === undefined || Object.keys(autres).length > 0)
    throw new Error(
      'usage : --organisation <id> --depot <organisation>/<dépôt> --commit <40 hex> [--fichier <chemin>]',
    );
  return { organisation, depot, commit, fichier: fichier ?? FICHIER_PAR_DEFAUT };
}

export function lireConstructeur(texte: string): ConfigConstructeur {
  const j = JSON.parse(texte) as Partial<Record<keyof ConfigConstructeur, unknown>>;
  const chaines = ['image', 'espace', 'compte', 'urlGit', 'memoire', 'processeur', 'disque'] as const;
  for (const k of chaines)
    if (typeof j[k] !== 'string' || j[k] === '') throw new Error(`constructeur : « ${k} » requis`);
  if (!Array.isArray(j.commande) || j.commande.length === 0 || !j.commande.every((x) => typeof x === 'string'))
    throw new Error('constructeur : « commande » requise (liste de chaînes)');
  if (typeof j.delaiS !== 'number' || !Number.isInteger(j.delaiS) || j.delaiS < 60 || j.delaiS > 7200)
    throw new Error('constructeur : « delaiS » entier entre 60 et 7200');
  return j as unknown as ConfigConstructeur;
}

export async function lancer(env: Env, argv: readonly string[]): Promise<Construction> {
  const a = lireArguments(argv);
  const constructeur = lireConstructeur(readFileSync(exiger(env, 'SOUVERAIN_CONSTRUCTEUR'), 'utf8'));
  const hote = exiger(env, 'KUBERNETES_SERVICE_HOST');
  const dossier = '/var/run/secrets/kubernetes.io/serviceaccount';
  const pool = creerPool(exiger(env, 'SOUVERAIN_PG_APP'), { max: 1 });
  try {
    const org = await pool.query<{ id: string }>(
      'SELECT id FROM organisations WHERE identifiant = $1 AND supprime_le IS NULL',
      [a.organisation],
    );
    const organisationId = org.rows[0]?.id;
    if (organisationId === undefined) throw new ErreurMetier('ORGANIZATION_NOT_FOUND', 404, 'organisation introuvable');
    const url = exiger(env, 'SOUVERAIN_REGISTRE_URL');
    const ca = env['SOUVERAIN_REGISTRE_CA'];
    const compte = env['SOUVERAIN_REGISTRE_ECRITURE'];
    const basic =
      compte === undefined || compte === ''
        ? undefined
        : (JSON.parse(readFileSync(compte, 'utf8')) as { utilisateur: string; secret: string });
    return await construireDepuisGit(
      {
        pool,
        jobs: jobsKubernetes({
          serveur: `https://${hote.includes(':') ? `[${hote}]` : hote}:${env['KUBERNETES_SERVICE_PORT'] ?? '443'}`,
          ca: readFileSync(`${dossier}/ca.crt`),
          jeton: () => readFileSync(`${dossier}/token`, 'utf8').trim(),
        }),
        constructeur,
        publication: {
          registre: registreHttpEcriture(url, ca !== undefined && ca !== '' ? readFileSync(ca) : undefined, basic),
          chaine: {
            adresseRegistre: new URL(url).host,
            sbom: sbomSyft(exiger(env, 'SOUVERAIN_SYFT'), new URL(url).protocol === 'http:'),
            analyse: analyseOsvHorsLigne({
              binaire: exiger(env, 'SOUVERAIN_OSV_SCANNER'),
              dossierBase: exiger(env, 'SOUVERAIN_OSV_BASE'),
              ageMaxJours: Number(exiger(env, 'SOUVERAIN_OSV_AGE_MAX_JOURS')),
            }),
          },
          signataire: signataireCle(readFileSync(exiger(env, 'SOUVERAIN_CLE_PUBLICATION'), 'utf8')),
          registreInterne: exiger(env, 'SOUVERAIN_REGISTRE_INTERNE'),
        },
        options: env['SOUVERAIN_BANC_SANS_GVISOR'] === 'oui' ? { bancSansGvisor: true } : {},
      },
      {
        organisationId,
        identifiantOrganisation: a.organisation,
        source: { git: { repository: a.depot, commit: a.commit, buildFile: a.fichier } },
        auteur: 'outil:construire-depuis-git',
      },
    );
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  lancer(process.env, process.argv.slice(2)).then(
    (c) => {
      process.stdout.write(`${c.dejaConstruite ? 'déjà construite' : 'construite'} : ${c.depot}@${c.empreinte}\n`);
    },
    (e: unknown) => {
      const code = e instanceof ErreurMetier ? `${e.code} : ` : '';
      process.stderr.write(`construction refusée : ${code}${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
