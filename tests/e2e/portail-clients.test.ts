/**
 * D32 (décision de l'utilisateur, à signer) — PORTAIL DES CLIENTS dans un navigateur RÉEL (Chromium) : le portail de PRODUCTION construit
 * par Vite, l'API réelle (PostgreSQL, Valkey) et un Keycloak 26.8.2 réel dont le realm « locataires » est le fichier du dépôt
 * (infra/identite/realms/locataires.json). Parcours : visiteur → tarifs lus avant l'inscription → « Se connecter / Créer mon compte »
 * → formulaire d'inscription de Keycloak → retour au portail avec son organisation → nom modifié → déconnexion → retour à l'accueil.
 * ADM-07 (libellés du catalogue), ADM-05 (témoin de session), FIN-01 (tarifs en vigueur). Le certificat public et le courriel : NON VÉRIFIÉS.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { banc, type Banc } from '../integration/api-base.js';
import { configurerFacturation } from '../integration/facturation-banc.js';
import { creerRealmLocataires } from '../integration/portail-clients-banc.js';

const KC = inject('keycloakUrl');
const REALM = `locataires-e2e-${randomBytes(3).toString('hex')}`;
const WEB = new URL('../../apps/web', import.meta.url).pathname;
const DIST = new URL('../../build/dist/portail-clients', import.meta.url).pathname;
const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let b: Banc;
let frontal: Server;
let api: Server;
let navigateur: Browser;
let origine = '';
let admin = '';

const corpsDe = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((ok, ko) => {
    const m: Buffer[] = [];
    req.on('data', (c: Buffer) => m.push(c));
    req.on('end', () => {
      ok(Buffer.concat(m));
    });
    req.on('error', ko);
  });

beforeAll(async () => {
  execFileSync('npx', ['--no-install', 'vite', 'build', '--outDir', DIST, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: WEB,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  const t = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: inject('keycloakAdmin'),
    }),
  });
  admin = ((await t.json()) as { access_token: string }).access_token;
  // L'origine du portail n'est connue qu'à l'écoute du frontal : celui-ci relaie /api vers l'API une fois démarrée.
  let portApi = 0;
  frontal = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? '/';
      if (url.startsWith('/api/')) {
        const corps = await corpsDe(req);
        const sortie = httpRequest(
          { host: '127.0.0.1', port: portApi, path: url, method: req.method, headers: req.headers },
          (r) => {
            res.writeHead(r.statusCode ?? 502, r.headers);
            r.pipe(res);
          },
        );
        sortie.on('error', () => res.writeHead(502).end());
        sortie.end(corps);
        return;
      }
      // Comme la passerelle de l'hôte du portail : la racine sert portail.html (jamais la console).
      const cible = url.split('?')[0] === '/' ? '/portail.html' : (url.split('?')[0] ?? '/portail.html');
      const chemin = normalize(join(DIST, cible));
      if (!chemin.startsWith(DIST)) return void res.writeHead(403).end();
      try {
        res
          .writeHead(200, { 'content-type': TYPES[extname(chemin)] ?? 'application/octet-stream' })
          .end(readFileSync(chemin));
      } catch {
        res.writeHead(404).end();
      }
    })();
  });
  await new Promise<void>((ok) =>
    frontal.listen(0, '127.0.0.1', () => {
      ok();
    }),
  );
  origine = `http://localhost:${String((frontal.address() as AddressInfo).port)}`;
  await creerRealmLocataires(KC, admin, REALM, 'essai.invalid', `${origine}/api/v1/connexion/retour`, `${origine}/`);
  const issuer = `${KC}/realms/${REALM}`;
  b = await banc({
    config: {
      oidc: new VerificateurOidc([
        { issuer, realm: 'locataires', audience: 'souverain-api', clients: ['souverain-portail'] },
      ]),
      connexionLocataires: {
        issuer,
        client: 'souverain-portail',
        redirection: `${origine}/api/v1/connexion/retour`,
        origine,
      },
    },
  });
  await b.serveur.app.listen(0, '127.0.0.1');
  api = b.serveur.app.getHttpServer();
  portApi = (api.address() as AddressInfo).port;
  navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
}, 240_000);
afterAll(async () => {
  await navigateur.close();
  await new Promise((ok) => frontal.close(ok));
  await b.fermer();
  await fetch(`${KC}/admin/realms/${REALM}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } }).catch(
    () => undefined,
  );
}, 60_000);

describe('D32 — parcours du client dans un navigateur réel', () => {
  it('D32, FIN-01 : le visiteur voit le bouton d’inscription et les tarifs en vigueur AVANT de créer son compte ; sans plan publié, aucun montant n’est inventé', async () => {
    const page = await (await navigateur.newContext({ locale: 'fr-FR' })).newPage();
    await page.goto(`${origine}/portail.html`);
    await page.waitForSelector('text=Se connecter / Créer mon compte');
    expect(await page.locator('h1').innerText()).toBe('Déployez votre site sur SouverainNet');
    await page.waitForSelector('#tarifs-titre');
    const texte = await page.locator('main').innerText();
    expect(texte).toContain('Aucun plan tarifaire en vigueur pour cette classe');
    expect(texte).not.toMatch(/\d+ XOF/);
    // L'accès par jeton d'API (automatisation) reste offert sous le bouton.
    expect(await page.locator('#acces-jeton').count()).toBe(1);
    await page.context().close();
  }, 60_000);

  it('D32 : inscription chez Keycloak → retour avec SON organisation, plafonds, tarifs en vigueur (gratuit, puis payant) → nom modifié → déconnexion', async () => {
    await configurerFacturation(b.pool, {}, { series: false });
    const page = await (await navigateur.newContext({ locale: 'fr-FR' })).newPage();
    await page.goto(`${origine}/portail.html`);
    await page.waitForSelector('text=Tarif en vigueur : Plan argent');
    expect(await page.locator('main').innerText()).toMatch(/Processeur : 12000 XOF par cœur et par mois/);
    const vus: string[] = [];
    page.on('response', (r) => {
      if (r.url().includes('/api/'))
        vus.push(`${String(r.status())} ${r.request().method()} ${new URL(r.url()).pathname}`);
    });
    await b.viderDebit();
    await page.click('button:text("Se connecter / Créer mon compte")');
    await page.waitForSelector('#kc-registration a', { timeout: 30_000 });
    await page.click('#kc-registration a');
    const login = `e2e${randomBytes(3).toString('hex')}`;
    await page.fill('#username', login);
    await page.fill('#email', `${login}@essai.invalid`);
    await page.fill('#firstName', 'Essai');
    await page.fill('#lastName', login);
    const mdp = `Mdp-${randomBytes(10).toString('hex')}`;
    await page.fill('#password', mdp);
    await page.fill('#password-confirm', mdp);
    await page.click('#kc-register-form input[type="submit"]');
    await page.waitForSelector('text=Votre organisation :', { timeout: 20_000 }).catch(async (e: unknown) => {
      throw new Error(
        `${String(e).slice(0, 80)} URL=${page.url().slice(0, 40)} VUS=${vus.join(' | ')} TEXTE=${(await page.locator('body').innerText()).slice(0, 600)}`,
      );
    });
    const texte = await page.locator('main').innerText();
    expect(texte).toMatch(/Votre organisation : Mon organisation \(client-[0-9a-f]{12}\)/);
    expect(texte).toContain('3 application(s)');
    expect(texte).toContain('6 déploiement(s) par heure');
    expect(texte).toContain('Tarif en vigueur : Plan bronze');
    // Le témoin de session n'est jamais lisible par la page, aucun jeton dans le stockage du navigateur.
    expect(await page.evaluate(() => document.cookie)).toBe('');
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    // Nom de l'organisation.
    await page.fill('#compte-nom', 'Atelier E2E');
    await page.click('button:text("Enregistrer le nom")');
    await page.waitForSelector('text=Votre organisation : Atelier E2E');
    // Un recharge garde la session (témoin HttpOnly) et la même organisation.
    await page.reload();
    await page.waitForSelector('text=Votre organisation : Atelier E2E');
    // Déconnexion : retour à l'accueil, la session est révoquée.
    await page.click('button:text("Se déconnecter")');
    await page.waitForSelector('text=Déployez votre site sur SouverainNet', { timeout: 30_000 }).catch(async () => {
      // Keycloak affiche d'abord sa page de fin de session : confirmer puis revenir au portail.
      await page.click('#kc-logout');
      await page.waitForSelector('text=Déployez votre site sur SouverainNet', { timeout: 30_000 });
    });
    const sans = await b.pool.query(
      "SELECT count(*)::int AS n FROM sessions WHERE realm = 'locataires' AND revoque_le IS NULL",
    );
    expect(sans.rows[0]).toEqual({ n: 0 });
    await page.context().close();
  }, 180_000);

  it('D32 : un refus d’inscription (limite atteinte) revient au portail avec un message en français, sans session', async () => {
    const page = await (await navigateur.newContext({ locale: 'fr-FR' })).newPage();
    await page.goto(`${origine}/portail.html?erreur=SIGNUP_RATE_LIMITED`);
    await page.waitForSelector('[role="alert"]');
    expect(await page.locator('[role="alert"]').innerText()).toContain('Trop d’inscriptions depuis votre adresse');
    expect(new URL(page.url()).search).toBe('');
    await page.context().close();
  }, 60_000);
});
