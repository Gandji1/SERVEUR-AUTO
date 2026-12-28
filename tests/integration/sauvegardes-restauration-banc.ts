/**
 * Banc des tests de restauration et d'immuabilité (T3-04, BAK-03, BAK-05, BAK-06) : restic et rest-server RÉELS en
 * conteneurs. Le site de sauvegarde et la grappe sont deux RÉSEAUX et deux IDENTITÉS distincts :
 *  - la grappe n'atteint le dépôt que par le rest-server EN AJOUT SEUL (identité « grappe », mot de passe propre) ;
 *  - le site de sauvegarde ouvre le même dépôt par le système de fichiers local (jamais par le réseau de la grappe).
 * Mots de passe générés à la volée pour l'essai : aucune clé dans le dépôt (ENG-10). ZFS n'est pas vérifié ici.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executerLocal, type Executeur } from '../../apps/api/src/domaine/sauvegardes-sources.js';

export const IMAGE_RESTIC =
  'mirror.gcr.io/restic/restic@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a';
export const IMAGE_REST_SERVER = 'mirror.gcr.io/restic/rest-server:latest';

export const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const retirer = (...noms: string[]): void => {
  for (const n of noms)
    try {
      docker('rm', '-f', n);
    } catch {
      /* absent */
    }
};

export const dansConteneur = (conteneur: string, env: readonly string[] = []): Executeur => ({
  executer: (argv, entree) =>
    executerLocal(['docker', 'exec', '-i', ...env.flatMap((e) => ['-e', e]), conteneur, ...argv], entree),
});

export const pause = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

export interface BancRestic {
  readonly prefixe: string;
  /** Dossier hôte du dépôt restic (propriété du site de sauvegarde). */
  readonly depot: string;
  /** Dossier hôte monté dans le conteneur de la grappe (volumes, objets). */
  readonly donnees: string;
  readonly mdpDepot: string;
  readonly mdpGrappe: string;
  /** restic lancé par la grappe : dépôt rest:http://grappe@…/depot, en AJOUT SEUL. */
  readonly grappe: Executeur;
  readonly conteneurGrappe: string;
  readonly conteneurServeur: string;
  readonly reseau: string;
  /** restic lancé par le site de sauvegarde : dépôt local (identité de purge). */
  readonly site: Executeur;
  readonly conteneurSite: string;
  /** Requête HTTP vers le rest-server, avec une identité donnée (méthode, chemin) : code HTTP rendu. */
  http(
    identite: { utilisateur: string; mdp: string },
    methode: string,
    chemin: string,
    corps?: string,
  ): Promise<number>;
  arreter(): void;
}

/** Démarre rest-server (--append-only, authentifié), un client restic « grappe » et un client restic « site ». */
export async function demarrerBancRestic(
  prefixe: string,
  options: { tailleMax?: number; ajoutSeul?: boolean } = {},
): Promise<BancRestic> {
  const racine = mkdtempSync(join(tmpdir(), `${prefixe}-`));
  const depot = join(racine, 'depot');
  const donnees = join(racine, 'donnees');
  const conf = join(racine, 'conf');
  for (const d of [depot, donnees, conf]) mkdirSync(d, { recursive: true });
  chmodSync(racine, 0o755);
  chmodSync(depot, 0o777);
  chmodSync(donnees, 0o777);
  const mdpDepot = randomBytes(16).toString('hex');
  const mdpGrappe = randomBytes(16).toString('hex');
  // Empreinte {SHA} acceptée par rest-server pour l'essai ; en production : bcrypt (infra/backup/restic-ajout-seul.md).
  const hash = createHash('sha1').update(mdpGrappe).digest('base64');
  writeFileSync(join(conf, 'ajout.htpasswd'), `grappe:{SHA}${hash}\n`);
  const reseau = `${prefixe}-reseau`;
  const conteneurServeur = `${prefixe}-ajout`;
  const conteneurGrappe = `${prefixe}-grappe`;
  const conteneurSite = `${prefixe}-site`;
  retirer(conteneurServeur, conteneurGrappe, conteneurSite);
  try {
    docker('network', 'rm', reseau);
  } catch {
    /* absent */
  }
  docker('network', 'create', reseau);
  docker(
    'run',
    '-d',
    '--name',
    conteneurServeur,
    '--network',
    reseau,
    '-v',
    `${depot}:/data`,
    '-v',
    `${conf}:/conf:ro`,
    '--entrypoint',
    'rest-server',
    IMAGE_REST_SERVER,
    '--path',
    '/data',
    ...(options.ajoutSeul === false ? [] : ['--append-only']),
    '--htpasswd-file',
    '/conf/ajout.htpasswd',
    '--listen',
    ':8000',
    ...(options.tailleMax !== undefined ? ['--max-size', String(options.tailleMax)] : []),
  );
  const url = `rest:http://grappe:${mdpGrappe}@${conteneurServeur}:8000/flux`;
  docker(
    'run',
    '-d',
    '--name',
    conteneurGrappe,
    '--network',
    reseau,
    '-v',
    `${donnees}:/donnees`,
    '-e',
    `RESTIC_REPOSITORY=${url}`,
    '-e',
    `RESTIC_PASSWORD=${mdpDepot}`,
    '--entrypoint',
    'sleep',
    IMAGE_RESTIC,
    'infinity',
  );
  // Le site ouvre le dépôt sur son disque : « flux » du rest-server = dossier /data/flux.
  docker(
    'run',
    '-d',
    '--name',
    conteneurSite,
    '--network',
    'none',
    '-v',
    `${depot}:/depot`,
    '-e',
    'RESTIC_REPOSITORY=/depot/flux',
    '-e',
    `RESTIC_PASSWORD=${mdpDepot}`,
    '--entrypoint',
    'sleep',
    IMAGE_RESTIC,
    'infinity',
  );
  const grappe = dansConteneur(conteneurGrappe);
  const ip = docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${reseau}").IPAddress}}`, conteneurServeur);
  const base = `http://${ip}:8000`;
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`${base}/`);
      break;
    } catch {
      await pause(500);
    }
  }
  return {
    prefixe,
    depot,
    donnees,
    mdpDepot,
    mdpGrappe,
    grappe,
    conteneurGrappe,
    conteneurServeur,
    reseau,
    site: dansConteneur(conteneurSite),
    conteneurSite,
    http: async (identite, methode, chemin, corps) => {
      const r = await fetch(`${base}${chemin}`, {
        method: methode,
        headers: {
          authorization: `Basic ${Buffer.from(`${identite.utilisateur}:${identite.mdp}`).toString('base64')}`,
        },
        ...(corps !== undefined ? { body: corps } : {}),
      });
      await r.arrayBuffer();
      return r.status;
    },
    arreter: () => {
      retirer(conteneurServeur, conteneurGrappe, conteneurSite);
      try {
        docker('network', 'rm', reseau);
      } catch {
        /* déjà retiré */
      }
      rmSync(racine, { recursive: true, force: true });
    },
  };
}
