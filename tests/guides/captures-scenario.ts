/**
 * Scénario des captures d'écran des guides d'utilisation (docs/guides/utilisateur/). Ce fichier n'est PAS un test de la suite
 * (pas de suffixe `.test.ts`) : `docs/guides/utilisateur/captures/generer.mjs` l'exécute avec vitest, sur l'API RÉELLE
 * (PostgreSQL et Valkey réels), le panneau de production construit et Chromium réel, comme les essais de tests/e2e. Les données
 * sont fictives et neutres (organisation « Association Exemple », applications d'exemple, adresses de documentation) ; aucun
 * secret réel : les jetons sont créés pour l'occasion dans une base d'essai jetable et ne figurent sur aucune image.
 * Les interrupteurs qui n'existent pas encore dans l'interface (hors connexion au déploiement) sont repérés par le LIBELLÉ du
 * catalogue (apps/web/src/messages.ts), jamais par une position : tant que le libellé n'existe pas, la capture est omise et dite.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserContext, Page } from 'playwright-core';
import { PORTEES } from '../../apps/api/src/domaine/jetons-api.js';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { sauvegarder, type MoteurSauvegardes } from '../../apps/api/src/domaine/sauvegardes.js';
import {
  cleArchive,
  executantsApplications,
  type Moteur,
  type PorteStatique,
} from '../../apps/api/src/domaine/applications.js';
import type { AnalyseurAntivirus } from '../../apps/api/src/domaine/antivirus.js';
import type { AnalyseurFlux } from '../../apps/api/src/domaine/analyse-flux.js';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import type { PorteDonnees, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import type { DepotQuarantaine } from '../../apps/api/src/domaine/envoi-presigne.js';
import { REGLAGES_DEPOT_DEFAUT } from '../../apps/api/src/domaine/limites-depot.js';
import { JournalRecent } from '../../apps/api/src/domaine/diagnostic-sources.js';
import type { PorteSites } from '../../apps/api/src/domaine/site-statique.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';
import { definirReglagesMaintenance } from '../../apps/api/src/http/maintenance.js';
import { EXECUTANTS } from '../../apps/api/src/principal.js';
import { autoriserExtensions } from '../integration/liste-signee.js';
import { DepotMemoire, genererCles, octets, SourceMemoire, SourcesMemoire } from '../integration/sauvegardes-banc.js';
import { chaineEssai } from '../securite/pki-outils.js';
import { clamdDouble } from '../sites/outils-site.js';
import { StockageMemoire } from '../sources/outils-stockage.js';
import { demarrerConsole, type Console, type RoleEssai } from '../e2e/console-banc.js';

const RACINE = new URL('../../', import.meta.url).pathname;
const SORTIE = process.env['CAPTURES_SORTIE'] ?? join(RACINE, 'docs/guides/utilisateur/captures');
const EXTENSION = 'exemple';
const HOTE_STOCKAGE = 'stockage.exemple.invalid';
const LARGEUR = 1180;
const HAUTEUR = 820;

/** Captures prises (nom → taille), écrites en fin de séance pour que le script les rapporte. */
const prises: string[] = [];
/** Captures omises, avec la raison : jamais déclarées réussies. */
const omises: string[] = [];

let c: Console;
let double: Awaited<ReturnType<typeof clamdDouble>>;
let analyseur: AnalyseurAntivirus;
const quarantaineObjets = new Map<string, Uint8Array>();
const publie = new Map<string, Map<string, Uint8Array>>();

