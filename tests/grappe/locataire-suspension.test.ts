/**
 * T2-15 — ADM-08 et ADM-09 sur un locataire RÉEL de la grappe partagée (à lancer sous `flock /tmp/grappe.lock`).
 *
 * ADM-08 : une application déployée par le moteur (T2-11), un volume persistant écrit, des objets dans Garage réel
 * (registre d'usage tenu). Suspension du locataire par la tâche 202 de production, convergence de la grappe, puis :
 * instances arrêtées, ESPACE, VOLUME, FICHIER et OBJETS intacts ; la passerelle RÉELLE (Caddy construit par
 * infra/passerelle, configuration générée depuis le registre) sert la page d'information et n'envoie rien à l'amont ;
 * réactivation : même état, instances revenues, amont de nouveau servi.
 * ADM-09 : « mesure rapprochée des sources » — la valeur enregistrée est comparée à une source INDÉPENDANTE :
 *  - mémoire : cgroup du conteneur lu sur le nœud (memory.current - inactive_file = working set de cAdvisor) et
 *    `kubectl top` (autre client de la même API) ;
 *  - processeur : delta de cpu.stat (usage_usec) du cgroup sur une fenêtre, sous une charge réelle ;
 *  - stockage : `garage bucket info` (compteurs de Garage) contre le registre d'usage ;
 *  - trafic : octets reçus/émis comptés par le CLIENT contre les lignes du journal de Caddy.
 * Tolérances (justifiées à côté de chaque comparaison ; les élargir exige un ADR) : stockage et trafic EXACTS.
 *
 * NON VÉRIFIÉ ici : trajet passerelle → pod du locataire (la politique réseau n'admet que la passerelle de la grappe ;
 * l'amont est un serveur du banc), exécution sous gVisor (banc sans), base de données de service du locataire
 * (aucune n'est provisionnée par le moteur : PorteDonnees non livrée), sessions des utilisateurs du portail (non
 * construit, D32) — seuls les jetons d'API sont refusés (api.test.ts), volumes mesurés par le kubelet (non mesuré).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demanderCreation, executantsApplications, type Moteur } from '../../apps/api/src/domaine/applications.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import { sbomSyft } from '../../apps/api/src/domaine/construction.js';
import {
  collecterMemoireProcesseur,
  collecterStockage,
  collecterTrafic,
  exporterCsv,
  exporterJson,
  lignesDuJournal,
  lireMesures,
} from '../../apps/api/src/domaine/consommation.js';
import { espaceDe, objetsCharge } from '../../apps/api/src/domaine/deploiement.js';
import { creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import {
  genererConfiguration,
  lireRegistrePasserelle,
  PAGE_SUSPENSION,
  STATUT_SUSPENSION,
  tourPasserelles,
  type EtatPlanificateur,
} from '../../apps/api/src/domaine/passerelles.js';
import { reconcilierSuspensions } from '../../apps/api/src/domaine/suspension-locataire.js';
import { creerTache, executerSuivante } from '../../apps/api/src/domaine/taches.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { RegistreUsagePg } from '../../apps/api/src/donnees/usage-stockage.js';
import { DepotGarage } from '../../apps/api/src/infra/depot-garage.js';
import { espacesKubernetes, type AccesApi } from '../../apps/api/src/infra/espaces-k8s.js';
import { metriquesKubernetes } from '../../apps/api/src/infra/metriques-k8s.js';
import { registreHttp } from '../../apps/api/src/infra/registre-oci.js';
import { executantsOrganisation } from '../../apps/api/src/http/serveur.js';
import { baseDeTest } from '../integration/base.js';
import { cleEphemere } from '../integration/outils/registre-essai.js';
import { configurerKyverno } from './outils/kyverno-essai.js';
import {
  attendreZotTls,
  construireEtPousserTls,
  demarrerZotTls,
  signerImageTls,
  type ZotTls,
} from './outils/registre-tls.js';
import type { Manifeste } from '../../contracts/src/manifeste.js';

const R = new URL('../../', import.meta.url).pathname;
const GRAPPE = 'souverain-grappe-essai';
// Registre interne d'essai (Zot, TLS) : son nom est celui de son conteneur sur le réseau Docker de la grappe, que
// Kyverno (vérification des signatures, SEC-11) et les nœuds (tirage des images) savent résoudre.
const ZOT_NOM = `${GRAPPE}-zot-c3`;
const REG = `${ZOT_NOM}:5000`;
// Syft interroge le Zot d'essai en TLS (autorité d'essai éphémère) : vérification du certificat désactivée pour ce
// client d'essai seulement ; Kyverno et les nœuds, eux, font confiance à l'autorité d'essai.
process.env['SYFT_REGISTRY_INSECURE_SKIP_TLS_VERIFY'] = 'true';
const CLE_REGISTRE = 'c3-t215';
const NS_OBJETS = 'c3-objets';
const NODEPORT_OBJETS = 31935;
const sfx = randomBytes(3).toString('hex');
// APP-03 : identifiant de l'organisation = premier segment du dépôt de ses images = metadata.organization.
const IDENT_ORG = `org-c3-${sfx}`;
const IMAGE_GW = 'a5-passerelle:essai';
const RESEAU = `c3-reseau-${sfx}`;
const GW = `c3-passerelle-${sfx}`;
const REGION = `c3-${sfx}`;
const BASE = join(R, 'build', `c3-essai-${sfx}`);

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
/** Un nœud serveur en marche : le coordinateur peut recréer la grappe, tous ne sont pas toujours là. */
const noeudServeur = (): string => {
  for (const i of [0, 1, 2]) {
    const n = `k3d-${GRAPPE}-server-${String(i)}`;
    if (spawnSync('docker', ['exec', n, 'kubectl', 'get', 'nodes'], { encoding: 'utf8' }).status === 0) return n;
  }
  throw new Error('aucun nœud serveur de la grappe ne répond');
};
let SERVEUR = '';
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
const garage = (...a: string[]): string => kubectl('-n', NS_OBJETS, 'exec', 'garage-0', '--', '/garage', ...a);
const dormir = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const attendre = async (quoi: string, ms: number, cond: () => boolean | Promise<boolean>): Promise<void> => {
  for (const fin = Date.now() + ms; Date.now() < fin;) {
    if (await cond()) return;
    await dormir(1000);
  }
  throw new Error(`délai dépassé : ${quoi}`);
};

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermerBase: () => Promise<void>;
let zot: ZotTls;
let rendreKyverno: () => void = () => undefined;
let acces: AccesApi;
let org = '';
let extension = '';
let modeleEspace = '';
const cle = cleEphemere();
let image = '';
const aNettoyer: string[] = [];
const ctx = (): Contexte => ({ auteur: 'essai:t215', correlation: randomBytes(8).toString('hex') });

