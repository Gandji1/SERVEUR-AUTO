import { readFileSync, statSync } from 'node:fs';
import type pg from 'pg';
import { ErreurMetier } from '../domaine/erreurs.js';
import { type ConfigMedias, type PortesApplication } from '../domaine/envoi-presigne.js';
import { type CleS3 } from '../domaine/urls-presignees.js';
import { RegistreUsagePg } from '../donnees/usage-stockage.js';
import { AnalyseurClamd } from './clamd.js';
import { DepotGarage } from './depot-garage.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T2-08 (DAT-10 à DAT-12) : configuration des routes de médias, lue de l'ENVIRONNEMENT. Aucune valeur par défaut
 * n'est inventée : tout ce qui borne ou ouvre l'accès est obligatoire.
 *
 *  - aucune variable `SOUVERAIN_MEDIAS_*` : routes `/media/*` non configurées (503, échec fermé), pas de purge ;
 *  - au moins une posée : toutes les obligatoires le sont, sinon le démarrage est REFUSÉ (jamais à moitié).
 *
 * Variables (aucune clé dans l'environnement : les clés S3 sont dans un fichier, monté depuis un Secret) :
 *  - SOUVERAIN_MEDIAS_S3 : URL de l'API S3 de Garage, côté plan de contrôle (obligatoire) ;
 *  - SOUVERAIN_MEDIAS_S3_PUBLIQUE : URL de l'API S3 telle que les clients la joignent (celle des URL présignées) ;
 *    par défaut SOUVERAIN_MEDIAS_S3 ;
 *  - SOUVERAIN_MEDIAS_REGION : région S3 (obligatoire) ;
 *  - SOUVERAIN_MEDIAS_CLES : fichier JSON des clés par application (obligatoire), voir `lireCles` ;
 *  - SOUVERAIN_MEDIAS_CLAMD : « hôte:port » de clamd (obligatoire : sans analyseur, toute promotion est refusée) ;
 *  - SOUVERAIN_MEDIAS_PLAFOND_APPLICATION, SOUVERAIN_MEDIAS_PLAFOND_LOCATAIRE, SOUVERAIN_MEDIAS_FICHIER_MAX :
 *    octets, entiers positifs (obligatoires : ce sont des seuils, ils ne sont pas devinés) ;
 *  - SOUVERAIN_MEDIAS_PURGE_MS : intervalle de la purge des réservations abandonnées (facultatif, 60 s par défaut).
 *
 * Compartiments d'une application (DAT-09, créés par l'exploitation) : `c-<application>` (zone servie) et
 * `q-<application>` (quarantaine), chacun avec SA clé, sans droit croisé.
 * NON CÂBLÉ ICI : DAT-14 (coffre de clés de données) : aucun coffre n'existe encore, les objets ne sont pas chiffrés.
 */
export const PREFIXE_VARIABLES_MEDIAS = 'SOUVERAIN_MEDIAS_';

const ENTIER = /^[1-9][0-9]{0,15}$/;
const IDENTIFIANT_CLE = /^GK[0-9a-f]+$/;
const SECRET_CLE = /^[0-9a-f]{64}$/;
const APPLICATION = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

interface ClesApplication {
  readonly servi: CleS3;
  readonly quarantaine: CleS3;
}

const cleS3 = (v: unknown, chemin: string): CleS3 => {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const { id, secret } = o;
  if (typeof id !== 'string' || !IDENTIFIANT_CLE.test(id) || typeof secret !== 'string' || !SECRET_CLE.test(secret))
    throw new Error(
      `SOUVERAIN_MEDIAS_CLES : clé ${chemin} invalide (identifiant GK… et secret de 64 caractères hexadécimaux)`,
    );
  return { id, secret };
};

/**
 * Fichier JSON `{ "<application>": { "servi": { "id", "secret" }, "quarantaine": { "id", "secret" } } }`. Relu quand
 * il change (une application créée plus tard y est ajoutée sans redémarrage). Toute entrée invalide refuse le fichier.
 */