/** Stockage des dépôts de code : les URL de parts désignent un hôte fictif, intercepté par le navigateur (PUT présigné). */
class StockageCapture extends StockageMemoire {
  override urlPart(_cle: string, uploadId: string, numero: number): string {
    return `https://${HOTE_STOCKAGE}/${uploadId}/${String(numero)}`;
  }
}
const stockage = new StockageCapture();
const saine: AnalyseurFlux = {
  ouvrir: () => ({
    ecrire: () => Promise.resolve(),
    terminer: () => Promise.resolve({ etat: 'sain' as const }),
    annuler: () => undefined,
  }),
};
const quarantaine: DepotQuarantaine = {
  deposer: (k, o) => {
    quarantaineObjets.set(k, o);
    return Promise.resolve();
  },
  lire: (k) => Promise.resolve(quarantaineObjets.get(k) ?? null),
  taille: (k) => Promise.resolve(quarantaineObjets.get(k)?.length ?? null),
  supprimer: (k) => {
    quarantaineObjets.delete(k);
    return Promise.resolve();
  },
};
const sites: PorteSites = {
  preparer: (s) => {
    publie.set(s, publie.get(s) ?? new Map<string, Uint8Array>());
    return Promise.resolve();
  },
  deposer: (s, chemin, o) => {
    publie.get(s)?.set(chemin, o);
    return Promise.resolve();
  },
  lister: (s) =>
    Promise.resolve(
      [...(publie.get(s) ?? new Map<string, Uint8Array>())].map(([chemin, o]) => ({ chemin, taille: o.length })),
    ),
  lire: (s, k) => Promise.resolve(publie.get(s)?.get(k) ?? null),
  retirer: (s, k) => {
    publie.get(s)?.delete(k);
    return Promise.resolve();
  },
  detruire: (s) => {
    publie.delete(s);
    return Promise.resolve();
  },
  amont: (s) => Promise.resolve({ amont: '192.0.2.10:3902', hote: `s-${s}.web.exemple.invalid` }),
};
const espaces: PorteEspaces = {
  appliquer: () => Promise.resolve(),
  supprimer: () => Promise.resolve(),
  supprimerEspace: () => Promise.resolve(),
  espaceExiste: () => Promise.resolve(false),
  etatDeploiement: () => Promise.resolve(undefined),
  adresseService: () => Promise.resolve(undefined),
};
const donnees: PorteDonnees = {
  sauvegarder: () => Promise.resolve({ id: 'sauvegarde-exemple' }),
  sauvegardeFinale: () => Promise.resolve({ id: 'sauvegarde-exemple' }),
  migrer: () => Promise.reject(new Error('un site statique n’a pas de base')),
};
const statique: PorteStatique = {
  sites,
  quarantaine,
  analyseur: { analyser: (o) => analyseur.analyser(o) },
  limites: { tailleMax: 200_000, fichiersMax: 100, fichierMax: 100_000, totalMax: 1_000_000, rapportMax: 100 },
  acces: {
    base: `https://${HOTE_STOCKAGE}`,
    region: 'souverain',
    compartimentQuarantaine: 'quarantaine-sites',
    cleQuarantaine: { id: 'GK00000000000000000000000000', secret: 'a'.repeat(64) },
  },
};
const moteur: Moteur = {
  get pool() {
    return c.b.pool;
  },
  grappe: espaces,
  chaine: {} as ChaineConstruction,
  registreInterne: 'registre.exemple.invalid:5000',
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace: readFileSync(join(RACINE, 'infra/platform/admission/espace-locataire.yaml'), 'utf8'),
  options: { bancSansGvisor: true },
  statique,
  donnees,
};

const cles = genererCles();
const depotSauvegardes = new DepotMemoire();
const sourcesSauvegardes = new SourcesMemoire();
let moteurSauvegardes: MoteurSauvegardes;
const CHAINE = chaineEssai([EXTENSION]);

/** Contexte navigateur à définition double (captures lisibles) ; tout hôte autre que l'origine et le stockage fictif est refusé. */
async function ouvrir(role: RoleEssai, hash: string, chemin = '/'): Promise<Page> {
  await c.b.viderDebit();
  const contexte: BrowserContext = await c.navigateur.newContext({
    locale: 'fr-FR',
    viewport: { width: LARGEUR, height: HAUTEUR },
    deviceScaleFactor: 2,
  });
  await contexte.addCookies([{ name: 'essai-role', value: role, url: c.origine }]);
  const hote = new URL(c.origine).host;
  await contexte.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.host === hote || u.protocol === 'data:' || u.protocol === 'blob:') return route.continue();
    return route.abort();
  });
  const page = await contexte.newPage();
  await page.goto(`${c.origine}${chemin}${hash}`);
  return page;
}

