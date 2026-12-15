/**
 * T2-13 — service statique mutualisé de bout en bout (APP-03, APP-08, APP-09, APP-10, SEC-13, EXP-04, ADR-20) sur
 * composants RÉELS : Garage (3 instances, mode site web) dans la grappe simulée, clamd (ClamAV) réel, Caddy + Coraza
 * (image construite par infra/passerelle) avec la configuration GÉNÉRÉE depuis le registre (passerelles.ts), moteur de
 * déploiement (applications.ts) sur PostgreSQL réel. À lancer sous `flock /tmp/grappe.lock`.
 *
 * NON VÉRIFIÉ ici : signatures antivirus du miroir interne (OBS-07 : le miroir n'existe pas ; clamd utilise la base
 * livrée dans l'image) ; certificat public ou de la région (Caddy : certificats internes de Caddy, test seulement) ;
 * ClusterIP de garage-web comme amont (le banc passe par un NodePort : la passerelle est hors de la grappe) ; exécution
 * de la ligne de commande de Garage par le plan de contrôle en production ; atomicité d'une mise à jour interrompue en
 * cours de publication ; sauvegarde hors site (ADR-39, rclone) ; connecteurs d'API Kubernetes (adaptateur espaces-k8s :
 * éprouvé par applications.test.ts ; ici, kubectl si le répartiteur de charge de la grappe est arrêté).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join, relative } from 'node:path';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleArchive,
  demanderCreation,
  demanderAction,
  demanderMiseAJour,
  executantsApplications,
  purgerApplication,
  ressourcesInscrites,
  type Moteur,
  type PorteStatique,
} from '../../apps/api/src/domaine/applications.js';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import type { ObjetKube, PorteDonnees, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { genererConfiguration, lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import {
  CSP_SITE_STATIQUE,
  restaurerSite,
  sauvegarderSite,
  urlEnvoiArchive,
  type PorteSites,
} from '../../apps/api/src/domaine/site-statique.js';
import { executerSuivante, lireTache } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';
import { DepotGarage } from '../../apps/api/src/infra/depot-garage.js';
import { sitesGarage } from '../../apps/api/src/infra/garage-sites.js';
import { baseDeTest } from '../integration/base.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';

const R = new URL('../../', import.meta.url).pathname;
const GRAPPE = 'souverain-grappe-essai';
const NS = process.env['SOUVERAIN_NS_OBJETS'] ?? 'c1-objets';
const PORT_S3 = 31961;
const PORT_WEB = 31962;
const REGION_S3 = 'souverain';
const REG = 'registre.interne:5000';
const SUFFIXE = randomBytes(3).toString('hex');
// APP-03 : metadata.organization est l'identifiant de l'organisation qui crée l'application.
const IDENT_ORG = `org-c1-${SUFFIXE}`;
const CLAMD = `c1-clamd-${SUFFIXE}`;
const CADDY = `c1-caddy-${SUFFIXE}`;
const IMAGE_CLAMD =
  'mirror.gcr.io/clamav/clamav@sha256:64e30c0bf976198024deb3dc6d5cfe2485fb969c0f73549ba0fdb364b9469614';
const IMAGE_CADDY = process.env['SOUVERAIN_IMAGE_PASSERELLE'] ?? 'a5-passerelle:essai';
const SITES = ['vitrine', 'portfolio', 'boutique', 'presentation'] as const;
// EICAR coupée en deux : le dépôt ne contient pas la chaîne entière, qu'un antivirus de poste signalerait.
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR' + '-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const serveurGrappe = (): string => {
  for (const n of ['server-1', 'server-0', 'server-2']) {
    const r = spawnSync('docker', ['exec', `k3d-${GRAPPE}-${n}`, 'true']);
    if (r.status === 0) return `k3d-${GRAPPE}-${n}`;
  }
  throw new Error('aucun serveur de la grappe ne répond');
};
let SERVEUR = '';
const kubectl = (...a: string[]): string => docker('exec', SERVEUR, 'kubectl', ...a);
const kubectlSoft = (input: string | undefined, ...a: string[]): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', SERVEUR, 'kubectl', ...a], { encoding: 'utf8', input });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
const existeEspace = (ns: string): boolean => kubectlSoft(undefined, 'get', 'namespace', ns).statut === 0;
const dormir = (ms: number): Promise<void> =>
  new Promise((ok) => {
    setTimeout(ok, ms);
  });

/** PorteEspaces par kubectl : le répartiteur de charge de la grappe partagée peut être arrêté (infrastructure du banc). */
const espacesKubectl: PorteEspaces = {
  appliquer: (objets: readonly ObjetKube[]) => {
    const r = kubectlSoft(JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objets }), 'apply', '-f', '-');
    return r.statut === 0 ? Promise.resolve() : Promise.reject(new Error(`kubectl apply : ${r.sortie}`));
  },
  supprimer: (kind, espace, nom) => {
    kubectlSoft(undefined, '-n', espace, 'delete', kind.toLowerCase(), nom, '--ignore-not-found');
    return Promise.resolve();
  },
  adresseService: (espace, nom) => {
    const r = kubectlSoft(undefined, '-n', espace, 'get', 'service', nom, '-o', 'jsonpath={.spec.clusterIP}');
    return Promise.resolve(r.statut === 0 && r.sortie.trim() !== '' ? r.sortie.trim() : undefined);
  },
  supprimerEspace: (nom) => {
    kubectlSoft(undefined, 'delete', 'namespace', nom, '--ignore-not-found', '--timeout=120s');
    return Promise.resolve();
  },
  espaceExiste: (nom) => Promise.resolve(existeEspace(nom)),
  etatDeploiement: () => Promise.resolve(undefined),
};

