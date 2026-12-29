/**
 * T4-07 — navigation hors connexion PAR SITE, éprouvée sur Chromium RÉEL (Playwright), serveur de l'API et PostgreSQL réels.
 * Un site de locataire (une origine chacun) relaie `/_souverain/…` vers l'API ; le réseau est coupé pour de bon (connexions
 * détruites, accusé perdu après application). APP-17, CLI-22 (quota), CLI-23 (seul le déclaré, droits, expiration),
 * CLI-24 (état visible, aucune écriture perdue), CLI-30 (niveaux), E-16 (file non vide : pas de montée de niveau), E-23.
 * Non vérifié : Firefox, WebKit, Safari, appareils réels (tablettes, téléphones), Android WebView.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { banc, type Banc, type Locataire } from '../integration/api-base.js';
import { creerSite } from '../integration/hors-connexion-banc.js';
import { demarrerSite, type SiteHttp } from './hors-connexion-site.js';

interface Sdk {
  init: (o?: unknown) => Promise<unknown>;
  ajouter: (a: unknown) => Promise<{ id: string; statut: string }>;
  file: () => Promise<{ id: string; statut: string; blocage?: string | null; cible: string }[]>;
  synchroniser: () => Promise<string>;
  resoudre: (id: string, d: string) => Promise<boolean>;
  etat: () => Promise<Record<string, unknown>>;
  etatCache: () => Promise<{ entrees: number; octets: number; quotaOctets: number; urls: string[] }>;
  reglages: (r: { quotaMb: number }) => Promise<unknown>;
  sessionOuverte: (b: boolean) => Promise<unknown>;
  deconnexion: () => Promise<unknown>;
  peutChangerDeNiveau: () => Promise<boolean>;
}
declare const SouverainHorsConnexion: Sdk;

const SDK = 'souverain-sync/v1';
let b: Banc;
let l: Locataire;
let navigateur: Browser;
let api = '';
const ouverts: { site: SiteHttp; ctx: BrowserContext }[] = [];

beforeAll(async () => {
  b = await banc();
  l = await b.locataire();
  await b.serveur.app.listen(0, '127.0.0.1');
  api = `http://127.0.0.1:${new URL(await b.serveur.app.getUrl()).port}`;
  navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
}, 240_000);
afterAll(async () => {
  for (const o of ouverts) {
    await o.ctx.close().catch(() => undefined);
    await o.site.fermer().catch(() => undefined);
  }
  await navigateur.close();
  await b.fermer();
}, 60_000);

const ROUTES = ['/', '/catalogue', '/produit/*', '/gros/*', '/compte', '/droit'];

async function ouvrir(
  offline: Record<string, unknown> | undefined,
  o: { jeton?: string | null } = {},
): Promise<{ site: SiteHttp; page: Page; ctx: BrowserContext; nom: string; applicationId: string }> {
  const s = await creerSite(b, l, offline);
  const site = await demarrerSite({ api, nom: s.nom });
  const ctx = await navigateur.newContext();
  ouverts.push({ site, ctx });
  const jeton = o.jeton === undefined ? l.jeton : o.jeton;
  if (jeton !== null) await ctx.addInitScript((j) => localStorage.setItem('jeton', j), jeton);
  const page = await ctx.newPage();
  await page.goto(`${site.origine}/`);
  await page.waitForFunction(() => '__pret' in window, undefined, { timeout: 20_000 });
  return { site, page, ctx, nom: s.nom, applicationId: s.applicationId };
}
/** Le service worker de la plateforme contrôle la page et a préchargé les routes exactes. */
async function pretAvecCache(page: Page): Promise<void> {
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 20_000 });
  await jusqua(page, async () => (await SouverainHorsConnexion.etatCache()).entrees > 0);
}
/**
 * Attend qu'une condition ASYNCHRONE du navigateur devienne vraie. `waitForFunction` n'attend pas une promesse : une
 * fonction `async` y est toujours « vraie » (constaté ici).
 */