async function capturer(page: Page, nom: string, plein = true): Promise<void> {
  mkdirSync(SORTIE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SORTIE, `${nom}.png`), fullPage: plein });
  prises.push(nom);
}

/** Libellés du catalogue (apps/web/src) qui parlent du hors connexion : l'interrupteur de h47 apparaît ici dès qu'il existe. */
function libellesHorsConnexion(): string[] {
  const dossiers = ['apps/web/src/messages.ts', 'apps/web/src/portail/messages.ts', 'apps/web/src/console/messages.ts'];
  const trouves: string[] = [];
  for (const f of dossiers) {
    const texte = readFileSync(join(RACINE, f), 'utf8');
    for (const m of texte.matchAll(/'([\w.]+)':\s*'((?:[^'\\\n]|\\.)*)'/g)) {
      const cle = m[1] ?? '';
      const valeur = (m[2] ?? '').replaceAll(/\\(.)/g, '$1');
      if (/hors[ _.-]?connexion|offline|sans internet/i.test(`${cle} ${valeur}`)) trouves.push(valeur);
    }
  }
  return trouves;
}

const neutre = (page: Page): Promise<void> => page.evaluate(() => document.fonts.ready.then(() => undefined));

async function locataireExemple(): Promise<{ organisationId: string; utilisateurId: string; jeton: string }> {
  const cree = await c.api('super_administrateur', 'POST', '/api/v1/organizations', {
    nom: 'Association Exemple',
    identifiant: 'association-exemple',
  });
  expect(cree.statut, JSON.stringify(cree.corps)).toBe(201);
  const organisationId = String(cree.corps['id']);
  const utilisateurId = await transaction(c.b.pool, async (x) => {
    const ident = `exemple-${randomBytes(4).toString('hex')}`;
    const u = await x.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'locataires') RETURNING id",
      [ident],
    );
    const id = u.rows[0]?.id ?? '';
    await enregistrerEvenement(x, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'guides',
    });
    await x.query("INSERT INTO appartenances (utilisateur_id, organisation_id, role) VALUES ($1, $2, 'proprietaire')", [
      id,
      organisationId,
    ]);
    return id;
  });
  const l = { organisationId, utilisateurId, jeton: '' };
  return { ...l, jeton: await c.b.jetonDe(l, PORTEES) };
}

/** Une application d'exemple : nom neutre, adresse de documentation, état voulu ; l'événement de création est écrit avec elle. */
async function applicationExemple(
  organisationId: string,
  nom: string,
  classe: 'statique' | 'bronze',
  etat: string,
): Promise<string> {
  return transaction(c.b.pool, async (x) => {
    const ident = `exemple-${randomBytes(4).toString('hex')}`;
    const u = await x.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [ident],
    );
    const uid = u.rows[0]?.id ?? '';
    await enregistrerEvenement(x, {
      agregatType: 'utilisateur',
      agregatId: uid,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: ident,
    });
    const ext = await x.query<{ id: string }>('SELECT id FROM extensions WHERE nom = $1', [EXTENSION]);
    const { reserver } = await import('../../apps/api/src/domaine/noms.js');
    const n = await reserver(
      x,
      { auteur: 'essai:guides', correlation: ident },
      `app${randomBytes(3).toString('hex')}`,
      ext.rows[0]?.id ?? '',
    );
    const ins = await x.query<{ id: string }>(
      `INSERT INTO applications (organisation_id, nom_id, identifiant_technique, nom, domaine, classe, etat, manifeste)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '{}') RETURNING id`,
      [organisationId, n.id, `${nom}-${randomBytes(4).toString('hex')}`, nom, `${nom}.${EXTENSION}`, classe, etat],
    );
    const id = ins.rows[0]?.id ?? '';
    await enregistrerEvenement(x, {
      agregatType: 'application',
      agregatId: id,
      version: 1,
      type: 'application.brouillon',
      donnees: {},
      correlation: ident,
      organisationId,
    });
    return id;
  });
}

