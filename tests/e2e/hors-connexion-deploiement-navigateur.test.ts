/**
 * APP-17, CLI-23, CLI-24, CLI-30 — le CHOIX « hors connexion » au déploiement, éprouvé sur Chromium RÉEL (Playwright), API et
 * PostgreSQL réels. Un site statique est publié par le code de la plateforme (préparation des pages, balise « auto ») sous la CSP
 * du service statique (`script-src 'self'`), derrière un relais qui applique la MÊME table que la passerelle
 * (RELAIS_HORS_CONNEXION). Le site n'a AUCUN code d'enregistrement : option active, première visite en ligne, réseau COUPÉ pour de
 * bon (contexte hors ligne ET connexions détruites), le site s'ouvre depuis le cache ; option désactivée, il ne s'ouvre pas.
 * Non vérifié : Firefox, WebKit, Safari, appareils réels, coupure réelle d'Internet, passerelle Caddy réelle.
 */
import {
  createServer,
  request as requeteHttp,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { offlineDuChoix, type ChoixHorsConnexion } from '@souverainnet/contracts';
import { RELAIS_HORS_CONNEXION } from '../../apps/api/src/domaine/passerelles.js';
import { CSP_SITE_STATIQUE, preparerFichiersSite, type FichierSite } from '../../apps/api/src/domaine/site-statique.js';
import { banc, type Banc, type Locataire } from '../integration/api-base.js';
import { creerSite } from '../integration/hors-connexion-banc.js';

interface Sdk {
  init: (o?: unknown) => Promise<unknown>;
  ajouter: (a: unknown) => Promise<{ id: string; statut: string }>;
  file: () => Promise<{ id: string; statut: string }[]>;
  synchroniser: () => Promise<string>;
  etatCache: () => Promise<{ entrees: number; urls: string[] }>;
}
declare const SouverainHorsConnexion: Sdk;

let b: Banc;
let l: Locataire;
let navigateur: Browser;
let api = '';
const ouverts: { serveur: Server; ctx: BrowserContext }[] = [];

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
    o.serveur.closeAllConnections();
    await new Promise<void>((ok) => {
      o.serveur.close(() => {
        ok();
      });
    });
  }
  await navigateur.close();
  await b.fermer();
}, 60_000);

const fichier = (chemin: string, texte: string, type: string): FichierSite => ({
  chemin,
  octets: Buffer.from(texte),
  type,
});
const HTML = 'text/html; charset=utf-8';
/** Le site du locataire : AUCUN code d'enregistrement, seulement des pages, des liens et une feuille de style. */
const SITE: readonly FichierSite[] = [
  fichier(
    'index.html',
    '<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Accueil</title><link rel="stylesheet" href="style.css"></head><body><h1>Accueil</h1><a href="a.html">A</a> <a href="prive.html">Privé</a></body></html>',
    HTML,
  ),
  fichier(
    'a.html',
    '<!doctype html><html><head><meta charset="utf-8"><title>A</title></head><body><h1>Page A</h1><a href="docs/b.html">B</a></body></html>',
    HTML,
  ),
  fichier(
    'docs/b.html',
    '<!doctype html><html><head><meta charset="utf-8"><title>B</title></head><body><h1>Page B</h1></body></html>',
    HTML,
  ),
  fichier(
    'prive.html',
    '<!doctype html><html><head><meta charset="utf-8"><title>P</title></head><body><h1>Privé</h1></body></html>',
    HTML,
  ),
  fichier('style.css', 'h1{color:#036}', 'text/css; charset=utf-8'),
];

interface Banc2 {
  origine: string;
  coupe: boolean;
  readonly vues: string[];
}

/**
 * Service d'un site statique : les pages sont celles que la plateforme publie (`preparerFichiersSite`) ; la passerelle relaie
 * `/_souverain/…` vers l'API SEULEMENT si le locataire a choisi le hors connexion (même table que passerelles.ts).
 */
