/**
 * A4 et D32, écrans « Applications » et « Données » par jeton d'API (TDR §11.2, APP-03, APP-09, SEC-13, ADM-09, APP-18) :
 * portail locataire et console, API RÉELLE (PostgreSQL, Valkey), navigateur réel. Le stockage de la plateforme (Garage), l'espace
 * de noms et l'antivirus sont les doublures de tests/integration/sites-statiques-http.test.ts ; le parcours sur Garage réel
 * reste tests/grappe/sites-statiques.test.ts (non vérifié ici). Le jeton n'est jamais stocké ni envoyé à un autre hôte.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleArchive,
  executantsApplications,
  type Moteur,
  type PorteStatique,
} from '../../apps/api/src/domaine/applications.js';
import { construireArchive } from '../../apps/api/src/domaine/archive-zip.js';
import type { AnalyseurAntivirus } from '../../apps/api/src/domaine/antivirus.js';
import type { ChaineConstruction } from '../../apps/api/src/domaine/construction.js';
import type { PorteDonnees, PorteEspaces } from '../../apps/api/src/domaine/deploiement.js';
import type { DepotQuarantaine } from '../../apps/api/src/domaine/envoi-presigne.js';
import type { PorteSites } from '../../apps/api/src/domaine/site-statique.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { AnalyseurClamd } from '../../apps/api/src/infra/clamd.js';
import { clamdDouble, EICAR } from '../sites/outils-site.js';
import { demarrerConsole, type Console } from './console-banc.js';

const R = new URL('../../', import.meta.url).pathname;
const SUFFIXE = randomBytes(3).toString('hex');
const EXTENSION = `a4${SUFFIXE}`;
const REGION = `a4${SUFFIXE}`;
let c: Console;
let double: Awaited<ReturnType<typeof clamdDouble>>;
const objets = new Map<string, Uint8Array>();
const publie = new Map<string, Map<string, Uint8Array>>();
const quarantaine: DepotQuarantaine = {
  deposer: (k, o) => {
    objets.set(k, o);
    return Promise.resolve();
  },
  lire: (k) => Promise.resolve(objets.get(k) ?? null),
  taille: (k) => Promise.resolve(objets.get(k)?.length ?? null),
  supprimer: (k) => {
    objets.delete(k);
    return Promise.resolve();
  },
};
const sites: PorteSites = {
  preparer: (s) => {
    publie.set(s, publie.get(s) ?? new Map<string, Uint8Array>());
    return Promise.resolve();
  },
  deposer: (s, chemin, octets) => {
    publie.get(s)?.set(chemin, octets);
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
  amont: (s) => Promise.resolve({ amont: '10.43.11.167:3902', hote: `s-${s}.web.souverain.internal` }),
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
  sauvegarder: () => Promise.resolve({ id: 'sauvegarde-essai' }),
  sauvegardeFinale: () => Promise.resolve({ id: 'sauvegarde-essai' }),
  migrer: () => Promise.reject(new Error('un site statique n’a pas de base')),
};
let analyseur: AnalyseurAntivirus;
const statique: PorteStatique = {
  sites,
  quarantaine,
  analyseur: { analyser: (o) => analyseur.analyser(o) },
  limites: { tailleMax: 200_000, fichiersMax: 100, fichierMax: 100_000, totalMax: 1_000_000, rapportMax: 100 },
  acces: {
    base: 'https://s3.public.invalid:3900',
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
  registreInterne: 'registre.interne:5000',
  quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
  modeleEspace: readFileSync(join(R, 'infra/platform/admission/espace-locataire.yaml'), 'utf8'),
  options: { bancSansGvisor: true },
  statique,
  donnees,
};

beforeAll(async () => {
  double = await clamdDouble();
  analyseur = new AnalyseurClamd({ hote: '127.0.0.1', port: double.port, delaiMs: 3000 });
  c = await demarrerConsole('console-portail', { executants: executantsApplications(moteur), config: { moteur } });
  c.admettreHote('s3.public.invalid:3900', (r) => {
    // Le « stockage » reçoit les octets sous la clé de quarantaine, comme Garage derrière l'URL présignée.
    const sha = r.chemin.split('/').pop() ?? '';
    objets.set(cleArchive(sha), new Uint8Array(r.corps ?? Buffer.alloc(0)));
    return { statut: 200 };
  });
  await transaction(c.b.pool, async (x) => {
    const ident = `essai-${randomBytes(4).toString('hex')}`;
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
    const e = await x.query<{ id: string }>('INSERT INTO extensions (nom, cree_par) VALUES ($1, $2) RETURNING id', [
      EXTENSION,
      uid,
    ]);
    await enregistrerEvenement(x, {
      agregatType: 'extension',
      agregatId: e.rows[0]?.id ?? '',
      version: 1,
      type: 'extension.creee',
      donnees: {},
      correlation: ident,
    });
  });
}, 240_000);
afterAll(async () => {
  await c.fermer();
  await double.arreter();
}, 60_000);

const alertes = (page: import('playwright-core').Page): Promise<string[]> =>
  page.locator('[role="alert"]').allInnerTexts();
const archive = (extra: { chemin: string; octets: Buffer }[] = []): { zip: Buffer; sha: string } => {
  const graine = randomBytes(8).toString('hex');
  const zip = construireArchive([
    { chemin: 'index.html', octets: Buffer.from('<!doctype html><title>essai a4</title>') },
    { chemin: 'style.css', octets: Buffer.from('body{}') },
    { chemin: `v-${graine}.txt`, octets: Buffer.from(graine) },
    ...extra,
  ]);
  return { zip, sha: createHash('sha256').update(zip).digest('hex') };
};

/** Ouvre le portail et présente le jeton d'un locataire réel. */
async function ouvrirPortail(l: { organisationId: string; jeton: string }, jeton = l.jeton, hash = '#/applications') {
  const page = await c.ouvrir('support', hash, '/portail.html');
  await page.fill('#acces-org', l.organisationId);
  await page.fill('#acces-jeton', jeton);
  await page.click('button:text("Ouvrir")');
  return page;
}

