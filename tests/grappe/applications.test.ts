/**
 * T2-11 — moteur de déploiement sur la grappe simulée partagée (à lancer sous `flock /tmp/grappe.lock`).
 * APP-01 : création asynchrone à étapes idempotentes ; panne à CHAQUE étape → reprise ou compensation, zéro
 * reliquat (espace de la grappe, ressources inscrites, routes, nom, état). APP-02 : actions de cycle de vie.
 * APP-06 : mise à jour progressive (disponibilité jamais sous le nombre d'instances), retour arrière automatique,
 * migration précédée d'une sauvegarde. Registre : le vrai Zot ; images : vraiment construites ; admission : celle de
 * la grappe (T2-10), qui juge les pods que le moteur fabrique.
 * NON VÉRIFIÉ ici : exécution sous gVisor (aucun nœud runsc : drapeau « banc sans gVisor » pour les essais),
 * sauvegarde et migration réelles (PorteDonnees non livrée : enregistreur d'appels), passerelle, certificat, DNS.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  demanderAction,
  demanderCreation,
  demanderMiseAJour,
  executantsApplications,
  nomsHebergesParApplication,
  purgerApplication,
  ressourcesInscrites,
  TACHE_ACTION,
  TACHE_CREATION,
  type Moteur,
} from '../../apps/api/src/domaine/applications.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import { analyseOsvHorsLigne, sbomSyft } from '../../apps/api/src/domaine/construction.js';
import {
  attendrePret,
  espaceDe,
  identifiantTechnique,
  NOM_CHARGE,
  objetsCharge,
  type PorteDonnees,
  type PorteEspaces,
} from '../../apps/api/src/domaine/deploiement.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import { disponible } from '../../apps/api/src/domaine/noms.js';
import type { Contexte } from '../../apps/api/src/domaine/organisations.js';
import {
  creerTache,
  executerSuivante,
  lireTache,
  reprendreOrphelines,
  REPRISES_MAX,
  transitionner,
} from '../../apps/api/src/domaine/taches.js';
import { creerPool, transaction } from '../../apps/api/src/donnees/base.js';
import { demarrerExecutant } from '../../apps/api/src/principal.js';
import { zipStocke } from '../integration/outils/zip.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { espacesKubernetes, type AccesApi } from '../../apps/api/src/infra/espaces-k8s.js';
import { registreHttp } from '../../apps/api/src/infra/registre-oci.js';
import { banc, requete, type Banc, type Locataire } from '../integration/api-base.js';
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
// Code de l'agent qui lance l'essai : noms de conteneur, de registre admis et de clé de ConfigMap propres à chacun.
const AGENT = process.env['SOUVERAIN_AGENT'] ?? 'a6';
// Registre interne d'essai (Zot, TLS) : son nom est celui de son conteneur sur le réseau Docker de la grappe, que
// Kyverno (vérification des signatures, SEC-11) et les nœuds (tirage des images) savent résoudre.
const ZOT_NOM = `${GRAPPE}-zot-${AGENT}-app`;
const REG = `${ZOT_NOM}:5000`;
const CLE_REGISTRE = `${AGENT}-t211`;

// Syft interroge le Zot d'essai en TLS (autorité d'essai éphémère) : vérification du certificat désactivée pour ce
// client d'essai seulement ; Kyverno et les nœuds, eux, font confiance à l'autorité d'essai.
process.env['SYFT_REGISTRY_INSECURE_SKIP_TLS_VERIFY'] = 'true';

const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const kubectl = (...a: string[]): string => docker('exec', `k3d-${GRAPPE}-server-1`, 'kubectl', ...a);
const kubectlSoft = (...a: string[]): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', `k3d-${GRAPPE}-server-1`, 'kubectl', ...a], { encoding: 'utf8' });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
const appliquerYaml = (yaml: string, ...opts: string[]): { statut: number | null; sortie: string } => {
  const r = spawnSync('docker', ['exec', '-i', `k3d-${GRAPPE}-server-1`, 'kubectl', 'apply', ...opts, '-f', '-'], {
    input: yaml,
    encoding: 'utf8',
  });
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
const noeuds = (): string[] =>
  docker('ps', '--format', '{{.Names}}')
    .split('\n')
    .filter((n) => new RegExp(`^k3d-${GRAPPE}-(server|agent)-\\d+$`).test(n));
const existeEspace = (ns: string): boolean => kubectlSoft('get', 'namespace', ns).statut === 0;

let pool: pg.Pool;
let fermerBase: () => Promise<void>;
let zot: ZotTls;
let rendreKyverno: () => void = () => undefined;
let acces: AccesApi;
let org = '';
let api: Banc;
let loc: Locataire;
/** Identifiant (étiquette) de l'organisation d'essai : premier segment du dépôt de ses images (APP-03). */
let orgIdent = '';
let extension = '';
let modeleEspace = '';
const cle = cleEphemere();
const images: Record<string, { depot: string; digest: string; ref: string }> = {};
const aNettoyer: string[] = [];

const ctx = (): Contexte => ({ auteur: 'essai:t211', correlation: randomBytes(16).toString('hex') });
const dockerfileHttp = (version: string): string =>
  `FROM mirror.gcr.io/library/busybox:1.37.0\nRUN mkdir /www && echo ok > /www/ok && echo ${version} > /www/index.html && chown -R 65532 /www\nUSER 65532\nCMD ["httpd","-f","-p","8080","-h","/www"]\n`;
const DOCKERFILE_MAUVAISE = 'FROM mirror.gcr.io/library/busybox:1.37.0\nUSER 65532\nCMD ["sleep","3600"]\n';

/** Pousse l'image au Zot, la signe, et la rend disponible sur chaque nœud sous son nom interne (sans téléchargement). */
async function preparerImage(nom: string, dockerfile: string): Promise<void> {
  const depot = `${orgIdent}/${nom}`;
  const digest = construireEtPousserTls(zot, depot, 'v1', dockerfile);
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
  images[nom] = { depot, digest, ref };
}

beforeAll(async () => {
  // Serveur HTTP réel de l'API sur la même base que le moteur : la création de bout en bout passe par `/applications`.
  api = await banc();
  pool = api.pool;
  fermerBase = () => api.fermer();
  loc = await api.locataire();
  org = loc.organisationId;
  orgIdent =
    (await pool.query<{ identifiant: string }>('SELECT identifiant FROM organisations WHERE id = $1', [org])).rows[0]
      ?.identifiant ?? '';
  extension = `a6x${randomBytes(3).toString('hex')}`;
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
  // Accès à l'API de la grappe (certificat d'administration du banc).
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
  // Admission de la grappe (T2-10) : posée seulement si elle ne l'est pas déjà (ne jamais écraser la liste d'un autre essai).
  if (kubectlSoft('get', 'validatingpolicies.policies.kyverno.io', 'souverain-charges-locataires').statut !== 0)
    expect(
      appliquerYaml(readFileSync(join(R, 'infra/platform/admission/politique-locataires.yaml'), 'utf8')).statut,
    ).toBe(0);
  expect(appliquerYaml(readFileSync(join(R, 'infra/platform/admission/classe-gvisor.yaml'), 'utf8')).statut).toBe(0);
  expect(appliquerYaml(readFileSync(join(R, 'infra/platform/capacite/priorites.yaml'), 'utf8')).statut).toBe(0);
  // Le registre admis reçoit une clé PROPRE à cet essai (retirée à la fin) : les autres entrées ne sont pas touchées.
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
  await preparerImage('v1', dockerfileHttp('v1'));
  await preparerImage('v2', dockerfileHttp('v2'));
  await preparerImage('v3', dockerfileHttp('v3'));
  await preparerImage('mauvaise', DOCKERFILE_MAUVAISE);
}, 1_200_000);

afterAll(async () => {
  for (const ns of aNettoyer) kubectlSoft('delete', 'namespace', ns, '--ignore-not-found', '--wait=false');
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
  rendreKyverno();
  zot.arreter();
  await fermerBase();
}, 120_000);

