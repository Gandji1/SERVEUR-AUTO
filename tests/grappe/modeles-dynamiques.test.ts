/**
 * APP-10, APP-06, APP-09 — les six modèles NON statiques déployés pour de vrai sur la grappe d'essai partagée
 * (à lancer sous `flock /tmp/grappe.lock`) : image d'exemple construite par Docker, poussée au Zot d'essai (TLS), signée,
 * tirée par les nœuds, admise par Kyverno (SEC-11), déployée par le moteur (T2-11) avec son EMPREINTE RÉELLE ; base
 * PostgreSQL ou MariaDB réelle dans un espace de données (attribution par infra/platform/cnpg/attribuer-base.sql ou
 * sqlAttributionMariadb) ; données écrites par l'application via la passerelle d'essai ; sauvegarde par le moteur de
 * sauvegarde (chiffrement age réel), PERTE des tables, restauration, relecture identique par l'application.
 * APP-06 : mise à jour avec migration (sauvegarde AVANT, Job de migration, puis nouvelle version), migration en échec
 * (version en service conservée), version défectueuse après migration (retour arrière automatique sur le schéma migré).
 *
 * NON VÉRIFIÉ ici : exécution sous gVisor (aucun nœud runsc : « banc sans gVisor »), PostgreSQL 18.6 / CloudNativePG et
 * MariaDB Galera (le banc emploie une instance simple des images postgres:17 et mariadb:11.8), TLS de la base,
 * provisionnement de production des services (le banc écrit lui-même le Secret `services` : D9), objets S3 (Garage),
 * cache Valkey, FFmpeg, WebSocket à travers la vraie passerelle Caddy (ici : depuis une passerelle d'essai du réseau).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  demanderAction,
  demanderCreation,
  demanderMiseAJour,
  executantsApplications,
  type Moteur,
} from '../../apps/api/src/domaine/applications.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import { sbomSyft } from '../../apps/api/src/domaine/construction.js';
import { espaceDe, type PorteDonnees } from '../../apps/api/src/domaine/deploiement.js';
import type { Contexte } from '../../apps/api/src/domaine/organisations.js';
import { migrationParJob } from '../../apps/api/src/domaine/migration-application.js';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { SourceMariadb } from '../../apps/api/src/domaine/sauvegardes-mariadb.js';
import {
  executerLocal,
  SourcePostgresql,
  sourcePour,
  type Executeur,
} from '../../apps/api/src/domaine/sauvegardes-sources.js';
import {
  porteSauvegardes,
  restaurer,
  sauvegarder,
  type MoteurSauvegardes,
  type SourceSujet,
  type Sujet,
} from '../../apps/api/src/domaine/sauvegardes.js';
import { sqlAttributionMariadb } from '../../apps/api/src/domaine/bases-mariadb.js';
import { executerSuivante, lireTache } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { espacesKubernetes, type AccesApi } from '../../apps/api/src/infra/espaces-k8s.js';
import { jobsKubernetes } from '../../apps/api/src/infra/jobs-k8s.js';
import { registreHttp } from '../../apps/api/src/infra/registre-oci.js';
import { banc, type Banc, type Locataire } from '../integration/api-base.js';
import { cleEphemere } from '../integration/outils/registre-essai.js';
import { DepotMemoire, genererCles } from '../integration/sauvegardes-banc.js';
import { configurerKyverno } from './outils/kyverno-essai.js';
import { attendreZotTls, demarrerZotTls, signerImageTls, type ZotTls } from './outils/registre-tls.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';

const R = new URL('../../', import.meta.url).pathname;
const EX = join(R, 'modeles/techniques/exemples');
const GRAPPE = 'souverain-grappe-essai';
const AGENT = process.env['SOUVERAIN_AGENT'] ?? 'a6';
const ZOT_NOM = `${GRAPPE}-zot-${AGENT}-dyn`;
const REG = `${ZOT_NOM}:5000`;
const CLE_REGISTRE = `${AGENT}-dyn`;
const NS_DONNEES = `${AGENT}-donnees`;
const NS_PASSERELLE = `${AGENT}-passerelle-dyn`;
const IMAGE_PG = 'mirror.gcr.io/library/postgres:17';
const IMAGE_MARIADB = 'mirror.gcr.io/library/mariadb:11.8';
const MDP_ADMIN = randomBytes(12).toString('hex');
process.env['SYFT_REGISTRY_INSECURE_SKIP_TLS_VERIFY'] = 'true';

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const SERVEUR = `k3d-${GRAPPE}-server-1`;
const kubectl = (...a: string[]): string => docker('exec', SERVEUR, 'kubectl', ...a);
const kubectlSoft = (...a: string[]): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', SERVEUR, 'kubectl', ...a], { encoding: 'utf8' });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
const appliquerYaml = (yaml: string): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', SERVEUR, 'kubectl', 'apply', '-f', '-'], {
    input: yaml,
    encoding: 'utf8',
  });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
const noeuds = (): string[] =>
  docker('ps', '--format', '{{.Names}}')
    .split('\n')
    .filter((n) => new RegExp(`^k3d-${GRAPPE}-(server|agent)-\\d+$`).test(n));
const attendre = async (cond: () => boolean | Promise<boolean>, ms: number, quoi: string): Promise<void> => {
  for (const fin = Date.now() + ms; Date.now() < fin; await new Promise((ok) => setTimeout(ok, 500)))
    if (await cond()) return;
  throw new Error(`condition jamais remplie : ${quoi}`);
};

let api: Banc;
let pool: pg.Pool;
let loc: Locataire;
let org = '';
let orgIdent = '';
let extension = '';
let acces: AccesApi;
let zot: ZotTls;
let rendreKyverno: () => void = () => undefined;
let modeleEspace = '';
const cle = cleEphemere();
const clesAge = genererCles();
const depotSauvegardes = new DepotMemoire();
const sourcesParSujet = new Map<Sujet, SourceSujet>();
const aNettoyer: string[] = [];
const dossiersTemporaires: string[] = [];
const ctx = (): Contexte => ({ auteur: 'essai:h39', correlation: randomBytes(16).toString('hex') });

const moteurSauvegardes = (): MoteurSauvegardes => ({
  pool,
  depot: depotSauvegardes,
  chiffreur: new ChiffreurAge(),
  destinataire: clesAge.destinataire,
  identite: () => Promise.resolve(clesAge.identite),
  sources: { pour: (s) => Promise.resolve(sourcesParSujet.get(s)) },
});

const chaine = (): ChaineConstruction => ({
  registre: registreHttp(`https://${zot.adresse}`, Buffer.from(zot.ca)),
  adresseRegistre: zot.adresse,
  cles: [{ pem: cle.publique }],
  sbom: sbomSyft(join(R, '.outils/bin/syft'), false),
  // Analyse réelle (osv-scanner, base OSV) : indisponible d'ici, prouvée dans chaine-construction.test.ts ; injectée ici.
  analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [] }) },
});
const BASES = {
  postgresql: { espace: NS_DONNEES, port: 5432, pods: { app: `${AGENT}-pg` } },
  mariadb: { espace: NS_DONNEES, port: 3306, pods: { app: `${AGENT}-maria` } },
};
const moteur = (o: Partial<Moteur> = {}): Moteur => ({
  pool,
  grappe: espacesKubernetes(acces),
  chaine: chaine(),
  registreInterne: REG,
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace,
  options: { bancSansGvisor: true, espaceBase: BASES },
  delaiPretMs: 150_000,
  ...o,
});
const jouer = (m: Moteur): Promise<string | undefined> => executerSuivante(pool, executantsApplications(m));

/** Image par Docker : contexte `exemples`, Dockerfile du modèle ; push au Zot d'essai ; rend l'empreinte. */
function construire(
  modele: string,
  nom: string,
  args: Record<string, string> = {},
  migrationEnPlus?: { fichier: string; sql: string },
): string {
  let contexte = EX;
  if (migrationEnPlus !== undefined) {
    contexte = mkdtempSync(join(tmpdir(), `${AGENT}-ctx-`));
    dossiersTemporaires.push(contexte);
    cpSync(EX, contexte, { recursive: true });
    writeFileSync(join(contexte, modele, 'migrations', migrationEnPlus.fichier), migrationEnPlus.sql);
  }
  const depot = `${orgIdent}/${nom}`;
  const ref = `${zot.adresse}/${depot}:v1`;
  execFileSync(
    'docker',
    [
      'build',
      '-q',
      '--provenance=false',
      '--sbom=false',
      '-f',
      join(contexte, modele, 'Dockerfile'),
      ...Object.entries(args).flatMap(([k, v]) => ['--build-arg', `${k}=${v}`]),
      '-t',
      ref,
      contexte,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const sortie = execFileSync('docker', ['push', ref], { encoding: 'utf8' });
  const d = /digest: (sha256:[0-9a-f]{64})/.exec(sortie)?.[1];
  if (d === undefined) throw new Error(`empreinte introuvable : ${sortie}`);
  return d;
}
async function publier(
  modele: string,
  nom: string,
  args: Record<string, string> = {},
  plus?: Parameters<typeof construire>[3],
): Promise<string> {
  const d = construire(modele, nom, args, plus);
  await signerImageTls(zot, `${orgIdent}/${nom}`, d, cle.privee);
  return `${REG}/${orgIdent}/${nom}@${d}`;
}

function importerImage(image: string, noeud: string): void {
  const archive = execFileSync('docker', ['save', image], { maxBuffer: 2 ** 30 });
  const r = spawnSync('docker', ['exec', '-i', noeud, 'ctr', '-n', 'k8s.io', 'images', 'import', '--digests', '-'], {
    input: archive,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`import ${image} sur ${noeud} : ${r.stderr.toString()}`);
}

interface Provision {
  moteur: 'postgresql' | 'mariadb';
  base: string;
  utilisateur: string;
  mdp: string;
  url: string;
}
const adresseService = (nom: string): string =>
  kubectl('-n', NS_DONNEES, 'get', 'service', nom, '-o', 'jsonpath={.spec.clusterIP}');

/** Attribue la base et le compte de l'application (scripts de la plateforme) et rend DATABASE_URL (adresse IP du service). */
function attribuer(moteurBd: 'postgresql' | 'mariadb', ident: string): Provision {
  const mdp = randomBytes(18).toString('hex');
  if (moteurBd === 'postgresql') {
    const base = `app_${ident}`;
    const r = spawnSync(
      'docker',
      [
        'exec',
        '-i',
        SERVEUR,
        'kubectl',
        '-n',
        NS_DONNEES,
        'exec',
        '-i',
        `${AGENT}-pg`,
        '--',
        'psql',
        '-X',
        '-U',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-v',
        `app=${base}`,
        '-v',
        `mdp=${mdp}`,
        '-v',
        'limite_connexions=20',
        '-v',
        'duree_requete_ms=30000',
        '-v',
        'taille_mo=1024',
        '-d',
        'postgres',
      ],
      { input: readFileSync(join(R, 'infra/platform/cnpg/attribuer-base.sql')), encoding: 'utf8' },
    );
    if (r.status !== 0) throw new Error(`attribution PostgreSQL : ${r.stderr}`);
    return {
      moteur: moteurBd,
      base,
      utilisateur: base,
      mdp,
      url: `postgresql://${base}:${mdp}@${adresseService(`${AGENT}-pg`)}:5432/${base}?sslmode=disable`,
    };
  }
  const sql = sqlAttributionMariadb(ident, mdp, { connexions: 20, dureeRequeteMs: 30_000, tailleMo: 1024 });
  const r = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      SERVEUR,
      'kubectl',
      '-n',
      NS_DONNEES,
      'exec',
      '-i',
      `${AGENT}-maria`,
      '--',
      'env',
      `MYSQL_PWD=${MDP_ADMIN}`,
      'mariadb',
      '-h',
      '127.0.0.1',
      '-u',
      'root',
    ],
    { input: sql, encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(`attribution MariaDB : ${r.stderr}`);
  const base = `app_${ident}`;
  return {
    moteur: moteurBd,
    base,
    utilisateur: base,
    mdp,
    url: `mysql://${base}:${mdp}@${adresseService(`${AGENT}-maria`)}:3306/${base}`,
  };
}

/** Exécuteur d'une commande DANS le pod de la base, avec les identifiants du compte de l'application (objets à son nom). */
function executeurBase(p: Provision): Executeur {
  const pod = p.moteur === 'postgresql' ? `${AGENT}-pg` : `${AGENT}-maria`;
  return {
    executer: (argv, entree) => {
      const [cmd, ...reste] = argv;
      const commande =
        p.moteur === 'postgresql'
          ? ['env', `PGUSER=${p.utilisateur}`, `PGPASSWORD=${p.mdp}`, 'PGHOST=127.0.0.1', cmd ?? '', ...reste]
          : ['env', `MYSQL_PWD=${p.mdp}`, cmd ?? '', '-h', '127.0.0.1', '-u', p.utilisateur, ...reste];
      return executerLocal(
        ['docker', 'exec', '-i', SERVEUR, 'kubectl', '-n', NS_DONNEES, 'exec', '-i', pod, '--', ...commande],
        entree,
      );
    },
  };
}
const sqlApp = async (p: Provision, requete: string): Promise<string> => {
  const e = executeurBase(p);
  const argv =
    p.moteur === 'postgresql'
      ? ['psql', '-X', '-qAt', '-d', p.base, '-c', requete]
      : ['mariadb', '-N', '-B', p.base, '-e', requete];
  return new TextDecoder().decode(await e.executer(argv)).trim();
};

/** Requête HTTP depuis la passerelle d'essai (NetworkPolicy « entree-passerelle »), par un processus Node du pod sonde. */
const SCRIPT_HTTP = `
const [methode, url, entetes, corps] = process.argv.slice(1);
const r = await fetch(url, { method: methode, headers: JSON.parse(entetes), body: corps === '' ? undefined : Buffer.from(corps, 'base64'), signal: AbortSignal.timeout(15000) });
console.log(JSON.stringify({ statut: r.status, corps: Buffer.from(await r.arrayBuffer()).toString('base64') }));
`;
function http(
  amont: string,
  methode: string,
  chemin: string,
  o: { json?: unknown; octets?: Buffer; type?: string } = {},
): { statut: number; corps: Buffer; json: unknown } {
  const corps = o.octets ?? (o.json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(o.json)));
  const entetes = o.type !== undefined ? { 'content-type': o.type } : {};
  const r = kubectlSoft(
    '-n',
    NS_PASSERELLE,
    'exec',
    'sonde',
    '--',
    'node',
    '--input-type=module',
    '-e',
    SCRIPT_HTTP,
    methode,
    `http://${amont}${chemin}`,
    JSON.stringify(entetes),
    corps.toString('base64'),
  );
  if (r.statut !== 0) return { statut: 0, corps: Buffer.alloc(0), json: undefined };
  const j = JSON.parse(r.sortie.trim().split('\n').at(-1) ?? '{}') as { statut: number; corps: string };
  const b = Buffer.from(j.corps, 'base64');
  let json: unknown;
  try {
    json = JSON.parse(b.toString('utf8'));
  } catch {
    json = undefined;
  }
  return { statut: j.statut, corps: b, json };
}

const SCRIPT_WS = `
const [url, salon, message] = process.argv.slice(1);
const vus = [];
const ouvrir = (nom) => new Promise((ok, ko) => { const s = new WebSocket(url + '?salon=' + salon); s.onmessage = (e) => vus.push(nom + ':' + e.data); s.onopen = () => ok(s); s.onerror = () => ko(new Error('refus')); });
const a = await ouvrir('a'); const b = await ouvrir('b');
a.send(message);
for (let i = 0; i < 50 && !vus.some((v) => v.startsWith('b:') && v.includes('"texte"')); i++) await new Promise((ok) => setTimeout(ok, 100));
console.log(JSON.stringify(vus)); a.close(); b.close();
`;

interface Deploiement {
  applicationId: string;
  ident: string;
  ns: string;
  nom: string;
  amont: string;
}
const etatApp = async (id: string): Promise<string> =>
  (await pool.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1', [id])).rows[0]?.etat ?? '';
const imageActive = async (id: string): Promise<string> =>
  (
    await pool.query<{ image: string }>("SELECT image FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'", [
      id,
    ])
  ).rows[0]?.image ?? '';
const pods = (ns: string): { nom: string; phase: string; image: string }[] =>
  (
    JSON.parse(kubectl('-n', ns, 'get', 'pods', '-o', 'json')) as {
      items: {
        metadata: { name: string; deletionTimestamp?: string; labels?: Record<string, string> };
        spec: { containers: { image: string }[] };
        status: { phase: string };
      }[];
    }
  ).items
    .filter(
      (p) =>
        p.metadata.deletionTimestamp === undefined && p.metadata.labels?.['souverain.internal/tache'] === undefined,
    )
    .map((p) => ({ nom: p.metadata.name, phase: p.status.phase, image: p.spec.containers[0]?.image ?? '' }));

/** Manifeste du modèle (fichier du dépôt) rattaché à l'organisation d'essai, avec l'image désignée par son empreinte RÉELLE. */
function manifesteDuModele(modele: string, image: string): { manifeste: Manifeste; nom: string } {
  const m = (parse(readFileSync(join(R, 'modeles/techniques', `${modele}.yaml`), 'utf8')) as { manifeste: Manifeste })
    .manifeste;
  const nom = `h39${randomBytes(3).toString('hex')}`;
  const spec = { ...m.spec, domain: `${nom}.${extension}`, region: 'mere', source: { image } };
  return { manifeste: { ...m, metadata: { name: nom, organization: orgIdent }, spec }, nom };
}

async function creer(modele: string, image: string): Promise<Deploiement> {
  const { manifeste, nom } = manifesteDuModele(modele, image);
  const d = await transaction(pool, (c) => demanderCreation(c, ctx(), moteur(), org, manifeste));
  const ident =
    (
      await pool.query<{ identifiant_technique: string }>(
        'SELECT identifiant_technique FROM applications WHERE id = $1',
        [d.applicationId],
      )
    ).rows[0]?.identifiant_technique ?? '';
  aNettoyer.push(espaceDe(ident));
  expect(await jouer(moteur())).toBe(d.tacheId);
  expect(await etatApp(d.applicationId)).toBe('EN_SERVICE');
  const amont =
    (
      await pool.query<{ amont: string }>('SELECT amont FROM routes_passerelle WHERE application_id = $1 AND actif', [
        d.applicationId,
      ])
    ).rows[0]?.amont ?? '';
  expect(amont, 'route de la passerelle').not.toBe('');
  return { applicationId: d.applicationId, ident, ns: espaceDe(ident), nom, amont };
}

/** Stand-in du provisionnement D9 : base, compte, Secret `services` (+ clé de données), redémarrage pour lire le Secret. */
async function raccorder(a: Deploiement, p: Provision, extra: Record<string, string> = {}): Promise<void> {
  const lignes = Object.entries({ DATABASE_URL: p.url, ...extra })
    .map(([k, v]) => `  ${k}: '${v}'`)
    .join('\n');
  expect(
    appliquerYaml(
      `apiVersion: v1\nkind: Secret\nmetadata: { name: services, namespace: ${a.ns} }\ntype: Opaque\nstringData:\n${lignes}\n`,
    ).statut,
  ).toBe(0);
  const { tacheId } = await transaction(pool, (c) => demanderAction(c, ctx(), a.applicationId, 'redemarrer'));
  await jouer(moteur());
  expect((await lireTache(pool, tacheId, org)).etat).toBe('REUSSIE');
  expect(await etatApp(a.applicationId)).toBe('EN_SERVICE');
  // Les variables sont dans les conteneurs, sans que le manifeste ni le déploiement ne les porte en clair.
  const dep = kubectl('-n', a.ns, 'get', 'deployment', 'app', '-o', 'json');
  expect(dep).not.toContain(p.mdp);
  expect(dep).toContain('"secretRef"');
}
/** Première migration d'une application neuve : lancée dans un pod de l'application (le provisionnement ne le fait pas : D9). */
function premiereMigration(a: Deploiement): void {
  const pod = pods(a.ns).find((x) => x.phase === 'Running');
  const r = kubectlSoft('-n', a.ns, 'exec', pod?.nom ?? '', '--', 'migrations/appliquer');
  expect(r.statut, r.sortie).toBe(0);
}

beforeAll(async () => {
  api = await banc();
  pool = api.pool;
  loc = await api.locataire();
  org = loc.organisationId;
  orgIdent =
    (await pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [org])).rows[0]
      ?.identifiant ?? '';
  extension = `h39x${randomBytes(3).toString('hex')}`;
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
  const conf = parse(execFileSync(join(R, '.outils/bin/k3d'), ['kubeconfig', 'get', GRAPPE], { encoding: 'utf8' })) as {
    clusters: { cluster: { server: string; 'certificate-authority-data': string } }[];
    users: { user: { 'client-certificate-data': string; 'client-key-data': string } }[];
  };
  const cl = conf.clusters[0]?.cluster;
  const us = conf.users[0]?.user;
  acces = {
    serveur: (cl?.server ?? '').replace('0.0.0.0', '127.0.0.1'),
    ca: Buffer.from(cl?.['certificate-authority-data'] ?? '', 'base64'),
    cert: Buffer.from(us?.['client-certificate-data'] ?? '', 'base64'),
    cle: Buffer.from(us?.['client-key-data'] ?? '', 'base64'),
  };
  if (kubectlSoft('get', 'validatingpolicies.policies.kyverno.io', 'souverain-charges-locataires').statut !== 0)
    expect(
      appliquerYaml(readFileSync(join(R, 'infra/platform/admission/politique-locataires.yaml'), 'utf8')).statut,
    ).toBe(0);
  expect(appliquerYaml(readFileSync(join(R, 'infra/platform/admission/classe-gvisor.yaml'), 'utf8')).statut).toBe(0);
  expect(appliquerYaml(readFileSync(join(R, 'infra/platform/capacite/priorites.yaml'), 'utf8')).statut).toBe(0);
  kubectl(
    '-n',
    'kube-system',
    'patch',
    'configmap',
    'souverain-registres-admis',
    '--type',
    'merge',
    '-p',
    JSON.stringify({ data: { [CLE_REGISTRE]: `${REG}/` } }),
  );
  modeleEspace = readFileSync(join(R, 'infra/platform/admission/espace-locataire.yaml'), 'utf8');
  zot = demarrerZotTls(ZOT_NOM, `k3d-${GRAPPE}`);
  await attendreZotTls(zot);
  rendreKyverno = configurerKyverno(GRAPPE, zot, cle.publique);
  await new Promise((r) => setTimeout(r, 20_000));
  // Les nœuds tirent les images du registre interne (autorité d'essai) ; les images de bases sont importées sur le nœud qui les porte.
  const certs = `/var/lib/rancher/k3s/agent/etc/containerd/certs.d/${REG}`;
  const hosts = `server = "https://${REG}"\n[host."https://${REG}"]\n  capabilities = ["pull", "resolve"]\n  ca = "${certs}/ca.crt"\n`;
  for (const n of noeuds()) {
    execFileSync('docker', ['exec', '-i', n, 'sh', '-c', `mkdir -p '${certs}' && cat > '${certs}/ca.crt'`], {
      input: zot.ca,
    });
    execFileSync('docker', ['exec', '-i', n, 'sh', '-c', `cat > '${certs}/hosts.toml'`], { input: hosts });
  }
  // Espace des données : un PostgreSQL et un MariaDB simples (instances de banc), et la passerelle d'essai.
  const noeudBase = noeuds().find((n) => /agent-0$/.test(n)) ?? noeuds()[0] ?? '';
  const nomNoeudK8s = noeudBase;
  for (const i of [IMAGE_PG, IMAGE_MARIADB]) {
    execFileSync('docker', ['pull', '-q', i]);
    importerImage(i, noeudBase);
  }
  const base = (nom: string, image: string, env: string, port: number): string => `
apiVersion: apps/v1
kind: Deployment
metadata: { name: ${nom}, namespace: ${NS_DONNEES} }
spec:
  replicas: 1
  selector: { matchLabels: { app: ${nom} } }
  template:
    metadata: { labels: { app: ${nom} } }
    spec:
      nodeName: ${nomNoeudK8s}
      containers:
        - name: bd
          image: ${image}
          imagePullPolicy: IfNotPresent
          env: ${env}
          ports: [{ containerPort: ${String(port)} }]
---
apiVersion: v1
kind: Service
metadata: { name: ${nom}, namespace: ${NS_DONNEES} }
spec: { selector: { app: ${nom} }, ports: [{ port: ${String(port)}, targetPort: ${String(port)} }] }
`;
  expect(
    appliquerYaml(`apiVersion: v1
kind: Namespace
metadata: { name: ${NS_DONNEES} }
---
apiVersion: v1
kind: Namespace
metadata: { name: ${NS_PASSERELLE}, labels: { souverain.internal/role: passerelle } }
${base(`${AGENT}-pg`, IMAGE_PG, `[{ name: POSTGRES_PASSWORD, value: '${MDP_ADMIN}' }]`, 5432)}
---${base(`${AGENT}-maria`, IMAGE_MARIADB, `[{ name: MARIADB_ROOT_PASSWORD, value: '${MDP_ADMIN}' }]`, 3306)}`).statut,
  ).toBe(0);
  kubectl('-n', NS_DONNEES, 'rollout', 'status', `deployment/${AGENT}-pg`, '--timeout=240s');
  kubectl('-n', NS_DONNEES, 'rollout', 'status', `deployment/${AGENT}-maria`, '--timeout=240s');
  await attendre(
    () =>
      kubectlSoft(
        '-n',
        NS_DONNEES,
        'exec',
        `deploy/${AGENT}-pg`,
        '--',
        'pg_isready',
        '-U',
        'postgres',
        '-h',
        '127.0.0.1',
      ).statut === 0,
    120_000,
    'PostgreSQL prêt',
  );
  await attendre(
    () =>
      kubectlSoft(
        '-n',
        NS_DONNEES,
        'exec',
        `deploy/${AGENT}-maria`,
        '--',
        'env',
        `MYSQL_PWD=${MDP_ADMIN}`,
        'mariadb',
        '-h',
        '127.0.0.1',
        '-u',
        'root',
        '-e',
        'SELECT 1',
      ).statut === 0,
    180_000,
    'MariaDB prêt',
  );
  // Passerelle d'essai : un pod Node (image signée du registre interne) d'où partent les requêtes.
  const sonde = await publier('web-avec-base', 'sonde', { ETAPE: '1' });
  expect(
    appliquerYaml(`apiVersion: v1
kind: Pod
metadata: { name: sonde, namespace: ${NS_PASSERELLE} }
spec:
  containers:
    - name: sonde
      image: ${sonde}
      command: ["sleep", "7200"]
      securityContext: { runAsNonRoot: true, runAsUser: 65532, allowPrivilegeEscalation: false, capabilities: { drop: [ALL] }, seccompProfile: { type: RuntimeDefault } }
`).statut,
  ).toBe(0);
  kubectl('-n', NS_PASSERELLE, 'wait', '--for=condition=Ready', 'pod/sonde', '--timeout=240s');
}, 1_500_000);

afterAll(async () => {
  for (const ns of [...aNettoyer, NS_DONNEES, NS_PASSERELLE])
    kubectlSoft('delete', 'namespace', ns, '--ignore-not-found', '--wait=false');
  kubectlSoft(
    '-n',
    'kube-system',
    'patch',
    'configmap',
    'souverain-registres-admis',
    '--type',
    'json',
    '-p',
    JSON.stringify([{ op: 'remove', path: `/data/${CLE_REGISTRE}` }]),
  );
  const certs = `/var/lib/rancher/k3s/agent/etc/containerd/certs.d/${REG}`;
  for (const n of noeuds()) spawnSync('docker', ['exec', n, 'rm', '-rf', certs]);
  rendreKyverno();
  zot.arreter();
  for (const d of dossiersTemporaires) rmSync(d, { recursive: true, force: true });
  await api.fermer();
}, 180_000);

/** Sauvegarde par le moteur, perte de toutes les tables de l'application, restauration, nombre d'éléments restaurés. */
async function sauvegarderPerdreRestaurer(
  a: Deploiement,
  p: Provision,
  tables: string[],
): Promise<{ sauvegardeId: string; brut: Uint8Array }> {
  const source: SourceSujet = sourcePour(new SourcePostgresql(executeurBase(p), [p.base]));
  const src: SourceSujet = p.moteur === 'postgresql' ? source : new SourceMariadb(executeurBase(p), [p.base]);
  const sujet: Sujet = `application:${a.applicationId}`;
  sourcesParSujet.set(sujet, src);
  const s = await sauvegarder(moteurSauvegardes(), sujet, { declencheur: 'manuelle', auteur: 'essai:h39' });
  expect(s.elements).toEqual([p.base]);
  const brut = await src.exporter({ nature: 'base-logique', nom: p.base });
  // PERTE : les tables de l'application disparaissent.
  for (const t of tables)
    await sqlApp(p, p.moteur === 'postgresql' ? `DROP TABLE IF EXISTS ${t} CASCADE` : `DROP TABLE IF EXISTS ${t}`);
  expect(
    await sqlApp(
      p,
      p.moteur === 'postgresql'
        ? "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'"
        : 'SELECT count(*) FROM information_schema.tables WHERE table_schema = DATABASE()',
    ),
  ).toBe('0');
  const r = await restaurer(moteurSauvegardes(), {
    sauvegardeId: s.id,
    cible: { lieu: 'origine' },
    auteur: 'essai:h39',
  });
  expect(r.restaures).toEqual([p.base]);
  return { sauvegardeId: s.id, brut };
}

describe('APP-10 — web-avec-base : déploiement, données, sauvegarde, perte, restauration', () => {
  it('APP-10 : image à empreinte réelle déployée sur 2 nœuds, données écrites par l’application dans PostgreSQL, sauvegardées, perdues, restaurées à l’identique', async () => {
    const image = await publier('web-avec-base', 'web1', { ETAPE: '2' });
    expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(image).not.toMatch(/@sha256:0{64}$/);
    const a = await creer('web-avec-base', image);
    // L'empreinte déployée EST celle de l'image construite, et c'est elle qui tourne.
    const deploye = (
      await pool.query<{ empreinte_image: string }>(
        'SELECT empreinte_image FROM deploiements WHERE application_id = $1',
        [a.applicationId],
      )
    ).rows[0]?.empreinte_image;
    expect(image.endsWith(deploye ?? 'x')).toBe(true);
    expect(pods(a.ns).filter((p) => p.phase === 'Running')).toHaveLength(2);
    expect(pods(a.ns).every((p) => p.image === image)).toBe(true);
    // Sans service raccordé : réponse explicite, sans fuite (503), l'application reste en service.
    expect(http(a.amont, 'GET', '/sante/prete').statut).toBe(200);
    expect(http(a.amont, 'GET', '/api/publications').statut).toBe(503);
    const p = attribuer('postgresql', a.ident.replaceAll('-', '_'));
    await raccorder(a, p);
    premiereMigration(a);
    for (const t of ['premier message', 'été <b>gras</b>'])
      expect(http(a.amont, 'POST', '/api/publications', { json: { texte: t, auteur: 'Awa' } }).statut).toBe(201);
    const avant = http(a.amont, 'GET', '/api/publications').json;
    expect(avant).toHaveLength(2);
    expect(http(a.amont, 'GET', '/').corps.toString()).toContain('&lt;b&gt;gras&lt;/b&gt;');
    // Le compte de l'application ne lit pas la base d'un autre (DAT-01) : le dossier des données de la plateforme.
    const sauv = await sauvegarderPerdreRestaurer(a, p, ['commentaires', 'publications', 'schema_migrations']);
    expect(http(a.amont, 'GET', '/api/publications').json).toEqual(avant);
    expect(sauv.brut.length).toBeGreaterThan(100);
    // Après restauration l'application reprend ses écritures.
    expect(http(a.amont, 'POST', '/api/publications', { json: { texte: 'après restauration' } }).statut).toBe(201);
    expect(http(a.amont, 'GET', '/api/publications').json).toHaveLength(3);
  }, 1_500_000);
});

describe('APP-06 — migration d’application : sauvegarde avant, Job, échec, retour arrière', () => {
  it('APP-06 : v1 → v2 avec migration (sauvegarde AVANT le Job), migration en échec (version conservée), version défectueuse après migration (retour arrière sur le schéma migré)', async () => {
    const v1 = await publier('web-avec-base', 'mig1', { ETAPE: '1' });
    const a = await creer('web-avec-base', v1);
    const p = attribuer('postgresql', a.ident.replaceAll('-', '_'));
    await raccorder(a, p);
    premiereMigration(a);
    expect(await sqlApp(p, 'SELECT count(*) FROM schema_migrations')).toBe('1');
    expect(http(a.amont, 'POST', '/api/publications', { json: { texte: 'écrit en version 1' } }).statut).toBe(201);
    const sujet: Sujet = `application:${a.applicationId}`;
    sourcesParSujet.set(sujet, sourcePour(new SourcePostgresql(executeurBase(p), [p.base])));
    const donnees: PorteDonnees = porteSauvegardes(
      moteurSauvegardes(),
      migrationParJob({
        pool,
        jobs: jobsKubernetes(acces),
        options: { bancSansGvisor: true, espaceBase: BASES },
        delaiS: 120,
        pasMs: 500,
      }),
    );
    const m = (): Moteur => moteur({ donnees, delaiPretMs: 90_000 });
    const mettreAJour = async (image: string, migration: string): Promise<string> => {
      const { tacheId } = await transaction(pool, (c) =>
        demanderMiseAJour(c, ctx(), m(), a.applicationId, {
          source: { image },
          migration: { id: migration, compatiblePrecedente: true },
        }),
      );
      await jouer(m());
      return tacheId;
    };
    // 1. v2 + migration 002 : la sauvegarde précède le Job ; la migration est jouée ; v2 sert et écrit l'auteur.
    const v2 = await publier('web-avec-base', 'mig2', { ETAPE: '2' });
    const t2 = await mettreAJour(v2, '002_auteur');
    expect((await lireTache(pool, t2, org)).etat).toBe('REUSSIE');
    expect(await imageActive(a.applicationId)).toBe(v2);
    const d2 = (
      await pool.query<{ sauvegarde_id: string; migration_jouee: string }>(
        "SELECT sauvegarde_id, migration_jouee FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'",
        [a.applicationId],
      )
    ).rows[0];
    expect(d2?.migration_jouee).toBe('002_auteur');
    expect(d2?.sauvegarde_id).toBeTruthy();
    const sauvOk = (
      await pool.query<{ etat: string; declencheur: string; fin: Date }>(
        'SELECT etat, declencheur, fin FROM sauvegardes WHERE id::text = $1',
        [d2?.sauvegarde_id ?? ''],
      )
    ).rows[0];
    expect(sauvOk).toMatchObject({ etat: 'REUSSIE', declencheur: 'pre_migration' });
    const job = JSON.parse(kubectl('-n', a.ns, 'get', 'jobs', '-o', 'json')) as {
      items: { metadata: { creationTimestamp: string }; status: { succeeded?: number } }[];
    };
    expect(job.items).toHaveLength(1);
    expect(job.items[0]?.status.succeeded).toBe(1);
    // Horodatage du Job à la seconde : la sauvegarde (à la milliseconde) doit avoir fini au plus une seconde avant lui.
    expect(
      new Date(job.items[0]?.metadata.creationTimestamp ?? '').getTime() + 1000,
      'la sauvegarde précède le Job de migration',
    ).toBeGreaterThanOrEqual((sauvOk?.fin ?? new Date()).getTime());
    expect(await sqlApp(p, "SELECT string_agg(nom, ',' ORDER BY nom) FROM schema_migrations")).toBe(
      '001_initial.sql,002_auteur.sql',
    );
    expect(
      http(a.amont, 'POST', '/api/publications', { json: { texte: 'écrit en version 2', auteur: 'Awa' } }).statut,
    ).toBe(201);
    const lues = http(a.amont, 'GET', '/api/publications').json as { texte: string; auteur: string | null }[];
    expect(lues.find((x) => x.texte === 'écrit en version 1')?.auteur).toBeNull();
    expect(lues.find((x) => x.texte === 'écrit en version 2')?.auteur).toBe('Awa');
    // Le Job a eu le profil du locataire : non root, rien d'élevé, sans jeton de compte de service.
    const specJob = JSON.parse(kubectl('-n', a.ns, 'get', 'jobs', '-o', 'json')) as {
      items: {
        spec: {
          template: {
            spec: {
              automountServiceAccountToken: boolean;
              containers: { securityContext: { allowPrivilegeEscalation: boolean; readOnlyRootFilesystem: boolean } }[];
            };
          };
        };
      }[];
    };
    expect(specJob.items[0]?.spec.template.spec.automountServiceAccountToken).toBe(false);
    expect(specJob.items[0]?.spec.template.spec.containers[0]?.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
    });

    // 2. Migration en ÉCHEC : version conservée, rien de journalisé, application toujours en service sur v2.
    const casse = await publier(
      'web-avec-base',
      'mig4',
      { ETAPE: '4' },
      { fichier: '004_casse.sql', sql: 'ALTER TABLE table_inexistante ADD COLUMN x text;\n' },
    );
    const t4 = await mettreAJour(casse, '004_casse');
    expect((await lireTache(pool, t4, org)).erreurCode).toBe('MIGRATION_FAILED');
    expect((await lireTache(pool, t4, org)).etat).toBe('COMPENSEE');
    expect(await imageActive(a.applicationId)).toBe(v2);
    expect(await etatApp(a.applicationId)).toBe('EN_SERVICE');
    expect(await sqlApp(p, "SELECT count(*) FROM schema_migrations WHERE nom LIKE '004%'")).toBe('0');
    expect(http(a.amont, 'GET', '/api/publications').statut).toBe(200);

    // 3. Migration RÉUSSIE puis version défectueuse (sonde en échec) : retour arrière automatique vers v2, qui
    //    fonctionne sur le schéma déjà migré : c'est la preuve de la compatibilité avec la version antérieure.
    const v3 = await publier('web-avec-base', 'mig3', { ETAPE: '3', SANTE: 'ko' });
    const t3 = await mettreAJour(v3, '003_index_date');
    expect((await lireTache(pool, t3, org)).erreurCode).toBe('UPDATE_NOT_READY');
    expect((await lireTache(pool, t3, org)).etat).toBe('COMPENSEE');
    expect(await imageActive(a.applicationId)).toBe(v2);
    expect(await sqlApp(p, "SELECT count(*) FROM schema_migrations WHERE nom = '003_index_date.sql'")).toBe('1');
    expect(await sqlApp(p, "SELECT count(*) FROM pg_indexes WHERE indexname = 'publications_cree_le'")).toBe('1');
    expect(
      http(a.amont, 'POST', '/api/publications', { json: { texte: 'après retour arrière', auteur: 'Awa' } }).statut,
    ).toBe(201);
    expect((http(a.amont, 'GET', '/api/publications').json as unknown[]).length).toBe(4);
    expect(
      pods(a.ns)
        .filter((x) => x.phase === 'Running')
        .every((x) => x.image === v2),
    ).toBe(true);
  }, 2_400_000);
});

describe('APP-10 — les cinq autres modèles : déploiement, données, sauvegarde, perte, restauration', () => {
  it('APP-10 : api-taches — tâches exécutées par le travailleur, sauvegardées, perdues, restaurées', async () => {
    const image = await publier('api-taches', 'taches1', { ETAPE: '1' });
    const a = await creer('api-taches', image);
    const p = attribuer('postgresql', a.ident.replaceAll('-', '_'));
    await raccorder(a, p);
    premiereMigration(a);
    for (const t of ['rapport mensuel', 'export comptable'])
      expect(http(a.amont, 'POST', '/api/taches', { json: { titre: t } }).statut).toBe(202);
    await attendre(
      () =>
        (http(a.amont, 'GET', '/api/taches').json as { etat: string }[]).filter((x) => x.etat === 'terminee').length ===
        2,
      60_000,
      'tâches terminées',
    );
    const avant = http(a.amont, 'GET', '/api/taches').json;
    await sauvegarderPerdreRestaurer(a, p, ['taches', 'schema_migrations']);
    expect(http(a.amont, 'GET', '/api/taches').json).toEqual(avant);
  }, 900_000);

  it('APP-10 : temps-reel — message WebSocket diffusé dans le salon, historique sauvegardé, perdu, restauré', async () => {
    const image = await publier('temps-reel', 'chat1', { ETAPE: '1' });
    const a = await creer('temps-reel', image);
    const p = attribuer('postgresql', a.ident.replaceAll('-', '_'));
    await raccorder(a, p);
    premiereMigration(a);
    const r = kubectlSoft(
      '-n',
      NS_PASSERELLE,
      'exec',
      'sonde',
      '--',
      'node',
      '--input-type=module',
      '-e',
      SCRIPT_WS,
      `ws://${a.amont}/ws`,
      'general',
      JSON.stringify({ auteur: 'Awa', texte: 'bonjour' }),
    );
    expect(r.statut, r.sortie).toBe(0);
    const vus = JSON.parse(r.sortie.trim().split('\n').at(-1) ?? '[]') as string[];
    expect(vus.some((v) => v.startsWith('b:') && v.includes('bonjour'))).toBe(true);
    const avant = http(a.amont, 'GET', '/api/messages?salon=general').json;
    expect(avant).toMatchObject([{ auteur: 'Awa', texte: 'bonjour' }]);
    await sauvegarderPerdreRestaurer(a, p, ['messages', 'schema_migrations']);
    expect(http(a.amont, 'GET', '/api/messages?salon=general').json).toEqual(avant);
  }, 900_000);

  it('APP-10 : media — média octet pour octet, sauvegardé, perdu, restauré ; le transcodage sans service est refusé (503)', async () => {
    const image = await publier('media', 'media1', { ETAPE: '1' });
    const a = await creer('media', image);
    const p = attribuer('postgresql', a.ident.replaceAll('-', '_'));
    await raccorder(a, p);
    premiereMigration(a);
    const octets = randomBytes(200_000);
    const dep = http(a.amont, 'POST', '/api/medias?titre=clip', { octets, type: 'video/mp4' });
    expect(dep.statut).toBe(201);
    const id = (dep.json as { id: number }).id;
    expect(http(a.amont, 'GET', `/api/medias/${String(id)}/contenu`).corps.equals(octets)).toBe(true);
    expect(http(a.amont, 'POST', `/api/medias/${String(id)}/transcoder`).statut).toBe(503);
    await sauvegarderPerdreRestaurer(a, p, ['medias', 'schema_migrations']);
    expect(http(a.amont, 'GET', `/api/medias/${String(id)}/contenu`).corps.equals(octets)).toBe(true);
  }, 900_000);

  it('APP-10 : donnees-sensibles (classe Or) — chiffré dans la base ET dans la sauvegarde, relu après restauration avec la clé du Secret', async () => {
    const image = await publier('donnees-sensibles', 'sens1', { ETAPE: '1' });
    const a = await creer('donnees-sensibles', image);
    expect(pods(a.ns).filter((x) => x.phase === 'Running')).toHaveLength(3);
    const p = attribuer('postgresql', a.ident.replaceAll('-', '_'));
    await raccorder(a, p, { CLE_DONNEES: randomBytes(32).toString('base64') });
    premiereMigration(a);
    const r = http(a.amont, 'POST', '/api/dossiers', {
      json: { nom: 'Fatou Diop', notes: 'diagnostic confidentiel XYZ' },
    });
    expect(r.statut).toBe(201);
    const id = (r.json as { id: number }).id;
    const clair = { nom: 'Fatou Diop', notes: 'diagnostic confidentiel XYZ' };
    expect(http(a.amont, 'GET', `/api/dossiers/${String(id)}`).json).toEqual(clair);
    const s = await sauvegarderPerdreRestaurer(a, p, ['dossiers', 'schema_migrations']);
    // Ni la base ni la sauvegarde ne contiennent le texte en clair.
    expect(Buffer.from(s.brut).toString('latin1')).not.toContain('Fatou');
    expect(Buffer.from(s.brut).toString('latin1')).not.toContain('confidentiel');
    expect(http(a.amont, 'GET', `/api/dossiers/${String(id)}`).json).toEqual(clair);
  }, 900_000);

  it('APP-10 : php-mariadb — page PHP dynamique sur MariaDB, publication sauvegardée (mariadb-dump), perdue, restaurée', async () => {
    const image = await publier('php-mariadb', 'php1', { ETAPE: '1' });
    const a = await creer('php-mariadb', image);
    const p = attribuer('mariadb', `h39${randomBytes(3).toString('hex')}`);
    await raccorder(a, p);
    premiereMigration(a);
    for (const t of ['bonjour', 'été <i>penché</i>'])
      expect(http(a.amont, 'POST', '/api/publications', { json: { texte: t } }).statut).toBe(201);
    const page = http(a.amont, 'GET', '/').corps.toString();
    expect(page).toContain('&lt;i&gt;penché&lt;/i&gt;');
    const avant = http(a.amont, 'GET', '/api/publications').json;
    expect(avant).toHaveLength(2);
    await sauvegarderPerdreRestaurer(a, p, ['publications', 'schema_migrations']);
    expect(http(a.amont, 'GET', '/api/publications').json).toEqual(avant);
  }, 900_000);
});