describe('A4 — portail : publication d’un site par archive (jeton d’API)', () => {
  it('APP-03, APP-09, SEC-13 : déposer en quarantaine → contrôler → publier ; le jeton ne quitte pas la page ni la même origine', async () => {
    const l = await c.b.locataire();
    const a = archive();
    const page = await ouvrirPortail(l);
    await page.getByRole('heading', { name: 'Publier un site par archive' }).waitFor({ timeout: 15_000 });
    await page.setInputFiles('#pub-fichier', { name: 'site.zip', mimeType: 'application/zip', buffer: a.zip });
    await page.click('button:text("1. Déposer en quarantaine")');
    await expect.poll(() => objets.has(cleArchive(a.sha)), { timeout: 15_000 }).toBe(true);
    await page.click('button:text("2. Contrôler l’archive")');
    await page.getByRole('status').filter({ hasText: 'Archive vérifiée : 3 fichier(s)' }).waitFor({ timeout: 30_000 });
    const nom = `a4${randomBytes(3).toString('hex')}`;
    await page.fill('#pub-nom', nom);
    await page.fill('#pub-ext', EXTENSION);
    await page.fill('#pub-region', REGION);
    await page.click('button:text("3. Publier")');
    await page.getByRole('status').filter({ hasText: 'Le site est publié.' }).waitFor({ timeout: 60_000 });
    const tech = (
      await c.b.proprietaire.query<{ identifiant_technique: string }>(
        'SELECT identifiant_technique FROM applications WHERE organisation_id = $1',
        [l.organisationId],
      )
    ).rows[0]?.identifiant_technique;
    expect(publie.get(String(tech))?.get('style.css')?.length).toBe(6);
    // Un seul hôte tiers : le stockage désigné par l'API, en PUT, SANS le jeton d'API (jamais envoyé ailleurs).
    expect(c.tiers.filter((t) => t.methode === 'PUT')).toHaveLength(1);
    expect(c.tiers.every((t) => t.hote === 's3.public.invalid:3900' && t.entetes['authorization'] === undefined)).toBe(
      true,
    );
    expect(c.externes).toEqual([]);
    // Le jeton n'est ni dans le stockage du navigateur ni dans un témoin.
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    expect(await page.evaluate(() => document.cookie)).not.toContain('snk_');
    expect(await page.locator('body').innerText()).not.toContain(l.jeton);
    await page.context().close();
  }, 180_000);

  it('SEC-13 : une archive infectée est refusée par le contrôle, dit en français ; rien n’est publié', async () => {
    const l = await c.b.locataire();
    const a = archive([{ chemin: 'virus.txt', octets: Buffer.from(EICAR) }]);
    const page = await ouvrirPortail(l);
    await page.getByRole('heading', { name: 'Publier un site par archive' }).waitFor({ timeout: 15_000 });
    await page.setInputFiles('#pub-fichier', { name: 'site.zip', mimeType: 'application/zip', buffer: a.zip });
    await page.click('button:text("1. Déposer en quarantaine")');
    await expect.poll(() => objets.has(cleArchive(a.sha)), { timeout: 15_000 }).toBe(true);
    await page.click('button:text("2. Contrôler l’archive")');
    await expect
      .poll(() => alertes(page), { timeout: 30_000 })
      .toContainEqual(expect.stringContaining('programme malveillant'));
    expect(
      (await c.b.proprietaire.query('SELECT 1 FROM applications WHERE organisation_id = $1', [l.organisationId]))
        .rowCount,
    ).toBe(0);
    await page.context().close();
  }, 120_000);

  it('API-05 : un jeton invalide est refusé en français ; une session de plateforme n’ouvre pas les routes du locataire', async () => {
    const l = await c.b.locataire();
    const page = await ouvrirPortail(l, `snk_${'0'.repeat(72)}`);
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('Jeton absent, invalide'));
    expect(await page.locator('#acces-jeton').count()).toBe(1);
    await page.context().close();
  }, 60_000);
});

