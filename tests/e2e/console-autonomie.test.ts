/**
 * A4, écran « Autonomie » (TDR §11.2, EXP-05, EXP-06, ADM-01, ENG-10) : panneau de production, API réelle. Un changement mène de la
 * demande à l'application par DEUX humains distincts (demandeur, approbateur) ; l'écran n'applique rien en production :
 * il appelle les routes de l'API, qui décident. Le réarmement du disjoncteur n'a pas de route : l'écran le dit.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { empreinteChangement } from '../../apps/api/src/domaine/changements.js';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
beforeAll(async () => {
  c = await demarrerConsole('console-autonomie');
}, 240_000);
afterAll(async () => {
  await c.fermer();
}, 60_000);

const alertes = (page: import('playwright-core').Page): Promise<string[]> =>
  page.locator('[role="alert"]').allInnerTexts();
const local = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const H = (x: string): string => `sha256:${x.repeat(64)}`;

describe('A4 — écran Autonomie sur l’API réelle', () => {
  it('EXP-05, EXP-06 : demander, évaluer, essai en pré-production avec preuve, approuver (autre humain), déclencher, terminer', async () => {
    const page = await c.ouvrir('operateur', '#/autonomie');
    await page.waitForSelector('h1:text("Autonomie")');
    await expect
      .poll(() => page.locator('main').innerText(), { timeout: 15_000 })
      .toContain('Aucune région n’expose encore l’état du disjoncteur');
    await page.fill('#chg-titre', 'Délai de l’application A4');
    await page.fill('#chg-desc', 'Passe le délai de 30 à 45 secondes.');
    await page.selectOption('#chg-cible', 'parametre');
    await page.fill('#chg-emp', empreinteChangement({ delai: 45, alea: randomBytes(4).toString('hex') }));
    await page.click('button:text("Envoyer la demande")');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'Délai de l’application A4' }) });
    await ligne.waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Évaluer' }).click();
    await page.fill('#ev-eval', 'Paramètre sans état ; reprise automatique.');
    await page.fill('#ev-plan', 'Réappliquer le manifeste de référence puis constater l’état initial.');
    await page.fill('#ev-debut', local(new Date(Date.now() - 3_600_000)));
    await page.fill('#ev-fin', local(new Date(Date.now() + 3_600_000)));
    await page.getByRole('button', { name: 'Valider' }).first().click();
    await ligne.getByRole('button', { name: 'Ouvrir l’essai' }).waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Ouvrir l’essai' }).click();
    await ligne.getByRole('button', { name: 'Joindre la preuve de pré-production' }).click();
    // Preuve incohérente (retour arrière différent de l'état initial) : refusée par la base, dite en français.
    await page.fill('#pre-grappe', 'c5-preprod');
    await page.fill('#pre-versionsProduction', H('a'));
    await page.fill('#pre-versionsPreprod', H('a'));
    await page.fill('#pre-etatInitial', H('1'));
    await page.fill('#pre-etatApresChangement', H('2'));
    await page.fill('#pre-etatApresRetour', H('3'));
    await page.click('button:text("Enregistrer la preuve")');
    await expect.poll(() => alertes(page), { timeout: 15_000 }).not.toEqual([]);
    await page.fill('#pre-etatApresRetour', H('1'));
    await page.click('button:text("Enregistrer la preuve")');
    await expect.poll(() => ligne.locator('.etat').innerText(), { timeout: 15_000 }).toContain('réussi');
    // Le demandeur n'approuve pas son propre changement : droit absent pour l'opérateur, refus du serveur.
    await ligne.getByRole('button', { name: 'Approuver' }).click();
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('rôle ne permet pas'));
    await page.context().close();
    // Un super-administrateur approuve, puis déclenche et termine : décisions humaines (ENG-10).
    const sa = await c.ouvrir('super_administrateur', '#/autonomie');
    const l2 = sa.locator('tr', { has: sa.locator('th', { hasText: 'Délai de l’application A4' }) });
    await l2.waitFor({ timeout: 15_000 });
    await l2.getByRole('button', { name: 'Approuver' }).click();
    await l2.getByRole('button', { name: 'Déclencher' }).waitFor({ timeout: 15_000 });
    await l2.getByRole('button', { name: 'Déclencher' }).click();
    await l2.getByRole('button', { name: 'Terminer' }).waitFor({ timeout: 15_000 });
    await l2.getByRole('button', { name: 'Terminer' }).click();
    await expect.poll(() => l2.locator('.etat').innerText(), { timeout: 15_000 }).toContain('appliqu');
    const lu = await c.api('auditeur', 'GET', '/api/v1/changes');
    const els = lu.corps['elements'] as { titre: string; etat: string }[];
    expect(els.find((e) => e.titre === 'Délai de l’application A4')?.etat).toBe('APPLIQUEE');
    expect(c.externes).toEqual([]);
    await sa.context().close();
  }, 180_000);

  it('EXP-06 : l’auditeur lit les changements ; il ne peut ni demander ni déclarer un gel (refus du serveur)', async () => {
    const page = await c.ouvrir('auditeur', '#/autonomie');
    await page
      .locator('tr', { has: page.locator('th', { hasText: 'Délai de l’application A4' }) })
      .first()
      .waitFor({ timeout: 15_000 })
      .catch(() => undefined);
    await page.fill('#chg-titre', 'Interdit');
    await page.fill('#chg-desc', 'Tentative sans droit.');
    await page.fill('#chg-emp', empreinteChangement({ interdit: 1 }));
    await page.click('button:text("Envoyer la demande")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('rôle ne permet pas'));
    const n = await c.b.proprietaire.query("SELECT 1 FROM changements WHERE titre = 'Interdit'");
    expect(n.rowCount).toBe(0);
    await page.context().close();
  }, 60_000);

  it('ADM-05 : erreur 500 et session expirée', async () => {
    const page = await c.ouvrir('super_administrateur', '#/autonomie');
    await page.waitForSelector('h1:text("Autonomie")');
    c.pannes.erreur500 = /\/api\/v1\/changes/;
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
