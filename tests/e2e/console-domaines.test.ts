/**
 * A4, écrans « Domaines », « Support et abus » et « Clients d'accès » (TDR §11.2, ADM-05, ADM-07, DNS-01, APP-18) :
 * panneau de production, API réelle (PostgreSQL, Valkey), navigateur réel. Compte réel de chaque rôle ; Keycloak non
 * utilisé (jeton d'essai vérifié par VerificateurOidc).
 */
import AxeBuilder from '@axe-core/playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { autoriserExtensions } from '../integration/liste-signee.js';
import { chaineEssai } from '../securite/pki-outils.js';
import { EXECUTANTS } from '../../apps/api/src/principal.js';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
const CHAINE = chaineEssai(['essaiweb']);
beforeAll(async () => {
  c = await demarrerConsole('console-domaines', { executants: EXECUTANTS, config: { chainePubliee: CHAINE.chaine } });
  await autoriserExtensions(c.b.pool, ['essaiweb']);
  expect((await c.api('super_administrateur', 'POST', '/api/v1/extensions', { nom: 'essaiweb' })).statut).toBe(201);
  expect(
    (
      await c.api('super_administrateur', 'POST', '/api/v1/organizations', {
        nom: 'Coopérative A4',
        identifiant: 'coop-a4',
      })
    ).statut,
  ).toBe(201);
}, 240_000);
afterAll(async () => {
  CHAINE.nettoyer();
  await c.fermer();
}, 60_000);

const alertes = (page: import('playwright-core').Page): Promise<string[]> =>
  page.locator('[role="alert"]').allInnerTexts();

describe('A4 — écran Domaines sur l’API réelle', () => {
  it('ADM-05, DNS-01 : vérifier, réserver un nom, relire la liste, créer un enregistrement A ; aucun hôte externe', async () => {
    const page = await c.ouvrir('super_administrateur', '#/domaines');
    await page.waitForSelector('h1:text("Domaines")');
    await page.selectOption('#dom-client', { label: 'Coopérative A4' });
    await page.fill('#dom-etiquette', 'lamer');
    await page.selectOption('#dom-ext', 'essaiweb');
    await page.click('button:text("Vérifier la disponibilité")');
    await page.getByRole('status').filter({ hasText: 'lamer.essaiweb est disponible' }).waitFor({ timeout: 15_000 });
    await page.click('button:text("Réserver")');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'lamer.essaiweb' }) });
    await ligne.waitFor({ timeout: 15_000 });
    const base = await c.b.proprietaire.query<{ etat: string }>("SELECT etat FROM noms WHERE etiquette = 'lamer'");
    expect(base.rowCount).toBe(1);
    // Nom pris : refus du serveur rendu en français, sans code technique.
    await page.fill('#dom-etiquette', 'lamer');
    await page.click('button:text("Réserver")');
    await expect.poll(() => alertes(page), { timeout: 15_000 }).toContainEqual(expect.stringContaining('déjà'));
    await ligne.getByRole('button', { name: 'Enregistrements' }).click();
    await page.waitForSelector('h2:text("Enregistrements de lamer.essaiweb")');
    await page.fill('#enr-valeur', '192.0.2.10');
    await page.click('button:text("Créer l’enregistrement")');
    // Sur un nom seulement réservé, le serveur refuse l'enregistrement : message en français, rien d'écrit.
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('ne s’écrivent pas'));
    // Attribution (tâche 202 exécutée), puis l'enregistrement est accepté.
    await ligne.getByRole('button', { name: 'Attribuer' }).click();
    await ligne.getByRole('button', { name: 'Libérer' }).waitFor({ timeout: 30_000 });
    await ligne.getByRole('button', { name: 'Enregistrements' }).click();
    // E-14 : une adresse hors des plages publiques du MOA est refusée par le serveur, dite en français.
    await page.fill('#enr-valeur', '192.0.2.10');
    await page.click('button:text("Créer l’enregistrement")');
    await expect.poll(() => alertes(page), { timeout: 15_000 }).toContainEqual(expect.stringContaining('E-14'));
    await page.selectOption('#enr-type', 'TXT');
    await page.fill('#enr-valeur', 'v=essai-a4');
    await page.click('button:text("Créer l’enregistrement")');
    await page.locator('td', { hasText: 'v=essai-a4' }).waitFor({ timeout: 15_000 });
    const n = await c.b.proprietaire.query('SELECT 1 FROM enregistrements_dns WHERE valeur LIKE $1', ['%v=essai-a4%']);
    expect(n.rowCount).toBe(1);
    expect(c.externes).toEqual([]);
    const violations = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
      ['serious', 'critical'].includes(v.impact ?? ''),
    );
    expect(violations.map((v) => v.id)).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('ADM-01 : sans route de rôle, l’écran propose l’action et le SERVEUR refuse — « droit refusé » en français, rien n’est créé', async () => {
    const page = await c.ouvrir('auditeur', '#/domaines');
    await page.waitForSelector('h1:text("Domaines")');
    await page.locator('tr', { has: page.locator('th', { hasText: 'lamer.essaiweb' }) }).waitFor({ timeout: 15_000 });
    await page.selectOption('#dom-client', { label: 'Coopérative A4' });
    await page.fill('#dom-etiquette', 'interdit');
    await page.selectOption('#dom-ext', 'essaiweb');
    await page.click('button:text("Réserver")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('rôle ne permet pas'));
    const n = await c.b.proprietaire.query("SELECT 1 FROM noms WHERE etiquette = 'interdit'");
    expect(n.rowCount).toBe(0);
    await page.context().close();
  }, 60_000);

  it('ADM-05 : erreur 500 du serveur rendue en français, session expirée → connexion', async () => {
    const page = await c.ouvrir('super_administrateur', '#/domaines');
    await page.waitForSelector('h1:text("Domaines")');
    c.pannes.erreur500 = /\/api\/v1\/domains\?/;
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

  it('ADM-07 : Support et abus et Logiciels d’accès (clients d’accès du TDR) disent ce qui n’est pas livré, sans donnée inventée', async () => {
    // Un nom suspendu pour abus (action de la plateforme) apparaît dans la liste à examiner.
    const id =
      (await c.b.proprietaire.query<{ id: string }>("SELECT id FROM noms WHERE etiquette = 'lamer'")).rows[0]?.id ?? '';
    const sus = await c.api('super_administrateur', 'POST', `/api/v1/domains/${id}/actions/suspendre`, {
      motif: 'Signalement d’abus vérifié par le support',
    });
    expect(sus.statut).toBe(200);
    await expect
      .poll(
        async () =>
          (await c.b.proprietaire.query<{ etat: string }>('SELECT etat FROM noms WHERE id = $1', [id])).rows[0]?.etat,
        { timeout: 30_000 },
      )
      .toBe('SUSPENDU');
    const page = await c.ouvrir('support', '#/support');
    await page.waitForSelector('h1:text("Support et abus")');
    await page.locator('tr', { has: page.locator('th', { hasText: 'lamer.essaiweb' }) }).waitFor({ timeout: 15_000 });
    expect(await page.locator('main').innerText()).toContain('non livrés');
    await page.goto(`${c.origine}/#/acces`);
    await page.waitForSelector('h1:text("Logiciels d’accès")');
    expect(await page.locator('main').innerText()).toContain('non livrés');
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 60_000);
});
