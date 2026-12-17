/**
 * T1-10 et ADM-05 — panneau de PRODUCTION (sans démonstration) branché sur le plan de contrôle réel, en
 * navigateur réel : connexion par le vrai Keycloak, session par témoin HttpOnly, création et suspension d'un
 * client (tâche 202 exécutée), sessions, déconnexion. Panneau et API partagent l'origine, comme derrière le
 * mandataire inverse de production.
 */
import AxeBuilder from '@axe-core/playwright';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement } from '../../apps/api/src/donnees/evenements.js';
import { VerificateurOidc } from '../../apps/api/src/http/oidc.js';
import { demarrerExecutant, demarrerPublieur, EXECUTANTS } from '../../apps/api/src/principal.js';
import { connect } from 'node:net';
import { banc, type Banc } from '../integration/api-base.js';
import { autoriserExtensions } from '../integration/liste-signee.js';
import { chaineEssai } from '../securite/pki-outils.js';

const KC = inject('keycloakUrl');
// PKI-06 : chaîne publiée d'essai (éphémère) couvrant l'extension créée depuis le panneau.
const CHAINE = chaineEssai(['essaiweb']);
const REALM = `plateforme-web-${randomBytes(4).toString('hex')}`;
const WEB = new URL('../../apps/web', import.meta.url).pathname;
// Dossier propre à ce fichier : les essais en parallèle ne se partagent pas une construction.
const DIST = new URL('../../build/dist/web-production', import.meta.url).pathname;
const TYPES: Readonly<Record<string, string>> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let admin = '';
let b: Banc;
let frontal: Server;
let navigateur: Browser;
let origine = '';
let arreterExecutant: () => Promise<void> = () => Promise.resolve();
let arreterPublieur: () => Promise<void> = () => Promise.resolve();
const mdp = randomBytes(12).toString('hex');

async function adminJson(chemin: string, methode = 'GET', corps?: unknown): Promise<unknown> {
  const r = await fetch(`${KC}/admin/realms${chemin}`, {
    method: methode,
    headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
    ...(corps !== undefined ? { body: JSON.stringify(corps) } : {}),
  });
  if (!r.ok) throw new Error(`${methode} ${chemin} : ${String(r.status)} ${await r.text()}`);
  const t = await r.text();
  return t === '' ? undefined : (JSON.parse(t) as unknown);
}

const corpsDe = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((ok, ko) => {
    const morceaux: Buffer[] = [];
    req.on('data', (m: Buffer) => morceaux.push(m));
    req.on('end', () => {
      ok(Buffer.concat(morceaux));
    });
    req.on('error', ko);
  });