function lireCles(fichier: string): ReadonlyMap<string, ClesApplication> {
  let brut: unknown;
  try {
    brut = JSON.parse(readFileSync(fichier, 'utf8'));
  } catch (e) {
    throw new Error(`SOUVERAIN_MEDIAS_CLES illisible : ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  if (typeof brut !== 'object' || brut === null || Array.isArray(brut))
    throw new Error('SOUVERAIN_MEDIAS_CLES : objet JSON attendu');
  const m = new Map<string, ClesApplication>();
  for (const [app, v] of Object.entries(brut)) {
    if (!APPLICATION.test(app) || app.length > 61)
      throw new Error(`SOUVERAIN_MEDIAS_CLES : application « ${app} » invalide`);
    const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
    m.set(app, {
      servi: cleS3(o['servi'], `${app}.servi`),
      quarantaine: cleS3(o['quarantaine'], `${app}.quarantaine`),
    });
  }
  return m;
}

const entier = (env: Env, nom: string): number => {
  const v = env[nom];
  if (v === undefined || !ENTIER.test(v)) throw new Error(`${nom} : entier positif requis (octets)`);
  return Number(v);
};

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

export function mediasDeLEnvironnement(env: Env, pool: pg.Pool): ConfigMedias | undefined {
  const posees = Object.keys(env).filter((k) => k.startsWith(PREFIXE_VARIABLES_MEDIAS) && (env[k] ?? '') !== '');
  if (posees.length === 0) return undefined;
  const s3 = urlHttp('SOUVERAIN_MEDIAS_S3', requise(env, 'SOUVERAIN_MEDIAS_S3'));
  const publique =
    env['SOUVERAIN_MEDIAS_S3_PUBLIQUE'] === undefined || env['SOUVERAIN_MEDIAS_S3_PUBLIQUE'] === ''
      ? s3
      : urlHttp('SOUVERAIN_MEDIAS_S3_PUBLIQUE', env['SOUVERAIN_MEDIAS_S3_PUBLIQUE']);
  const region = requise(env, 'SOUVERAIN_MEDIAS_REGION');
  const fichierCles = requise(env, 'SOUVERAIN_MEDIAS_CLES');
  const clamd = /^([A-Za-z0-9.:-]+):([0-9]{1,5})$/.exec(requise(env, 'SOUVERAIN_MEDIAS_CLAMD'));
  if (clamd?.[1] === undefined || clamd[2] === undefined || Number(clamd[2]) < 1 || Number(clamd[2]) > 65_535)
    throw new Error('SOUVERAIN_MEDIAS_CLAMD : « hôte:port » attendu');
  const plafonds = {
    application: entier(env, 'SOUVERAIN_MEDIAS_PLAFOND_APPLICATION'),
    locataire: entier(env, 'SOUVERAIN_MEDIAS_PLAFOND_LOCATAIRE'),
  };
  const fichierOctets = entier(env, 'SOUVERAIN_MEDIAS_FICHIER_MAX');
  const purgeMs = env['SOUVERAIN_MEDIAS_PURGE_MS'] === undefined ? undefined : entier(env, 'SOUVERAIN_MEDIAS_PURGE_MS');
  // Fichier validé au démarrage ; relu ensuite quand il change.
  let cles = lireCles(fichierCles);
  let version = statSync(fichierCles).mtimeMs;
  const clesDe = (application: string): ClesApplication => {
    const v = statSync(fichierCles).mtimeMs;
    if (v !== version) {
      try {
        cles = lireCles(fichierCles);
        version = v;
      } catch {
        // Fichier devenu invalide : on garde les clés valides déjà lues (jamais d'accès sans clé).
      }
    }
    const c = cles.get(application);
    if (c === undefined) throw new ErreurMetier('MEDIA_UNAVAILABLE', 503, 'stockage des médias non provisionné');
    return c;
  };
  return {
    registre: new RegistreUsagePg(pool),
    portes: ({ application }): PortesApplication => {
      const c = clesDe(application);
      const servi = `c-${application}`;
      const quarantaine = `q-${application}`;
      return {
        acces: { base: publique, region, compartimentQuarantaine: quarantaine, cleQuarantaine: c.quarantaine },
        quarantaine: new DepotGarage({ base: s3, region, compartiment: quarantaine, acces: c.quarantaine }),
        servi: new DepotGarage({ base: s3, region, compartiment: servi, acces: c.servi }),
      };
    },
    analyseur: new AnalyseurClamd({ hote: clamd[1], port: Number(clamd[2]) }),
    plafonds,
    fichierOctets,
    ...(purgeMs !== undefined ? { purgeMs } : {}),
  };
}