let caddyIp = '';
let reseauCaddy = 'bridge';
let pool: pg.Pool;
let fermerBase: () => Promise<void>;
let org = '';
let extension = '';
let region = '';
let modeleEspace = '';
let s3Base = '';
let amontWeb = '';
let portClamd = 0;
let dossier = '';
let analyseur: AnalyseurClamd;
let quarantaine: DepotGarage;
let sauvegardes: DepotGarage;
let sites: ReturnType<typeof sitesGarage>;
let acces: Parameters<typeof urlEnvoiArchive>[0];
const aNettoyer: string[] = [];

const ctx = (): Contexte => ({ auteur: 'essai:t213', correlation: randomBytes(16).toString('hex') });
/** Instance Garage qui répond (une instance peut être sur un nœud arrêté : on prend la première joignable). */
let instanceGarage = '';
/** « grappe » : Garage de la grappe simulée (3 instances) ; « docker » : repli à une instance si la grappe n'a plus son quorum. */
let modeGarage: 'grappe' | 'docker' = 'grappe';
const GARAGE_DOCKER = `c1-garage-${SUFFIXE}`;
const garage = (...a: string[]): Promise<string> => {
  if (modeGarage === 'docker') return Promise.resolve(docker('exec', GARAGE_DOCKER, '/garage', ...a));
  const essai = (pod: string): string =>
    docker('exec', SERVEUR, 'kubectl', '-n', NS, 'exec', pod, '--', '/garage', ...a);
  if (instanceGarage !== '') return Promise.resolve(essai(instanceGarage));
  for (const pod of ['garage-1', 'garage-2', 'garage-0']) {
    const r = spawnSync('docker', ['exec', SERVEUR, 'kubectl', '-n', NS, 'exec', pod, '--', '/garage', 'status'], {
      encoding: 'utf8',
    });
    if (r.status === 0) {
      instanceGarage = pod;
      return Promise.resolve(essai(pod));
    }
  }
  return Promise.reject(new Error('aucune instance Garage joignable'));
};

/** Bucket et clé d'une zone technique (quarantaine, sauvegardes) : droits complets, propagation attendue. */
async function zone(nom: string): Promise<{ depot: DepotGarage; acces: { id: string; secret: string } }> {
  const s = await garage('key', 'create', `cle-${nom}`);
  const id = /GK[0-9a-f]+/.exec(s)?.[0] ?? '';
  const secret = /Secret key:\s+([0-9a-f]{64})/.exec(s)?.[1] ?? '';
  expect(id, s).toMatch(/^GK/);
  await garage('bucket', 'create', nom);
  await garage('bucket', 'allow', '--read', '--write', '--owner', nom, '--key', `cle-${nom}`);
  const d = new DepotGarage({ base: s3Base, region: REGION_S3, compartiment: nom, acces: { id, secret } });
  let suite = 0;
  for (let i = 0; i < 60 && suite < 4; i++) {
    suite = (await d.appeler('HEAD', '')).status === 200 ? suite + 1 : 0;
    if (suite < 4) await dormir(500);
  }
  expect(suite, `droits de ${nom} non propagés`).toBe(4);
  return { depot: d, acces: { id, secret } };
}