async function jusqua(page: Page, condition: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const fin = Date.now() + ms;
  while (!(await page.evaluate(condition))) {
    if (Date.now() > fin) throw new Error('condition du navigateur non atteinte');
    await page.waitForTimeout(100);
  }
}
const lire = (page: Page, url: string): Promise<string> =>
  page.evaluate(async (u) => {
    try {
      const r = await fetch(u, { cache: 'no-store' });
      return `${String(r.status)}:${(await r.text()).slice(0, 4000)}`;
    } catch {
      return 'echec';
    }
  }, url);
const statut = async (page: Page, url: string): Promise<string> => (await lire(page, url)).split(':')[0] ?? '';
const urls = async (page: Page): Promise<string[]> =>
  (await page.evaluate(() => SouverainHorsConnexion.etatCache())).urls.map((u) => new URL(u).pathname).sort();
async function couper(o: { site: SiteHttp; ctx: BrowserContext }): Promise<void> {
  o.site.coupe = true;
  await o.ctx.setOffline(true);
}
async function rebrancher(o: { site: SiteHttp; ctx: BrowserContext }): Promise<void> {
  o.site.coupe = false;
  await o.ctx.setOffline(false);
}
const bandeau = (page: Page): Promise<string> =>
  page.evaluate(() => document.getElementById('souverain-etat')?.textContent ?? '');
const ecriture = (cible: string, charge: unknown, base: number | null = null) => ({
  type: 'document.ecrire',
  cible,
  base,
  charge,
});
const documents = async (applicationId: string): Promise<Record<string, number>> => {
  const r = await b.pool.query<{ cle: string; version: number }>(
    'SELECT cle, version FROM documents_hors_connexion WHERE application_id = $1',
    [applicationId],
  );
  return Object.fromEntries(r.rows.map((x) => [x.cle, x.version]));
};
const registre = async (applicationId: string): Promise<number> =>
  (
    await b.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM actions_hors_connexion WHERE application_id = $1',
      [applicationId],
    )
  ).rows[0]?.n ?? -1;