const chaine = (o: Partial<ChaineConstruction> = {}): ChaineConstruction => ({
  registre: registreHttp(`https://${zot.adresse}`, Buffer.from(zot.ca)),
  adresseRegistre: zot.adresse,
  cles: [{ pem: cle.publique }],
  sbom: sbomSyft(join(R, '.outils/bin/syft'), false),
  // L'analyse réelle (osv-scanner) est INDISPONIBLE d'ici : prouvée dans chaine-construction.test.ts. Ici, injectée.
  analyse: { analyser: () => Promise.resolve({ outil: 'injecte', failles: [] }) },
  ...o,
});
const moteur = (o: Partial<Moteur> = {}): Moteur => ({
  pool,
  grappe: espacesKubernetes(acces),
  chaine: chaine(),
  registreInterne: REG,
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace,
  options: { bancSansGvisor: true },
  delaiPretMs: 120_000,
  ...o,
});
const manifeste = (nom: string, image: string, classe = 'argent'): Manifeste =>
  ({
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: nom, organization: orgIdent },
    spec: {
      domain: `${nom}.${extension}`,
      template: 'web',
      class: classe,
      region: 'mere',
      source: { image },
      port: 8080,
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
      health: { readiness: '/ok', liveness: '/ok' },
      subdomains: ['www'],
      // DAT-16 : en Argent et Or le lieu des sessions est déclaré, et jamais la mémoire d'instance.
      ...(classe === 'argent' || classe === 'or' ? { services: { cache: { memory: '64Mi' }, sessions: 'cache' } } : {}),
    },
  }) as unknown as Manifeste;
const nouveauNom = (): string => `a6s${randomBytes(3).toString('hex')}`;

interface Demande {
  applicationId: string;
  tacheId: string;
  nom: string;
  ns: string;
}
async function demander(nom: string, image: string, classe = 'argent'): Promise<Demande> {
  const d = await transaction(pool, (c) => demanderCreation(c, ctx(), moteur(), org, manifeste(nom, image, classe)));
  const id =
    (
      await pool.query<{ identifiant_technique: string }>(
        'SELECT identifiant_technique FROM applications WHERE id = $1',
        [d.applicationId],
      )
    ).rows[0]?.identifiant_technique ?? '';
  aNettoyer.push(espaceDe(id));
  return { ...d, nom, ns: espaceDe(id) };
}
const jouer = async (m: Moteur): Promise<string | undefined> => executerSuivante(pool, executantsApplications(m));
const routesPasserelleActives = async (applicationId: string): Promise<number> =>
  (await pool.query('SELECT 1 FROM routes_passerelle WHERE application_id = $1 AND actif', [applicationId])).rowCount ??
  0;
const etatApp = async (id: string): Promise<string> =>
  (await pool.query<{ etat: string }>('SELECT etat FROM applications WHERE id = $1', [id])).rows[0]?.etat ?? '';
const etatTache = async (id: string): Promise<string> => (await lireTache(pool, id, org)).etat;
const etatNom = async (nom: string): Promise<string> =>
  (
    await pool.query<{ etat: string }>(
      'SELECT n.etat FROM noms n JOIN extensions x ON x.id = n.extension_id WHERE n.etiquette = $1 AND x.nom = $2',
      [nom, extension],
    )
  ).rows[0]?.etat ?? 'absent';
const pods = (ns: string): { nom: string; noeud: string; phase: string; image: string }[] =>
  (
    JSON.parse(kubectl('-n', ns, 'get', 'pods', '-o', 'json')) as {
      items: {
        metadata: { name: string; deletionTimestamp?: string };
        spec: { nodeName?: string; containers: { image: string }[] };
        status: { phase: string };
      }[];
    }
  ).items
    .filter((p) => p.metadata.deletionTimestamp === undefined)
    .map((p) => ({
      nom: p.metadata.name,
      noeud: p.spec.nodeName ?? '',
      phase: p.status.phase,
      image: p.spec.containers[0]?.image ?? '',
    }));

/** APP-01 : « aucun reliquat orphelin » — dans la grappe, dans le registre des ressources, les routes, le nom et l'état. */
async function exigerZeroReliquat(d: Demande, etatAttendu = 'ECHEC'): Promise<void> {
  expect(existeEspace(d.ns), 'espace de la grappe').toBe(false);
  const res = await ressourcesInscrites(pool, d.applicationId);
  expect(
    res.filter((r) => !r.retire),
    'ressources inscrites non retirées',
  ).toEqual([]);
  expect(
    (await pool.query('SELECT 1 FROM routes_application WHERE application_id = $1', [d.applicationId])).rowCount,
  ).toBe(0);
  expect(await etatNom(d.nom), 'nom').toBe('DISPONIBLE');
  expect(
    await disponible(
      await pool.connect().then(async (c) => {
        c.release();
        return c;
      }),
      d.nom,
      (await pool.query<{ id: string }>('SELECT id FROM extensions WHERE nom = $1', [extension])).rows[0]?.id ?? '',
    ),
  ).toBe(true);
  expect(await etatApp(d.applicationId)).toBe(etatAttendu);
  expect(
    (
      await pool.query("SELECT 1 FROM deploiements WHERE application_id = $1 AND etat IN ('PREPARE', 'ACTIF')", [
        d.applicationId,
      ])
    ).rowCount,
  ).toBe(0);
}

type Moment = 'avant' | 'apres';
/** Enveloppe de la porte de la grappe : fait échouer le n-ième appel d'une opération, avant ou après son effet réel. */
function avecPanne(
  reel: PorteEspaces,
  regle: { op: keyof PorteEspaces; appel: number; moment: Moment; fois?: number },
): PorteEspaces {
  const compteurs: Record<string, number> = {};
  let restantes = regle.fois ?? Number.POSITIVE_INFINITY;
  const envelopper = <K extends keyof PorteEspaces>(op: K): PorteEspaces[K] =>
    (async (...args: unknown[]) => {
      compteurs[op] = (compteurs[op] ?? 0) + 1;
      // Panne PERMANENTE (par défaut) : dès le n-ième appel, tous les suivants échouent — la reprise bute sur la même étape.
      const rang = compteurs[op] ?? 0;
      const cible =
        op === regle.op && (regle.fois === undefined ? rang >= regle.appel : rang === regle.appel) && restantes > 0;
      if (cible && regle.moment === 'avant') {
        restantes--;
        throw new Error(`panne injectée avant ${op}`);
      }
      const r = await (reel[op] as (...a: unknown[]) => Promise<unknown>)(...args);
      if (cible) {
        restantes--;
        throw new Error(`panne injectée après ${op}`);
      }
      return r;
    }) as PorteEspaces[K];
  return {
    appliquer: envelopper('appliquer'),
    supprimer: envelopper('supprimer'),
    supprimerEspace: envelopper('supprimerEspace'),
    espaceExiste: envelopper('espaceExiste'),
    etatDeploiement: envelopper('etatDeploiement'),
    adresseService: envelopper('adresseService'),
  };
}

const donneesEnregistreur = (o: { echecSauvegarde?: boolean } = {}): { porte: PorteDonnees; appels: string[] } => {
  const appels: string[] = [];
  return {
    appels,
    porte: {
      sauvegarder: (a) => {
        appels.push(`sauvegarder:${a}`);
        return o.echecSauvegarde === true
          ? Promise.reject(new Error('sauvegarde impossible'))
          : Promise.resolve({ id: `sauv-${randomBytes(3).toString('hex')}` });
      },
      migrer: (a, m) => {
        appels.push(`migrer:${m}`);
        return Promise.resolve();
      },
      sauvegardeFinale: (a) => {
        appels.push(`finale:${a}`);
        return Promise.resolve({ id: `finale-${randomBytes(3).toString('hex')}` });
      },
    },
  };
};