beforeAll(async () => {
  execFileSync('npx', ['--no-install', 'vite', 'build', '--outDir', DIST, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: WEB,
    stdio: 'ignore',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  const dist = DIST;
  // Frontal : fichiers du panneau, et /api relayé tel quel vers l'API (même origine, témoins compris).
  frontal = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? '/';
      if (url.startsWith('/api/')) {
        const corps = await corpsDe(req);
        const entetes: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers))
          if (typeof v === 'string' && !['host', 'connection', 'content-length'].includes(k)) entetes[k] = v;
        const r = await b.serveur.app
          .getHttpAdapter()
          .getInstance()
          .inject({
            method: req.method as 'GET' | 'POST',
            url,
            headers: entetes,
            ...(corps.length > 0 ? { payload: corps } : {}),
          });
        const sortie: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(r.headers))
          if (v !== undefined && !['content-length', 'connection', 'transfer-encoding'].includes(k))
            sortie[k] = Array.isArray(v) ? v : String(v);
        res.writeHead(r.statusCode, sortie).end(r.rawPayload);
        return;
      }
      const chemin = normalize(join(dist, url.split('?')[0]?.replace(/\/$/, '/index.html') ?? '/index.html'));
      if (!chemin.startsWith(dist)) return void res.writeHead(403).end();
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
  // « localhost » : origine sûre pour le navigateur, qui accepte alors les témoins Secure et __Host- en http.
  origine = `http://localhost:${String((frontal.address() as AddressInfo).port)}`;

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
  await adminJson('', 'POST', {
    realm: REALM,
    enabled: true,
    sslRequired: 'none',
    clients: [
      {
        clientId: 'souverain-panneau',
        publicClient: true,
        standardFlowEnabled: true,
        directAccessGrantsEnabled: false,
        attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': '+' },
        redirectUris: [`${origine}/api/v1/connexion/retour`],
        protocolMappers: [
          {
            name: 'audience-api',
            protocol: 'openid-connect',
            protocolMapper: 'oidc-audience-mapper',
            config: { 'included.custom.audience': 'souverain-api', 'access.token.claim': 'true' },
          },
        ],
      },
    ],
  });
  await adminJson(`/${REALM}/users`, 'POST', {
    username: 'admin-essai',
    enabled: true,
    emailVerified: true,
    email: 'admin-essai@essai.invalid',
    firstName: 'Essai',
    lastName: 'Admin',
    credentials: [{ type: 'password', value: mdp, temporary: false }],
  });
  const u = (await adminJson(`/${REALM}/users?username=admin-essai&exact=true`)) as { id: string }[];
  const issuer = `${KC}/realms/${REALM}`;
  b = await banc({
    config: {
      chainePubliee: CHAINE.chaine,
      oidc: new VerificateurOidc([
        { issuer, realm: 'plateforme', audience: 'souverain-api', clients: ['souverain-panneau'], acr: ['1'] },
      ]),
      connexion: {
        issuer,
        client: 'souverain-panneau',
        redirection: `${origine}/api/v1/connexion/retour`,
        origine,
      },
    },
  });
  // DNS-01 (D34) : l'extension créée depuis le panneau figure dans la liste signée chargée.
  await autoriserExtensions(b.pool, ['essaiweb']);
  await transaction(b.pool, async (c) => {
    const r = await c.query<{ id: string }>(
      "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id",
      [u[0]?.id ?? ''],
    );
    const id = r.rows[0]?.id ?? '';
    await enregistrerEvenement(c, {
      agregatType: 'utilisateur',
      agregatId: id,
      version: 1,
      type: 'utilisateur.cree',
      donnees: {},
      correlation: 'essai',
    });
    await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [id]);
  });
  arreterExecutant = demarrerExecutant(b.pool, EXECUTANTS, () => undefined, 100);
  arreterPublieur = demarrerPublieur(b.pool, b.valkey, b.espace, b.config.crochets, () => undefined, 100);
  // ADM-10 : le frontal relaie aussi les mises à niveau WebSocket vers l'API (même origine, témoin compris).
  await b.serveur.app.listen(0, '127.0.0.1');
  const portApi = Number(new URL(await b.serveur.app.getUrl()).port);
  frontal.on('upgrade', (req: IncomingMessage, socket, tete: Buffer) => {
    relais.urls.push(req.url ?? '');
    if (relais.coupe) {
      socket.destroy();
      return;
    }
    relais.sockets.add(socket);
    socket.on('close', () => relais.sockets.delete(socket));
    const amont = connect(portApi, '127.0.0.1', () => {
      const lignes = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        lignes.push(`${req.rawHeaders[i] ?? ''}: ${req.rawHeaders[i + 1] ?? ''}`);
      amont.write(`${lignes.join('\r\n')}\r\n\r\n`);
      amont.write(tete);
      socket.pipe(amont).pipe(socket);
    });
    amont.on('error', () => socket.destroy());
    socket.on('error', () => amont.destroy());
  });
  navigateur = await chromium.launch({ args: ['--no-proxy-server'] });
}, 240_000);
afterAll(async () => {
  CHAINE.nettoyer();
  await navigateur.close();
  await arreterExecutant();
  await arreterPublieur();
  frontal.close();
  await b.fermer();
  await adminJson(`/${REALM}`, 'DELETE').catch(() => undefined);
}, 60_000);

/** Relais WebSocket du frontal : coupure provoquée pour éprouver la reprise du panneau (ADM-10). */
const relais = { coupe: false, urls: [] as string[], sockets: new Set<{ destroy: () => void }>() };