beforeAll(async () => {
  double = await clamdDouble();
  analyseur = new AnalyseurClamd({ hote: '127.0.0.1', port: double.port, delaiMs: 3000 });
  c = await demarrerConsole('captures-guides', {
    executants: { ...EXECUTANTS, ...executantsApplications(moteur) },
    config: {
      moteur,
      chainePubliee: CHAINE.chaine,
      depotsSources: {
        depots: { stockage, reglages: { ...REGLAGES_DEPOT_DEFAUT, partOctets: 5 * 1024 * 1024 }, analyseur: saine },
      },
    },
  });
  await autoriserExtensions(c.b.pool, [EXTENSION]);
  expect((await c.api('super_administrateur', 'POST', '/api/v1/extensions', { nom: EXTENSION })).statut).toBe(201);
  moteurSauvegardes = {
    pool: c.b.pool,
    depot: depotSauvegardes,
    chiffreur: new ChiffreurAge(),
    destinataire: cles.destinataire,
    identite: () => Promise.resolve(cles.identite),
    sources: sourcesSauvegardes,
    maintenant: () => new Date(),
  };
  (c.b.config as { sauvegardes?: MoteurSauvegardes }).sauvegardes = moteurSauvegardes;
  definirReglagesMaintenance({
    versions: { api: '1.0.0', panneau: '1.0.0' },
    journalRecent: new JournalRecent(),
    redemarrage: {
      services: [
        { nom: 'passerelle', description: 'Passerelle d’entrée des sites' },
        { nom: 'api', description: 'Interface de programmation de la plateforme' },
      ],
      redemarrer: () => Promise.resolve(),
    },
  });
  // Le stockage fictif reçoit les PUT présignés : parts de dépôt de code ou archive de site statique.
}, 300_000);

afterAll(async () => {
  definirReglagesMaintenance({});
  CHAINE.nettoyer();
  await c.fermer();
  await double.arreter();
  mkdirSync(SORTIE, { recursive: true });
  writeFileSync(
    join(SORTIE, 'captures.json'),
    `${JSON.stringify({ prises: [...new Set(prises)].sort(), omises }, null, 2)}\n`,
  );
}, 60_000);

/** Reçoit les PUT présignés du navigateur : dépose la part (dépôt de code) ou l'archive (site statique). */
async function brancherStockage(
  page: Page,
  tenir?: { debloquer: () => void; attente: Promise<void>; vu: () => void },
): Promise<void> {
  const origine = c.origine;
  await page.route(`https://${HOTE_STOCKAGE}/**`, async (route) => {
    const req = route.request();
    const cors = {
      'access-control-allow-origin': origine,
      'access-control-allow-methods': 'PUT, OPTIONS',
      'access-control-allow-headers': 'content-type',
    };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const corps = req.postDataBuffer() ?? Buffer.alloc(0);
    const chemin = new URL(req.url()).pathname.split('/').filter((s) => s !== '');
    if (tenir !== undefined && chemin.length === 2) {
      tenir.vu();
      await tenir.attente;
    }
    if (chemin.length === 2) {
      stockage.deposerPart(chemin[0] ?? '', Number(chemin[1]), corps);
    } else {
      // Archive d'un site statique : clé de quarantaine désignée par l'empreinte, comme Garage derrière l'URL présignée.
      const sha = chemin.pop() ?? '';
      quarantaineObjets.set(cleArchive(sha), new Uint8Array(corps));
    }
    return route.fulfill({ status: 200, headers: cors, body: '' });
  });
}