const dockerfileHttp = `FROM mirror.gcr.io/library/busybox:1.37.0
RUN mkdir /www && echo c3-v1 > /www/ok && echo c3-v1 > /www/index.html && chown -R 65532 /www
USER 65532
CMD ["httpd","-f","-p","8080","-h","/www"]
`;

async function preparerImage(): Promise<void> {
  const depot = `${IDENT_ORG}/site`;
  const digest = construireEtPousserTls(zot, depot, 'v1', dockerfileHttp);
  await signerImageTls(zot, depot, digest, cle.privee);
  const ref = `${REG}/${depot}@${digest}`;
  const archive = execFileSync('docker', ['save', `${zot.adresse}/${depot}:v1`], { maxBuffer: 256 * 1024 * 1024 });
  for (const n of noeuds()) {
    const imp = spawnSync('docker', ['exec', '-i', n, 'ctr', '-n', 'k8s.io', 'images', 'import', '--digests', '-'], {
      input: archive,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (imp.status !== 0) throw new Error(`import sur ${n} : ${imp.stderr.toString()}`);
    const src = docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'ls')
      .split('\n')
      .map((l) => l.split(/\s+/))
      .find((c) => c[2] === digest)?.[0];
    if (src === undefined) throw new Error(`${n} : image ${digest} introuvable après import`);
    docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'tag', '--force', src, ref);
  }
  image = ref;
}

/* ─────────────────────────────── passerelle réelle (Caddy) et amont du banc ─────────────────────────────── */
let amont: Server;
let amontRequetes = 0;
let amontAdresse = '';
let ipGw = '';
let racinePem = '';
const CORPS_AMONT = 'reponse-de-lamont-du-banc-0123456789';

const dossiers = {
  conf: join(BASE, 'conf'),
  sock: join(BASE, 'sock'),
  data: join(BASE, 'data'),
  journal: join(BASE, 'journal'),
};
const appliquerConfig = (caddyfile: string): number => {
  writeFileSync(join(dossiers.conf, 'c.caddyfile'), caddyfile);
  const r = spawnSync(
    'docker',
    [
      'exec',
      GW,
      'caddy',
      'reload',
      '--config',
      '/conf/c.caddyfile',
      '--adapter',
      'caddyfile',
      '--address',
      'unix//run/passerelle/admin.sock',
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) process.stderr.write(`caddy reload : ${r.stdout}${r.stderr}\n`);
  return r.status ?? 1;
};
const optionsPasserelle = (): Parameters<typeof genererConfiguration>[2] => ({
  maintenant: new Date(),
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  certificatsInternes: true,
});
let etatPlanif: EtatPlanificateur = { prochaineGeneration: null, appliquee: false };
/** Un tour du planificateur de production : lit le REGISTRE, génère, applique sur la passerelle réelle. */
async function tourPlanificateur(): Promise<void> {
  etatPlanif = await tourPasserelles(
    etatPlanif,
    { lire: () => lireRegistrePasserelle(pool, REGION), appliquer: (c) => Promise.resolve(appliquerConfig(c)) },
    () => {
      const { maintenant: _m, ...reste } = optionsPasserelle(); // eslint-disable-line @typescript-eslint/no-unused-vars
      return reste;
    },
    () => new Date(),
    (m, champs) => process.stderr.write(`alerte passerelle : ${m} ${JSON.stringify(champs)}\n`),
  );
}

interface Reponse {
  statut: number;
  entetes: Record<string, string | string[] | undefined>;
  corps: Buffer;
}
/** Client HTTPS réel vers la passerelle : SNI et Host = nom du site, racine interne de Caddy, aucune compression. */
function requete(nom: string, o: { methode?: string; corps?: Buffer } = {}): Promise<Reponse> {
  return new Promise((ok, ko) => {
    const r = httpsRequest(
      {
        host: ipGw,
        port: 443,
        servername: nom,
        path: '/',
        method: o.methode ?? 'GET',
        headers: {
          host: nom,
          'accept-encoding': 'identity',
          connection: 'close',
          ...(o.corps ? { 'content-length': String(o.corps.length) } : {}),
        },
        ca: racinePem,
        agent: false,
        timeout: 15_000,
      },
      (res) => {
        const m: Buffer[] = [];
        res.on('data', (c: Buffer) => m.push(c));
        res.on('end', () => {
          ok({ statut: res.statusCode ?? 0, entetes: res.headers, corps: Buffer.concat(m) });
        });
      },
    );
    r.on('timeout', () => r.destroy(new Error('délai dépassé')));
    r.on('error', ko);
    r.end(o.corps);
  });
}

/* ─────────────────────────────── mise en place ─────────────────────────────── */
let moteur: Moteur;
let appId = '';
let appNom = '';
let appTech = '';
let domaine = '';
let ns = '';
let depot: DepotGarage;
let cleS3: { id: string; secret: string };
let compartiment = '';
const objets = new Map<string, Buffer>();
const DONNEE_VOLUME = `donnee-du-locataire-${sfx}`;

const podsPrets = (): { nom: string; noeud: string; uid: string; conteneur: string; qos: string }[] => {
  const j = JSON.parse(
    kubectl('-n', ns, 'get', 'pods', '-l', `souverain.internal/application=${appTech}`, '-o', 'json'),
  ) as {
    items: {
      metadata: { name: string; uid: string; deletionTimestamp?: string };
      spec: { nodeName?: string };
      status: { qosClass?: string; containerStatuses?: { containerID?: string; ready: boolean }[] };
    }[];
  };
  return j.items
    .filter((p) => p.metadata.deletionTimestamp === undefined && p.status.containerStatuses?.[0]?.ready === true)
    .map((p) => ({
      nom: p.metadata.name,
      noeud: p.spec.nodeName ?? '',
      uid: p.metadata.uid,
      conteneur: (p.status.containerStatuses?.[0]?.containerID ?? '').replace('containerd://', ''),
      qos: (p.status.qosClass ?? '').toLowerCase(),
    }));
};
const tousLesPods = (): number =>
  (
    JSON.parse(kubectl('-n', ns, 'get', 'pods', '-o', 'json')) as {
      items: { metadata: { deletionTimestamp?: string } }[];
    }
  ).items.filter((p) => p.metadata.deletionTimestamp === undefined).length;

const manifeste = (nom: string): Manifeste =>
  ({
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: nom, organization: IDENT_ORG },
    spec: {
      domain: `${nom}.${extension}`,
      template: 'web',
      class: 'bronze',
      region: 'mere',
      source: { image },
      port: 8080,
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
      health: { readiness: '/ok', liveness: '/ok' },
    },
  }) as unknown as Manifeste;

