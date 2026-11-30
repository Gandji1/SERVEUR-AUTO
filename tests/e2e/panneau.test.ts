/** T1-10 — panneau d'administration en navigateur réel (ADM-07, ADM-10, APP-18). */
import AxeBuilder from '@axe-core/playwright';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const WEB = new URL('../../apps/web', import.meta.url).pathname;
// Dossier propre à ce fichier : les essais en parallèle ne se partagent pas une construction.
const DIST = new URL('../../build/dist/web-demonstration', import.meta.url).pathname;
const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let serveur: Server;
let navigateur: Browser;
let base = '';

beforeAll(async () => {
  execFileSync(
    'npx',
    [
      '--no-install',
      'vite',
      'build',
      '--mode',
      'demonstration',
      '--outDir',
      DIST,
      '--emptyOutDir',
      '--logLevel',
      'error',
    ],
    {
      cwd: WEB,
      stdio: 'ignore',
    },
  );
  const dist = DIST;
  serveur = createServer((req, res) => {
    const chemin = normalize(
      join(dist, (req.url ?? '/').split('?')[0]?.replace(/\/$/, '/index.html') ?? '/index.html'),
    );
    if (!chemin.startsWith(dist)) return void res.writeHead(403).end();
    try {
      res
        .writeHead(200, { 'content-type': TYPES[extname(chemin)] ?? 'application/octet-stream' })
        .end(readFileSync(chemin));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((ok) =>
    serveur.listen(0, '127.0.0.1', () => {
      ok();
    }),
  );
  base = `http://127.0.0.1:${String((serveur.address() as AddressInfo).port)}/index.html`;
  navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
}, 120_000);
afterAll(async () => {
  await navigateur.close();
  serveur.close();
});

async function ouvrir(largeur = 1280): Promise<{ page: Page; externes: string[] }> {
  const contexte = await navigateur.newContext({ viewport: { width: largeur, height: 900 } });
  const page = await contexte.newPage();
  const externes: string[] = [];
  page.on('request', (r) => {
    if (!r.url().startsWith('http://127.0.0.1')) externes.push(r.url());
  });
  await page.goto(base);
  return { page, externes };
}

describe('ADM-07 — interface en français, accessible au clavier, adaptative', () => {
  it('ADM-07 : langue française déclarée et navigation au clavier, lien d’évitement compris', async () => {
    const { page } = await ouvrir();
    expect(await page.getAttribute('html', 'lang')).toBe('fr');
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Aller au contenu');
    for (let i = 0; i < 4; i++) await page.keyboard.press('Tab'); // tableau, clients, extensions, applications
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Applications');
    await page.keyboard.press('Enter');
    await page.waitForSelector('h1:text("Applications")');
    expect(await page.locator('a[aria-current="page"]').textContent()).toBe('Applications');
    await page.close();
  });

  it('ADM-07 et APP-02 : une suppression exige la saisie exacte du nom', async () => {
    const { page } = await ouvrir();
    await page.goto(`${base}#/applications`);
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'boutiquekarim' }) });
    await ligne.getByRole('button', { name: 'Supprimer' }).click();
    const dialogue = page.getByRole('dialog');
    const confirmer = dialogue.getByRole('button', { name: 'Confirmer' });
    expect(await confirmer.isDisabled()).toBe(true);
    await dialogue.getByRole('textbox').fill('boutiquekari');
    expect(await confirmer.isDisabled()).toBe(true);
    await dialogue.getByRole('textbox').fill('boutiquekarim');
    await confirmer.click();
    await expect.poll(() => ligne.locator('.etat').textContent()).toBe('suppression');
    await page.close();
  });

  it('ADM-07 : les actions proposées sont celles de la machine à états (aucune action interdite)', async () => {
    const { page } = await ouvrir();
    await page.goto(`${base}#/infrastructure`);
    const inscrit = page.locator('tr', { has: page.locator('th', { hasText: 'poly-4' }) });
    const libelles = await inscrit.getByRole('button').allTextContents();
    expect(libelles.sort()).toEqual(['Approuver', 'Mettre en quarantaine', 'Rejeter']);
    await page.close();
  });

  it('ADM-07 : adaptatif — aucun défilement horizontal de la page à 375 px', async () => {
    const { page } = await ouvrir(375);
    for (const e of ['tableau', 'applications', 'domaines']) {
      await page.goto(`${base}#/${e}`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await page.close();
  });

  it('ADM-07 : aucune violation d’accessibilité grave ou critique (axe-core)', async () => {
    const { page } = await ouvrir();
    for (const e of ['tableau', 'applications', 'domaines', 'infrastructure']) {
      await page.goto(`${base}#/${e}`);
      const r = await new AxeBuilder({ page }).analyze();
      const graves = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(graves.map((v) => `${e}: ${v.id}`)).toEqual([]);
    }
    await page.close();
  });
});

describe('ADM-10 et APP-18 — temps réel, aucune ressource extérieure', () => {
  it('ADM-10 : les notifications arrivent en temps réel sur le tableau de bord', async () => {
    const { page } = await ouvrir();
    await page.waitForSelector('.flux li:not(.discret)', { timeout: 10_000 });
    expect(await page.locator('.flux li').count()).toBeGreaterThan(0);
    await page.close();
  });

  it('APP-18 : aucune requête vers un domaine extérieur', async () => {
    const { page, externes } = await ouvrir();
    for (const e of ['applications', 'domaines', 'infrastructure', 'tableau']) await page.goto(`${base}#/${e}`);
    expect(externes).toEqual([]);
    await page.close();
  });
});

describe('ADM-08 et DNS-02 — écrans du super-administrateur (mode démonstration)', () => {
  it('ADM-08 : créer un client — identifiant proposé, refus lisible d’un identifiant invalide, client listé', async () => {
    const { page } = await ouvrir();
    await page.goto(`${base}#/clients`);
    await page.fill('#client-nom', 'Coopérative des Pêcheurs');
    expect(await page.inputValue('#client-identifiant')).toBe('cooperative-des-pecheurs');
    await page.click('button:text("Créer le client")');
    await page.waitForSelector('th:text("Coopérative des Pêcheurs")');
    await page.fill('#client-nom', 'Autre');
    await page.fill('#client-identifiant', '-mauvais');
    await page.click('button:text("Créer le client")');
    expect(await page.textContent('[role="alert"]')).toContain('pas de tiret au début ni à la fin');
    await page.close();
  });

  it('DNS-02 : une extension déléguée sur Internet est refusée pendant la saisie ; une extension libre est créée', async () => {
    const { page } = await ouvrir();
    await page.goto(`${base}#/extensions`);
    await page.fill('#extension-nom', 'com');
    expect(await page.textContent('#extension-verdict')).toContain('racine publique');
    expect(await page.isDisabled('button:text("Créer l’extension")')).toBe(true);
    await page.fill('#extension-nom', 'benin');
    expect(await page.textContent('#extension-verdict')).toContain('.benin est libre');
    await page.click('button:text("Créer l’extension")');
    await page.waitForSelector('code:text(".benin")');
    await page.close();
  });
});

describe('ADM-01 — rôle simulé en démonstration (vraie table des droits)', () => {
  it('ADM-01 : l’auditeur lit les extensions sans pouvoir en créer ; le super-administrateur peut', async () => {
    const { page } = await ouvrir();
    await page.goto(`${base}#/extensions`);
    await page.selectOption('.role-demo select', 'auditeur');
    await page.waitForSelector('text=Lecture seule : seul le super-administrateur crée une extension.');
    expect(await page.locator('#extension-nom').isVisible()).toBe(false);
    expect(await page.locator('tbody tr').count()).toBeGreaterThan(0);
    await page.selectOption('.role-demo select', 'super_administrateur');
    await page.locator('#extension-nom').waitFor({ state: 'visible' });
    await page.close();
  });

  it('ADM-01 : un rôle sans « organisation.lire » ne voit pas la liste des clients', async () => {
    const { page } = await ouvrir();
    await page.goto(`${base}#/clients`);
    await page.selectOption('.role-demo select', 'support');
    const refus = page.locator('text=Votre rôle ne donne pas accès à la liste des clients.');
    const lecture = page.locator('text=Lecture seule : votre rôle ne permet pas de créer un client.');
    await expect.poll(async () => (await refus.count()) + (await lecture.count())).toBe(1);
    expect(await page.locator('#client-nom').isVisible()).toBe(false);
    await page.selectOption('.role-demo select', 'super_administrateur');
    await page.locator('#client-nom').waitFor({ state: 'visible' });
    await page.close();
  });
});
