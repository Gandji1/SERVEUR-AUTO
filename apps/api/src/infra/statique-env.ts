import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { cleArchive, type PorteStatique } from '../domaine/applications.js';
import { ErreurMetier } from '../domaine/erreurs.js';
import { LIMITES_ARCHIVE_DEFAUT, type PorteArchives } from '../domaine/source-deploiement.js';
import type { CleS3 } from '../domaine/urls-presignees.js';
import { AnalyseurClamd } from './clamd.js';
import { DepotGarage } from './depot-garage.js';
import { sitesGarage } from './garage-sites.js';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * T2-13 (APP-03, ADR-20, SEC-13) : service statique mutualisé (Garage en mode site web) branché sur le moteur de
 * déploiement, lu de l'ENVIRONNEMENT. Aucune valeur par défaut n'est inventée :
 *
 *  - aucune variable `SOUVERAIN_STATIQUE_*` : service statique non configuré ; le moteur refuse tout site statique
 *    en 501 (STATIC_SERVING_NOT_DELIVERED), rien n'est jamais servi « à moitié » ;
 *  - au moins une posée : toutes sont obligatoires, sinon le démarrage est REFUSÉ (échec fermé).
 *
 * Variables (aucune clé dans l'environnement : la clé S3 est dans un fichier monté depuis un Secret) :
 *  - SOUVERAIN_STATIQUE_S3 : URL de l'API S3 de Garage, côté plan de contrôle ;
 *  - SOUVERAIN_STATIQUE_S3_PUBLIQUE : URL de l'API S3 telle que les CLIENTS la joignent (celle des URL présignées de
 *    dépôt d'archive, `POST /applications/archives`) ; facultative, par défaut SOUVERAIN_STATIQUE_S3 (même règle que les
 *    médias). Valeur de production : décision du MOA (non vérifiée : aucun point d'accès public n'est provisionné) ;
 *  - SOUVERAIN_STATIQUE_REGION : région S3 ;
 *  - SOUVERAIN_STATIQUE_QUARANTAINE : compartiment de quarantaine des archives (créé par l'exploitation) ;
 *  - SOUVERAIN_STATIQUE_CLE_QUARANTAINE : fichier JSON `{ "id": "GK…", "secret": "<64 hexadécimaux>" }` de sa clé ;
 *  - SOUVERAIN_STATIQUE_CLAMD : « hôte:port » de clamd (SEC-13 ; sans analyseur, toute archive est refusée) ;
 *  - SOUVERAIN_STATIQUE_GARAGE_COMMANDE : tableau JSON de la commande qui lance la ligne de commande de Garage
 *    (chemin absolu du binaire, puis ses options de connexion RPC : `["/garage","-c","/etc/garage.toml","-h",
 *    "<id>@<hôte>:3901"]`) ; les arguments d'administration (bucket, key…) lui sont ajoutés. L'API d'administration
 *    de Garage n'écoute que sur la boucle locale de son pod (E-17 §1) : la commande passe par le RPC de Garage ;
 *  - SOUVERAIN_STATIQUE_AMONT_WEB : adresse IP littérale et port du service web de Garage (« 10.43.0.7:3902 ») ;
 *  - SOUVERAIN_STATIQUE_DOMAINE_WEB : suffixe de nom d'hôte du service web, commençant par un point.
 *
 * NON VÉRIFIÉ : l'exécution de la ligne de commande de Garage par le RPC depuis le pod du plan de contrôle (le banc de
 * grappe l'exécute par `kubectl exec`) ; le magasin de sauvegarde (PorteDonnees) n'est pas branché ici : suppression
 * et migration d'un site restent refusées.
 */
export const PREFIXE_VARIABLES_STATIQUE = 'SOUVERAIN_STATIQUE_';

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
  let brut: unknown;
  try {
    brut = JSON.parse(readFileSync(fichier, 'utf8'));
  } catch (e) {
    throw new Error(`SOUVERAIN_STATIQUE_CLE_QUARANTAINE illisible : ${e instanceof Error ? e.message : String(e)}`, {
      cause: e,
    });
  }
  const o = (typeof brut === 'object' && brut !== null ? brut : {}) as Record<string, unknown>;
  const { id, secret } = o;
  if (
    typeof id !== 'string' ||
    !/^GK[0-9a-f]+$/.test(id) ||
    typeof secret !== 'string' ||
    !/^[0-9a-f]{64}$/.test(secret)
  )
    throw new Error(
      'SOUVERAIN_STATIQUE_CLE_QUARANTAINE : identifiant GK… et secret de 64 caractères hexadécimaux requis',
    );
  return { id, secret };
}

function lireCommande(brut: string): readonly string[] {
  let c: unknown;
  try {
    c = JSON.parse(brut);
  } catch {
    throw new Error('SOUVERAIN_STATIQUE_GARAGE_COMMANDE : tableau JSON attendu');
  }
  if (
    !Array.isArray(c) ||
    c.length === 0 ||
    !c.every((x): x is string => typeof x === 'string' && x !== '') ||
    !(c[0] as string).startsWith('/')
  )
    throw new Error('SOUVERAIN_STATIQUE_GARAGE_COMMANDE : tableau JSON de chaînes, binaire en chemin absolu');
  return c;
}