const chaine = (): ChaineConstruction => ({
  registre: registreHttp(`https://${zot.adresse}`, Buffer.from(zot.ca)),
  adresseRegistre: zot.adresse,
  cles: [{ pem: cle.publique }],
  sbom: sbomSyft(join(R, '.outils/bin/syft'), false),
  // L'analyse réelle (osv-scanner) est indisponible d'ici (api.osv.dev bloqué) : injectée, prouvée ailleurs.
  analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [] }) },
});

beforeAll(async () => {
  mkdirSync(BASE, { recursive: true });
  for (const d of Object.values(dossiers)) mkdirSync(d, { recursive: true });
  // Le dossier de la socket d'administration est en mode 0700 (appliquer.sh l'exige).
  execFileSync('chmod', ['700', dossiers.sock]);
  await attendre('4 nœuds de la grappe prêts', 20 * 60_000, () => {
    try {
      SERVEUR = noeudServeur();
      return (
        kubectl('get', 'nodes', '--no-headers')
          .split('\n')
          .filter((l) => / Ready/.test(l)).length === 4
      );
    } catch {
      return false;
    }
  });
  const b = await baseDeTest();
  pool = b.pool;
  proprietaire = b.proprietaire;
  fermerBase = b.fermer;
  org = await transaction(pool, (c) => creerOrganisation(c, ctx(), IDENT_ORG, 'org c3'));
  extension = `c3x${sfx}`;
  await transaction(pool, async (c) => {
    const ident = `essai-${sfx}`;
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
  // Kyverno propage une configuration modifiée à ses webhooks en quelques secondes.
  await new Promise((r) => setTimeout(r, 20_000));
  await preparerImage();

  // Garage RÉEL dans un espace de noms à moi, par l'installation du dépôt (essais parallèles : SOUVERAIN_NS_OBJETS).
  aNettoyer.push(NS_OBJETS);
  // L'installateur est idempotent ; les instances ne se voient parfois pas dès le premier passage (constaté : « vu : 2 »).
  let inst = spawnSync('true', [], { encoding: 'utf8' });
  for (let essai = 1; essai <= 4; essai++) {
    inst = spawnSync('bash', [join(R, 'infra/platform/garage/simulation.sh'), 'installer'], {
      encoding: 'utf8',
      env: { ...process.env, SOUVERAIN_NS_OBJETS: NS_OBJETS },
      timeout: 1_200_000,
    });
    if (inst.status === 0) break;
    await dormir(15_000);
  }
  if (inst.status !== 0) throw new Error(`installation de Garage : ${inst.stderr}${inst.stdout}`);
  expect(
    appliquerYaml(
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { name: 'garage-essai', namespace: NS_OBJETS },
        spec: {
          type: 'NodePort',
          selector: { app: 'garage' },
          ports: [{ port: 3900, targetPort: 3900, nodePort: NODEPORT_OBJETS }],
        },
      }),
    ).statut,
  ).toBe(0);
}, 2_400_000);

afterAll(async () => {
  for (const n of aNettoyer) kubectlSoft('delete', 'namespace', n, '--ignore-not-found', '--wait=false');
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
  spawnSync('docker', ['rm', '-f', GW]);
  spawnSync('docker', ['network', 'rm', RESEAU]);
  // beforeAll peut avoir échoué avant d'assigner ces variables : nettoyage tolérant.
  (amont as Server | undefined)?.close();
  rendreKyverno();
  (zot as ZotTls | undefined)?.arreter();
  rmSync(BASE, { recursive: true, force: true });
  await (fermerBase as (() => Promise<void>) | undefined)?.();
}, 180_000);