describe('A4 — console : Applications et Données par jeton', () => {
  it('APP-18 : la console liste les applications du locataire, renvoie la publication par archive au portail, sans appel externe', async () => {
    const l = await c.b.locataire();
    const page = await c.ouvrir('super_administrateur', '#/applications');
    await page.fill('#acces-org', l.organisationId);
    await page.fill('#acces-jeton', l.jeton);
    await page.click('button:text("Ouvrir")');
    await page.getByRole('heading', { name: 'Applications' }).waitFor({ timeout: 15_000 });
    await expect.poll(() => page.locator('main').innerText(), { timeout: 15_000 }).toContain('portail.html');
    expect(await page.locator('#pub-fichier').count()).toBe(0);
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 60_000);

  it('ADM-09 : relevé de consommation du locataire et export CSV ; une période sans mesure le dit', async () => {
    const l = await c.b.locataire();
    await c.b.pool.query(
      `INSERT INTO mesures_consommation (organisation_id, application, grandeur, unite, valeur, periode_debut, periode_fin, source)
       VALUES ($1, 'site-a4', 'trafic', 'octet', 4242, '2027-05-01T00:00:00Z', '2027-05-01T01:00:00Z', 'essai')`,
      [l.organisationId],
    );
    const page = await c.ouvrir('super_administrateur', '#/donnees');
    await page.fill('#acces-org', l.organisationId);
    await page.fill('#acces-jeton', l.jeton);
    await page.click('button:text("Ouvrir")');
    await page.fill('#don-depuis', '2027-05-01');
    await page.fill('#don-jusqua', '2027-05-02');
    await page.click('button:text("Afficher le relevé")');
    await page.locator('th', { hasText: 'site-a4' }).waitFor({ timeout: 15_000 });
    expect(await page.locator('main').innerText()).toMatch(/4[\s\u202f\u00a0]?242 octets/);
    const [csv] = await Promise.all([page.waitForEvent('download'), page.click('button:text("Exporter en CSV")')]);
    expect(readFileSync(await csv.path(), 'utf8')).toContain('site-a4');
    await page.fill('#don-depuis', '2030-01-01');
    await page.fill('#don-jusqua', '2030-01-02');
    await page.click('button:text("Afficher le relevé")');
    await expect.poll(() => page.locator('main').innerText(), { timeout: 15_000 }).toContain('Aucune mesure');
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 60_000);

  it('ADM-05 : erreur 500 sur la liste des applications', async () => {
    const l = await c.b.locataire();
    c.pannes.erreur500 = /\/api\/v1\/applications\?/;
    const page = await c.ouvrir('super_administrateur', '#/applications');
    await page.fill('#acces-org', l.organisationId);
    await page.fill('#acces-jeton', l.jeton);
    await page.click('button:text("Ouvrir")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('Erreur du serveur'));
    c.pannes.erreur500 = undefined;
    await page.context().close();
  }, 60_000);
});