describe('APP-01 — création : nominale, mesurée, idempotente', () => {
  let app: Demande;
  it('APP-01 et APP-03 : création asynchrone d’une application par image signée → EN_SERVICE en moins de 5 minutes, sur 2 nœuds distincts (classe Argent)', async () => {
    const debut = Date.now();
    app = await demander(nouveauNom(), images['v1']?.ref ?? '');
    expect(await etatApp(app.applicationId)).toBe('PROVISIONNEMENT');
    expect(await etatNom(app.nom)).toBe('RESERVE');
    expect(await jouer(moteur())).toBe(app.tacheId);
    const duree = Date.now() - debut;
    expect(duree, `durée de création : ${String(duree)} ms`).toBeLessThan(300_000);
    expect(await etatTache(app.tacheId)).toBe('REUSSIE');
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    expect(await etatNom(app.nom)).toBe('ACTIF');
    const p = pods(app.ns);
    expect(p).toHaveLength(2);
    expect(p.every((x) => x.phase === 'Running' && x.image === images['v1']?.ref)).toBe(true);
    expect(new Set(p.map((x) => x.noeud)).size, 'CLU-09 : deux instances, deux nœuds').toBe(2);
    // Le site répond, depuis l'intérieur du pod, sur le chemin de la sonde.
    expect(kubectl('-n', app.ns, 'exec', p[0]?.nom ?? '', '--', 'wget', '-qO-', 'http://127.0.0.1:8080/ok')).toBe('ok');
    // Espace cloisonné (T2-10) rempli par le moteur, compte propre, politiques réseau de la charge.
    const labels = JSON.parse(kubectl('get', 'namespace', app.ns, '-o', 'json')) as {
      metadata: { labels: Record<string, string> };
    };
    expect(labels.metadata.labels['souverain.internal/locataire']).toBe('true');
    const id = app.ns.slice(2);
    expect(kubectl('-n', app.ns, 'get', 'serviceaccount', `app-${id}`, '-o', 'name')).toBe(`serviceaccount/app-${id}`);
    expect(kubectl('-n', app.ns, 'get', 'networkpolicy', '-o', 'name').split('\n').sort()).toEqual([
      'networkpolicy.networking.k8s.io/connexions-declarees',
      'networkpolicy.networking.k8s.io/entree-passerelle',
      'networkpolicy.networking.k8s.io/refus-par-defaut',
    ]);
    const dep = JSON.parse(kubectl('-n', app.ns, 'get', 'deployment', 'app', '-o', 'json')) as {
      spec: { replicas: number; template: { spec: { priorityClassName: string } } };
    };
    expect(dep.spec.replicas).toBe(2);
    expect(dep.spec.template.spec.priorityClassName).toBe('souverain-argent');
  }, 420_000);

  it('APP-01 et APP-05 : la version déployée porte sa preuve (empreinte, SBOM, analyse, clé de signature) ; ressources inscrites ; routes ; événements', async () => {
    const d = (
      await pool.query<{
        etat: string;
        sbom_sha256: string;
        analyse_vulnerabilites: { resultat: string };
        cle_signature: string;
        image: string;
      }>('SELECT * FROM deploiements WHERE application_id = $1', [app.applicationId])
    ).rows;
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      etat: 'ACTIF',
      image: images['v1']?.ref,
      analyse_vulnerabilites: { resultat: 'sans-faille' },
    });
    expect(d[0]?.sbom_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d[0]?.cle_signature).toMatch(/^[0-9a-f]{64}$/);
    expect(
      (await ressourcesInscrites(pool, app.applicationId)).map((r) => `${r.type}:${r.reference}:${String(r.retire)}`),
    ).toEqual([`espace:${app.ns}:false`, `deploiement:${app.ns}/app:false`, `service:${app.ns}/app:false`]);
    const routes = (
      await pool.query<{ nom_complet: string; service: string; port: number; actif: boolean }>(
        'SELECT nom_complet, service, port, actif FROM routes_application WHERE application_id = $1 ORDER BY nom_complet',
        [app.applicationId],
      )
    ).rows;
    expect(routes.map((r) => r.nom_complet)).toEqual([`${app.nom}.${extension}`, `www.${app.nom}.${extension}`]);
    expect(routes.every((r) => r.actif && r.service === 'app' && r.port === 8080)).toBe(true);
    expect(await nomsHebergesParApplication(pool)).toContain(`${app.nom}.${extension}`);
    // Passerelle : le registre de ses routes porte les mêmes noms, vers l'adresse (IP:port) du service de l'espace.
    const ip = kubectl('-n', app.ns, 'get', 'service', 'app', '-o', 'jsonpath={.spec.clusterIP}');
    const rp = (
      await pool.query<{ nom: string; amont: string; actif: boolean; region: string }>(
        'SELECT nom, amont, actif, region FROM routes_passerelle WHERE application_id = $1 ORDER BY nom',
        [app.applicationId],
      )
    ).rows;
    expect(rp.map((r) => r.nom)).toEqual([`${app.nom}.${extension}`, `www.${app.nom}.${extension}`]);
    expect(rp.every((r) => r.amont === `${ip}:8080` && r.actif && r.region === 'mere')).toBe(true);
    const ev = (
      await pool.query<{ type: string }>(
        "SELECT type FROM evenements_sortants WHERE agregat_type = 'application' AND agregat_id = $1 ORDER BY sequence",
        [app.applicationId],
      )
    ).rows.map((r) => r.type);
    expect(ev).toEqual(['application.brouillon', 'application.provisionnement', 'application.en_service']);
  });

  it('APP-01 : le nom est réservé atomiquement — deuxième création du même nom : 409 synchrone, rien en file', async () => {
    const e = await transaction(pool, (c) =>
      demanderCreation(c, ctx(), moteur(), org, manifeste(app.nom, images['v1']?.ref ?? '')),
    ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ErreurMetier);
    expect((e as ErreurMetier).code).toBe('NAME_TAKEN');
    expect((await pool.query("SELECT 1 FROM taches WHERE etat = 'EN_FILE'")).rowCount).toBe(0);
  });

  it('APP-01 : identifiant technique « <nom>-<hex8> » (nom tronqué) et espace « t-… »', () => {
    expect(identifiantTechnique('boutiquekarim', 'deadbeef')).toBe('boutiquekarim-deadbeef');
    expect(identifiantTechnique('a'.repeat(63), '00112233')).toBe(`${'a'.repeat(40)}-00112233`);
    expect(identifiantTechnique(`${'a'.repeat(39)}-b`, '00112233')).toBe(`${'a'.repeat(39)}-00112233`);
    expect(app.ns).toMatch(/^t-a6s[0-9a-f]{6}-[0-9a-f]{8}$/);
  });

  it('APP-01 : manifeste invalide, image externe, dépôt Git et site statique refusés AVANT toute mise en file', async () => {
    const essayer = async (m: unknown): Promise<string> =>
      transaction(pool, (c) => demanderCreation(c, ctx(), moteur(), org, m)).then(
        () => 'accepte',
        (e: unknown) => (e instanceof ErreurMetier ? e.code : String(e)),
      );
    const n = nouveauNom();
    expect(await essayer({ ...manifeste(n, images['v1']?.ref ?? ''), kind: 'Autre' })).toBe('MANIFEST_INVALID');
    expect(await essayer(manifeste(n, `docker.io/library/nginx@sha256:${'a'.repeat(64)}`))).toBe('MANIFEST_INVALID');
    const git = manifeste(n, '');
    (git.spec as Record<string, unknown>)['source'] = { git: { repository: 'org/depot', commit: 'a'.repeat(40) } };
    expect(await essayer(git)).toBe('SOURCE_GIT_NOT_VERIFIED');
    const stat = manifeste(n, '', 'statique');
    for (const k of ['port', 'resources', 'health']) Reflect.deleteProperty(stat.spec, k);
    (stat.spec as Record<string, unknown>)['source'] = { archive: { sha256: 'c'.repeat(64) } };
    expect(await essayer(stat)).toBe('STATIC_SERVING_NOT_DELIVERED');
    expect(
      await essayer(
        manifeste('autre', images['v1']?.ref ?? '').spec.domain === ''
          ? {}
          : {
              ...manifeste(n, images['v1']?.ref ?? ''),
              spec: { ...manifeste(n, images['v1']?.ref ?? '').spec, domain: `autre.${extension}` },
            },
      ),
    ).toBe('DOMAIN_NAME_MISMATCH');
    expect(await etatNom(n)).toBe('absent');
  });

  it('APP-14 et APP-01 : par défaut le code est « non vérifié » sous la classe gVisor, et la grappe ADMET ce pod ; sans la classe elle le refuse (drapeau « banc sans gVisor » explicite)', () => {
    const m = manifeste('apdefaut', images['v1']?.ref ?? '');
    const id = app.ns.slice(2);
    const modele = (
      o: object,
    ): {
      metadata: { labels: Record<string, string>; annotations: Record<string, string> };
      spec: Record<string, unknown>;
    } =>
      (
        objetsCharge(id, m, images['v1']?.ref ?? '', o)[0]?.['spec'] as {
          template: {
            metadata: { labels: Record<string, string>; annotations: Record<string, string> };
            spec: Record<string, unknown>;
          };
        }
      ).template;
    const defaut = modele({});
    expect(defaut.metadata.labels['souverain.internal/code']).toBe('non-verifie');
    expect(defaut.spec['runtimeClassName']).toBe('gvisor');
    const banc = modele({ bancSansGvisor: true });
    expect(banc.metadata.labels['souverain.internal/code']).toBeUndefined();
    expect(banc.spec['runtimeClassName']).toBeUndefined();
    const pod = (t: { metadata: object; spec: object }, nom: string): string =>
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: { ...t.metadata, name: nom, namespace: app.ns },
        spec: t.spec,
      });
    const admis = appliquerYaml(pod(defaut, 'a6-defaut'), '--dry-run=server');
    expect(admis.statut, admis.sortie).toBe(0);
    const sansClasse = structuredClone(defaut);
    Reflect.deleteProperty(sansClasse.spec, 'runtimeClassName');
    const refuse = appliquerYaml(pod(sansClasse, 'a6-sansclasse'), '--dry-run=server');
    expect(refuse.statut).not.toBe(0);
    expect(refuse.sortie).toContain('APP-14');
  });
});

