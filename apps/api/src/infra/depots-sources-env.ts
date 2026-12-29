import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { sbomSyft, analyseOsvHorsLigne } from '../domaine/construction.js';
import { configBuildkitDeLEnvironnement, type PorteConstructionSources } from '../domaine/construction-sources.js';
import { attendrePret } from '../domaine/deploiement.js';
import type { PorteDepots } from '../domaine/depots-sources.js';
import { configImportBaseDeLEnvironnement, type PorteImportBase } from '../domaine/import-base.js';
import { reglagesDepotDeLEnvironnement } from '../domaine/limites-depot.js';
import type { Moteur } from '../domaine/applications.js';
import { signataireCle } from '../domaine/publication-image.js';
import type { CleS3 } from '../domaine/urls-presignees.js';
import { AnalyseurClamd } from './clamd.js';
import { jobsKubernetes } from './jobs-k8s.js';
import { registreHttpEcriture } from './registre-oci-ecriture.js';
import { StockageSourcesS3 } from './stockage-sources-s3.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Ce que les routes /depots-sources consomment : chaque porte est facultative, absente elle répond 501 « non configuré ». */
export interface ConfigDepotsSources {
  readonly depots: PorteDepots;
  readonly construction?: PorteConstructionSources;
  readonly importBase?: PorteImportBase;
}

