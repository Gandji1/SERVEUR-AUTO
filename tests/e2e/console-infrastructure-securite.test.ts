/**
 * A4, écrans « Infrastructure » et « Sécurité et audit » (TDR §11.2, CLU-04, E-20, AUD-01, ADM-01, ADM-07) : panneau de
 * production, API réelle. Une machine s'inscrit avec le jeton créé À L'ÉCRAN (route d'agent réelle), puis l'écran
 * l'approuve avec l'empreinte lue sur la machine ; le journal d'audit est exporté et sa chaîne recalculée dans le navigateur.
 * Aucune machine physique ici : le TPM réel n'est pas éprouvé (non vérifié, voir docs/exploitation/noeuds.md).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sceller } from '../../apps/api/src/donnees/audit.js';
import { executantsNoeuds } from '../../apps/api/src/domaine/noeuds.js';
import { requete } from '../integration/api-base.js';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
beforeAll(async () => {
  c = await demarrerConsole('console-infra-securite', { executants: executantsNoeuds() });
}, 240_000);
afterAll(async () => {
  await c.fermer();
}, 60_000);

const alertes = (page: import('playwright-core').Page): Promise<string[]> =>
  page.locator('[role="alert"]').allInnerTexts();

describe('A4 — écran Infrastructure sur l’API réelle', () => {
  it('CLU-04, E-20 : créer un jeton d’inscription, inscrire la machine, l’approuver avec la bonne empreinte', async () => {
    const page = await c.ouvrir('super_administrateur', '#/infrastructure');
    await page.waitForSelector('h1:text("Infrastructure")');
    await page.fill('#inf-region', 'mere');
    await page.getByLabel('Travail').check();
    await page.click('button:text("Créer le jeton")');
    const jeton = (await page.locator('code', { hasText: 'nod_ins_' }).innerText()).trim();
    expect(jeton).toMatch(/^nod_ins_[A-Za-z0-9_-]{43}$/);
    await c.b.viderDebit();
    const ek = randomBytes(32).toString('hex');
    const ins = await requete(c.b.serveur, 'POST', '/api/v1/agent/inscription', {
      corps: { jeton, empreinteEk: ek, nomHote: 'poly-a4' },
    });
    expect(ins.statut).toBe(201);
    await page.reload();
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'poly-a4' }) });
    await ligne.waitFor({ timeout: 15_000 });
    // Une empreinte autre que celle annoncée par la machine : le serveur refuse l'admission, l'écran le dit.
    await ligne.getByRole('button', { name: 'Approuver' }).click();
    await page.fill('#inf-empreinte', randomBytes(32).toString('hex'));
    await page.click('button:text("Approuver le nœud")');
    await expect.poll(() => alertes(page), { timeout: 30_000 }).not.toEqual([]);
    const refus = await c.b.proprietaire.query<{ etat: string }>('SELECT etat FROM noeuds WHERE nom_hote = $1', [
      'poly-a4',
    ]);
    expect(refus.rows[0]?.etat).toBe('INSCRIT');
    // La bonne empreinte : la machine entre en admission.
    await ligne.getByRole('button', { name: 'Approuver' }).click();
    await page.fill('#inf-empreinte', ek);
    await page.click('button:text("Approuver le nœud")');
    await expect
      .poll(
        async () =>
          (await c.b.proprietaire.query<{ etat: string }>('SELECT etat FROM noeuds WHERE nom_hote = $1', ['poly-a4']))
            .rows[0]?.etat,
        { timeout: 30_000 },
      )
      .toBe('ADMISSION');
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('PRF-04 : sans mesure réelle des liaisons, l’écran dit « non mesuré » ; erreur 500 et session expirée', async () => {
    const page = await c.ouvrir('operateur', '#/infrastructure');
    await page.waitForSelector('h1:text("Infrastructure")');
    await expect.poll(() => page.locator('main').innerText(), { timeout: 15_000 }).toContain('non mesuré');
    c.pannes.erreur500 = /\/nodes/;
    await page.reload();
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('Erreur du serveur'));
    c.pannes.erreur500 = undefined;
    c.pannes.expiree = true;
    await page.reload();
    await page.waitForURL(/\/api\/v1\/connexion/, { timeout: 15_000 });
    c.pannes.expiree = false;
    await page.context().close();
  }, 60_000);

  it('ADM-01 : le support ne peut ni créer de jeton ni lire les nœuds — refus du serveur, en français', async () => {
    const page = await c.ouvrir('support', '#/infrastructure');
    await page.waitForSelector('h1:text("Infrastructure")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('rôle ne permet pas'));
    await page.context().close();
  }, 60_000);
});

describe('A4 — écran Sécurité et audit sur l’API réelle', () => {
  it('AUD-01 : consulter le journal, l’exporter, vérifier la chaîne dans le navigateur ; une chaîne altérée est dénoncée', async () => {
    const page = await c.ouvrir('super_administrateur', '#/securite');
    await page.waitForSelector('h1:text("Sécurité et audit")');
    await page.click('button:text("Consulter")');
    await page.locator('tbody tr').first().waitFor({ timeout: 15_000 });
    // Le scellement est une tâche de fond de l'API : ici, on la joue pour que l'export contienne des entrées.
    await sceller(c.b.pool);
    await page.click('button:text("Exporter et vérifier la chaîne")');
    await page
      .getByRole('status')
      .filter({ hasText: /Chaîne vérifiée : [1-9]\d* entrée/ })
      .waitFor({ timeout: 15_000 });
    // Export altéré en route (une entrée modifiée) : la vérification locale recalcule et dénonce la rupture.
    await page.route('**/api/v1/audit/export', async (route) => {
      const r = await route.fetch();
      const texte = await r.text();
      const lignes = texte.trim().split('\n');
      const o = JSON.parse(lignes[0] ?? '{}') as Record<string, unknown>;
      o['contenu'] = `${String(o['contenu'])} `;
      lignes[0] = JSON.stringify(o);
      await route.fulfill({ response: r, body: `${lignes.join('\n')}\n` });
    });
    await page.click('button:text("Exporter et vérifier la chaîne")');
    await page.getByRole('status').filter({ hasText: 'CHAÎNE ROMPUE' }).waitFor({ timeout: 15_000 });
    // La rupture est aussi MONTRÉE (style d'erreur), pas seulement écrite.
    expect(await page.getByRole('status').filter({ hasText: 'CHAÎNE ROMPUE' }).getAttribute('class')).toContain(
      'erreur',
    );
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('ADM-01 : le support n’a pas le droit de lire le journal d’audit — refus du serveur, en français', async () => {
    const page = await c.ouvrir('support', '#/securite');
    await page.click('button:text("Consulter")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('rôle ne permet pas'));
    await page.context().close();
  }, 60_000);

  it('ADM-01 : la table des droits est affichée telle que le serveur l’applique', async () => {
    const page = await c.ouvrir('auditeur', '#/securite');
    await page.waitForSelector('#sec-role');
    await page.selectOption('#sec-role', 'auditeur');
    const texte = await page.locator('#sec-roles').locator('xpath=..').innerText();
    expect(texte).toContain('audit.lire');
    expect(texte).not.toContain('domaine.gerer');
    await page.context().close();
  }, 60_000);
});