beforeAll(async () => {
  SERVEUR = serveurGrappe();
  const b = await baseDeTest();
  pool = b.pool;
  fermerBase = b.fermer;
  org = await transaction(pool, (c) => creerOrganisation(c, ctx(), IDENT_ORG, 'org c1'));
  extension = `c1x${SUFFIXE}`;
  region = `c1r${SUFFIXE}`;
  await transaction(pool, async (c) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
    const u = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const uid = u.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: uid,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const e = await c.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      extension,
      uid,
    ]);
    await enregistrerEvenement(c, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
  });
  modeleEspace = readFileSync(join(R, 'infra/platform/admission/espace-locataire.yaml'), 'utf8');

  // Garage de la grappe : l'essai exige le quorum (3 instances, mode cohérent). La grappe partagée peut avoir perdu un
  // nœud (infrastructure du banc) : repli, DÉCLARÉ, sur un Garage à une instance dans Docker (même image, même
  // configuration `s3_web`) — dans ce cas la réplication à trois (DAT-09) n'est pas éprouvée ici.
  const sonde = spawnSync(
    'docker',
    [
      'exec',
      SERVEUR,
      'kubectl',
      '-n',
      NS,
      'exec',
      'garage-1',
      '--',
      '/garage',
      'bucket',
      'create',
      `c1-sonde-${SUFFIXE}`,
    ],
    { encoding: 'utf8' },
  );
  if (sonde.status === 0) {
    await garage('bucket', 'delete', '--yes', `c1-sonde-${SUFFIXE}`);
    for (const [nom, port, cible] of [
      ['c1-garage-s3', PORT_S3, 3900],
      ['c1-garage-web', PORT_WEB, 3902],
    ] as const) {
      const r = kubectlSoft(
        JSON.stringify({
          apiVersion: 'v1',
          kind: 'Service',
          metadata: { name: nom, namespace: NS },
          spec: {
            type: 'NodePort',
            selector: { app: 'garage' },
            ports: [{ port: cible, targetPort: cible, nodePort: port }],
          },
        }),
        'apply',
        '-f',
        '-',
      );
      expect(r.statut, r.sortie).toBe(0);
    }
    const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', SERVEUR);
    s3Base = `http://${ip}:${String(PORT_S3)}`;
    amontWeb = `${ip}:${String(PORT_WEB)}`;
    reseauCaddy = `k3d-${GRAPPE}`;
  } else {
    modeGarage = 'docker';
    mkdirSync(join(R, 'build', `c1-garage-${SUFFIXE}`), { recursive: true });
    const toml = join(R, 'build', `c1-garage-${SUFFIXE}`, 'garage.toml');
    writeFileSync(
      toml,
      [
        'metadata_dir = "/var/lib/garage/meta"',
        'data_dir = "/var/lib/garage/data"',
        'db_engine = "sqlite"',
        'replication_factor = 1',
        'rpc_bind_addr = "0.0.0.0:3901"',
        'rpc_public_addr = "127.0.0.1:3901"',
        `rpc_secret = "${randomBytes(32).toString('hex')}"`,
        '[s3_api]',
        'api_bind_addr = "0.0.0.0:3900"',
        's3_region = "souverain"',
        'root_domain = ".objets.souverain.internal"',
        '[s3_web]',
        'bind_addr = "0.0.0.0:3902"',
        'root_domain = ".web.souverain.internal"',
        '[admin]',
        'api_bind_addr = "127.0.0.1:3903"',
        '',
      ].join('\n'),
    );
    docker(
      'run',
      '-d',
      '--name',
      GARAGE_DOCKER,
      '-v',
      `${toml}:/etc/garage.toml:ro`,
      'dxflrs/garage:v2.6.0',
      '/garage',
      'server',
    );
    for (let i = 0; i < 30; i++) {
      if (spawnSync('docker', ['exec', GARAGE_DOCKER, '/garage', 'status'], { encoding: 'utf8' }).status === 0) break;
      await dormir(1000);
    }
    const etat = docker('exec', GARAGE_DOCKER, '/garage', 'status');
    const id = /^([0-9a-f]{16})\s/m.exec(etat)?.[1];
    expect(id, `identité du nœud Garage : ${etat}`).toBeDefined();
    docker('exec', GARAGE_DOCKER, '/garage', 'layout', 'assign', id ?? '', '-z', 'dc1', '-c', '1G');
    docker('exec', GARAGE_DOCKER, '/garage', 'layout', 'apply', '--version', '1');
    const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', GARAGE_DOCKER);
    s3Base = `http://${ip}:3900`;
    amontWeb = `${ip}:3902`;
    reseauCaddy = 'bridge';
    await dormir(3000);
  }

  // clamd réel (ClamAV), base de signatures livrée dans l'image (le miroir OBS-07 n'existe pas).
  docker('pull', '-q', IMAGE_CLAMD);
  portClamd = 34_000 + Math.floor(Math.random() * 900);
  docker(
    'run',
    '-d',
    '--name',
    CLAMD,
    '-p',
    `127.0.0.1:${String(portClamd)}:3310`,
    '-e',
    'CLAMAV_NO_FRESHCLAMD=true',
    IMAGE_CLAMD,
  );
  analyseur = new AnalyseurClamd({ hote: '127.0.0.1', port: portClamd, delaiMs: 30_000 });
  for (let i = 0; i < 120; i++) {
    if ((await analyseur.analyser(new TextEncoder().encode('bonjour'))).etat === 'sain') break;
    if (i === 119) throw new Error('clamd ne répond pas');
    await dormir(2000);
  }

  // Un Garage lisible : attendre qu'une clé de zone soit utilisable (quorum).
  const zq = await zone(`c1-q-${SUFFIXE}`);
  quarantaine = zq.depot;
  sauvegardes = (await zone(`c1-s-${SUFFIXE}`)).depot;
  acces = { base: s3Base, region: REGION_S3, compartimentQuarantaine: `c1-q-${SUFFIXE}`, cleQuarantaine: zq.acces };
  sites = sitesGarage({
    s3: s3Base,
    region: REGION_S3,
    admin: (a) => garage(...a),
    amontWeb: () => Promise.resolve(amontWeb),
    domaineWeb: '.web.souverain.internal',
  });
  // Diagnostic : le moteur ne garde que le code de l'erreur (INTERNAL), on journalise la cause côté test.
  for (const [nom, f] of Object.entries(sites)) {
    if (typeof f !== 'function') continue;
    const origine = f as (...a: unknown[]) => Promise<unknown>;
    (sites as unknown as Record<string, unknown>)[nom] = async (...a: unknown[]): Promise<unknown> => {
      try {
        return await origine.apply(sites, a);
      } catch (e) {
        process.stderr.write(`[sites.${nom}] ${e instanceof Error ? e.message.slice(0, 400) : String(e)}\n`);
        throw e;
      }
    };
  }
  dossier = join(R, 'build', `c1-sites-${SUFFIXE}`);
  mkdirSync(dossier, { recursive: true });
}, 1_200_000);

afterAll(async () => {
  spawnSyncQuiet('docker', ['rm', '-f', CLAMD]);
  spawnSyncQuiet('docker', ['rm', '-f', CADDY]);
  for (const id of aNettoyer) {
    try {
      await sites.detruire(id);
    } catch {
      /* déjà détruit */
    }
    kubectlSoft(undefined, 'delete', 'namespace', `t-${id}`, '--ignore-not-found', '--wait=false');
  }
  for (const z of [`c1-q-${SUFFIXE}`, `c1-s-${SUFFIXE}`]) {
    try {
      for (const d of [quarantaine, sauvegardes]) {
        const o = await d.appeler('GET', '', { parametres: { 'list-type': '2' } });
        for (const m of (await o.text()).matchAll(/<Key>([^<]*)<\/Key>/g)) await d.supprimer(m[1] ?? '');
      }
      await garage('bucket', 'delete', '--yes', z);
      await garage('key', 'delete', '--yes', `cle-${z}`);
    } catch {
      /* nettoyage au mieux */
    }
  }
  if (modeGarage === 'docker') spawnSyncQuiet('docker', ['rm', '-f', '-v', GARAGE_DOCKER]);
  else kubectlSoft(undefined, '-n', NS, 'delete', 'service', 'c1-garage-s3', 'c1-garage-web', '--ignore-not-found');
  rmSync(dossier, { recursive: true, force: true });
  await fermerBase();
}, 300_000);