const jouerTache = async (type: string): Promise<void> => {
  const id = await transaction(pool, (c) =>
    creerTache(c, ctx(), { organisationId: null, type, ressourceId: org, parametres: { motif: 'essai T2-15' } }),
  );
  const etat = async (): Promise<string> =>
    (await pool.query<{ etat: string }>('SELECT etat FROM taches WHERE id = $1', [id])).rows[0]?.etat ?? '';
  while ((await etat()) === 'EN_FILE') await executerSuivante(pool, executantsOrganisation);
  expect(await etat()).toBe('REUSSIE');
};
const etatApp = async (): Promise<string> =>
  (await pool.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1', [appId])).rows[0]?.etat ?? '';
const replicas = (): number => Number(kubectl('-n', ns, 'get', 'deployment', 'app', '-o', 'jsonpath={.spec.replicas}'));
const lireFichierVolume = (): string => {
  const pvc = JSON.parse(kubectl('-n', ns, 'get', 'pvc', 'donnees', '-o', 'json')) as {
    spec: { volumeName: string };
    status: { phase: string };
  };
  expect(pvc.status.phase).toBe('Bound');
  const pv = JSON.parse(kubectl('get', 'pv', pvc.spec.volumeName, '-o', 'json')) as {
    spec: { hostPath?: { path: string }; local?: { path: string } };
    spec2?: never;
  };
  const chemin = pv.spec.hostPath?.path ?? pv.spec.local?.path ?? '';
  const noeud = ecrivainNoeud;
  return docker('exec', noeud, 'cat', `${chemin}/f.txt`);
};
let ecrivainNoeud = '';
const statGarage = (): { octets: number; objets: number; exact: boolean } => {
  // Garage 2.x : l'API JSON d'administration donne l'octet exact ; le tableau lisible n'a qu'un chiffre décimal.
  const json = spawnSync(
    'docker',
    [
      'exec',
      SERVEUR,
      'kubectl',
      '-n',
      NS_OBJETS,
      'exec',
      'garage-0',
      '--',
      '/garage',
      'json-api',
      'GetBucketInfo',
      JSON.stringify({ globalAlias: compartiment }),
    ],
    { encoding: 'utf8' },
  );
  if (json.status === 0) {
    try {
      const j = JSON.parse(json.stdout) as { bytes?: number; objects?: number };
      if (typeof j.bytes === 'number' && typeof j.objects === 'number')
        return { octets: j.bytes, objets: j.objects, exact: true };
    } catch {
      /* repli sur le tableau lisible */
    }
  }
  const sortie = garage('bucket', 'info', compartiment);
  const taille = /Size:\s+([\d.]+)\s*(B|kB|MB|GB)\b/.exec(sortie);
  const nb = /Objects:\s+(\d+)/.exec(sortie);
  if (taille?.[1] === undefined || taille[2] === undefined || nb?.[1] === undefined)
    throw new Error(`garage bucket info illisible : ${sortie}`);
  const facteur: Record<string, number> = { B: 1, kB: 1000, MB: 1e6, GB: 1e9 };
  return { octets: Math.round(Number(taille[1]) * (facteur[taille[2]] ?? 1)), objets: Number(nb[1]), exact: false };
};

describe('ADM-08 — suspension d’un locataire réel sans destruction', () => {
  it('ADM-08 : préparation — application déployée par le moteur, volume écrit, objets déposés, passerelle réelle en service', async () => {
    moteur = {
      pool,
      grappe: espacesKubernetes(acces),
      chaine: chaine(),
      registreInterne: REG,
      quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
      modeleEspace,
      options: { bancSansGvisor: true },
      delaiPretMs: 180_000,
    };
    appNom = `c3s${sfx}`;
    const d = await transaction(pool, (c) => demanderCreation(c, ctx(), moteur, org, manifeste(appNom)));
    appId = d.applicationId;
    const ligne = (
      await pool.query<{ identifiant_technique: string; domaine: string }>(
        'SELECT identifiant_technique, domaine FROM applications WHERE id = $1',
        [appId],
      )
    ).rows[0];
    appTech = ligne?.identifiant_technique ?? '';
    domaine = ligne?.domaine ?? '';
    ns = espaceDe(appTech);
    aNettoyer.push(ns);
    const t = await executerSuivante(pool, executantsApplications(moteur));
    expect(t).toBeDefined();
    // Diagnostic en cas d'échec : code d'erreur de la tâche et évènements de l'espace de noms.
    const diag = async (): Promise<string> =>
      JSON.stringify(
        (
          await pool.query<{ type: string; etat: string; erreur_code: string | null }>(
            'SELECT type, etat, erreur_code FROM taches ORDER BY cree_le',
          )
        ).rows,
      ) + kubectlSoft('-n', ns, 'get', 'events').sortie.slice(-1500);
    expect(await etatApp(), await diag()).toBe('EN_SERVICE');
    expect(podsPrets()).toHaveLength(1);
    expect(replicas()).toBe(1);

    // Volume persistant du locataire, écrit par un pod RÉEL de son espace (admis par la politique de la grappe).
    expect(
      appliquerYaml(
        JSON.stringify({
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: { name: 'donnees', namespace: ns },
          spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '64Mi' } } },
        }),
      ).statut,
    ).toBe(0);
    const dep = objetsCharge(appTech, manifeste(appNom), image, { bancSansGvisor: true }).find(
      (o) => o.kind === 'Deployment',
    );
    const modele = (dep?.['spec'] as { template: { metadata: unknown; spec: Record<string, unknown> } }).template;
    const spec = structuredClone(modele.spec) as {
      containers: Record<string, unknown>[];
      volumes: unknown[];
      securityContext: Record<string, unknown>;
    };
    const conteneur = spec.containers[0] ?? {};
    delete conteneur['readinessProbe'];
    delete conteneur['livenessProbe'];
    conteneur['command'] = ['sh', '-c', `printf %s '${DONNEE_VOLUME}' > /donnees/f.txt && sync && sleep 3600`];
    conteneur['volumeMounts'] = [
      ...(conteneur['volumeMounts'] as unknown[]),
      { name: 'donnees', mountPath: '/donnees' },
    ];
    spec.volumes = [...spec.volumes, { name: 'donnees', persistentVolumeClaim: { claimName: 'donnees' } }];
    spec.securityContext = { ...spec.securityContext, fsGroup: 65532 };
    const pod = {
      apiVersion: 'v1',
      kind: 'Pod',
      // Étiquettes et annotations du gabarit de l'application (dont le débit de sortie exigé par APP-15).
      metadata: { ...(modele.metadata as Record<string, unknown>), name: 'ecrivain', namespace: ns },
      spec: { ...spec, restartPolicy: 'Never' },
    };
    const ap = appliquerYaml(JSON.stringify(pod));
    expect(ap.statut, ap.sortie).toBe(0);
    await attendre(
      'pod écrivain prêt',
      120_000,
      () => kubectlSoft('-n', ns, 'get', 'pod', 'ecrivain', '-o', 'jsonpath={.status.phase}').sortie === 'Running',
    );
    ecrivainNoeud = kubectl('-n', ns, 'get', 'pod', 'ecrivain', '-o', 'jsonpath={.spec.nodeName}');
    await attendre('fichier écrit', 30_000, () => {
      try {
        return lireFichierVolume() === DONNEE_VOLUME;
      } catch {
        return false;
      }
    });
    kubectl('-n', ns, 'delete', 'pod', 'ecrivain', '--wait=true');

    // Objets du locataire dans Garage réel, avec le registre d'usage tenu côté serveur (DAT-12).
    compartiment = `c-${appNom}`;
    const sortieCle = garage('key', 'create', `cle-${appNom}`);
    cleS3 = {
      id: /GK[0-9a-f]+/.exec(sortieCle)?.[0] ?? '',
      secret: /Secret key:\s+([0-9a-f]{64})/.exec(sortieCle)?.[1] ?? '',
    };
    expect(cleS3.id).toMatch(/^GK/);
    garage('bucket', 'create', compartiment);
    garage('bucket', 'allow', '--read', '--write', compartiment, '--key', `cle-${appNom}`);
    const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', SERVEUR);
    depot = new DepotGarage({
      base: `http://${ip}:${String(NODEPORT_OBJETS)}`,
      region: 'souverain',
      compartiment,
      acces: cleS3,
    });
    const registre = new RegistreUsagePg(pool);
    for (const [i, taille] of [1500, 40_000, 123_456].entries()) {
      const contenu = randomBytes(taille);
      const cleObjet = `media/${String(i)}.bin`;
      const r = await registre.reserver(org, appNom, cleObjet, taille + 1000, {
        application: 10 ** 9,
        locataire: 10 ** 9,
      });
      if (!('reservation' in r)) throw new Error('réservation refusée');
      let ecrit = false;
      for (let essai = 0; essai < 30 && !ecrit; essai++) {
        try {
          await depot.deposer(cleObjet, contenu, 'application/octet-stream');
          ecrit = true;
        } catch {
          await dormir(1000);
        }
      }
      expect(ecrit, `objet ${cleObjet}`).toBe(true);
      expect(await registre.confirmer(r.reservation, taille)).toBe(true);
      objets.set(cleObjet, contenu);
    }

    // Passerelle RÉELLE : amont du banc, route inscrite au registre, configuration générée par le planificateur.
    docker('network', 'create', RESEAU);
    const passerelleReseau = docker('network', 'inspect', RESEAU, '--format', '{{(index .IPAM.Config 0).Gateway}}');
    amont = createServer((_q, rep) => {
      amontRequetes++;
      rep.writeHead(200, { 'content-type': 'text/plain' });
      rep.end(CORPS_AMONT);
    });
    await new Promise<void>((ok) => amont.listen(0, '0.0.0.0', ok));
    amontAdresse = `${passerelleReseau}:${String((amont.address() as { port: number }).port)}`;
    // Le rôle applicatif ne date pas la mise en ligne (0040) : un site ancien est installé par le propriétaire des tables.
    await proprietaire.query(
      // Le moteur a déjà inscrit la route de l'application (amont = service de la grappe) : elle est redirigée vers
      // l'amont du banc, que l'essai compte, et datée de 30 jours.
      "INSERT INTO routes_passerelle (nom, region, amont, en_ligne_le) VALUES ($1, $2, $3, now() - interval '30 days') " +
        'ON CONFLICT (nom) DO UPDATE SET amont = EXCLUDED.amont, en_ligne_le = EXCLUDED.en_ligne_le',
      [domaine, REGION, amontAdresse],
    );
    const r0 = await lireRegistrePasserelle(pool, REGION);
    const c0 = genererConfiguration(r0.routes, r0.derogations, optionsPasserelle());
    writeFileSync(join(dossiers.conf, 'c.caddyfile'), c0.caddyfile);
    const run = spawnSync(
      'docker',
      [
        'run',
        '-d',
        '--init',
        '--name',
        GW,
        '--network',
        RESEAU,
        '-v',
        `${dossiers.conf}:/conf`,
        '-v',
        `${dossiers.sock}:/run/passerelle`,
        '-v',
        `${dossiers.data}:/data`,
        '-v',
        `${dossiers.journal}:/var/log/passerelle`,
        '--entrypoint',
        'caddy',
        IMAGE_GW,
        'run',
        '--config',
        '/conf/c.caddyfile',
        '--adapter',
        'caddyfile',
      ],
      { encoding: 'utf8' },
    );
    expect(run.status, run.stderr).toBe(0);
    ipGw = docker('inspect', '-f', `{{(index .NetworkSettings.Networks "${RESEAU}").IPAddress}}`, GW);
    await attendre('racine interne de Caddy', 60_000, () => {
      try {
        racinePem = docker('exec', GW, 'cat', '/data/caddy/pki/authorities/local/root.crt');
        return racinePem.includes('BEGIN CERTIFICATE');
      } catch {
        return false;
      }
    }).catch((e: unknown) => {
      // Diagnostic : l'état et le journal de la passerelle, et la configuration qu'elle devait charger.
      const etat = spawnSync('docker', ['logs', '--tail', '40', GW], { encoding: 'utf8' });
      throw new Error(`${String(e)}\n${etat.stdout}${etat.stderr}\n${c0.caddyfile.slice(0, 1500)}`, { cause: e });
    });
    await attendre('site servi par la passerelle', 60_000, async () => {
      try {
        return (await requete(domaine)).statut === 200;
      } catch {
        return false;
      }
    });
    const normal = await requete(domaine);
    expect(normal.corps.toString()).toBe(CORPS_AMONT);
    expect(amontRequetes).toBeGreaterThanOrEqual(1);
  }, 2_400_000);

  it('ADM-08 : suspendre — instances arrêtées, espace, volume, fichier et objets INTACTS ; la passerelle sert la page d’information', async () => {
    const avantAmont = amontRequetes;
    const avantGarage = statGarage();
    await jouerTache('organisation.suspendre');
    expect(await etatApp()).toBe('SUSPENDUE');
    // Convergence de la grappe vers le registre : arrêt = réplicas à 0.
    const bilan = await reconcilierSuspensions({ ...moteur }, ctx(), org);
    expect(bilan.arretees).toBe(1);
    await attendre('plus aucun pod', 120_000, () => tousLesPods() === 0);
    expect(replicas()).toBe(0);
    // Rien n'est détruit : l'espace, le déploiement (à 0), le service, le volume et son contenu existent encore.
    expect(kubectlSoft('get', 'namespace', ns).statut).toBe(0);
    expect(kubectlSoft('-n', ns, 'get', 'deployment', 'app').statut).toBe(0);
    expect(kubectlSoft('-n', ns, 'get', 'service', 'app').statut).toBe(0);
    expect(lireFichierVolume()).toBe(DONNEE_VOLUME);
    // Objets : lus tels quels depuis Garage, octet pour octet, et mêmes compteurs.
    for (const [k, v] of objets) expect(Buffer.from((await depot.lire(k)) ?? new Uint8Array()).equals(v), k).toBe(true);
    expect(statGarage()).toEqual(avantGarage);
    // Routes et noms toujours au registre (la passerelle s'en sert pour la page).
    expect(
      (await pool.query('SELECT 1 FROM routes_application WHERE application_id = $1 AND actif', [appId])).rowCount,
    ).toBe(1);
    // Page d'information servie par la passerelle réelle, dès que le planificateur lit le registre ; l'amont n'est PAS joint.
    await tourPlanificateur();
    await attendre(
      'page d’information',
      30_000,
      async () => (await requete(domaine).catch(() => ({ statut: 0 }))).statut === STATUT_SUSPENSION,
    );
    const page = await requete(domaine);
    expect(page.statut).toBe(503);
    expect(page.corps.toString()).toBe(PAGE_SUSPENSION);
    expect(page.entetes['content-type']).toContain('text/html');
    expect(page.entetes['cache-control']).toBe('no-store');
    expect(amontRequetes).toBe(avantAmont);
  }, 600_000);

  it('ADM-08 : réactiver — état d’avant, instances revenues, données toujours là, amont de nouveau servi', async () => {
    await jouerTache('organisation.reactiver');
    expect(await etatApp()).toBe('EN_SERVICE');
    const bilan = await reconcilierSuspensions({ ...moteur }, ctx(), org);
    expect(bilan.redemarrees).toBe(1);
    await attendre('pod prêt', 120_000, () => podsPrets().length === 1);
    expect(replicas()).toBe(1);
    // L'application répond de nouveau, depuis son pod (essai dans le pod : la politique réseau n'admet que la passerelle).
    const pod = podsPrets()[0]?.nom ?? '';
    expect(kubectl('-n', ns, 'exec', pod, '--', 'wget', '-qO-', 'http://127.0.0.1:8080/').trim()).toBe('c3-v1');
    expect(lireFichierVolume()).toBe(DONNEE_VOLUME);
    for (const [k, v] of objets) expect(Buffer.from((await depot.lire(k)) ?? new Uint8Array()).equals(v), k).toBe(true);
    const avantAmont = amontRequetes;
    await tourPlanificateur();
    await attendre(
      'amont de nouveau servi',
      30_000,
      async () => (await requete(domaine).catch(() => ({ statut: 0, corps: Buffer.alloc(0) }))).statut === 200,
    );
    expect((await requete(domaine)).corps.toString()).toBe(CORPS_AMONT);
    expect(amontRequetes).toBeGreaterThan(avantAmont);
  }, 600_000);
});