describe('APP-01 — panne à chaque étape : reprise ou compensation, zéro reliquat', () => {
  const scenarios: { nom: string; op: keyof PorteEspaces; appel: number; moment: Moment }[] = [
    { nom: 'avant la création de l’espace', op: 'appliquer', appel: 1, moment: 'avant' },
    { nom: 'après la création de l’espace (avant son acquittement)', op: 'appliquer', appel: 1, moment: 'apres' },
    { nom: 'avant le déploiement des conteneurs (espace créé)', op: 'appliquer', appel: 2, moment: 'avant' },
    {
      nom: 'après le déploiement des conteneurs (avant leur acquittement)',
      op: 'appliquer',
      appel: 2,
      moment: 'apres',
    },
    { nom: 'pendant l’attente de disponibilité', op: 'etatDeploiement', appel: 1, moment: 'avant' },
  ];
  for (const s of scenarios)
    it(`APP-01 : panne permanente ${s.nom} → reprises, compensation, zéro reliquat`, async () => {
      const d = await demander(nouveauNom(), images['v1']?.ref ?? '');
      const m = moteur({ grappe: avecPanne(espacesKubernetes(acces), { ...s }) });
      expect(await jouer(m)).toBe(d.tacheId);
      const t = await lireTache(pool, d.tacheId, org);
      expect(t.etat).toBe('COMPENSEE');
      expect(t.tentatives).toBe(3);
      await exigerZeroReliquat(d);
    }, 300_000);

  it('APP-01 : panne avant toute ressource (SBOM impossible) → compensation, rien n’a été créé, nom libéré', async () => {
    const d = await demander(nouveauNom(), images['v1']?.ref ?? '');
    const m = moteur({ chaine: chaine({ sbom: { produire: () => Promise.reject(new Error('syft indisponible')) } }) });
    await jouer(m);
    expect(await etatTache(d.tacheId)).toBe('COMPENSEE');
    expect(await ressourcesInscrites(pool, d.applicationId)).toEqual([]);
    await exigerZeroReliquat(d);
  }, 200_000);

  it('APP-01 : version jamais disponible (sonde en échec) → compensation de tout l’espace, zéro reliquat', async () => {
    const d = await demander(nouveauNom(), images['mauvaise']?.ref ?? '');
    await jouer(moteur({ delaiPretMs: 12_000 }));
    expect(await etatTache(d.tacheId)).toBe('COMPENSEE');
    await exigerZeroReliquat(d);
  }, 300_000);

  it('APP-01 : panne passagère à chaque étape → reprise, un seul espace, un seul déploiement, aucune ressource en double', async () => {
    for (const [op, appel] of [
      ['appliquer', 1],
      ['appliquer', 2],
      ['etatDeploiement', 1],
    ] as const) {
      const d = await demander(nouveauNom(), images['v1']?.ref ?? '');
      await jouer(moteur({ grappe: avecPanne(espacesKubernetes(acces), { op, appel, moment: 'apres', fois: 1 }) }));
      const t = await lireTache(pool, d.tacheId, org);
      expect(t, `${op}#${String(appel)}`).toMatchObject({ etat: 'REUSSIE', tentatives: 1 });
      expect(await etatApp(d.applicationId)).toBe('EN_SERVICE');
      expect(kubectl('get', 'namespace', '-l', `souverain.internal/application=${d.ns.slice(2)}`, '-o', 'name')).toBe(
        `namespace/${d.ns}`,
      );
      expect(kubectl('-n', d.ns, 'get', 'deployment', '-o', 'name').split('\n')).toHaveLength(1);
      const res = await ressourcesInscrites(pool, d.applicationId);
      expect(res).toHaveLength(3);
      expect(res.some((r) => r.retire)).toBe(false);
      expect(
        (await pool.query('SELECT 1 FROM routes_application WHERE application_id = $1', [d.applicationId])).rowCount,
      ).toBe(2);
    }
  }, 600_000);

  it('APP-01 : compensation elle-même en échec → tâche ECHOUEE avec alerte humaine, ressources toujours inscrites ; reprise de la compensation → zéro reliquat', async () => {
    const d = await demander(nouveauNom(), images['v1']?.ref ?? '');
    const reel = espacesKubernetes(acces);
    const m = moteur({
      grappe: {
        ...avecPanne(reel, { op: 'appliquer', appel: 2, moment: 'apres' }),
        supprimerEspace: () => Promise.reject(new Error('suppression impossible')),
      },
    });
    await jouer(m);
    expect(await etatTache(d.tacheId)).toBe('ECHOUEE');
    expect(existeEspace(d.ns)).toBe(true);
    expect((await ressourcesInscrites(pool, d.applicationId)).filter((r) => !r.retire).map((r) => r.type)).toContain(
      'espace',
    );
    expect(
      (
        await pool.query("SELECT 1 FROM journal_audit WHERE action = 'tache.alerte_humaine' AND ressource = $1", [
          `tache/${d.tacheId}`,
        ])
      ).rowCount,
    ).toBe(1);
    // L'humain (ou le réconciliateur) rejoue la compensation : le journal d'intention suffit à tout retrouver.
    const ex = executantsApplications(moteur())[TACHE_CREATION];
    await transaction(
      pool,
      (c) =>
        ex?.compenser?.(c, ctx(), { id: d.tacheId } as never, { applicationId: d.applicationId }) ?? Promise.resolve(),
    );
    await exigerZeroReliquat(d);
  }, 400_000);
});