function spawnSyncQuiet(cmd: string, args: string[]): void {
  spawnSync(cmd, args, { stdio: 'ignore' });
}

const statique = (a: AnalyseurClamd | undefined = analyseur, surcharge: Partial<PorteSites> = {}): PorteStatique => ({
  sites: { ...sites, ...surcharge },
  quarantaine,
  analyseur: a,
});
const donnees: PorteDonnees = {
  sauvegarder: async (id) => ({ id: (await sauvegarderSite(sites, sauvegardes, id)).id }),
  sauvegardeFinale: async (id) => ({ id: (await sauvegarderSite(sites, sauvegardes, id)).id }),
  migrer: () => Promise.reject(new Error('un site statique n’a pas de base')),
};
const moteur = (o: Partial<Moteur> = {}): Moteur => ({
  pool,
  grappe: espacesKubectl,
  chaine: {} as ChaineConstruction,
  registreInterne: REG,
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace,
  options: { bancSansGvisor: true },
  statique: statique(),
  donnees,
  ...o,
});

interface FichierBrut {
  chemin: string;
  octets: Buffer;
}
function fichiersDuModele(m: string): FichierBrut[] {
  const base = join(R, 'modeles/sites', m, 'site');
  const sortie: FichierBrut[] = [];
  const marcher = (d: string): void => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) marcher(p);
      else sortie.push({ chemin: relative(base, p), octets: readFileSync(p) });
    }
  };
  marcher(base);
  return sortie;
}
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** Dépose l'archive en quarantaine par l'URL présignée (le chemin d'un client), rend son empreinte. */
async function deposer(zip: Buffer): Promise<string> {
  const h = sha(zip);
  const r = await fetch(urlEnvoiArchive(acces, h, zip.length), {
    method: 'PUT',
    headers: { 'content-type': 'application/zip' },
    body: new Uint8Array(zip),
  });
  expect(r.status, await r.text()).toBe(200);
  return h;
}

const manifeste = (modele: string, nom: string, empreinte: string): Manifeste => {
  const m = parse(readFileSync(join(R, 'modeles/sites', modele, 'souverain.yaml'), 'utf8')) as {
    metadata: { name: string };
    spec: Record<string, unknown>;
  };
  return {
    ...m,
    metadata: { ...m.metadata, name: nom, organization: IDENT_ORG },
    spec: { ...m.spec, domain: `${nom}.${extension}`, region, source: { archive: { sha256: empreinte } } },
  } as unknown as Manifeste;
};
const nouveauNom = (): string => `c1s${randomBytes(3).toString('hex')}`;
const jouer = async (m: Moteur): Promise<string | undefined> => executerSuivante(pool, executantsApplications(m));
const etatApp = async (id: string): Promise<string> =>
  (await pool.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1', [id])).rows[0]?.etat ?? '';
const etatTache = async (id: string): Promise<string> => (await lireTache(pool, id, org)).etat;
const diagTache = async (id: string): Promise<string> => {
  const t = await lireTache(pool, id, org);
  return `${t.etat} (erreur ${t.erreurCode ?? '-'}, tentatives ${String(t.tentatives)})`;
};
const idTechnique = async (appId: string): Promise<string> =>
  (
    await pool.query<{ identifiant_technique: string }>(
      'SELECT identifiant_technique FROM applications WHERE id = $1',
      [appId],
    )
  ).rows[0]?.identifiant_technique ?? '';
const bucketExiste = async (id: string): Promise<boolean> =>
  new RegExp(`(^|\\s)s-${id}(\\s|$)`, 'm').test(await garage('bucket', 'list'));
const routesPasserelle = async (nom: string): Promise<{ actif: boolean; hote_amont: string | null; amont: string }[]> =>
  (
    await pool.query<{ actif: boolean; hote_amont: string | null; amont: string }>(
      'SELECT actif, hote_amont, amont FROM routes_passerelle WHERE nom = $1',
      [nom],
    )
  ).rows;

interface Site {
  modele: string;
  nom: string;
  appId: string;
  tacheId: string;
  id: string;
  domaine: string;
  fichiers: FichierBrut[];
}
const deployes = new Map<string, Site>();

async function creerSite(modele: string, fichiers: FichierBrut[] = fichiersDuModele(modele)): Promise<Site> {
  const nom = nouveauNom();
  const h = await deposer(construireArchive(fichiers));
  const d = await transaction(pool, (c) => demanderCreation(c, ctx(), moteur(), org, manifeste(modele, nom, h)));
  const id = await idTechnique(d.applicationId);
  aNettoyer.push(id);
  expect(await jouer(moteur())).toBe(d.tacheId);
  return { modele, nom, appId: d.applicationId, tacheId: d.tacheId, id, domaine: `${nom}.${extension}`, fichiers };
}

describe('T2-13 — déploiement des quatre modèles de sites sur le service statique mutualisé', () => {
  for (const m of SITES) {
    it(`APP-03, APP-08, APP-10, ADR-20 : le modèle « ${m} » se déploie (archive → quarantaine → contrôle → antivirus → compartiment Garage en mode site web → routes)`, async () => {
      const s = await creerSite(m);
      deployes.set(m, s);
      expect(await diagTache(s.tacheId)).toMatch(/^REUSSIE/);
      expect(await etatApp(s.appId)).toBe('EN_SERVICE');
      // Aucun pod : le site est servi par le service mutualisé (ADR-20).
      expect(kubectl('-n', `t-${s.id}`, 'get', 'pods', '-o', 'name')).toBe('');
      // Compartiment en mode site web, quota posé, contenu exact.
      const info = await garage('bucket', 'info', `s-${s.id}`);
      expect(info).toMatch(/Website access:\s+true/);
      const publie = new Map((await sites.lister(s.id)).map((o) => [o.chemin, o.taille]));
      expect([...publie.keys()].sort()).toEqual(s.fichiers.map((f) => f.chemin).sort());
      for (const f of s.fichiers)
        expect(sha((await sites.lire(s.id, f.chemin)) ?? new Uint8Array()), f.chemin).toBe(sha(f.octets));
      // Registre : version active avec inventaire et résultat de l'analyse ; archive retirée de la quarantaine.
      const dep = (
        await pool.query<{
          etat: string;
          sbom_sha256: string | null;
          analyse_vulnerabilites: { antivirus: { resultat: string } };
        }>('SELECT etat, sbom_sha256, analyse_vulnerabilites FROM deploiements WHERE application_id = $1', [s.appId])
      ).rows[0];
      expect(dep?.etat).toBe('ACTIF');
      expect(dep?.sbom_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(dep?.analyse_vulnerabilites.antivirus.resultat).toBe('sain');
      const h = sha(construireArchive(s.fichiers));
      expect(await quarantaine.taille(cleArchive(h))).toBeNull();
      // Routes : registre applicatif et route de passerelle statique vers le service web de Garage.
      const rp = await routesPasserelle(s.domaine);
      expect(rp).toEqual([{ actif: true, hote_amont: `s-${s.id}.web.souverain.internal`, amont: amontWeb }]);
      expect(await etatApp(s.appId)).toBe('EN_SERVICE');
    }, 300_000);
  }
});

/** Client HTTPS réel vers Caddy : nom demandé par SNI et Host, certificat interne de Caddy (essai seulement). */
function requete(
  nom: string,
  o: { chemin?: string; methode?: string } = {},
): Promise<{ statut: number; entetes: Record<string, string | string[] | undefined>; corps: Buffer }> {
  return new Promise((ok, ko) => {
    const r = request(
      {
        host: caddyIp,
        port: 443,
        servername: nom,
        path: o.chemin ?? '/',
        method: o.methode ?? 'GET',
        headers: { host: nom, 'user-agent': 'essai-t213' },
        rejectUnauthorized: false,
        agent: false,
        timeout: 20_000,
      },
      (res) => {
        const m: Buffer[] = [];
        res.on('data', (c: Buffer) => m.push(c));
        res.on('end', () => {
          ok({ statut: res.statusCode ?? 0, entetes: res.headers, corps: Buffer.concat(m) });
        });
      },
    );
    r.on('error', (e) => {
      ko(new Error(`${o.methode ?? 'GET'} ${nom}${o.chemin ?? '/'} : ${e.message}`));
    });
    r.on('timeout', () => r.destroy(new Error('délai dépassé')));
    r.end();
  });
}

async function demarrerCaddy(): Promise<string[]> {
  const { routes, derogations } = await lireRegistrePasserelle(pool, region);
  const c = genererConfiguration(routes, derogations, {
    maintenant: new Date(),
    socketAdmin: '/tmp/admin.sock',
    dossierJournal: '/tmp/journal',
    dossierDonnees: '/tmp/donnees',
    certificatsInternes: true,
  });
  writeFileSync(join(dossier, 'Caddyfile'), c.caddyfile);
  spawnSyncQuiet('docker', ['rm', '-f', CADDY]);
  docker(
    'run',
    '-d',
    '--name',
    CADDY,
    '--network',
    reseauCaddy,
    '-v',
    `${dossier}:/conf:ro`,
    '--entrypoint',
    'caddy',
    IMAGE_CADDY,
    'run',
    '--config',
    '/conf/Caddyfile',
    '--adapter',
    'caddyfile',
  );
  const ipCaddy = docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${reseauCaddy}").IPAddress}}`, CADDY);
  // Les requêtes de l'essai visent l'adresse du conteneur : l'hôte du banc joint le réseau de la grappe.
  caddyIp = ipCaddy;
  // Les certificats internes sont émis au démarrage : on attend que CHAQUE site réponde avant de mesurer.
  for (const s of deployes.values()) {
    for (let i = 0; i < 60; i++) {
      try {
        if ((await requete(s.domaine, { chemin: '/index.html' })).statut > 0) break;
      } catch {
        await dormir(1000);
      }
    }
  }
  return [...c.anomalies];
}
describe('T2-13 — route Caddy GÉNÉRÉE depuis le registre, vers le service web de Garage', () => {
  it('ADR-20, APP-18, APP-10 : Caddy réel sert chaque modèle (sonde index.html, en-têtes, page 404, lecture seule), CSP stricte posée par la passerelle', async () => {
    const anomalies = await demarrerCaddy();
    expect(anomalies).toEqual([]);
    for (const m of SITES) {
      const s = deployes.get(m);
      expect(s, m).toBeDefined();
      if (s === undefined) continue;
      const index = s.fichiers.find((f) => f.chemin === 'index.html');
      // Sonde de disponibilité du modèle technique « statique » : GET /index.html.
      const r = await requete(s.domaine, { chemin: '/' }).catch((e: unknown) => {
        const journal = spawnSync('docker', ['logs', '--tail', '15', CADDY], { encoding: 'utf8' });
        throw new Error(`${m} (${s.domaine}) : ${String(e)}\n${journal.stderr.slice(-1500)}`);
      });
      expect(r.statut, `${m} /`).toBe(200);
      expect(r.corps.equals(index?.octets ?? Buffer.alloc(0)), `${m} : contenu de la racine`).toBe(true);
      expect(r.entetes['content-security-policy']).toBe(CSP_SITE_STATIQUE);
      expect(r.entetes['x-content-type-options']).toBe('nosniff');
      expect(String(r.entetes['content-type'])).toContain('text/html');
      const css = await requete(s.domaine, { chemin: '/style.css' });
      expect(css.statut).toBe(200);
      expect(String(css.entetes['content-type'])).toContain('text/css');
      expect(css.entetes['content-security-policy']).toBe(CSP_SITE_STATIQUE);
      // Page d'erreur du site (404.html) servie avec le statut 404.
      const absent = await requete(s.domaine, { chemin: '/n-existe-pas.html' });
      expect(absent.statut).toBe(404);
      expect(absent.corps.equals(s.fichiers.find((f) => f.chemin === '404.html')?.octets ?? Buffer.alloc(0))).toBe(
        true,
      );
      // Lecture seule : aucune écriture ne traverse.
      expect((await requete(s.domaine, { methode: 'PUT', chemin: '/x' })).statut).toBe(405);
      expect((await requete(s.domaine, { methode: 'POST', chemin: '/x' })).statut).toBe(405);
      expect((await requete(s.domaine, { methode: 'HEAD', chemin: '/' })).statut).toBe(200);
    }
    // Un nom d'hôte qui n'est pas dans le registre n'atteint aucun compartiment.
    // (Caddy ne détient aucun certificat pour ce nom : la poignée de main TLS est refusée, statut 0.)
    const inconnu = await requete(`inconnu.${extension}`).then(
      (r) => r.statut,
      () => 0,
    );
    expect(inconnu).not.toBe(200);
  }, 300_000);

  it('ADR-20 : un site désactivé disparaît de la configuration générée (APP-02) et redevient présent à l’activation', async () => {
    const s = deployes.get('vitrine');
    if (s === undefined) throw new Error('vitrine absente');
    const t = await transaction(pool, (c) => demanderAction(c, ctx(), s.appId, 'desactiver'));
    await jouer(moteur());
    expect(await diagTache(t.tacheId)).toMatch(/^REUSSIE/);
    expect((await routesPasserelle(s.domaine))[0]?.actif).toBe(false);
    const g = async (): Promise<string> => {
      const { routes, derogations } = await lireRegistrePasserelle(pool, region);
      return genererConfiguration(routes, derogations, {
        maintenant: new Date(),
        socketAdmin: '/tmp/a.sock',
        dossierJournal: '/tmp/j',
        dossierDonnees: '/tmp/d',
        certificatsInternes: true,
      }).caddyfile;
    };
    expect(await g()).not.toContain(`${s.domaine} {`);
    const t2 = await transaction(pool, (c) => demanderAction(c, ctx(), s.appId, 'activer'));
    await jouer(moteur());
    expect(await diagTache(t2.tacheId)).toMatch(/^REUSSIE/);
    expect(await g()).toContain(`${s.domaine} {`);
  }, 300_000);
});

describe('T2-13 — APP-10 : sauvegarde et restauration des applications d’exemple', () => {
  for (const m of SITES) {
    it(`APP-10 : « ${m} » — sauvegarde, perte du contenu servi, restauration à l’identique (octets relus par la passerelle)`, async () => {
      const s = deployes.get(m);
      if (s === undefined) throw new Error(`${m} non déployé`);
      const sauv = await sauvegarderSite(sites, sauvegardes, s.id);
      expect(sauv.fichiers).toBe(s.fichiers.length);
      // Perte : tout le contenu servi disparaît.
      for (const o of await sites.lister(s.id)) await sites.retirer(s.id, o.chemin);
      expect((await requete(s.domaine, { chemin: '/' })).statut).toBe(404);
      const r = await restaurerSite(sites, sauvegardes, analyseur, s.id, sauv.id);
      expect('refus' in r ? r.refus : r.fichiers).toBe(s.fichiers.length);
      for (const f of s.fichiers) {
        const rep = await requete(s.domaine, { chemin: `/${f.chemin}` });
        expect(rep.statut, `${m}/${f.chemin}`).toBe(200);
        expect(sha(rep.corps), `${m}/${f.chemin}`).toBe(sha(f.octets));
      }
    }, 300_000);
  }

  it('APP-10, SEC-13 : une sauvegarde altérée est refusée (empreinte), une sauvegarde infectée est refusée par l’antivirus, le site reste inchangé', async () => {
    const s = deployes.get('portfolio');
    if (s === undefined) throw new Error('portfolio non déployé');
    const sauv = await sauvegarderSite(sites, sauvegardes, s.id);
    // Altération : même clé, contenu différent → l'empreinte du nom ne correspond plus.
    const autre = construireArchive([{ chemin: 'index.html', octets: Buffer.from('<h1>altéré</h1>') }]);
    await sauvegardes.deposer(`sauvegardes/${sauv.id}.zip`, new Uint8Array(autre), 'application/zip');
    await expect(restaurerSite(sites, sauvegardes, analyseur, s.id, sauv.id)).rejects.toMatchObject({
      code: 'ARCHIVE_INVALID',
    });
    // Infection : archive saine en apparence dont l'empreinte est celle du nom, mais qui porte EICAR.
    const infectee = construireArchive([
      { chemin: 'index.html', octets: Buffer.from('<h1>ok</h1>') },
      { chemin: 'eicar.txt', octets: Buffer.from(EICAR) },
    ]);
    await sauvegardes.deposer(`sauvegardes/${s.id}/${sha(infectee)}.zip`, new Uint8Array(infectee), 'application/zip');
    const r = await restaurerSite(sites, sauvegardes, analyseur, s.id, `${s.id}/${sha(infectee)}`);
    expect('refus' in r ? r.refus.code : 'restaurée').toBe('VIRUS');
    // Le contenu servi est resté celui du modèle.
    const rep = await requete(s.domaine, { chemin: '/' });
    expect(sha(rep.corps)).toBe(sha(s.fichiers.find((f) => f.chemin === 'index.html')?.octets ?? Buffer.alloc(0)));
    expect((await requete(s.domaine, { chemin: '/eicar.txt' })).statut).toBe(404);
  }, 300_000);
});

describe('T2-13 — SEC-13, EXP-04 : antivirus avant publication', () => {
  const eicarZip = (): Buffer =>
    construireArchive([
      ...fichiersDuModele('vitrine'),
      { chemin: 'telechargement/eicar.txt', octets: Buffer.from(EICAR) },
    ]);

  it('SEC-13, EXP-04 : une archive contenant EICAR est refusée (ARCHIVE_INFECTED) ; aucun compartiment, aucune route, aucun objet servi ; le nom est libéré', async () => {
    const nom = nouveauNom();
    const zip = eicarZip();
    const h = await deposer(zip);
    let publications = 0;
    const m = moteur({
      statique: statique(analyseur, {
        preparer: async (site, limite) => {
          publications++;
          await sites.preparer(site, limite);
        },
      }),
    });
    const d = await transaction(pool, (c) => demanderCreation(c, ctx(), m, org, manifeste('vitrine', nom, h)));
    const id = await idTechnique(d.applicationId);
    aNettoyer.push(id);
    await jouer(m);
    expect(publications, 'aucune préparation ni publication').toBe(0);
    expect(await etatTache(d.tacheId)).toBe('COMPENSEE');
    expect((await lireTache(pool, d.tacheId, org)).erreurCode).toBe('ARCHIVE_INFECTED');
    expect(await etatApp(d.applicationId)).toBe('ECHEC');
    expect(await bucketExiste(id), 'aucun compartiment').toBe(false);
    expect(existeEspace(`t-${id}`), 'aucun espace').toBe(false);
    expect(await routesPasserelle(`${nom}.${extension}`)).toEqual([]);
    expect(
      (await pool.query('SELECT 1 FROM routes_application WHERE application_id = $1', [d.applicationId])).rowCount,
    ).toBe(0);
    expect((await ressourcesInscrites(pool, d.applicationId)).filter((r) => !r.retire)).toEqual([]);
    // L'archive infectée n'est plus en quarantaine.
    expect(await quarantaine.taille(cleArchive(h))).toBeNull();
    // Le moteur a bien refusé POUR VIRUS (et non pour une autre raison) : même archive, rejouée sans contrôle de type.
    const verdict = await analyseur.analyser(Buffer.from(EICAR));
    expect(verdict.etat).toBe('infecte');
  }, 300_000);

  it('SEC-13 : antivirus injoignable → refus par défaut (ANTIVIRUS_UNAVAILABLE), rien n’est publié', async () => {
    const nom = nouveauNom();
    const h = await deposer(construireArchive(fichiersDuModele('vitrine')));
    const mort = new AnalyseurClamd({ hote: '127.0.0.1', port: 1, delaiMs: 2000 });
    const m = moteur({ statique: statique(mort) });
    const d = await transaction(pool, (c) => demanderCreation(c, ctx(), m, org, manifeste('vitrine', nom, h)));
    const id = await idTechnique(d.applicationId);
    aNettoyer.push(id);
    await jouer(m);
    expect(await etatTache(d.tacheId)).toBe('COMPENSEE');
    expect(await bucketExiste(id)).toBe(false);
    expect(await routesPasserelle(`${nom}.${extension}`)).toEqual([]);
    // Refus reprenable : l'archive n'a pas été jugée, elle reste en quarantaine pour une demande ultérieure.
    expect(await quarantaine.taille(cleArchive(h))).not.toBeNull();
    await quarantaine.supprimer(cleArchive(h));
  }, 300_000);

  it('SEC-13, APP-03 : exécutable, fichier caché, type inconnu, site sans index.html : refusés (SITE_REFUSED) sans rien publier', async () => {
    const base = fichiersDuModele('vitrine');
    const cas: [string, FichierBrut[]][] = [
      ['exécutable ELF', [...base, { chemin: 'outil.txt', octets: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]) }]],
      ['fichier caché', [...base, { chemin: '.env', octets: Buffer.from('SECRET=1') }]],
      ['type inconnu', [...base, { chemin: 'porte.php', octets: Buffer.from('<?php system($_GET[0]);') }]],
      ['sans index', base.filter((f) => f.chemin !== 'index.html')],
    ];
    for (const [quoi, fichiers] of cas) {
      const nom = nouveauNom();
      const h = await deposer(construireArchive(fichiers));
      const d = await transaction(pool, (c) => demanderCreation(c, ctx(), moteur(), org, manifeste('vitrine', nom, h)));
      const id = await idTechnique(d.applicationId);
      aNettoyer.push(id);
      await jouer(moteur());
      expect(await etatTache(d.tacheId), quoi).toBe('COMPENSEE');
      expect(await bucketExiste(id), quoi).toBe(false);
      expect(await routesPasserelle(`${nom}.${extension}`), quoi).toEqual([]);
    }
  }, 600_000);

  it('SEC-13 : une mise à jour infectée est refusée, le site en service reste intact ; une mise à jour saine remplace le contenu et retire les fichiers disparus', async () => {
    const s = deployes.get('presentation');
    if (s === undefined) throw new Error('presentation non déployée');
    const avant = await requete(s.domaine, { chemin: '/' });
    expect(avant.statut).toBe(200);
    // Mise à jour infectée.
    const hI = await deposer(construireArchive([...s.fichiers, { chemin: 'eicar.txt', octets: Buffer.from(EICAR) }]));
    const mi = await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), s.appId, { source: { archive: { sha256: hI } } }),
    );
    await jouer(moteur());
    expect(await etatTache(mi.tacheId)).toBe('COMPENSEE');
    expect(await etatApp(s.appId)).toBe('EN_SERVICE');
    expect((await requete(s.domaine, { chemin: '/eicar.txt' })).statut).toBe(404);
    expect(sha((await requete(s.domaine, { chemin: '/' })).corps)).toBe(sha(avant.corps));
    // Mise à jour saine : index modifié, une page retirée.
    const nouveaux = s.fichiers
      .filter((f) => f.chemin !== 'equipe.html')
      .map((f) =>
        f.chemin === 'index.html' ? { ...f, octets: Buffer.from(`${f.octets.toString()}\n<!-- v2 -->`) } : f,
      );
    const hS = await deposer(construireArchive(nouveaux));
    const ms = await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), s.appId, { source: { archive: { sha256: hS } } }),
    );
    await jouer(moteur());
    expect(await diagTache(ms.tacheId)).toMatch(/^REUSSIE/);
    expect(await etatApp(s.appId)).toBe('EN_SERVICE');
    expect((await requete(s.domaine, { chemin: '/' })).corps.toString()).toContain('<!-- v2 -->');
    expect((await requete(s.domaine, { chemin: '/equipe.html' })).statut).toBe(404);
    const versions = await pool.query<{ numero: number; etat: string }>(
      'SELECT numero, etat FROM deploiements WHERE application_id = $1 ORDER BY numero',
      [s.appId],
    );
    expect(versions.rows.at(-1)).toEqual({ numero: 3, etat: 'ACTIF' });
    expect(versions.rows.find((v) => v.numero === 2)?.etat).toBe('ECHEC');
  }, 600_000);
});