const zipSite = (): { zip: Buffer; sha: string } => {
  const zip = construireArchive([
    { chemin: 'index.html', octets: Buffer.from('<!doctype html><title>Site d’exemple</title><h1>Bonjour</h1>') },
    { chemin: 'style.css', octets: Buffer.from('body{font-family:sans-serif}') },
    { chemin: 'images/logo.txt', octets: Buffer.from('logo') },
  ]);
  return { zip, sha: createHash('sha256').update(zip).digest('hex') };
};

describe('Captures des guides d’utilisation', () => {
  it('portail locataire : accueil, applications, publication d’un site statique, dépôt de code, base, sauvegardes, données', async () => {
    const l = await locataireExemple();
    await applicationExemple(l.organisationId, 'site-vitrine', 'statique', 'EN_SERVICE');
    await applicationExemple(l.organisationId, 'boutique-en-ligne', 'bronze', 'EN_SERVICE');
    await applicationExemple(l.organisationId, 'agenda-du-club', 'bronze', 'BROUILLON');

    const page = await ouvrir('support', '#/applications', '/portail.html');
    await page.waitForSelector('#acces-org');
    // L'accueil montre des valeurs de DOCUMENTATION : les vraies sont saisies ensuite, hors capture.
    await page.fill('#acces-org', '00000000-0000-4000-8000-000000000000');
    await page.fill('#acces-jeton', 'snk_exemple_non_reel');
    await neutre(page);
    await capturer(page, 'portail-01-accueil', false);
    await page.fill('#acces-org', l.organisationId);
    await page.fill('#acces-jeton', l.jeton);
    await page.click('button:text("Ouvrir")');
    await page.getByRole('heading', { name: 'Applications' }).waitFor({ timeout: 20_000 });
    await page
      .locator('tr', { has: page.locator('th', { hasText: 'boutique-en-ligne' }) })
      .waitFor({ timeout: 20_000 });
    await neutre(page);
    await capturer(page, 'portail-02-applications');

    // Site statique : Applications → « Publier un site par archive ».
    const a = zipSite();
    await brancherStockage(page);
    await page.setInputFiles('#pub-fichier', { name: 'mon-site.zip', mimeType: 'application/zip', buffer: a.zip });
    await capturer(page, 'portail-03-publier-choix');
    await page.click('button:text("1. Déposer en quarantaine")');
    await expect.poll(() => quarantaineObjets.has(cleArchive(a.sha)), { timeout: 15_000 }).toBe(true);
    await page.click('button:text("2. Contrôler l’archive")');
    await page.getByRole('status').filter({ hasText: 'Archive vérifiée : 3 fichier(s)' }).waitFor({ timeout: 30_000 });
    await page.fill('#pub-nom', 'mon-site');
    await page.fill('#pub-ext', EXTENSION);
    await page.fill('#pub-region', 'region-exemple');
    await capturer(page, 'portail-04-publier-controle');
    await page.click('button:text("3. Publier")');
    await page.getByRole('status').filter({ hasText: 'Le site est publié.' }).waitFor({ timeout: 60_000 });
    await capturer(page, 'portail-05-publier-resultat');

    // Dépôt de code (site avec back-end ou base) : onglet « Déposer du code ».
    await page.click('a:text("Déposer du code")');
    await page.getByRole('heading', { name: 'Déposer du code ou une base de données' }).waitFor();
    await page.selectOption('select', { label: 'boutique-en-ligne' });
    const paquetCode = Buffer.from(randomBytes(6 * 1024 * 1024));
    await page.setInputFiles('input[type="file"]:not([webkitdirectory])', {
      name: 'boutique.zip',
      mimeType: 'application/zip',
      buffer: construireArchive([
        { chemin: 'Dockerfile', octets: Buffer.from('FROM scratch\n') },
        { chemin: 'index.js', octets: Buffer.from('// exemple\n') },
        { chemin: 'donnees.bin', octets: paquetCode },
      ]),
    });
    await page.getByText('fichier(s) choisi(s)').waitFor();
    await capturer(page, 'portail-06-depot-choix');

    // Progression : la première part est retenue le temps de la capture.
    let relacher: () => void = () => undefined;
    let vu: () => void = () => undefined;
    const attente = new Promise<void>((ok) => {
      relacher = ok;
    });
    const pris = new Promise<void>((ok) => {
      vu = ok;
    });
    await brancherStockage(page, { debloquer: relacher, attente, vu });
    await page.click('button:text("Déposer")');
    await pris;
    await page.locator('progress').waitFor();
    await capturer(page, 'portail-07-depot-progression', false);
    relacher();
    await page
      .getByRole('status')
      .filter({ hasText: /Dépôt .* vérifié/ })
      .waitFor({ timeout: 60_000 });
    await neutre(page);
    await capturer(page, 'portail-08-depot-verifie');

    // L'interrupteur « hors connexion au déploiement » (h47) : repéré par son libellé du catalogue, sinon capture omise.
    const libelles = libellesHorsConnexion();
    let prise = false;
    for (const lib of libelles) {
      const cible = page
        .getByLabel(lib, { exact: true })
        .or(page.getByRole('checkbox', { name: lib }))
        .or(page.getByRole('switch', { name: lib }));
      if ((await cible.count()) > 0) {
        await cible.first().scrollIntoViewIfNeeded();
        // Activé pour montrer le niveau et les pages ; remis à « désactivé » pour ne pas changer la suite du parcours.
        await cible.first().check();
        await capturer(page, 'portail-09-hors-connexion');
        await cible.first().uncheck();
        prise = true;
        break;
      }
    }
    if (!prise)
      omises.push(
        'portail-09-hors-connexion : l’interrupteur « hors connexion au déploiement » n’existe pas encore dans le portail (agent h47) ; capture à regénérer après sa fusion',
      );

    // Base de données : nature « Base de données », un seul fichier .sql.
    await page.getByLabel('Base de données (export SQL ou dump)').check();
    await page.setInputFiles('input[type="file"]', {
      name: 'export.sql',
      mimeType: 'application/sql',
      buffer: Buffer.from('CREATE TABLE exemple (id integer PRIMARY KEY);\n'),
    });
    await page.getByText('fichier(s) choisi(s)').waitFor();
    await capturer(page, 'portail-10-depot-base');

    // Sauvegardes et données (relevé de consommation).
    const apps = (
      await c.b.proprietaire.query<{ id: string; nom: string }>(
        'SELECT id, nom FROM applications WHERE organisation_id = $1',
        [l.organisationId],
      )
    ).rows;
    const boutique = apps.find((x) => x.nom === 'boutique-en-ligne');
    sourcesSauvegardes.parSujet.set(
      `application:${boutique?.id ?? ''}`,
      new SourceMemoire(new Map([['base_a', octets('donnees-exemple')]])),
    );
    await sauvegarder(moteurSauvegardes, `application:${boutique?.id ?? ''}`, {
      declencheur: 'manuelle',
      auteur: 'essai:guides',
    });
    await page.click('a:text("Sauvegardes")');
    await page.getByRole('heading', { name: 'Sauvegardes' }).waitFor();
    await page
      .selectOption('#sau-app', { label: 'boutique-en-ligne' })
      .catch(async () => page.fill('#sau-app', boutique?.id ?? ''));
    await page.click('button:text("Afficher les sauvegardes")');
    await page.locator('tbody tr').first().waitFor({ timeout: 20_000 });
    await capturer(page, 'portail-11-sauvegardes');
    await c.b.pool.query(
      `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source)
       VALUES ($1, 'boutique-en-ligne', 'trafic', 'octet', 734003200, '2027-05-01T00:00:00Z', '2027-05-01T01:00:00Z', 'exemple')`,
      [l.organisationId],
    );
    await page.click('a:text("Données")');
    await page.fill('#don-depuis', '2027-05-01');
    await page.fill('#don-jusqua', '2027-05-02');
    await page.click('button:text("Afficher le relevé")');
    await page.locator('th', { hasText: 'boutique-en-ligne' }).waitFor({ timeout: 15_000 });
    await capturer(page, 'portail-12-donnees');
    expect(c.externes).toEqual([]);
    await page.context().close();

    // Console : Applications par jeton.
    const p2 = await ouvrir('super_administrateur', '#/applications');
    await p2.fill('#acces-org', l.organisationId);
    await p2.fill('#acces-jeton', l.jeton);
    await p2.click('button:text("Ouvrir")');
    await p2.locator('tr', { has: p2.locator('th', { hasText: 'boutique-en-ligne' }) }).waitFor({ timeout: 20_000 });
    await capturer(p2, 'console-01-applications');
    await p2.context().close();
  }, 280_000);

  it('console : Domaines, Sécurité et audit, Maintenance, Sauvegardes', async () => {
    const page = await ouvrir('super_administrateur', '#/domaines');
    await page.waitForSelector('h1:text("Domaines")');
    for (const etiquette of ['ma-boutique', 'mon-agenda']) {
      await page.selectOption('#dom-client', { label: 'Association Exemple' });
      await page.fill('#dom-etiquette', etiquette);
      await page.selectOption('#dom-ext', EXTENSION);
      await page.click('button:text("Vérifier la disponibilité")');
      await page
        .getByRole('status')
        .filter({ hasText: `${etiquette}.${EXTENSION} est disponible` })
        .waitFor({ timeout: 15_000 });
      await page.click('button:text("Réserver")');
      const ligne = page.locator('tr', { has: page.locator('th', { hasText: `${etiquette}.${EXTENSION}` }) });
      await ligne.waitFor({ timeout: 15_000 });
      await ligne.getByRole('button', { name: 'Attribuer' }).click();
      await ligne.getByRole('button', { name: 'Libérer' }).waitFor({ timeout: 30_000 });
    }
    await capturer(page, 'console-02-domaines');
    await page.context().close();

    const ps = await ouvrir('super_administrateur', '#/securite');
    await ps.waitForSelector('h1:text("Sécurité et audit")');
    await ps.fill('#sec-depuis', '2020-01-01T00:00');
    await ps.click('button:text("Consulter")');
    await ps.locator('tbody tr').first().waitFor({ timeout: 20_000 });
    await ps.click('button:text("Exporter et vérifier la chaîne")');
    await ps.getByRole('status').filter({ hasText: 'Chaîne vérifiée' }).waitFor({ timeout: 30_000 });
    await capturer(ps, 'console-03-securite-audit');
    await ps.context().close();

    const pm = await ouvrir('super_administrateur', '#/maintenance');
    await pm.waitForSelector('h1:text("Maintenance")');
    await pm.getByText('Versions déployées').first().waitFor({ timeout: 20_000 });
    await capturer(pm, 'console-04-maintenance');
    await pm.context().close();

    // Sauvegardes (console) : par identifiant d'application.
    const l = (
      await c.b.proprietaire.query<{ id: string; nom: string }>(
        "SELECT id, nom FROM applications WHERE nom = 'boutique-en-ligne'",
      )
    ).rows[0];
    const psv = await ouvrir('super_administrateur', '#/sauvegardes');
    await psv.waitForSelector('h1:text("Sauvegardes")');
    await psv.fill('#sau-app', l?.id ?? '');
    await psv.click('button:text("Afficher les sauvegardes")');
    await psv.locator('tbody tr').first().waitFor({ timeout: 20_000 });
    await capturer(psv, 'console-05-sauvegardes');
    await psv.context().close();
    expect(c.externes).toEqual([]);
  }, 280_000);

  it('liste des captures', () => {
    const dossier = readdirSync(SORTIE).filter((f) => f.endsWith('.png'));
    expect(dossier.length).toBeGreaterThan(0);
  });
});