/** Ouvre le panneau : sans session, il conduit au formulaire de Keycloak ; on s'y connecte. */
async function seConnecter(): Promise<Page> {
  // Le fichier ouvre seize sessions depuis la même adresse ; /api/v1/connexion et son retour sont limités
  // (20 en rafale, puis 2/s par adresse, API-05) : sans remise à zéro, la Nᵉ connexion reçoit 429 et le
  // panneau ne mène jamais à Keycloak. La limitation elle-même est éprouvée par tests/integration.
  await b.viderDebit();
  const page = await (await navigateur.newContext()).newPage();
  await page.goto(`${origine}/#/clients`);
  await page.waitForSelector('#kc-form-login', { timeout: 30_000 });
  await page.fill('#username', 'admin-essai');
  await page.fill('#password', mdp);
  await page.click('#kc-login');
  await page.waitForURL(`${origine}/`, { timeout: 30_000 });
  return page;
}

describe('T1-10 et ADM-05 — panneau de production sur l’API réelle', () => {
  it('ADM-05 : sans session, le panneau mène à Keycloak ; après connexion, témoin HttpOnly et aucun jeton lisible', async () => {
    const page = await seConnecter();
    const temoins = await page.context().cookies(origine);
    const session = temoins.find((c) => c.name === '__Host-souverain-session');
    expect(session).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', path: '/' });
    expect(await page.evaluate(() => document.cookie)).not.toContain('souverain-session');
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    expect(await page.locator('.bandeau-demo').count()).toBe(0);
    await page.close();
  }, 90_000);

  it('T1-10 et ADM-08 : créer un client puis le suspendre — la tâche 202 est exécutée et la liste relue', async () => {
    const page = await seConnecter();
    await page.goto(`${origine}/#/clients`);
    await page.waitForSelector('h1:text("Clients")');
    await page.fill('#client-nom', 'Coopérative des Pêcheurs');
    expect(await page.inputValue('#client-identifiant')).toBe('cooperative-des-pecheurs');
    await page.click('button:text("Créer le client")');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'Coopérative des Pêcheurs' }) });
    await ligne.waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Suspendre' }).click();
    await ligne.getByRole('button', { name: 'Réactiver' }).waitFor({ timeout: 30_000 });
    // Libellés, jamais les codes : cellule d'état et journal de l'action.
    expect(await ligne.locator('.etat').textContent()).toBe('suspendue');
    const journal = (await page.locator('.journal').textContent()) ?? '';
    expect(journal).toContain('suspendue');
    expect(journal).not.toContain('SUSPENDUE');
    const o = await b.pool.query<{ etat: string }>(
      "SELECT etat FROM organisations WHERE identifiant = 'cooperative-des-pecheurs'",
    );
    expect(o.rows[0]?.etat).toBe('SUSPENDUE');
    // Refus du serveur rendu en français : identifiant déjà pris.
    await page.fill('#client-nom', 'Coopérative des Pêcheurs');
    await page.click('button:text("Créer le client")');
    await expect
      .poll(() => page.locator('[role="alert"]').allInnerTexts(), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('déjà pris'));
    await page.close();
  }, 120_000);

  it('ADM-07 : panneau de production — suppression confirmée par le nom exact, au clavier, sans violation d’accessibilité', async () => {
    const page = await seConnecter();
    await page.goto(`${origine}/#/clients`);
    await page.fill('#client-nom', 'Client à supprimer');
    await page.keyboard.press('Enter');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'Client à supprimer' }) });
    await ligne.waitFor({ timeout: 15_000 });
    const violations = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
      ['serious', 'critical'].includes(v.impact ?? ''),
    );
    expect(violations.map((v) => v.id)).toEqual([]);
    await ligne.getByRole('button', { name: 'Supprimer' }).click();
    const dialogue = page.getByRole('dialog');
    const confirmer = dialogue.getByRole('button', { name: 'Confirmer' });
    await dialogue.getByRole('textbox').fill('client-a-supprime');
    expect(await confirmer.isDisabled()).toBe(true);
    await dialogue.getByRole('textbox').fill('client-a-supprimer');
    await confirmer.click();
    // E-32 §4 : suppression d'un locataire à double approbation — refus lisible en français, rien n'est supprimé.
    await expect
      .poll(() => page.locator('[role="alert"]').allInnerTexts(), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('approbation supplémentaire'));
    const etat = await b.pool.query<{ etat: string }>(
      "SELECT etat FROM organisations WHERE identifiant = 'client-a-supprimer'",
    );
    expect(etat.rows[0]?.etat).toBe('ACTIVE');
    await page.close();
  }, 120_000);

  it('DNS-02 : une extension créée depuis le panneau est enregistrée par le serveur', async () => {
    const page = await seConnecter();
    await page.goto(`${origine}/#/extensions`);
    await page.fill('#extension-nom', 'essaiweb');
    await page.click('button:text("Créer l’extension")');
    await page.locator('code', { hasText: '.essaiweb' }).waitFor({ timeout: 15_000 });
    const r = await b.pool.query("SELECT 1 FROM extensions WHERE nom = 'essaiweb'");
    expect(r.rowCount).toBe(1);
    await page.close();
  }, 90_000);

  it('ADM-10 : le tableau de bord reçoit en temps réel la création d’un client faite ailleurs', async () => {
    const page = await seConnecter();
    await page.goto(`${origine}/#/tableau`);
    await page.waitForSelector('h1:text("Tableau de bord")');
    // Un autre onglet (autre session) crée un client : le premier le voit arriver sans recharger.
    const autre = await seConnecter();
    await autre.goto(`${origine}/#/clients`);
    await autre.fill('#client-nom', 'Mairie en direct');
    await autre.click('button:text("Créer le client")');
    await page.locator('ol.flux li', { hasText: 'Client créé' }).first().waitFor({ timeout: 20_000 });
    await autre.close();
    await page.close();
  }, 120_000);

  it('ADM-05 : « Mes sessions » marque la session courante ; la déconnexion la révoque et mène à Keycloak', async () => {
    const page = await seConnecter();
    await page.goto(`${origine}/#/sessions`);
    await page.locator('td', { hasText: 'Cette session' }).waitFor({ timeout: 15_000 });
    await page.click('button:text("Se déconnecter")');
    await page.waitForURL(/\/protocol\/openid-connect\/logout/, { timeout: 15_000 });
    const r = await page.context().request.get(`${origine}/api/v1/sessions`);
    expect(r.status()).toBe(401);
    await page.close();
  }, 90_000);

  it('ADM-07 : chaque écran de production est sans violation grave d’accessibilité et tient dans 375 px', async () => {
    const page = await seConnecter();
    await page.setViewportSize({ width: 375, height: 800 });
    for (const [ecran, titre] of [
      ['tableau', 'Tableau de bord'],
      ['clients', 'Clients'],
      ['extensions', 'Extensions'],
      ['sessions', 'Mes sessions'],
      ['applications', 'Applications'],
      ['domaines', 'Domaines'],
      ['infrastructure', 'Infrastructure'],
    ] as const) {
      await page.goto(`${origine}/#/${ecran}`);
      await page.waitForSelector(`h1:text("${titre}")`);
      await page.waitForLoadState('networkidle');
      const violations = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
        ['serious', 'critical'].includes(v.impact ?? ''),
      );
      expect(violations.map((v) => `${ecran} : ${v.id}`)).toEqual([]);
      // Aucun défilement horizontal de la page : les tableaux larges défilent dans leur propre région.
      const largeur = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(largeur, ecran).toBeLessThanOrEqual(375);
    }
    await page.close();
  }, 120_000);

  it('ADM-07 : parcours au clavier — évitement, saisie, dialogue de confirmation (focus piégé), Échap annule', async () => {
    const page = await seConnecter();
    await page.goto(`${origine}/#/clients`);
    await page.waitForSelector('h1:text("Clients")');
    await page.waitForLoadState('networkidle');
    const actif = (): Promise<string> =>
      page.evaluate(() => {
        const e = document.activeElement;
        return e === null ? '' : `${e.tagName}#${e.id}|${e.textContent.trim()}`;
      });
    // Premier arrêt : le lien d'évitement ; Entrée mène au contenu principal.
    // Chargement neuf : le premier arrêt de tabulation est le lien d'évitement.
    await page.reload();
    await page.waitForSelector('h1:text("Clients")');
    await page.keyboard.press('Tab');
    expect(await actif()).toContain('Aller au contenu');
    await page.keyboard.press('Enter');
    // L'évitement mène au contenu sans quitter l'écran.
    expect(await actif()).toContain('#contenu');
    expect(page.url()).toContain('#/clients');
    // Passage d'un écran à l'autre au clavier : lien de navigation, Entrée, le focus va au contenu du nouvel écran.
    await page.getByRole('link', { name: 'Extensions' }).focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('h1:text("Extensions")');
    expect(await actif()).toContain('#contenu');
    await page.getByRole('link', { name: 'Clients' }).focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('h1:text("Clients")');
    // Saisie du client au clavier seul.
    for (let i = 0; i < 40 && !(await actif()).includes('#client-nom'); i++) await page.keyboard.press('Tab');
    expect(await actif()).toContain('#client-nom');
    await page.keyboard.type('Clavier seul');
    await page.keyboard.press('Enter');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'Clavier seul' }) });
    await ligne.waitFor({ timeout: 15_000 });
    // Jusqu'au bouton « Supprimer » de cette ligne, au clavier.
    const cible = ligne.getByRole('button', { name: 'Supprimer' });
    for (let i = 0; i < 80 && !(await cible.evaluate((b) => b === document.activeElement)); i++)
      await page.keyboard.press('Tab');
    expect(await cible.evaluate((b) => b === document.activeElement)).toBe(true);
    await page.keyboard.press('Enter');
    const dialogue = page.getByRole('dialog');
    await dialogue.waitFor();
    expect(await dialogue.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    const violations = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
      ['serious', 'critical'].includes(v.impact ?? ''),
    );
    expect(violations.map((v) => v.id)).toEqual([]);
    // Le focus reste dans la boîte de dialogue modale.
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      expect(
        await dialogue.evaluate((d) => d.contains(document.activeElement) || document.activeElement === document.body),
      ).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect.poll(() => dialogue.isVisible()).toBe(false);
    const r = await b.pool.query<{ etat: string }>("SELECT etat FROM organisations WHERE identifiant = 'clavier-seul'");
    expect(r.rows[0]?.etat).toBe('ACTIVE');
    await page.close();
  }, 120_000);

  it('ADM-05 : révoquer une autre session demande confirmation ; Annuler la garde, Confirmer la ferme', async () => {
    const autre = await seConnecter();
    const page = await seConnecter();
    await page.goto(`${origine}/#/sessions`);
    await page.locator('td', { hasText: 'Cette session' }).waitFor({ timeout: 15_000 });
    const avant = await page.getByRole('button', { name: 'Révoquer' }).count();
    expect(avant).toBeGreaterThan(0);
    // Ouverture au clavier, à 375 px : dialogue accessible et sans débordement ; Échap rend le focus au bouton.
    await page.setViewportSize({ width: 375, height: 800 });
    await page.getByRole('button', { name: 'Révoquer' }).first().focus();
    await page.keyboard.press('Enter');
    const dialogue = page.getByRole('dialog');
    await dialogue.waitFor();
    const graves = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
      ['serious', 'critical'].includes(v.impact ?? ''),
    );
    expect(graves.map((v) => v.id)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    expect((await dialogue.boundingBox())?.width ?? 999).toBeLessThanOrEqual(375);
    await page.keyboard.press('Escape');
    await expect.poll(() => dialogue.isVisible()).toBe(false);
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Révoquer');
    await page.getByRole('button', { name: 'Révoquer' }).first().click();
    await dialogue.getByRole('button', { name: 'Annuler' }).click();
    await expect.poll(() => dialogue.isVisible()).toBe(false);
    expect(await page.getByRole('button', { name: 'Révoquer' }).count()).toBe(avant);
    expect((await autre.context().request.get(`${origine}/api/v1/sessions`)).status()).toBe(200);
    // Révoquer toutes les autres sessions, chacune confirmée : l'autre onglet perd la sienne.
    for (let n = avant; n > 0; n--) {
      await page.getByRole('button', { name: 'Révoquer' }).first().click();
      await dialogue.getByRole('button', { name: 'Confirmer' }).click();
      await expect.poll(() => page.getByRole('button', { name: 'Révoquer' }).count(), { timeout: 15_000 }).toBe(n - 1);
    }
    expect((await autre.context().request.get(`${origine}/api/v1/sessions`)).status()).toBe(401);
    expect((await page.context().request.get(`${origine}/api/v1/sessions`)).status()).toBe(200);
    await autre.close();
    await page.close();
  }, 120_000);

  it('ADM-10 : notifications de tâche en temps réel — en file, démarrée, réussie', async () => {
    const page = await seConnecter();
    await page.goto(`${origine}/#/tableau`);
    await page.waitForSelector('h1:text("Tableau de bord")');
    const autre = await seConnecter();
    await autre.goto(`${origine}/#/clients`);
    await autre.fill('#client-nom', 'Tâches en direct');
    await autre.click('button:text("Créer le client")');
    const ligne = autre.locator('tr', { has: autre.locator('th', { hasText: 'Tâches en direct' }) });
    await ligne.waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Suspendre' }).click();
    for (const texte of ['Tâche en file', 'Tâche démarrée', 'Tâche réussie'])
      await page.locator('ol.flux li', { hasText: texte }).first().waitFor({ timeout: 30_000 });
    await page.locator('ol.flux li', { hasText: 'Client suspendu' }).first().waitFor({ timeout: 30_000 });
    await autre.close();
    await page.close();
  }, 120_000);

  it('ADM-10 : après une coupure, le panneau se reconnecte avec depuis et affiche les événements manqués', async () => {
    // L'heure d'ouverture du panneau est connue à la seconde (en-tête Date) : les événements des essais
    // précédents doivent être antérieurs d'au moins une seconde pleine pour être reconnus comme tels.
    await new Promise((ok) => setTimeout(ok, 2100));
    const page = await seConnecter();
    await page.goto(`${origine}/#/tableau`);
    await page.waitForSelector('h1:text("Tableau de bord")');
    const autre = await seConnecter();
    await autre.goto(`${origine}/#/clients`);
    const creer = async (nom: string): Promise<void> => {
      await autre.fill('#client-nom', nom);
      await autre.click('button:text("Créer le client")');
      await autre.locator('th', { hasText: nom }).waitFor({ timeout: 15_000 });
    };
    // Un premier événement reçu : le panneau connaît désormais un « dernier reçu ».
    await creer('Avant coupure');
    const crees = page.locator('ol.flux li', { hasText: 'Client créé' });
    await crees.first().waitFor({ timeout: 20_000 });
    const n = await crees.count();
    // Coupure : connexions fermées, reconnexions refusées pendant la création suivante.
    relais.coupe = true;
    relais.urls.length = 0;
    for (const x of relais.sockets) x.destroy();
    await creer('Pendant coupure');
    await expect.poll(() => relais.urls.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await new Promise((ok) => setTimeout(ok, 1500));
    expect(await crees.count()).toBe(n);
    relais.coupe = false;
    // Reprise : l'événement manqué est rejoué, une seule fois.
    await expect.poll(() => crees.count(), { timeout: 60_000 }).toBe(n + 1);
    // Le panneau du tableau (qui avait reçu un événement) se reconnecte en demandant la reprise.
    expect(relais.urls.some((u) => u.includes('depuis='))).toBe(true);
    await new Promise((ok) => setTimeout(ok, 1500));
    expect(await crees.count()).toBe(n + 1);
    await autre.close();
    await page.close();
  }, 150_000);

  it('T1-10 et docs/securite/verrouillage.md : la construction de production ne contient aucune démonstration', () => {
    const js = readdirSync(join(DIST, 'assets'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(DIST, 'assets', f), 'utf8'))
      .join('\n');
    for (const trace of ['souverainnet.demonstration', 'boutiquekarim', 'Boutique Karim', 'mairie-ouidah'])
      expect(js.includes(trace), trace).toBe(false);
    // Construction de production réelle : React de production (pas de traces de développement).
    expect(js.includes('registerInternalModuleStart')).toBe(false);
    expect(js.includes('/connexion')).toBe(true);
    // Un mode de construction inconnu est refusé (aucune construction « à moitié démonstration »).
    expect(() =>
      execFileSync(
        'npx',
        ['--no-install', 'vite', 'build', '--mode', 'essai', '--outDir', join(DIST, '..', 'web-refus')],
        {
          cwd: WEB,
          stdio: 'pipe',
        },
      ),
    ).toThrow(/mode de construction inconnu/);
  });
});