/* ─────────────────────────────── ADM-09 : mesure rapprochée des sources ─────────────────────────────── */
const topPod = (): { cpuM: number; memMi: number } => {
  const l = kubectl('-n', ns, 'top', 'pod', '--no-headers').split('\n').filter(Boolean)[0]?.trim().split(/\s+/) ?? [];
  return { cpuM: Number(/^(\d+)m$/.exec(l[1] ?? '')?.[1]), memMi: Number(/^(\d+)Mi$/.exec(l[2] ?? '')?.[1]) };
};
/**
 * Working set du conteneur lu dans son cgroup, sur le nœud (définition de cAdvisor : usage moins fichiers inactifs).
 * Les nœuds de ce banc sont en cgroup v1 (hiérarchies memory et cpuacct séparées) ; la v2 est aussi gérée.
 */
function cgroup(p: { noeud: string; uid: string; conteneur: string; qos: string }): {
  memoire: () => number;
  cpuUsec: () => number;
} {
  const sh = (cmd: string): string => docker('exec', p.noeud, 'sh', '-c', cmd);
  const v2 = spawnSync('docker', ['exec', p.noeud, 'test', '-f', '/sys/fs/cgroup/cgroup.controllers']).status === 0;
  const trouver = (racine: string, nom: string): string => {
    const d = sh(`find ${racine} -type d -name '${nom}' 2>/dev/null | head -1`);
    if (d === '') throw new Error(`cgroup ${nom} introuvable sous ${racine} sur ${p.noeud}`);
    return d;
  };
  const lire = (d: string, f: string): string => sh(`cat ${d}/${f}`);
  if (v2) {
    const d = trouver('/sys/fs/cgroup', `cri-containerd-${p.conteneur}.scope`);
    return {
      memoire: () =>
        Number(lire(d, 'memory.current')) - Number(/^inactive_file (\d+)$/m.exec(lire(d, 'memory.stat'))?.[1] ?? '0'),
      cpuUsec: () => Number(/^usage_usec (\d+)$/m.exec(lire(d, 'cpu.stat'))?.[1]),
    };
  }
  const dm = trouver('/sys/fs/cgroup/memory', p.conteneur);
  const dc = trouver('/sys/fs/cgroup/cpuacct', p.conteneur);
  return {
    memoire: () =>
      Number(lire(dm, 'memory.usage_in_bytes')) -
      Number(/^total_inactive_file (\d+)$/m.exec(lire(dm, 'memory.stat'))?.[1] ?? '0'),
    cpuUsec: () => Number(lire(dc, 'cpuacct.usage')) / 1000,
  };
}
const mesureEnregistree = async (g: string): Promise<{ valeur: number }> => {
  const m = (await lireMesures(pool, org, new Date(Date.now() - 600_000), new Date(Date.now() + 60_000))).filter(
    (x) => x.grandeur === g && x.application === appNom,
  );
  const derniere = m[m.length - 1];
  if (derniere === undefined) throw new Error(`aucune mesure ${g}`);
  return { valeur: derniere.valeur };
};