describe('T2-13 — APP-01, APP-02 : zéro reliquat, suppression avec sauvegarde finale, purge', () => {
  it('APP-01 : une panne pendant la publication (2e fichier) est compensée : compartiment détruit, aucune route, nom libéré, aucun reliquat', async () => {
    const nom = nouveauNom();
    const h = await deposer(construireArchive(fichiersDuModele('vitrine')));
    let n = 0;
    const m = moteur({
      statique: statique(analyseur, {
        deposer: async (site, chemin, octets, type) => {
          if (++n >= 2) throw new Error('panne injectée pendant la publication');
          await sites.deposer(site, chemin, octets, type);
        },
      }),
    });
    const d = await transaction(pool, (c) => demanderCreation(c, ctx(), m, org, manifeste('vitrine', nom, h)));
    const id = await idTechnique(d.applicationId);
    aNettoyer.push(id);
    await jouer(m);
    expect(await etatTache(d.tacheId)).toBe('COMPENSEE');
    expect(await etatApp(d.applicationId)).toBe('ECHEC');
    expect(await bucketExiste(id)).toBe(false);
    expect(existeEspace(`t-${id}`)).toBe(false);
    expect(await routesPasserelle(`${nom}.${extension}`)).toEqual([]);
    expect((await ressourcesInscrites(pool, d.applicationId)).filter((r) => !r.retire)).toEqual([]);
    expect(
      (
        await pool.query<{ etat: string }>(
          'SELECT n.etat FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.etiquette = $1 AND x.nom = $2',
          [nom, extension],
        )
      ).rows[0]?.etat,
    ).toBe('DISPONIBLE');
  }, 600_000);

  it('APP-02 : suppression → sauvegarde finale, site retiré, rétention ; purge à l’échéance → compartiment et clé détruits', async () => {
    const s = deployes.get('boutique');
    if (s === undefined) throw new Error('boutique non déployée');
    const t = await transaction(pool, (c) => demanderAction(c, ctx(), s.appId, 'supprimer', s.nom));
    await jouer(moteur());
    expect(await diagTache(t.tacheId)).toMatch(/^REUSSIE/);
    expect(await etatApp(s.appId)).toBe('RETENTION');
    expect((await routesPasserelle(s.domaine))[0]?.actif).toBe(false);
    expect(await bucketExiste(s.id), 'données conservées pendant la rétention').toBe(true);
    // Sauvegarde finale présente dans la zone de sauvegarde.
    const o = await sauvegardes.appeler('GET', '', {
      parametres: { 'list-type': '2', prefix: `sauvegardes/${s.id}/` },
    });
    expect(await o.text()).toContain(`sauvegardes/${s.id}/`);
    await expect(purgerApplication(moteur({ maintenant: () => new Date() }), ctx(), s.appId)).rejects.toBeInstanceOf(
      ErreurMetier,
    );
    await purgerApplication(moteur({ maintenant: () => new Date(Date.now() + 31 * 86_400_000) }), ctx(), s.appId);
    expect(await etatApp(s.appId)).toBe('SUPPRIMEE');
    expect(await bucketExiste(s.id)).toBe(false);
    expect(existeEspace(`t-${s.id}`)).toBe(false);
  }, 600_000);

  it('APP-03 : sans service statique configuré, un site statique reste refusé en 501 (non vérifié) ; archive absente de la quarantaine : 422', async () => {
    const h = 'c'.repeat(64);
    const sansStatique = (): Moteur => {
      const entrees = Object.entries(moteur()).filter(([cle]) => cle !== 'statique');
      return Object.fromEntries(entrees) as unknown as Moteur;
    };
    await expect(
      transaction(pool, (c) => demanderCreation(c, ctx(), sansStatique(), org, manifeste('vitrine', nouveauNom(), h))),
    ).rejects.toMatchObject({ code: 'STATIC_SERVING_NOT_DELIVERED', statut: 501 });
    await expect(
      transaction(pool, (c) => demanderCreation(c, ctx(), moteur(), org, manifeste('vitrine', nouveauNom(), h))),
    ).rejects.toMatchObject({ code: 'ARCHIVE_NOT_UPLOADED', statut: 422 });
  });
});