describe('APP-02 et APP-06 — vie de l’application, mise à jour progressive, retour arrière', () => {
  let app: Demande;
  const imageActive = async (): Promise<string> =>
    (
      await pool.query<{ image: string }>(
        "SELECT image FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'",
        [app.applicationId],
      )
    ).rows[0]?.image ?? '';
  beforeAll(async () => {
    app = await demander(nouveauNom(), images['v1']?.ref ?? '');
    await jouer(moteur());
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
  }, 420_000);

  /** Échantillonne la disponibilité pendant une opération : elle ne doit jamais passer sous le nombre d'instances. */
  async function surveiller<T>(
    operation: () => Promise<T>,
  ): Promise<{ resultat: T; minimum: number; echantillons: number }> {
    const g = espacesKubernetes(acces);
    let arret = false;
    let minimum = Number.POSITIVE_INFINITY;
    let echantillons = 0;
    const boucle = (async (): Promise<void> => {
      while (!(arret as boolean)) {
        const e = await g.etatDeploiement(app.ns, 'app').catch(() => undefined);
        if (e !== undefined) {
          minimum = Math.min(minimum, e.disponibles);
          echantillons++;
        }
        await new Promise((ok) => setTimeout(ok, 300));
      }
    })();
    try {
      return { resultat: await operation(), minimum, echantillons };
    } finally {
      arret = true;
      await boucle;
    }
  }

  it('APP-06 : mise à jour progressive vers une nouvelle image signée — jamais moins de 2 instances disponibles, ancienne version REMPLACEE', async () => {
    const { tacheId } = await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), app.applicationId, { source: { image: images['v2']?.ref } }),
    );
    expect(await etatApp(app.applicationId)).toBe('MISE_A_JOUR');
    const s = await surveiller(() => jouer(moteur()));
    expect(await etatTache(tacheId)).toBe('REUSSIE');
    expect(s.echantillons).toBeGreaterThan(3);
    expect(s.minimum, 'disponibilité minimale pendant la mise à jour').toBeGreaterThanOrEqual(2);
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    expect(await imageActive()).toBe(images['v2']?.ref);
    expect(pods(app.ns).every((p) => p.image === images['v2']?.ref)).toBe(true);
    const etats = (
      await pool.query<{ numero: number; etat: string }>(
        'SELECT numero, etat FROM deploiements WHERE application_id = $1 ORDER BY numero',
        [app.applicationId],
      )
    ).rows;
    expect(etats).toEqual([
      { numero: 1, etat: 'REMPLACE' },
      { numero: 2, etat: 'ACTIF' },
    ]);
    expect(
      kubectl('-n', app.ns, 'exec', pods(app.ns)[0]?.nom ?? '', '--', 'wget', '-qO-', 'http://127.0.0.1:8080/'),
    ).toBe('v2');
  }, 420_000);

  it('APP-06 : une nouvelle version qui échoue à la sonde → retour arrière AUTOMATIQUE vers la version en service, disponibilité maintenue', async () => {
    const { tacheId } = await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), app.applicationId, { source: { image: images['mauvaise']?.ref } }),
    );
    const s = await surveiller(() => jouer(moteur({ delaiPretMs: 20_000 })));
    expect((await lireTache(pool, tacheId, org)).erreurCode).toBe('UPDATE_NOT_READY');
    expect(await etatTache(tacheId)).toBe('COMPENSEE');
    expect(s.minimum, 'disponibilité minimale pendant l’échec et le retour arrière').toBeGreaterThanOrEqual(2);
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    expect(await imageActive()).toBe(images['v2']?.ref);
    expect(
      pods(app.ns)
        .filter((p) => p.phase === 'Running')
        .every((p) => p.image === images['v2']?.ref),
    ).toBe(true);
    expect(pods(app.ns)).toHaveLength(2);
    const etats = (
      await pool.query<{ numero: number; etat: string }>(
        'SELECT numero, etat FROM deploiements WHERE application_id = $1 ORDER BY numero',
        [app.applicationId],
      )
    ).rows;
    expect(etats.at(-1)).toEqual({ numero: 3, etat: 'ECHEC' });
    const ev = (
      await pool.query<{ type: string }>(
        "SELECT type FROM evenements_sortants WHERE agregat_type = 'application' AND agregat_id = $1 ORDER BY sequence",
        [app.applicationId],
      )
    ).rows.map((r) => r.type);
    expect(ev.slice(-3)).toEqual(['application.mise_a_jour', 'application.retour_arriere', 'application.en_service']);
  }, 420_000);

  it('APP-06 : image non signée ou signée d’une autre clé refusée avant tout changement ; deux mises à jour simultanées : la seconde est refusée (409)', async () => {
    const autre = cleEphemere();
    const m = moteur({ chaine: chaine({ cles: [{ pem: autre.publique }] }) });
    const { tacheId } = await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), m, app.applicationId, { source: { image: images['v3']?.ref } }),
    );
    const deuxieme = await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), m, app.applicationId, { source: { image: images['v3']?.ref } }),
    ).catch((e: unknown) => e);
    expect((deuxieme as ErreurMetier).code).toBe('TRANSITION_FORBIDDEN');
    await jouer(m);
    expect((await lireTache(pool, tacheId, org)).erreurCode).toBe('IMAGE_SIGNATURE_INVALID');
    expect(await etatTache(tacheId)).toBe('COMPENSEE');
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    expect(await imageActive()).toBe(images['v2']?.ref);
  }, 300_000);

  it('APP-06 : une migration de base est une étape explicite — la sauvegarde la PRÉCÈDE, compatible avec la version antérieure ; incompatible ou sans service de données : refusée', async () => {
    // Déclarée incompatible : refus synchrone, aucune transition.
    const inc = await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), app.applicationId, {
        source: { image: images['v3']?.ref },
        migration: { id: 'm1', compatiblePrecedente: false },
      }),
    ).catch((e: unknown) => e);
    expect((inc as ErreurMetier).code).toBe('MIGRATION_INCOMPATIBLE');
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    // Sans service de données : jamais de migration sans sauvegarde.
    const t1 = (
      await transaction(pool, (c) =>
        demanderMiseAJour(c, ctx(), moteur(), app.applicationId, {
          source: { image: images['v3']?.ref },
          migration: { id: 'm1', compatiblePrecedente: true },
        }),
      )
    ).tacheId;
    await jouer(moteur());
    expect((await lireTache(pool, t1, org)).erreurCode).toBe('DATA_SERVICE_ABSENT');
    expect(await imageActive()).toBe(images['v2']?.ref);
    // Sauvegarde en échec : la migration n'est JAMAIS jouée, l'application revient à la version en service.
    const ko = donneesEnregistreur({ echecSauvegarde: true });
    const t2 = (
      await transaction(pool, (c) =>
        demanderMiseAJour(c, ctx(), moteur(), app.applicationId, {
          source: { image: images['v3']?.ref },
          migration: { id: 'm1', compatiblePrecedente: true },
        }),
      )
    ).tacheId;
    await jouer(moteur({ donnees: ko.porte }));
    expect(await etatTache(t2)).toBe('COMPENSEE');
    expect(ko.appels.every((a) => a.startsWith('sauvegarder:'))).toBe(true);
    expect(ko.appels.length).toBeGreaterThan(0);
    expect(await imageActive()).toBe(images['v2']?.ref);
    // Nominal : sauvegarde, puis migration, puis déploiement ; les deux sont tracées sur la version.
    const ok = donneesEnregistreur();
    await transaction(pool, (c) =>
      demanderMiseAJour(c, ctx(), moteur(), app.applicationId, {
        source: { image: images['v3']?.ref },
        migration: { id: 'm1', compatiblePrecedente: true },
      }),
    );
    await jouer(moteur({ donnees: ok.porte }));
    expect(ok.appels.map((a) => a.split(':')[0])).toEqual(['sauvegarder', 'migrer']);
    expect(await imageActive()).toBe(images['v3']?.ref);
    const v = (
      await pool.query<{ sauvegarde_id: string; migration_jouee: string }>(
        "SELECT sauvegarde_id, migration_jouee FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'",
        [app.applicationId],
      )
    ).rows[0];
    expect(v?.sauvegarde_id).toMatch(/^sauv-/);
    expect(v?.migration_jouee).toBe('m1');
  }, 900_000);

  const action = async (a: Parameters<typeof demanderAction>[3], nomSaisi?: string, m = moteur()): Promise<string> => {
    const { tacheId } = await transaction(pool, (c) => demanderAction(c, ctx(), app.applicationId, a, nomSaisi));
    await jouer(m);
    return tacheId;
  };

  it('APP-02 : arrêter, démarrer, redémarrer, désactiver, activer — états de la machine, instances et route', async () => {
    expect(await etatTache(await action('arreter'))).toBe('REUSSIE');
    expect(await etatApp(app.applicationId)).toBe('ARRETEE');
    expect(pods(app.ns).filter((p) => p.phase === 'Running' || p.phase === 'Pending')).toHaveLength(0);
    expect(await etatTache(await action('demarrer'))).toBe('REUSSIE');
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    const avant = pods(app.ns)
      .map((p) => p.nom)
      .sort();
    expect(avant).toHaveLength(2);
    expect(await etatTache(await action('redemarrer'))).toBe('REUSSIE');
    const apres = pods(app.ns)
      .map((p) => p.nom)
      .sort();
    expect(apres).toHaveLength(2);
    expect(
      apres.some((n) => avant.includes(n)),
      'toutes les instances ont été relancées',
    ).toBe(false);
    expect(await etatTache(await action('desactiver'))).toBe('REUSSIE');
    expect(await etatApp(app.applicationId)).toBe('DESACTIVEE');
    expect(await nomsHebergesParApplication(pool)).not.toContain(`${app.nom}.${extension}`);
    expect(await routesPasserelleActives(app.applicationId), 'passerelle : routes retirées').toBe(0);
    expect(pods(app.ns).filter((p) => p.phase === 'Running')).toHaveLength(2);
    expect(await etatTache(await action('activer'))).toBe('REUSSIE');
    expect(await nomsHebergesParApplication(pool)).toContain(`${app.nom}.${extension}`);
    expect(await routesPasserelleActives(app.applicationId), 'passerelle : routes rétablies').toBe(2);
  }, 600_000);

  const replicasDeclares = (): number =>
    Number(kubectl('-n', app.ns, 'get', 'deployment', 'app', '-o', 'jsonpath={.spec.replicas}'));
  const generation = (): number =>
    Number(kubectl('-n', app.ns, 'get', 'deployment', 'app', '-o', 'jsonpath={.metadata.generation}'));
  const enFile = async (): Promise<void> => {
    for (const { id } of (await pool.query<{ id: string }>("SELECT id FROM taches WHERE etat = 'EN_FILE'")).rows)
      await transaction(pool, (c) => transitionner(c, ctx(), id, 'annuler'));
  };

  it('APP-02 : « désactiver » puis « arrêter » en file (essai du vérificateur) — la seconde est refusée, ou refusée avant d’agir si la file est contournée ; jamais EN_SERVICE à 0 instance', async () => {
    await enFile();
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    const t1 = (await transaction(pool, (c) => demanderAction(c, ctx(), app.applicationId, 'desactiver'))).tacheId;
    const e2 = await transaction(pool, (c) => demanderAction(c, ctx(), app.applicationId, 'arreter')).catch(
      (e: unknown) => e,
    );
    expect((e2 as ErreurMetier).code).toBe('OPERATION_IN_PROGRESS');
    await jouer(moteur());
    expect(await etatTache(t1)).toBe('REUSSIE');
    expect(await etatApp(app.applicationId)).toBe('DESACTIVEE');
    // File contournée : l'« arrêter » est joué sur une application désactivée. Il doit être refusé SANS toucher la grappe.
    const gen = generation();
    const t2 = await transaction(pool, (c) =>
      creerTache(c, ctx(), {
        organisationId: org,
        type: TACHE_ACTION,
        ressourceId: app.applicationId,
        parametres: { applicationId: app.applicationId, action: 'arreter' },
      }),
    );
    await jouer(moteur());
    expect(await lireTache(pool, t2, org)).toMatchObject({ etat: 'COMPENSEE', erreurCode: 'TRANSITION_FORBIDDEN' });
    expect(replicasDeclares(), 'aucune instance retirée').toBe(2);
    expect(generation(), 'le déploiement n’a pas été modifié').toBe(gen);
    expect(pods(app.ns).filter((p) => p.phase === 'Running')).toHaveLength(2);
    expect(await etatApp(app.applicationId)).toBe('DESACTIVEE');
    // « activer » : EN_SERVICE avec toutes ses instances (avant : EN_SERVICE à 0 instance).
    expect(await etatTache(await action('activer'))).toBe('REUSSIE');
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    expect(replicasDeclares()).toBe(2);
    expect(await routesPasserelleActives(app.applicationId)).toBe(2);
  }, 600_000);

  it('APP-02 : une action qui échoue après avoir agi sur la grappe est compensée — les instances sont rétablies, l’état reste EN_SERVICE', async () => {
    await enFile();
    const reel = espacesKubernetes(acces);
    let restantes = 4; // les quatre essais de l'étape : l'effet est produit, puis l'acquittement est perdu
    const grappe: PorteEspaces = {
      ...reel,
      appliquer: async (o) => {
        await reel.appliquer(o);
        if (restantes-- > 0) throw new Error('acquittement perdu');
      },
    };
    const { tacheId } = await transaction(pool, (c) => demanderAction(c, ctx(), app.applicationId, 'arreter'));
    await jouer(moteur({ grappe }));
    expect(await etatTache(tacheId)).toBe('COMPENSEE');
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    expect(replicasDeclares(), 'instances rétablies par la compensation').toBe(2);
    expect(await attendrePret(reel, app.ns.slice(2), await imageActive(), 120_000)).toBe('pret');
    expect(pods(app.ns).filter((p) => p.phase === 'Running')).toHaveLength(2);
  }, 600_000);

  it('APP-06 : un retour arrière juste après un dépassement de délai n’est pas déclaré « échec » (condition périmée) — la version saine devient prête', async () => {
    const reel = espacesKubernetes(acces);
    const id = app.ns.slice(2);
    const manifesteApp = (
      await pool.query<{ manifeste: Manifeste }>('SELECT manifeste FROM applications WHERE id = $1', [
        app.applicationId,
      ])
    ).rows[0]?.manifeste as Manifeste;
    const bonne = await imageActive();
    const court = { ...moteur().options, delaiProgressionS: 10 };
    await reel.appliquer(objetsCharge(id, manifesteApp, bonne, court));
    expect(await attendrePret(reel, id, bonne, 120_000)).toBe('pret');
    const mesures: string[] = [];
    for (let essai = 1; essai <= 3; essai++) {
      // Mauvaise version : Kubernetes renonce après 10 s (ProgressDeadlineExceeded) — dépassement RÉEL.
      await reel.appliquer(objetsCharge(id, manifesteApp, images['mauvaise']?.ref ?? '', court));
      for (const fin = Date.now() + 90_000; Date.now() < fin; await new Promise((ok) => setTimeout(ok, 1000)))
        if ((await reel.etatDeploiement(app.ns, NOM_CHARGE))?.delaiDepasse === true) break;
      expect((await reel.etatDeploiement(app.ns, NOM_CHARGE))?.delaiDepasse, 'dépassement réel provoqué').toBe(true);
      expect(await attendrePret(reel, id, images['mauvaise']?.ref ?? '', 5_000, 500)).toBe('echec');
      // Retour arrière immédiat vers la version saine : la condition de dépassement est encore là.
      const debut = Date.now();
      await reel.appliquer(objetsCharge(id, manifesteApp, bonne, court));
      const r = await attendrePret(reel, id, bonne, 120_000, 100);
      mesures.push(`essai ${String(essai)} : ${r} en ${String(Date.now() - debut)} ms`);
      expect(r, mesures.join(' ; ')).toBe('pret');
    }
    // On remet les paramètres par défaut du moteur.
    await reel.appliquer(objetsCharge(id, manifesteApp, bonne, moteur().options));
    expect(await attendrePret(reel, id, bonne, 120_000)).toBe('pret');
  }, 900_000);

  it('APP-02 : une action que la machine n’admet pas est refusée (409) ; la suppression exige la saisie du nom', async () => {
    const e1 = await transaction(pool, (c) => demanderAction(c, ctx(), app.applicationId, 'activer')).catch(
      (e: unknown) => e,
    );
    expect((e1 as ErreurMetier).code).toBe('TRANSITION_FORBIDDEN');
    const e2 = await transaction(pool, (c) =>
      demanderAction(c, ctx(), app.applicationId, 'supprimer', 'autre-nom'),
    ).catch((e: unknown) => e);
    expect((e2 as ErreurMetier).code).toBe('NAME_CONFIRMATION_REQUIRED');
  });

  it('APP-02 : suppression — sans sauvegarde finale rien n’est supprimé ; avec elle : instances arrêtées, nom en rétention, données CONSERVÉES, purge refusée avant 30 jours puis espace détruit', async () => {
    expect((await lireTache(pool, await action('supprimer', app.nom), org)).erreurCode).toBe('DATA_SERVICE_ABSENT');
    expect(await etatApp(app.applicationId)).toBe('EN_SERVICE');
    expect(pods(app.ns).filter((p) => p.phase === 'Running')).toHaveLength(2);
    const d = donneesEnregistreur();
    expect(await etatTache(await action('supprimer', app.nom, moteur({ donnees: d.porte })))).toBe('REUSSIE');
    expect(d.appels.map((a) => a.split(':')[0])).toEqual(['finale']);
    expect(await etatApp(app.applicationId)).toBe('RETENTION');
    expect(await etatNom(app.nom)).toBe('RETENTION');
    expect(existeEspace(app.ns)).toBe(true);
    expect(pods(app.ns).filter((p) => p.phase === 'Running')).toHaveLength(0);
    expect(await nomsHebergesParApplication(pool)).not.toContain(`${app.nom}.${extension}`);
    const refus = await purgerApplication(moteur(), ctx(), app.applicationId).catch((e: unknown) => e);
    expect((refus as ErreurMetier).code).toBe('GUARD_REFUSED');
    expect(existeEspace(app.ns)).toBe(true);
    await purgerApplication(
      moteur({ maintenant: () => new Date(Date.now() + 31 * 86_400_000) }),
      ctx(),
      app.applicationId,
    );
    expect(existeEspace(app.ns)).toBe(false);
    expect(await etatApp(app.applicationId)).toBe('SUPPRIMEE');
  }, 600_000);
});