describe('ADM-09 — mesure rapprochée des sources réelles', () => {
  it('ADM-09 : mémoire et processeur enregistrés = cgroup du conteneur et kubectl top, sous charge réelle', async () => {
    const pod = podsPrets()[0];
    if (pod === undefined) throw new Error('aucun pod');
    const cg = cgroup(pod);
    // Charge réelle : boucle active dans le conteneur (bornée par sa limite de 100 m par le cgroup).
    const charge = spawn(
      'docker',
      [
        'exec',
        SERVEUR,
        'kubectl',
        '-n',
        ns,
        'exec',
        pod.nom,
        '--',
        'sh',
        '-c',
        'i=0; while [ $i -lt 60000000 ]; do i=$((i+1)); done',
      ],
      { stdio: 'ignore' },
    );
    try {
      // Attend que metrics-server voie la charge (fenêtre de 15 s) : mesure stable, comparaison honnête.
      await attendre('charge visible de metrics-server', 240_000, () => topPod().cpuM >= 90);
      const c1 = cg.cpuUsec();
      const t1 = Date.now();
      await dormir(1000);
      await collecterMemoireProcesseur(pool, metriquesKubernetes(acces));
      const memCgroup = cg.memoire();
      await dormir(14_000);
      const c2 = cg.cpuUsec();
      const t2 = Date.now();
      const cpuCgroupM = ((c2 - c1) / 1000 / (t2 - t1)) * 1000; // millicœurs moyens sur la fenêtre
      const top = topPod();
      const m = await mesureEnregistree('memoire');
      const p = await mesureEnregistree('processeur');
      process.stderr.write(
        `ADM-09 mesures : mémoire enregistrée ${String(m.valeur)} o, cgroup ${String(memCgroup)} o, top ${String(top.memMi)} Mi ; processeur enregistré ${String(p.valeur)} m, cgroup ${cpuCgroupM.toFixed(1)} m, top ${String(top.cpuM)} m\n`,
      );
      // Mémoire : la valeur enregistrée vient de metrics.k8s.io ; le cgroup du nœud est la source indépendante.
      // Tolérance : 2 Mio. Justification : metrics-server relève le working set toutes les 15 s, le cgroup est lu
      // à un instant voisin ; un httpd inactif varie de quelques pages (4 Kio) ; 2 Mio couvre la dérive observée
      // sans masquer une erreur d'unité (Ki/Mi/octets : facteurs 1024) ni de somme (un second pod).
      expect(Math.abs(m.valeur - memCgroup)).toBeLessThanOrEqual(2 * 1024 * 1024);
      expect(m.valeur).toBeGreaterThan(100_000); // pas un zéro inventé
      // kubectl top arrondit à 1 Mio (affichage) : écart au plus 1 Mio + dérive.
      expect(Math.abs(m.valeur - top.memMi * 1024 * 1024)).toBeLessThanOrEqual(3 * 1024 * 1024);
      // Processeur : charge constante bornée par la limite (100 m). Tolérance : 25 % de la valeur du cgroup, ou
      // 15 m. Justification : la fenêtre de metrics-server (15 s) et celle du cgroup ne sont pas alignées, et le
      // limiteur CFS répartit le temps par périodes de 100 ms ; 25 % couvre ce déphasage, mais pas une erreur
      // d'unité (n/u/m : facteurs 1000) ni un oubli de somme.
      const tolCpu = Math.max(15, 0.25 * cpuCgroupM);
      expect(cpuCgroupM).toBeGreaterThan(50);
      expect(Math.abs(p.valeur - cpuCgroupM)).toBeLessThanOrEqual(tolCpu);
      // Même source que kubectl top (API metrics.k8s.io) : écart d'arrondi et de fenêtre seulement (≤ 25 m).
      expect(Math.abs(p.valeur - top.cpuM)).toBeLessThanOrEqual(25);
    } finally {
      charge.kill();
      kubectlSoft('-n', ns, 'exec', pod.nom, '--', 'sh', '-c', 'pkill sh || true');
    }
  }, 600_000);

  it('ADM-09 : stockage enregistré = compteurs de Garage (garage bucket info), à l’octet près', async () => {
    await collecterStockage(pool);
    const m = await mesureEnregistree('stockage');
    const g = statGarage();
    const attendu = [...objets.values()].reduce((s, o) => s + o.length, 0);
    // Tolérance : 0 octet. Justification : les deux comptent les mêmes objets (octets de données, hors métadonnées) ;
    // le registre ne compte que les réservations CONFIRMÉES et aucun envoi n'est en cours ici. Un écart révèlerait
    // un objet non facturé ou facturé à tort.
    // Repli (tableau lisible, un chiffre décimal en kB) : arrondi de Garage, soit 50 octets au plus.
    const tolGarage = g.exact ? 0 : 50;
    process.stderr.write(
      `ADM-09 stockage : enregistré ${String(m.valeur)} o, Garage ${String(g.octets)} o (exact : ${String(g.exact)})\n`,
    );
    expect(Math.abs(m.valeur - g.octets)).toBeLessThanOrEqual(tolGarage);
    expect(Math.abs(g.octets - attendu)).toBeLessThanOrEqual(tolGarage);
    expect(g.objets).toBe(objets.size);
  });

  it('ADM-09 : trafic enregistré = octets comptés par le client et lignes du journal de Caddy, exactement', async () => {
    const debut = new Date(Date.now() - 1000);
    // Requêtes réelles : site servi par l'amont (GET et POST avec corps) et page d'information après suspension.
    let sortants = 0;
    let entrants = 0;
    let requetes = 0;
    const faire = async (o: { methode?: string; corps?: Buffer }): Promise<Reponse> => {
      const r = await requete(domaine, o);
      requetes++;
      sortants += r.corps.length;
      entrants += o.corps?.length ?? 0;
      return r;
    };
    for (let i = 0; i < 5; i++) expect((await faire({})).statut).toBe(200);
    expect(
      (await faire({ methode: 'POST', corps: Buffer.from(randomBytes(161).toString('hex').slice(0, 321)) })).statut,
    ).toBe(200);
    await jouerTache('organisation.suspendre');
    await reconcilierSuspensions({ ...moteur }, ctx(), org);
    await tourPlanificateur();
    await attendre(
      'page d’information',
      30_000,
      async () => (await requete(domaine).catch(() => ({ statut: 0 }))).statut === 503,
    );
    // La requête d'attente ci-dessus est aussi au journal : comptée avec les autres, sur la même fenêtre.
    // (on la recompte par les lignes du journal : le client en a fait un nombre inconnu, donc on ne compare qu'après)
    const fin0 = new Date(Date.now() + 1500);
    await dormir(2500);
    const lignes: string[] = [];
    for await (const l of lignesDuJournal(dossiers.journal)) lignes.push(l);
    const bilan = await collecterTrafic(pool, lignes, debut, fin0);
    expect(bilan.illisibles).toBe(0);
    expect(bilan.nonAttribuees).toBe(0);
    // Source indépendante n° 1 : le journal relu par un AUTRE analyseur (jq-like, ici le JSON brut) sur la fenêtre.
    const brut = lignes
      .map((l) => JSON.parse(l) as { ts: number; size: number; bytes_read: number; request: { host: string } })
      .filter((j) => j.ts >= debut.getTime() / 1000 && j.ts < fin0.getTime() / 1000);
    const m = (await lireMesures(pool, org, debut, fin0)).find((x) => x.grandeur === 'trafic');
    expect(m).toBeDefined();
    expect(m?.detail['requetes']).toBe(brut.length);
    expect(m?.valeur).toBe(brut.reduce((s, j) => s + j.size + j.bytes_read, 0));
    // Source indépendante n° 2 : le CLIENT. Les requêtes d'attente de la page (nombre variable) s'ajoutent côté
    // journal ; on compare donc les requêtes faites et comptées par le client à celles du journal PAR STATUT.
    const servies = brut.filter((j) => j.size === CORPS_AMONT.length);
    expect(servies.length).toBeGreaterThanOrEqual(6);
    const cote = { req: requetes, sor: sortants, ent: entrants };
    const dansLeJournal = brut.slice(0, cote.req); // les requêtes du client précèdent celles de l'attente de la page
    expect(dansLeJournal.reduce((s, j) => s + j.size, 0)).toBe(cote.sor);
    expect(dansLeJournal.reduce((s, j) => s + j.bytes_read, 0)).toBe(cote.ent);
    // Tolérance : 0 octet. Justification : Caddy journalise la taille exacte du corps écrit (`size`) et lu
    // (`bytes_read`) ; l'écart non nul serait un octet perdu ou compté deux fois par la collecte.
    // Un site peu fréquenté n'a pas de ligne : une collecte rejouée n'ajoute rien.
    expect((await collecterTrafic(pool, lignes, debut, fin0)).ecrites).toBe(0);
  }, 300_000);

  it('ADM-09 : export CSV et JSON du locataire réel, exposé à la facturation', async () => {
    const mesures = await lireMesures(pool, org, new Date(Date.now() - 3_600_000), new Date(Date.now() + 60_000));
    const grandeurs = new Set(mesures.map((m) => m.grandeur));
    expect([...grandeurs].sort()).toEqual(['memoire', 'processeur', 'stockage', 'trafic']);
    const csv = exporterCsv(mesures);
    expect(csv.split('\r\n')[0]).toBe('periode_debut,periode_fin,application,grandeur,unite,valeur,source');
    expect(csv).toContain(`,${appNom},stockage,octet,`);
    expect((JSON.parse(exporterJson(org, mesures)) as { mesures: unknown[] }).mesures).toHaveLength(mesures.length);
    expect(readdirSync(dossiers.journal).length).toBeGreaterThan(0);
  });
});