async function publier(
  nom: string,
  active: boolean,
  o: { jeton?: string } = {},
): Promise<{ site: Banc2; ctx: BrowserContext; page: Page }> {
  const pages = new Map(preparerFichiersSite(SITE, active).map((f) => [f.chemin, f]));
  const site: Banc2 = { origine: '', coupe: false, vues: [] };
  const serveur = createServer((req: IncomingMessage, rep: ServerResponse) => {
    if (site.coupe) {
      req.socket.destroy();
      return;
    }
    const u = new URL(req.url ?? '/', 'http://x');
    site.vues.push(u.pathname);
    const relais = active ? RELAIS_HORS_CONNEXION.find((x) => x.chemin === u.pathname) : undefined;
    if (relais !== undefined) {
      const amont = new URL(api);
      const entetes: Record<string, string> = {};
      for (const k of ['authorization', 'idempotency-key', 'content-type'])
        if (typeof req.headers[k] === 'string') entetes[k] = req.headers[k];
      const r = requeteHttp(
        { host: amont.hostname, port: amont.port, path: relais.api(nom), method: req.method, headers: entetes },
        (x) => {
          const h: Record<string, string> = {};
          for (const [k, v] of Object.entries(x.headers))
            if (typeof v === 'string' && !['connection', 'keep-alive', 'transfer-encoding'].includes(k)) h[k] = v;
          rep.writeHead(x.statusCode ?? 502, h);
          x.pipe(rep);
        },
      );
      req.pipe(r);
      return;
    }
    const f = pages.get(u.pathname === '/' ? 'index.html' : u.pathname.slice(1));
    if (f === undefined || req.method !== 'GET') {
      rep.writeHead(404, { 'content-type': 'text/plain' }).end('introuvable');
      return;
    }
    rep
      .writeHead(200, {
        'content-type': f.type,
        'content-security-policy': CSP_SITE_STATIQUE,
        'cache-control': f.chemin === 'prive.html' ? 'private, no-store' : 'public, max-age=60',
      })
      .end(f.octets);
  });
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  site.origine = `http://127.0.0.1:${String((serveur.address() as { port: number }).port)}`;
  const ctx = await navigateur.newContext();
  ouverts.push({ serveur, ctx });
  if (o.jeton !== undefined)
    await ctx.addInitScript((j) => {
      localStorage.setItem('jeton', j);
    }, o.jeton);
  const page = await ctx.newPage();
  await page.goto(`${site.origine}/`);
  return { site, ctx, page };
}

/** Le site tel que le choix du locataire le déclare (la table unique du contrat, puis le manifeste en base). */
async function deploiement(
  choix: ChoixHorsConnexion,
): Promise<{ nom: string; applicationId: string; active: boolean }> {
  const r = offlineDuChoix(choix, undefined, true);
  if (!r.ok) throw new Error(r.message);
  const s = await creerSite(b, l, r.valeur as Record<string, unknown> | undefined);
  return { nom: s.nom, applicationId: s.applicationId, active: r.valeur !== undefined };
}

async function jusqua(page: Page, condition: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const fin = Date.now() + ms;
  while (!(await page.evaluate(condition).catch(() => false))) {
    if (Date.now() > fin) throw new Error('condition du navigateur non atteinte');
    await page.waitForTimeout(100);
  }
}
const urls = async (page: Page): Promise<string[]> =>
  (await page.evaluate(() => SouverainHorsConnexion.etatCache())).urls.map((u) => new URL(u).pathname).sort();
async function couper(c: BrowserContext, site: Banc2): Promise<void> {
  site.coupe = true;
  await c.setOffline(true);
}

describe('APP-17 CLI-30 : option « lecture » activée — le site s’ouvre sans Internet après la première visite, SANS code du locataire', () => {
  it('CLI-30 : première visite en ligne → service worker enregistré par la plateforme, tout le site préchargé ; réseau coupé → les pages s’ouvrent', async () => {
    const d = await deploiement({ mode: 'lecture' });
    const { site, ctx, page } = await publier(d.nom, d.active);
    // La page publiée porte la balise ajoutée par la plateforme, et seulement elle.
    expect(await page.locator('script[data-souverain-hc="auto"]').count()).toBe(1);
    await jusqua(page, async () => (await navigator.serviceWorker.getRegistrations()).length === 1);
    await jusqua(page, async () => {
      const u = (await SouverainHorsConnexion.etatCache()).urls.map((x) => new URL(x).pathname);
      return ['/', '/a.html', '/docs/b.html', '/style.css'].every((p) => u.includes(p));
    });
    // CLI-23 : la page « private, no-store » n'est JAMAIS conservée, bien qu'elle soit liée et couverte par « tout le site ».
    expect(await urls(page)).not.toContain('/prive.html');
    await couper(ctx, site);
    for (const [chemin, titre] of [
      ['/', 'Accueil'],
      ['/a.html', 'Page A'],
      ['/docs/b.html', 'Page B'],
    ] as const) {
      await page.goto(`${site.origine}${chemin}`);
      expect(await page.textContent('h1'), chemin).toBe(titre);
    }
    await expect(page.goto(`${site.origine}/prive.html`)).rejects.toThrow();
  }, 60_000);

  it('CLI-23 : aucun appel vers un hôte externe pendant la visite (service worker et préchargement compris)', async () => {
    const d = await deploiement({ mode: 'lecture' });
    const hotes = new Set<string>();
    const { site, ctx } = await publier(d.nom, d.active);
    ctx.on('request', (r) => hotes.add(new URL(r.url()).host));
    const page = ctx.pages()[0];
    if (page === undefined) throw new Error('page absente');
    await page.reload();
    await jusqua(page, async () => (await SouverainHorsConnexion.etatCache()).entrees >= 4);
    expect([...hotes]).toEqual([new URL(site.origine).host]);
  }, 60_000);
});