/**
 * « Processus mort » : exécute la vraie tâche sur la vraie grappe dans son propre pool (connexions étiquetées), puis
 * se fige en pleine étape sans jamais finir. `tuer()` coupe ses connexions comme le ferait la mort du processus.
 */
function processusFige(
  m: Moteur,
  appName: string,
  f: { echecsApresAppliquer?: number; figerApres: 'appliquer' | 'supprimerEspace' },
): { fige: () => boolean; tuer: () => Promise<void> } {
  const cs = new URL(pool.options.connectionString ?? '');
  cs.searchParams.set('application_name', appName);
  const zombie = creerPool(cs.toString());
  const reel = m.grappe;
  let figee = false;
  let appels = 0;
  const figer = (): Promise<never> => {
    figee = true;
    return new Promise<never>(() => undefined);
  };
  const grappe: PorteEspaces = {
    ...reel,
    appliquer: async (...a: Parameters<PorteEspaces['appliquer']>) => {
      await reel.appliquer(...a);
      if (++appels <= (f.echecsApresAppliquer ?? 0)) throw new Error('panne passagère après effet');
      if (f.figerApres === 'appliquer') return figer();
    },
    supprimerEspace: async (...a: Parameters<PorteEspaces['supprimerEspace']>) => {
      if (f.figerApres === 'supprimerEspace') return figer();
      return reel.supprimerEspace(...a);
    },
  };
  void executerSuivante(zombie, executantsApplications({ ...m, pool: zombie, grappe })).catch(() => undefined);
  return {
    fige: () => figee,
    tuer: async () => {
      await api.proprietaire.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1',
        [appName],
      );
    },
  };
}
const attendreCondition = async (cond: () => boolean | Promise<boolean>, ms: number): Promise<void> => {
  for (const fin = Date.now() + ms; Date.now() < fin; await new Promise((ok) => setTimeout(ok, 500)))
    if (await cond()) return;
  throw new Error('condition jamais remplie');
};