/** Lance la commande (sans shell : les arguments ne sont jamais interprétés) et rend sa sortie ; échec = erreur. */
export function executerGarage(
  commande: readonly string[],
  delaiMs = 60_000,
): (a: readonly string[]) => Promise<string> {
  const [binaire, ...options] = commande;
  if (binaire === undefined) throw new Error('commande de Garage vide');
  return (a) =>
    new Promise((ok, ko) => {
      execFile(
        binaire,
        [...options, ...a],
        { timeout: delaiMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
        (e, stdout, stderr) => {
          if (e) ko(new Error(`garage ${a[0] ?? ''} : ${(stderr || e.message).slice(0, 300)}`));
          else ok(stdout);
        },
      );
    });
}

export interface StatiqueConfigure {
  readonly statique: PorteStatique;
  readonly archives: PorteArchives;
}

export function statiqueDeLEnvironnement(env: Env): StatiqueConfigure | undefined {
  const posees = Object.keys(env).filter((k) => k.startsWith(PREFIXE_VARIABLES_STATIQUE) && (env[k] ?? '') !== '');
  if (posees.length === 0) return undefined;
  const s3 = urlHttp('SOUVERAIN_STATIQUE_S3', requise(env, 'SOUVERAIN_STATIQUE_S3'));
  const publique =
    env['SOUVERAIN_STATIQUE_S3_PUBLIQUE'] === undefined || env['SOUVERAIN_STATIQUE_S3_PUBLIQUE'] === ''
      ? s3
      : urlHttp('SOUVERAIN_STATIQUE_S3_PUBLIQUE', env['SOUVERAIN_STATIQUE_S3_PUBLIQUE']);
  const region = requise(env, 'SOUVERAIN_STATIQUE_REGION');
  const compartiment = requise(env, 'SOUVERAIN_STATIQUE_QUARANTAINE');
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(compartiment))
    throw new Error('SOUVERAIN_STATIQUE_QUARANTAINE : nom de compartiment invalide');
  const cle = lireCle(requise(env, 'SOUVERAIN_STATIQUE_CLE_QUARANTAINE'));
  const clamd = /^([A-Za-z0-9.:-]+):([0-9]{1,5})$/.exec(requise(env, 'SOUVERAIN_STATIQUE_CLAMD'));
  if (clamd?.[1] === undefined || clamd[2] === undefined || Number(clamd[2]) < 1 || Number(clamd[2]) > 65_535)
    throw new Error('SOUVERAIN_STATIQUE_CLAMD : « hôte:port » attendu');
  const commande = lireCommande(requise(env, 'SOUVERAIN_STATIQUE_GARAGE_COMMANDE'));
  const amont = requise(env, 'SOUVERAIN_STATIQUE_AMONT_WEB');
  const m = /^(\[[0-9a-fA-F:]+\]|[0-9.]+):([0-9]{1,5})$/.exec(amont);
  const ip = m?.[1]?.replace(/^\[|\]$/g, '');
  if (ip === undefined || isIP(ip) === 0 || Number(m?.[2]) < 1 || Number(m?.[2]) > 65_535)
    throw new Error('SOUVERAIN_STATIQUE_AMONT_WEB : adresse IP littérale et port attendus');
  const domaineWeb = requise(env, 'SOUVERAIN_STATIQUE_DOMAINE_WEB');
  if (!/^(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domaineWeb))
    throw new Error('SOUVERAIN_STATIQUE_DOMAINE_WEB : suffixe commençant par un point attendu');

  const quarantaine = new DepotGarage({ base: s3, region, compartiment, acces: cle });
  const limites = LIMITES_ARCHIVE_DEFAUT;
  return {
    statique: {
      sites: sitesGarage({
        s3,
        region,
        admin: executerGarage(commande),
        amontWeb: () => Promise.resolve(amont),
        domaineWeb,
      }),
      quarantaine,
      analyseur: new AnalyseurClamd({ hote: clamd[1], port: Number(clamd[2]) }),
      // Dépôt d'archive par URL présignée : la clé de quarantaine n'a aucun droit sur les compartiments servis.
      acces: { base: publique, region, compartimentQuarantaine: compartiment, cleQuarantaine: cle },
    },
    // APP-03 : l'archive est relue, par son empreinte, dans la quarantaine ; sa taille est jugée AVANT de la lire.
    archives: {
      async lire(sha256) {
        const taille = await quarantaine.taille(cleArchive(sha256));
        if (taille === null) return undefined;
        if (taille > limites.tailleMax) throw new ErreurMetier('ARCHIVE_INVALID', 422, 'APP-03 : archive trop grande');
        const o = await quarantaine.lire(cleArchive(sha256));
        return o === null ? undefined : Buffer.from(o);
      },
    },
  };
}
