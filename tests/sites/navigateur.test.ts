/**
 * T2-13 — APP-18 en NAVIGATEUR RÉEL (Chromium) : chaque modèle de site est chargé avec la CSP stricte que pose la
 * passerelle (CSP_SITE_STATIQUE) et TOUTE requête vers une autre origine est interdite et comptée. Aucune requête
 * sortante, aucune violation de CSP, la page s'affiche. Un témoin positif (page qui charge une police et un script
 * externes) prouve que le dispositif détecte bien ce qu'il doit détecter. Le même contrôle sur la chaîne réelle
 * (Caddy généré + Garage) est dans tests/grappe/sites-statiques.test.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CSP_SITE_STATIQUE } from '../../apps/api/src/domaine/site-statique.js';

const R = new URL('../../', import.meta.url).pathname;
const SITES = ['vitrine', 'portfolio', 'boutique', 'presentation'] as const;
const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
};

let serveur: Server;
let navigateur: Browser;
let base = '';
/** Contenus servis par chemin « /<site>/… » ; `surcharges` remplace un fichier (témoin positif). */
const surcharges = new Map<string, string>();
let sansCsp = false;

beforeAll(async () => {
  serveur = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const [, site = '', ...reste] = url.pathname.split('/');
    const chemin = reste.join('/') === '' ? 'index.html' : reste.join('/');
    const cle = `${site}/${chemin}`;
    try {
      if (!(SITES as readonly string[]).includes(site) || chemin.includes('..')) throw new Error('hors site');
      const corps = surcharges.get(cle) ?? readFileSync(join(R, 'modeles/sites', site, 'site', chemin));
      res
        .writeHead(200, {
          'content-type': TYPES[extname(chemin)] ?? 'application/octet-stream',
          ...(sansCsp ? {} : { 'content-security-policy': CSP_SITE_STATIQUE }),
          'x-content-type-options': 'nosniff',
        })
        .end(corps);
    } catch {
      res.writeHead(404).end('introuvable');
    }
  });
  await new Promise<void>((ok) => serveur.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${String((serveur.address() as AddressInfo).port)}`;
  navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
}, 120_000);
afterAll(async () => {
  await navigateur.close();
  serveur.close();
});

interface Observation {
  externes: string[];
  violations: string[];
  erreurs: string[];
  requetes: number;
}
/** Ouvre une page ; toute requête hors de l'origine du serveur est ABANDONNÉE et enregistrée. */
async function observer(
  ctx: BrowserContext,
  chemin: string,
  apres?: (p: import('playwright-core').Page) => Promise<void>,
): Promise<Observation> {
  const o: Observation = { externes: [], violations: [], erreurs: [], requetes: 0 };
  const page = await ctx.newPage();
  await page.route('**/*', async (route) => {
    const u = route.request().url();
    if (u.startsWith(base) || u.startsWith('data:')) {
      o.requetes++;
      await route.continue();
    } else {
      o.externes.push(u);
      await route.abort();
    }
  });
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy|Refused to/i.test(m.text())) o.violations.push(m.text());
    else if (m.type() === 'error') o.erreurs.push(m.text());
  });
  page.on('pageerror', (e) => o.erreurs.push(e.message));
  await page.goto(`${base}${chemin}`, { waitUntil: 'networkidle' });
  if (apres !== undefined) await apres(page);
  await page.close();
  return o;
}

describe('T2-13 — APP-18 : aucune ressource externe chargée, navigateur réel, requêtes sortantes interdites', () => {
  for (const site of SITES) {
    it(`APP-18 : le modèle « ${site} » se charge sans requête vers une autre origine ni violation de CSP, et s’affiche`, async () => {
      const ctx = await navigateur.newContext({ serviceWorkers: 'block' });
      const pages = readdirSync(join(R, 'modeles/sites', site, 'site')).filter((n) => n.endsWith('.html'));
      for (const p of pages) {
        const o = await observer(ctx, `/${site}/${p}`, async (page) => {
          await page.waitForSelector('h1, h2');
          // La boutique construit son catalogue par script : il doit être affiché (le script s'exécute sous la CSP).
          if (site === 'boutique' && p === 'index.html') await page.waitForSelector('#produits .carte');
        });
        expect(o.externes, `${site}/${p} : requêtes externes`).toEqual([]);
        expect(o.violations, `${site}/${p} : violations CSP`).toEqual([]);
        expect(o.erreurs, `${site}/${p} : erreurs`).toEqual([]);
        expect(o.requetes).toBeGreaterThan(1);
      }
      await ctx.close();
    });
  }

  it('APP-18 : la boutique garde un panier côté navigateur et prépare la commande sans appel externe', async () => {
    const ctx = await navigateur.newContext({ serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const externes: string[] = [];
    await page.route('**/*', async (route) => {
      if (route.request().url().startsWith(base)) await route.continue();
      else {
        externes.push(route.request().url());
        await route.abort();
      }
    });
    await page.goto(`${base}/boutique/index.html`, { waitUntil: 'networkidle' });
    await page.locator('#produits .carte button').first().click();
    await page.goto(`${base}/boutique/panier.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#lignes tr');
    expect(await page.locator('#lignes tr').count()).toBe(1);
    expect(await page.locator('#commander').getAttribute('href')).toMatch(/^mailto:commandes@exemple\.invalid\?/);
    expect(externes).toEqual([]);
    await ctx.close();
  });

  it('APP-18 : témoin positif — une page qui charge une police et un script externes est détectée et bloquée', async () => {
    surcharges.set(
      'vitrine/index.html',
      readFileSync(join(R, 'modeles/sites/vitrine/site/index.html'), 'utf8').replace(
        '</head>',
        '<link rel="stylesheet" href="https://fonts.exemple.invalid/css?family=X" /><script src="https://cdn.exemple.invalid/lib.js"></script></head>',
      ),
    );
    try {
      const ctx = await navigateur.newContext({ serviceWorkers: 'block' });
      const o = await observer(ctx, '/vitrine/index.html');
      await ctx.close();
      expect(o.violations.length, 'la CSP signale les deux ressources').toBeGreaterThanOrEqual(2);
      // Sans CSP, le navigateur TENTE les requêtes : le compteur de requêtes sortantes les voit (témoin de la mesure).
      sansCsp = true;
      const ctx2 = await navigateur.newContext({ serviceWorkers: 'block' });
      const o2 = await observer(ctx2, '/vitrine/index.html');
      await ctx2.close();
      expect(o2.externes.join(' ')).toContain('fonts.exemple.invalid');
      expect(o2.externes.join(' ')).toContain('cdn.exemple.invalid');
    } finally {
      sansCsp = false;
      surcharges.delete('vitrine/index.html');
    }
  });
});