describe('APP-01 — arrêt brutal de l’exécutant : reprise au redémarrage, zéro reliquat', () => {
  it('APP-01 : exécutant mort après avoir créé l’espace — la tâche orpheline reprend et l’application est EN_SERVICE, un seul espace, un seul déploiement', async () => {
    const d = await demander(nouveauNom(), images['v1']?.ref ?? '');
    const z = processusFige(moteur(), `${AGENT}-zombie-reprise`, { figerApres: 'appliquer' });
    await attendreCondition(() => z.fige(), 120_000);
    expect(existeEspace(d.ns), 'l’espace a bien été créé avant la mort').toBe(true);
    expect(await etatTache(d.tacheId)).toBe('EN_COURS');
    // Tant que le processus vit, sa tâche n'est pas reprise.
    expect(await reprendreOrphelines(pool, executantsApplications(moteur()))).toEqual([]);
    await z.tuer();
    await attendreCondition(
      async () => (await reprendreOrphelines(pool, executantsApplications(moteur()))).includes(d.tacheId),
      120_000,
    );
    expect(await lireTache(pool, d.tacheId, org)).toMatchObject({ etat: 'REUSSIE', erreurCode: 'TASK_ORPHANED' });
    expect(await etatApp(d.applicationId)).toBe('EN_SERVICE');
    expect(
      (await pool.query("SELECT 1 FROM deploiements WHERE application_id = $1 AND etat = 'ACTIF'", [d.applicationId]))
        .rowCount,
    ).toBe(1);
    expect(pods(d.ns).filter((p) => p.phase === 'Running')).toHaveLength(2);
  }, 600_000);

  it('APP-01 : exécutant mort EN PLEINE COMPENSATION — la compensation est rejouée, zéro reliquat', async () => {
    const d = await demander(nouveauNom(), images['v1']?.ref ?? '');
    const z = processusFige(moteur(), `${AGENT}-zombie-compensation`, {
      echecsApresAppliquer: REPRISES_MAX,
      figerApres: 'supprimerEspace',
    });
    await attendreCondition(() => z.fige(), 300_000);
    expect(existeEspace(d.ns), 'reliquat réel au moment de la mort').toBe(true);
    expect(await etatTache(d.tacheId)).toBe('COMPENSATION');
    await z.tuer();
    await attendreCondition(
      async () => (await reprendreOrphelines(pool, executantsApplications(moteur()))).includes(d.tacheId),
      300_000,
    );
    expect(await etatTache(d.tacheId)).toBe('COMPENSEE');
    await exigerZeroReliquat(d);
  }, 900_000);
});