describe('APP-17 CLI-23 CLI-30 : le cache ne couvre que ce que le locataire a déclaré', () => {
  it('CLI-23 : seules les routes déclarées sont conservées ; privé, sans stockage, requête et non déclaré jamais', async () => {
    const o = await ouvrir({ level: 'L', routes: ROUTES });
    await pretAvecCache(o.page);
    for (const u of [
      '/catalogue',
      '/produit/1',
      '/produit/2',
      '/secret',
      '/compte',
      '/sans-stockage',
      '/page?x=1',
      '/produit/rouge',
    ])
      expect(await statut(o.page, u), u).toBe(u === '/secret' || u === '/page?x=1' ? '200' : '200');
    expect(await urls(o.page)).toEqual(
      ['/', '/_souverain/hors-connexion.js', '/catalogue', '/droit', '/produit/1', '/produit/2'].sort(),
    );
    await couper(o);
    for (const u of ['/', '/catalogue', '/produit/1', '/produit/2', '/droit'])
      expect(await statut(o.page, u), `hors connexion : ${u}`).toBe('200');
    expect((await lire(o.page, '/catalogue')).toLowerCase()).toContain('catalogue');
    for (const u of ['/secret', '/compte', '/sans-stockage', '/page?x=1', '/produit/rouge', '/inconnu'])
      expect(await lire(o.page, u), `hors connexion : ${u}`).toBe('echec');
  });

  it('CLI-23 : la page déclarée reste consultable hors connexion, rechargement compris', async () => {
    const o = await ouvrir({ level: 'L', routes: ROUTES });
    await pretAvecCache(o.page);
    await couper(o);
    await o.page.goto(`${o.site.origine}/catalogue`);
    expect(await o.page.textContent('h1')).toBe('Catalogue');
    await o.page.waitForFunction(() => '__pret' in window);
    expect(await bandeau(o.page)).toBe('Hors connexion');
  });

  it('CLI-23 : un droit retiré (403) supprime la copie ; la déconnexion purge tout ; une session ouverte ne garde que le « public »', async () => {
    const o = await ouvrir({ level: 'L', routes: ROUTES });
    await pretAvecCache(o.page);
    await statut(o.page, '/catalogue');
    expect(await urls(o.page)).toContain('/droit');
    o.site.droitAccorde = false;
    expect(await statut(o.page, '/droit')).toBe('403');
    expect(await urls(o.page)).not.toContain('/droit');
    await o.page.evaluate(() => SouverainHorsConnexion.sessionOuverte(true));
    await statut(o.page, '/produit/2');
    const sous = await urls(o.page);
    expect(sous).not.toContain('/produit/2');
    expect(sous).toContain('/catalogue');
    await o.page.evaluate(() => SouverainHorsConnexion.deconnexion());
    expect(await urls(o.page)).toEqual([]);
    await couper(o);
    expect(await lire(o.page, '/catalogue')).toBe('echec');
  });

  it('CLI-23 : une copie expirée n’est plus servie hors connexion et est supprimée', async () => {
    const o = await ouvrir({ level: 'L', routes: ROUTES });
    await pretAvecCache(o.page);
    await statut(o.page, '/catalogue');
    await statut(o.page, '/produit/1');
    // Les écritures du cache se terminent après la réponse : l'état (sérialisé avec elles) les attend.
    await o.page.evaluate(() => SouverainHorsConnexion.etatCache());
    await o.page.evaluate(
      () =>
        new Promise<void>((ok, ko) => {
          const q = indexedDB.open('souverain-hc-sw');
          q.onsuccess = () => {
            const t = q.result.transaction('entrees', 'readwrite');
            const s = t.objectStore('entrees');
            s.getAll().onsuccess = (e) => {
              for (const x of (e.target as IDBRequest<{ url: string; ajouteLe: number }[]>).result)
                if (x.url.endsWith('/catalogue')) s.put({ ...x, ajouteLe: Date.now() - 40 * 86_400_000 });
            };
            t.oncomplete = () => ok();
            t.onerror = () => ko(new Error('idb'));
          };
        }),
    );
    await couper(o);
    expect(await lire(o.page, '/catalogue')).toBe('echec');
    expect(await lire(o.page, '/produit/1')).toMatch(/^200:/);
    expect(await urls(o.page)).not.toContain('/catalogue');
  });

  it('APP-17 : niveau « aucun » : aucun service worker, aucun cache, SW introuvable', async () => {
    const o = await ouvrir(undefined);
    expect(await o.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
    expect(await o.page.evaluate(() => SouverainHorsConnexion.etat())).toMatchObject({ niveau: 'aucun' });
    expect(await statut(o.page, '/_souverain/sw.js')).toBe('404');
    expect(await o.page.evaluate(async () => (await caches.keys()).length)).toBe(0);
  });

  it('CLI-30 : niveau L : lecture seule, une écriture est refusée avec un message clair, rien n’est mis en file', async () => {
    const o = await ouvrir({ level: 'L', routes: ROUTES });
    const msg = await o.page.evaluate(() =>
      SouverainHorsConnexion.ajouter({ type: 'document.ecrire', cible: 'x', base: null, charge: 1 }).then(
        () => 'accepte',
        (e: Error) => e.message,
      ),
    );
    expect(msg).toBe('Ce site ne déclare pas d’écriture hors connexion');
    expect(await o.page.evaluate(() => SouverainHorsConnexion.file())).toEqual([]);
  });

  it('E-16 §2 : le stockage persistant est demandé dès l’activation du hors connexion', async () => {
    const s = await creerSite(b, l, { level: 'L', routes: ROUTES });
    const site = await demarrerSite({ api, nom: s.nom });
    const ctx = await navigateur.newContext();
    ouverts.push({ site, ctx });
    await ctx.addInitScript(() => {
      (navigator.storage as unknown as { persist: () => Promise<boolean> }).persist = () => {
        (window as unknown as { __persist: boolean }).__persist = true;
        return Promise.resolve(true);
      };
    });
    const page = await ctx.newPage();
    await page.goto(`${site.origine}/`);
    await page.waitForFunction(() => '__pret' in window);
    expect(await page.evaluate(() => (window as unknown as { __persist?: boolean }).__persist)).toBe(true);
  });
});

describe('CLI-22 : le quota du site est respecté, les plus anciennes ressources sont écartées', () => {
  it('CLI-22 : 1 Mo de quota ; trop gros refusé ; le réglage du client ne peut que restreindre', async () => {
    const o = await ouvrir({ level: 'L', routes: ROUTES, quotaMb: 1 });
    await pretAvecCache(o.page);
    const Mo = 1024 * 1024;
    for (const n of [1, 2, 3]) expect(await statut(o.page, `/gros/${String(n)}.400000`)).toBe('200');
    let e = await o.page.evaluate(() => SouverainHorsConnexion.etatCache());
    expect(e.quotaOctets).toBe(Mo);
    expect(e.octets).toBeLessThanOrEqual(Mo);
    let chemins = await urls(o.page);
    expect(chemins).toContain('/gros/3.400000');
    expect(chemins).not.toContain('/gros/1.400000');
    // Une ressource plus grande que le quota n'est jamais conservée, et n'écarte rien d'autre.
    expect(await statut(o.page, '/gros/9.2000000')).toBe('200');
    chemins = await urls(o.page);
    expect(chemins.some((c) => c.includes('9.2000000'))).toBe(false);
    expect(chemins).toContain('/gros/3.400000');
    // Réglage du client : plus petit = respecté ; plus grand que le manifeste = sans effet (CLI-22).
    await o.page.evaluate(() => SouverainHorsConnexion.reglages({ quotaMb: 0.5 }));
    e = await o.page.evaluate(() => SouverainHorsConnexion.etatCache());
    expect(e.quotaOctets).toBe(Mo / 2);
    expect(e.octets).toBeLessThanOrEqual(Mo / 2);
    await o.page.evaluate(() => SouverainHorsConnexion.reglages({ quotaMb: 500 }));
    for (const n of [5, 6, 7]) await statut(o.page, `/gros/${String(n)}.400000`);
    e = await o.page.evaluate(() => SouverainHorsConnexion.etatCache());
    expect(e.quotaOctets).toBe(Mo);
    expect(e.octets).toBeLessThanOrEqual(Mo);
  });
});

describe('CLI-24 CLI-30 E-16 E-23 : file d’écritures, état visible, aucune écriture perdue', () => {
  const A = { level: 'A', routes: ROUTES, syncSdk: SDK };

  it('CLI-24 : hors connexion l’état « données non synchronisées » est visible et survit au rechargement ; au retour, tout est appliqué', async () => {
    const o = await ouvrir(A);
    await pretAvecCache(o.page);
    await couper(o);
    for (const i of [1, 2, 3])
      await o.page.evaluate(
        (n) =>
          SouverainHorsConnexion.ajouter({
            type: 'document.ecrire',
            cible: `liste/${String(n)}`,
            base: null,
            charge: { n },
          }),
        i,
      );
    await o.page.waitForFunction(
      () => document.getElementById('souverain-etat')?.textContent?.includes('non synchronisées') === true,
    );
    expect(await bandeau(o.page)).toBe('Hors connexion, données non synchronisées (3)');
    expect(await o.page.evaluate(() => document.getElementById('souverain-etat')?.getAttribute('role'))).toBe('status');
    await o.page.reload();
    await o.page.waitForFunction(() => '__pret' in window);
    expect(await bandeau(o.page)).toBe('Hors connexion, données non synchronisées (3)');
    expect(await o.page.evaluate(() => SouverainHorsConnexion.peutChangerDeNiveau())).toBe(false);
    expect(await registre(o.applicationId)).toBe(0);
    await b.viderDebit();
    await rebrancher(o);
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).length === 0);
    expect(await documents(o.applicationId)).toEqual({ 'liste/1': 1, 'liste/2': 1, 'liste/3': 1 });
    expect(await registre(o.applicationId)).toBe(3);
    expect(await o.page.evaluate(() => SouverainHorsConnexion.peutChangerDeNiveau())).toBe(true);
    await o.page.waitForFunction(() => document.getElementById('souverain-etat')?.hidden === true);
  });

  it('CLI-24 : coupure PENDANT la synchronisation, accusé perdu après application : l’action reste en file, rejouée sans second effet', async () => {
    const o = await ouvrir(A);
    await pretAvecCache(o.page);
    o.site.sortEcriture = (n) => {
      if (n === 2) {
        // L'API applique la 2e écriture, puis le réseau tombe : le client n'en saura rien.
        setTimeout(() => (o.site.coupe = true), 0);
        return 'perdre-accuse';
      }
      return 'normal';
    };
    for (const i of [1, 2, 3])
      await o.page.evaluate(
        (n) =>
          SouverainHorsConnexion.ajouter({
            type: 'document.ecrire',
            cible: `p/${String(n)}`,
            base: null,
            charge: { n },
          }),
        i,
      );
    await o.page.waitForFunction(
      () => document.getElementById('souverain-etat')?.textContent?.includes('non synchronisées') === true,
      undefined,
      { timeout: 20_000 },
    );
    // Le réseau est coupé : la source a appliqué l'écriture dont l'accusé s'est perdu, le client la garde.
    const file = await o.page.evaluate(() => SouverainHorsConnexion.file());
    expect(file.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(await documents(o.applicationId)).length).toBe(2);
    expect(file.map((x) => x.cible)).toContain('p/2');
    await b.viderDebit();
    o.site.coupe = false;
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).length === 0);
    expect(await documents(o.applicationId)).toEqual({ 'p/1': 1, 'p/2': 1, 'p/3': 1 });
    expect(await registre(o.applicationId)).toBe(3);
    // Plus de requêtes d'écriture que d'actions : l'une a été REJOUÉE (même clé), sans second effet.
    expect(o.site.ecritures).toBeGreaterThan(3);
  });

  it('CLI-24 : coupure AVANT que la requête n’atteigne la source : appliquée une fois au retour', async () => {
    const o = await ouvrir(A);
    await pretAvecCache(o.page);
    o.site.sortEcriture = (n) => (n <= 2 ? 'couper-avant' : 'normal');
    await o.page.evaluate(() =>
      SouverainHorsConnexion.ajouter({ type: 'document.ecrire', cible: 'a/1', base: null, charge: 1 }),
    );
    await o.page.waitForFunction(
      () => document.getElementById('souverain-etat')?.textContent?.includes('non synchronisées') === true,
      undefined,
      { timeout: 20_000 },
    );
    expect(await registre(o.applicationId)).toBe(0);
    expect((await o.page.evaluate(() => SouverainHorsConnexion.file())).length).toBe(1);
    await b.viderDebit();
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).length === 0);
    expect(await documents(o.applicationId)).toEqual({ 'a/1': 1 });
    expect(await registre(o.applicationId)).toBe(1);
  });

  it('CLI-24 CLI-32 : un conflit est signalé, jamais effacé en silence ; l’utilisateur tranche (reprendre ou abandonner)', async () => {
    const o = await ouvrir(A);
    await pretAvecCache(o.page);
    // Quelqu'un d'autre écrit d'abord la fiche à la source.
    const { requete } = await import('../integration/api-base.js');
    await b.viderDebit();
    await requete(b.serveur, 'POST', `/api/v1/hors-connexion/sites/${o.nom}/actions`, {
      jeton: l.jeton,
      corps: {
        type: 'document.ecrire',
        cible: 'fiche',
        base: null,
        charge: { t: 'source' },
        creeLe: new Date().toISOString(),
      },
    });
    await couper(o);
    await o.page.evaluate(() =>
      SouverainHorsConnexion.ajouter({
        type: 'document.ecrire',
        cible: 'fiche',
        base: null,
        charge: { t: 'hors ligne' },
      }),
    );
    await b.viderDebit();
    await rebrancher(o);
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).some((x) => x.statut === 'conflit'));
    await o.page.waitForFunction(
      () => document.getElementById('souverain-etat')?.textContent?.includes('conflit') === true,
    );
    expect(await bandeau(o.page)).toContain('1 conflit(s) à résoudre');
    expect(
      (
        await b.pool.query("SELECT valeur FROM documents_hors_connexion WHERE application_id = $1 AND cle = 'fiche'", [
          o.applicationId,
        ])
      ).rows,
    ).toEqual([{ valeur: { t: 'source' } }]);
    expect(await o.page.evaluate(() => SouverainHorsConnexion.peutChangerDeNiveau())).toBe(false);
    const id = (await o.page.evaluate(() => SouverainHorsConnexion.file()))[0]?.id ?? '';
    await b.viderDebit();
    expect(await o.page.evaluate((i) => SouverainHorsConnexion.resoudre(i, 'reprendre'), id)).toBe(true);
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).length === 0);
    expect(
      (
        await b.pool.query(
          "SELECT version, valeur FROM documents_hors_connexion WHERE application_id = $1 AND cle = 'fiche'",
          [o.applicationId],
        )
      ).rows,
    ).toEqual([{ version: 2, valeur: { t: 'hors ligne' } }]);
    // Abandon : seulement sur décision explicite.
    await couper(o);
    await o.page.evaluate(() =>
      SouverainHorsConnexion.ajouter({ type: 'document.ecrire', cible: 'fiche', base: 1, charge: { t: 'perime' } }),
    );
    await b.viderDebit();
    await rebrancher(o);
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).some((x) => x.statut === 'conflit'));
    await o.page.waitForTimeout(500);
    expect((await o.page.evaluate(() => SouverainHorsConnexion.file())).length).toBe(1);
    const id2 = (await o.page.evaluate(() => SouverainHorsConnexion.file()))[0]?.id ?? '';
    await o.page.evaluate((i) => SouverainHorsConnexion.resoudre(i, 'abandonner'), id2);
    expect(await o.page.evaluate(() => SouverainHorsConnexion.file())).toEqual([]);
  });

  it('E-23 : session expirée (401) : l’action est signalée et gardée, reprise après reconnexion', async () => {
    const o = await ouvrir(A, { jeton: 'jeton-expire' });
    await pretAvecCache(o.page);
    await o.page.evaluate(() =>
      SouverainHorsConnexion.ajouter({ type: 'document.ecrire', cible: 's/1', base: null, charge: 1 }),
    );
    await jusqua(o.page, async () =>
      (await SouverainHorsConnexion.file()).some((x) => x.blocage === 'authentification'),
    );
    expect(await bandeau(o.page)).toContain('1 actions en attente');
    expect(await registre(o.applicationId)).toBe(0);
    await b.viderDebit();
    await o.page.evaluate((j) => localStorage.setItem('jeton', j), l.jeton);
    await o.page.evaluate(() => SouverainHorsConnexion.synchroniser());
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).length === 0);
    expect(await documents(o.applicationId)).toEqual({ 's/1': 1 });
  });

  it('CLI-30 : niveau N : file d’écritures comme le niveau A (l’îlot relève de T4-08)', async () => {
    const o = await ouvrir({ level: 'N', routes: ROUTES, syncSdk: SDK });
    const e = await o.page.evaluate(() => SouverainHorsConnexion.etat());
    expect(e).toMatchObject({ niveau: 'N' });
    await o.page.evaluate(() =>
      SouverainHorsConnexion.ajouter({ type: 'document.ecrire', cible: 'n/1', base: null, charge: 1 }),
    );
    await jusqua(o.page, async () => (await SouverainHorsConnexion.file()).length === 0);
    expect(await documents(o.applicationId)).toEqual({ 'n/1': 1 });
  });
});