describe('APP-17 CLI-30 : option « desactive » (défaut) — rien n’est ajouté, rien n’est conservé', () => {
  it('CLI-30 : aucune balise, aucun service worker, /_souverain/sw.js introuvable ; réseau coupé → le site ne s’ouvre pas', async () => {
    const d = await deploiement({ mode: 'desactive' });
    expect(d.active).toBe(false);
    const { site, ctx, page } = await publier(d.nom, d.active);
    expect(await page.locator('script[data-souverain-hc]').count()).toBe(0);
    await page.waitForTimeout(1500);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
    const sw = await page.evaluate(async () => (await fetch('/_souverain/sw.js')).status);
    expect(sw).toBe(404);
    // Côté API aussi : « desactive » ne sert aucun service worker.
    expect((await fetch(`${api}/api/v1/hors-connexion/sites/${d.nom}/sw.js`)).status).toBe(404);
    await couper(ctx, site);
    await expect(page.goto(`${site.origine}/a.html`)).rejects.toThrow();
  }, 60_000);
});

describe('APP-17 : un site qui a déjà fait l’enregistrement lui-même n’est pas cassé', () => {
  it('APP-17 : la plateforme n’ajoute pas de balise ; une seule initialisation, une seule inscription', async () => {
    const deja = fichier(
      'index.html',
      '<!doctype html><html><head><meta charset="utf-8"><title>Soi</title><script src="/_souverain/hors-connexion.js"></script></head><body><h1>Soi</h1><script src="/init.js"></script></body></html>',
      HTML,
    );
    const init = fichier(
      'init.js',
      'SouverainHorsConnexion.init({}).then(function(){window.__pret=true;});',
      'text/javascript; charset=utf-8',
    );
    const d = await deploiement({ mode: 'lecture', routes: ['/', '/init.js'] });
    const sauve = SITE.slice();
    (SITE as FichierSite[]).splice(0, SITE.length, deja, init);
    try {
      const { page } = await publier(d.nom, d.active);
      expect(await page.locator('script[data-souverain-hc="auto"]').count()).toBe(0);
      await page.waitForFunction(() => '__pret' in window, undefined, { timeout: 20_000 });
      await page.waitForTimeout(800);
      expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(1);
    } finally {
      (SITE as FichierSite[]).splice(0, SITE.length, ...sauve);
    }
  }, 60_000);
});

describe('CLI-24 CLI-30 : niveau « lecture_ecriture_differee » — écritures rejouées au retour du réseau, sans doublon', () => {
  it('CLI-24 : deux écritures hors connexion, une coupure, puis le retour du réseau : appliquées une fois chacune', async () => {
    const d = await deploiement({ mode: 'lecture_ecriture_differee', routes: ['/', '/init.js'] });
    const init = fichier(
      'init.js',
      "SouverainHorsConnexion.init({ jeton: function () { return localStorage.getItem('jeton'); }, delaisMs: [200, 300, 400] }).then(function () { window.__pret = true; });",
      'text/javascript; charset=utf-8',
    );
    const page0 = fichier(
      'index.html',
      '<!doctype html><html><head><meta charset="utf-8"><title>E</title><script src="/_souverain/hors-connexion.js"></script></head><body><h1>E</h1><script src="/init.js"></script></body></html>',
      HTML,
    );
    const sauve = SITE.slice();
    (SITE as FichierSite[]).splice(0, SITE.length, page0, init);
    try {
      const { site, ctx, page } = await publier(d.nom, d.active, { jeton: l.jeton });
      await page.waitForFunction(() => '__pret' in window, undefined, { timeout: 20_000 });
      await jusqua(page, async () => (await SouverainHorsConnexion.etatCache()).entrees >= 2);
      await couper(ctx, site);
      for (const cible of ['note:1', 'note:2'])
        await page.evaluate(
          (c) =>
            SouverainHorsConnexion.ajouter({ type: 'document.ecrire', cible: c, base: null, charge: { texte: c } }),
          cible,
        );
      expect((await page.evaluate(() => SouverainHorsConnexion.file())).length).toBe(2);
      site.coupe = false;
      await ctx.setOffline(false);
      await jusqua(page, async () => (await SouverainHorsConnexion.file()).length === 0, 30_000);
      const docs = await b.pool.query<{ cle: string; version: number }>(
        'SELECT cle, version FROM documents_hors_connexion WHERE application_id = $1 ORDER BY cle',
        [d.applicationId],
      );
      expect(docs.rows).toEqual([
        { cle: 'note:1', version: 1 },
        { cle: 'note:2', version: 1 },
      ]);
      const reg = await b.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM actions_hors_connexion WHERE application_id = $1',
        [d.applicationId],
      );
      expect(reg.rows[0]?.n).toBe(2);
    } finally {
      (SITE as FichierSite[]).splice(0, SITE.length, ...sauve);
    }
  }, 90_000);
});