describe('APP-01 — création de bout en bout par l’API, image tirée du registre interne, en moins de 5 minutes', () => {
  const dockerfileAlpine = `FROM mirror.gcr.io/library/alpine:3.22\nRUN mkdir /www && echo ok > /www/ok && chown -R 65532 /www\nUSER 65532\nCMD ["httpd","-f","-p","8080","-h","/www"]\n`;
  const certs = `/var/lib/rancher/k3s/agent/etc/containerd/certs.d/${REG}`;
  const reseau = `k3d-${GRAPPE}`;
  const nsPasserelle = `${AGENT}-passerelle`;
  const nsEtranger = `${AGENT}-etranger`;
  const dossiersBase: string[] = [];
  let arreter: (() => Promise<void>) | undefined;
  afterAll(async () => {
    if (arreter !== undefined) await arreter();
    for (const n of noeuds()) spawnSync('docker', ['exec', n, 'rm', '-rf', certs]);
    for (const ns of [nsPasserelle, nsEtranger])
      kubectlSoft('delete', 'namespace', ns, '--ignore-not-found', '--wait=false');
    for (const d of dossiersBase) rmSync(d, { recursive: true, force: true });
  }, 120_000);

  const sonde = (ns: string, amont: string): { statut: number | null; sortie: string } =>
    kubectlSoft('-n', ns, 'exec', 'sonde', '--', 'wget', '-q', '-T', '5', '-O', '-', `http://${amont}/ok`);

  it('APP-01 : POST /applications → EN_SERVICE, puis réponse HTTP par la passerelle ; durée < 5 min ; le namespace non étiqueté « passerelle » n’atteint pas l’application', async () => {
    // Outillage d'essai (hors mesure) : le registre est joignable des nœuds, et l'image n'y est PAS préchargée.
    // Le Zot est sur le réseau Docker de la grappe (nom résolu par les nœuds) ; les nœuds ne lui font confiance que par
    // l'autorité d'essai, posée ici comme le ferait l'inscription d'un nœud (hosts.toml de containerd).
    const hosts = `server = "https://${REG}"\n[host."https://${REG}"]\n  capabilities = ["pull", "resolve"]\n  ca = "${certs}/ca.crt"\n`;
    for (const n of noeuds()) {
      execFileSync('docker', ['exec', '-i', n, 'sh', '-c', `mkdir -p '${certs}' && cat > '${certs}/ca.crt'`], {
        input: zot.ca,
      });
      execFileSync('docker', ['exec', '-i', n, 'sh', '-c', `cat > '${certs}/hosts.toml'`], { input: hosts });
    }
    const depot = `${orgIdent}/bout-en-bout`;
    const digest = construireEtPousserTls(zot, depot, 'v1', dockerfileAlpine);
    await signerImageTls(zot, depot, digest, cle.privee);
    for (const n of noeuds())
      expect(docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'ls'), `${n} : image préchargée`).not.toContain(digest);
    // Analyse réelle hors ligne : base locale sans faille applicable au paquet musl du SBOM de cette image.
    const sbom = await sbomSyft(join(R, '.outils/bin/syft'), false).produire(`${zot.adresse}/${depot}@${digest}`);
    const musl = (JSON.parse(sbom.contenu) as { components: { purl?: string }[] }).components
      .map((x) => /^pkg:apk\/alpine\/([^@?]+)@([^?]+)\?.*distro=(?:alpine-)?(\d+\.\d+)/.exec(x.purl ?? ''))
      .find((m) => m !== null && m[1] === 'musl');
    expect(musl, 'paquet musl dans le SBOM').toBeTruthy();
    const dossierBase = mkdtempSync(join(tmpdir(), `${AGENT}-osv-`));
    dossiersBase.push(dossierBase);
    mkdirSync(join(dossierBase, 'osv-scalibr', 'Alpine'), { recursive: true });
    const avis = {
      id: 'TEST-E2E-0001',
      modified: '2026-01-01T00:00:00Z',
      published: '2026-01-01T00:00:00Z',
      summary: 'faille de test, corrigée avant la version présente',
      affected: [
        {
          package: { ecosystem: `Alpine:v${musl?.[3] ?? ''}`, name: 'musl' },
          ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '0.0.1-r0' }] }],
        },
      ],
    };
    const fichier = join(dossierBase, 'osv-scalibr', 'Alpine', 'all.zip');
    writeFileSync(fichier, zipStocke({ 'TEST-E2E-0001.json': JSON.stringify(avis) }));
    utimesSync(fichier, new Date(), new Date());
    const m = moteur({
      chaine: chaine({
        analyse: analyseOsvHorsLigne({ binaire: join(R, '.outils/bin/osv-scanner'), dossierBase, ageMaxJours: 30 }),
      }),
    });
    (api.config as { moteur?: Moteur }).moteur = m;
    // Une « passerelle » d'essai (pod d'un espace étiqueté) et un étranger (même pod, espace non étiqueté).
    const pod = `apiVersion: v1
kind: Namespace
metadata: { name: ${nsPasserelle}, labels: { souverain.internal/role: passerelle } }
---
apiVersion: v1
kind: Namespace
metadata: { name: ${nsEtranger} }
`;
    expect(appliquerYaml(pod).statut).toBe(0);
    const imageSonde = images['v1']?.ref ?? '';
    for (const ns of [nsPasserelle, nsEtranger])
      expect(
        appliquerYaml(`apiVersion: v1
kind: Pod
metadata: { name: sonde, namespace: ${ns} }
spec:
  containers:
    - name: sonde
      image: ${imageSonde}
      command: ["sleep", "1800"]
      securityContext: { runAsNonRoot: true, runAsUser: 65532, allowPrivilegeEscalation: false, capabilities: { drop: [ALL] }, seccompProfile: { type: RuntimeDefault } }
`).statut,
      ).toBe(0);
    kubectl('-n', nsPasserelle, 'wait', '--for=condition=Ready', 'pod/sonde', '--timeout=120s');
    kubectl('-n', nsEtranger, 'wait', '--for=condition=Ready', 'pod/sonde', '--timeout=120s');

    // Mesure : de la demande à la première réponse HTTP par la route de la passerelle.
    const erreurs: unknown[] = [];
    arreter = demarrerExecutant(pool, executantsApplications(m), (e) => erreurs.push(e), 250);
    const nom = nouveauNom();
    const debut = Date.now();
    const r = await requete(api.serveur, 'POST', '/api/v1/applications', {
      jeton: loc.jeton,
      corps: { organisationId: org, manifeste: manifeste(nom, `${REG}/${depot}@${digest}`) },
    });
    expect(r.statut).toBe(202);
    const applicationId = String(r.corps['ressourceId']);
    aNettoyer.push(
      espaceDe(
        (
          await pool.query<{ identifiant_technique: string }>(
            'SELECT identifiant_technique FROM applications WHERE id = $1',
            [applicationId],
          )
        ).rows[0]?.identifiant_technique ?? '',
      ),
    );
    await attendreCondition(async () => (await etatApp(applicationId)) === 'EN_SERVICE', 300_000).catch(
      async (e: unknown) => {
        // Diagnostic : état de l'application, tâches, évènements et pods de l'espace.
        const t = await pool.query('SELECT type, etat, erreur_code FROM taches ORDER BY cree_le DESC LIMIT 3');
        const ns = espaceDe(
          (
            await pool.query<{ identifiant_technique: string }>(
              'SELECT identifiant_technique FROM applications WHERE id = $1',
              [applicationId],
            )
          ).rows[0]?.identifiant_technique ?? '',
        );
        throw new Error(
          `${String(e)} état=${await etatApp(applicationId)} tâches=${JSON.stringify(t.rows)}\n${kubectlSoft(
            '-n',
            ns,
            'get',
            'pods,events',
          ).sortie.slice(-2500)}`,
          { cause: e },
        );
      },
    );
    const amont =
      (
        await pool.query<{ amont: string }>('SELECT amont FROM routes_passerelle WHERE application_id = $1 AND actif', [
          applicationId,
        ])
      ).rows[0]?.amont ?? '';
    expect(amont, 'route de la passerelle').not.toBe('');
    let reponse = '';
    await attendreCondition(
      () => {
        const s = sonde(nsPasserelle, amont);
        reponse = s.sortie.trim();
        return s.statut === 0;
      },
      300_000 - (Date.now() - debut),
    );
    const duree = Date.now() - debut;
    expect(reponse).toBe('ok');
    expect(duree, `création → réponse HTTP : ${String(duree)} ms`).toBeLessThan(300_000);
    expect(erreurs).toEqual([]);
    // Image tirée du registre interne par les nœuds (non préchargée) : l'empreinte est maintenant présente.
    expect(noeuds().some((n) => docker('exec', n, 'ctr', '-n', 'k8s.io', 'images', 'ls').includes(digest))).toBe(true);
    // Témoin négatif : un espace qui n'est pas étiqueté « passerelle » ne joint pas l'application (NetworkPolicy).
    expect(sonde(nsEtranger, amont).statut).not.toBe(0);
  }, 600_000);
});
