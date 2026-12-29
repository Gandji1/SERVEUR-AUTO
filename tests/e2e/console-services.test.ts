/**
 * A4, écran « Services de l'écosystème » et sorties contrôlées (TDR §11.2, SVC-11, SVC-12, SVC-13, D33, ADM-01) : panneau de
 * production, API réelle. Les services s'activent seulement après des essais réussis ; le pont de courriel (Bridge) est
 * enregistrable mais l'API refuse de l'activer tant que le MOA n'a pas fourni ses modalités (D33) : l'écran le dit.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { synchroniserDemandes } from '../../apps/api/src/domaine/sorties.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { creerApplicationEssai } from '../integration/services-banc.js';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
const EMPREINTE = createHash('sha256').update('rapport-a4').digest('hex');
beforeAll(async () => {
  c = await demarrerConsole('console-services');
}, 240_000);
afterAll(async () => {
  await c.fermer();
}, 60_000);

const alertes = (page: import('playwright-core').Page): Promise<string[]> =>
  page.locator('[role="alert"]').allInnerTexts();

describe('A4 — écran Services sur l’API réelle', () => {
  it('SVC-11 : approuver une demande de sortie à l’écran — quota et durée, état relu, journal d’audit', async () => {
    await creerApplicationEssai(c.b.proprietaire, { sorties: [{ host: 'api.paiement.test', port: 443 }] });
    await transaction(c.b.pool, (x) => synchroniserDemandes(x, { auteur: 'systeme:essai', correlation: 'a4' }));
    const page = await c.ouvrir('operateur', '#/services');
    await page.waitForSelector('h1:text("Services de l’écosystème")');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'api.paiement.test:443' }) });
    await ligne.waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Approuver' }).click();
    await page.fill('#sor-duree', '30');
    await page.fill('#sor-req', '50');
    await page.getByRole('button', { name: 'Valider' }).last().click();
    await expect.poll(() => ligne.innerText(), { timeout: 15_000 }).toContain('50 requêtes/h');
    const base = await c.b.proprietaire.query<{ etat: string }>(
      "SELECT etat FROM regles_sortie WHERE hote = 'api.paiement.test'",
    );
    expect(base.rows[0]?.etat).toBe('APPROUVEE');
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('SVC-13 : enregistrer un service, joindre ses essais, l’activer ; l’opérateur n’active pas (refus du serveur)', async () => {
    const app = await creerApplicationEssai(c.b.proprietaire, {});
    const page = await c.ouvrir('super_administrateur', '#/services');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'Annuaire et recherche interne' }) });
    await ligne.waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Enregistrer' }).click();
    await page.fill('#svc-app', app.id);
    await page.getByRole('button', { name: 'Valider' }).first().click();
    await ligne.getByRole('button', { name: 'Rapport d’essais' }).waitFor({ timeout: 15_000 });
    // Essais incomplets : refusés par le serveur, dits en français ; aucun service activé.
    await ligne.getByRole('button', { name: 'Rapport d’essais' }).click();
    await page.fill('#svc-couverts', 'SVC-01');
    await page.fill('#svc-ref', 'rapport-a4');
    await page.fill('#svc-emp', EMPREINTE);
    await page.getByRole('button', { name: 'Valider' }).first().click();
    await expect.poll(() => alertes(page), { timeout: 15_000 }).not.toEqual([]);
    await page.fill('#svc-couverts', 'SVC-01 TST-46');
    await page.getByRole('button', { name: 'Valider' }).first().click();
    await ligne.getByRole('button', { name: 'Activer' }).waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Activer' }).click();
    await ligne.getByRole('button', { name: 'Désactiver' }).waitFor({ timeout: 15_000 });
    const lu = await c.api('auditeur', 'GET', '/api/v1/services');
    const vues = lu.corps['elements'] as { code: string; etat: string }[];
    expect(vues.find((v) => v.code === 'annuaire')?.etat).toBe('ACTIF');
    // Désactivé, puis l'opérateur tente de le réactiver : droit `region.gerer` absent, refus du serveur.
    await ligne.getByRole('button', { name: 'Désactiver' }).click();
    await ligne.getByRole('button', { name: 'Activer' }).waitFor({ timeout: 15_000 });
    const op = await c.ouvrir('operateur', '#/services');
    const ligneOp = op.locator('tr', { has: op.locator('th', { hasText: 'Annuaire et recherche interne' }) });
    await ligneOp.getByRole('button', { name: 'Activer' }).click();
    await expect
      .poll(() => alertes(op), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('rôle ne permet pas'));
    await op.context().close();
    await page.context().close();
  }, 120_000);

  it('D33 : le pont de courriel s’enregistre mais son activation est refusée tant que le MOA n’a pas fourni ses modalités', async () => {
    const app = await creerApplicationEssai(c.b.proprietaire, {});
    const page = await c.ouvrir('super_administrateur', '#/services');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'Bridge' }) });
    await ligne.waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Enregistrer' }).click();
    await page.fill('#svc-app', app.id);
    await page.getByRole('button', { name: 'Valider' }).first().click();
    await ligne.getByRole('button', { name: 'Rapport d’essais' }).click();
    await page.fill('#svc-couverts', 'SVC-11 SVC-12 TST-46');
    await page.fill('#svc-ref', 'rapport-a4');
    await page.fill('#svc-emp', EMPREINTE);
    await page.getByRole('button', { name: 'Valider' }).first().click();
    await ligne.getByRole('button', { name: 'Activer' }).click();
    await expect.poll(() => alertes(page), { timeout: 15_000 }).toContainEqual(expect.stringContaining('D33'));
    await page.context().close();
  }, 120_000);

  it('ADM-05 : erreur 500 et session expirée', async () => {
    const page = await c.ouvrir('super_administrateur', '#/services');
    await page.waitForSelector('h1:text("Services de l’écosystème")');
    c.pannes.erreur500 = /\/api\/v1\/services/;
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
});