const requise = (env: Env, nom: string): string => {
  const v = env[nom];
  if (v === undefined || v === '') throw new Error(`variable d'environnement requise : ${nom}`);
  return v;
};
const urlHttp = (nom: string, v: string): string => {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${nom} : URL attendue`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${nom} : http ou https attendu`);
  return u.origin;
};
function lireCle(fichier: string): CleS3 {
  let o: { id?: unknown; secret?: unknown };
  try {
    o = JSON.parse(readFileSync(fichier, 'utf8')) as typeof o;
  } catch (e) {
    throw new Error(`SOUVERAIN_DEPOT_CLE illisible : ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  if (
    typeof o.id !== 'string' ||
    !/^GK[0-9a-f]+$/.test(o.id) ||
    typeof o.secret !== 'string' ||
    !/^[0-9a-f]{64}$/.test(o.secret)
  )
    throw new Error('SOUVERAIN_DEPOT_CLE : identifiant GK… et secret de 64 caractères hexadécimaux requis');
  return { id: o.id, secret: o.secret };
}

/**
 * APP-03, APP-05, APP-06 — dépôt de code et de base, construction, import : lus de l'ENVIRONNEMENT (docs/exploitation/depot-de-code.md).
 * Tout ou rien pour le stockage : aucune variable `SOUVERAIN_DEPOT_S3*` posée, le dépôt n'est pas configuré (routes en 501) ;
 * à moitié posé, le démarrage est REFUSÉ. Aucune valeur par défaut pour ce qui désigne un composant, une clé ou une image.
 * Construction et import exigent le moteur de déploiement (accès à la grappe) ; leurs images sont par empreinte (« version à figer
 * par le MOA » tant qu'elles ne le sont pas). NON VÉRIFIÉ : la grappe réelle.
 */
export function depotsSourcesDeLEnvironnement(
  env: Env,
  pool: pg.Pool,
  moteur: Moteur | undefined,
  dossierServiceAccount = '/var/run/secrets/kubernetes.io/serviceaccount',
): ConfigDepotsSources | undefined {
  const posees = [
    'SOUVERAIN_DEPOT_S3',
    'SOUVERAIN_DEPOT_REGION',
    'SOUVERAIN_DEPOT_COMPARTIMENT',
    'SOUVERAIN_DEPOT_CLE',
  ].filter((n) => (env[n] ?? '') !== '');
  if (posees.length === 0) return undefined;
  const s3 = urlHttp('SOUVERAIN_DEPOT_S3', requise(env, 'SOUVERAIN_DEPOT_S3'));
  const publique =
    (env['SOUVERAIN_DEPOT_S3_PUBLIQUE'] ?? '') === ''
      ? s3
      : urlHttp('SOUVERAIN_DEPOT_S3_PUBLIQUE', requise(env, 'SOUVERAIN_DEPOT_S3_PUBLIQUE'));
  const compartiment = requise(env, 'SOUVERAIN_DEPOT_COMPARTIMENT');
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(compartiment))
    throw new Error('SOUVERAIN_DEPOT_COMPARTIMENT : nom de compartiment invalide');
  const clamd = /^([A-Za-z0-9.:-]+):([0-9]{1,5})$/.exec(requise(env, 'SOUVERAIN_DEPOT_CLAMD'));
  if (clamd?.[1] === undefined || clamd[2] === undefined || Number(clamd[2]) < 1 || Number(clamd[2]) > 65_535)
    throw new Error('SOUVERAIN_DEPOT_CLAMD : « hôte:port » attendu');
  const reglages = reglagesDepotDeLEnvironnement(env);
  const stockage = new StockageSourcesS3({
    baseInterne: s3,
    basePublique: publique,
    region: requise(env, 'SOUVERAIN_DEPOT_REGION'),
    compartiment,
    acces: lireCle(requise(env, 'SOUVERAIN_DEPOT_CLE')),
  });
  const depots: PorteDepots = {
    stockage,
    reglages,
    analyseur: new AnalyseurClamd({ hote: clamd[1], port: Number(clamd[2]) }),
  };
  const buildkit = configBuildkitDeLEnvironnement(env);
  const importer = configImportBaseDeLEnvironnement(env);
  if ((buildkit === undefined && importer === undefined) || moteur === undefined) {
    if ((buildkit !== undefined || importer !== undefined) && moteur === undefined)
      throw new Error(
        'SOUVERAIN_BUILDKIT_* ou SOUVERAIN_IMPORT_BASE_* posées sans moteur de déploiement (SOUVERAIN_REGISTRE_INTERNE)',
      );
    return { depots };
  }
  const hote = requise(env, 'KUBERNETES_SERVICE_HOST');
  const jobs = jobsKubernetes({
    serveur: `https://${hote.includes(':') ? `[${hote}]` : hote}:${env['KUBERNETES_SERVICE_PORT'] ?? '443'}`,
    ca: readFileSync(`${dossierServiceAccount}/ca.crt`),
    jeton: () => readFileSync(`${dossierServiceAccount}/token`, 'utf8').trim(),
  });
  const options = moteur.options ?? {};
  let construction: PorteConstructionSources | undefined;
  if (buildkit !== undefined) {
    const url = requise(env, 'SOUVERAIN_REGISTRE_URL');
    const ca = env['SOUVERAIN_REGISTRE_CA'];
    const compte = env['SOUVERAIN_REGISTRE_ECRITURE'];
    const basic =
      compte === undefined || compte === ''
        ? undefined
        : (JSON.parse(readFileSync(compte, 'utf8')) as { utilisateur: string; secret: string });
    const registre = registreHttpEcriture(url, ca !== undefined && ca !== '' ? readFileSync(ca) : undefined, basic);
    const cle = env['SOUVERAIN_CLE_PUBLICATION'];
    construction = {
      config: buildkit,
      jobs,
      registre,
      registreInterne: moteur.registreInterne,
      options,
      // Sans clé de publication sur le plan de contrôle, l'image reste « A_PUBLIER » : l'opérateur la publie (clé du MOA, ENG-10).
      ...(cle !== undefined && cle !== ''
        ? {
            publication: {
              registre,
              chaine: {
                adresseRegistre: new URL(url).host,
                sbom: sbomSyft(requise(env, 'SOUVERAIN_SYFT'), new URL(url).protocol === 'http:'),
                analyse: analyseOsvHorsLigne({
                  binaire: requise(env, 'SOUVERAIN_OSV_SCANNER'),
                  dossierBase: requise(env, 'SOUVERAIN_OSV_BASE'),
                  ageMaxJours: Number(requise(env, 'SOUVERAIN_OSV_AGE_MAX_JOURS')),
                }),
              },
              signataire: signataireCle(readFileSync(cle, 'utf8')),
              registreInterne: moteur.registreInterne,
            },
          }
        : {}),
    };
  }
  const donnees = moteur.donnees;
  const importBase: PorteImportBase | undefined =
    importer !== undefined && donnees !== undefined
      ? {
          config: importer,
          jobs,
          options,
          donnees: {
            sauvegarder: (t) => donnees.sauvegarder(t),
            ...(donnees.restaurer !== undefined
              ? { restaurer: (t, s) => donnees.restaurer?.(t, s) ?? Promise.resolve() }
              : {}),
          },
          sonde: async (technique) => {
            const r = await pool.query<{ image: string }>(
              `SELECT d.image FROM deploiements d JOIN applications a ON a.id = d.application_id
                WHERE a.identifiant_technique = $1 AND d.etat = 'ACTIF'`,
              [technique],
            );
            const image = r.rows[0]?.image;
            return (
              image !== undefined &&
              (await attendrePret(moteur.grappe, technique, image, moteur.delaiPretMs ?? 120_000)) === 'pret'
            );
          },
        }
      : undefined;
  return {
    depots,
    ...(construction !== undefined ? { construction } : {}),
    ...(importBase !== undefined ? { importBase } : {}),
  };
}
