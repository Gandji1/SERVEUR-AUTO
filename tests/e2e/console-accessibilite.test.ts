/**
 * A4, ADM-07 — accessibilité et langue de TOUS les écrans de la console et du portail, dans un navigateur réel : aucune
 * violation grave ou critique (axe), aucun jeton de message non résolu (« nav.… »), aucune ressource hors de l'origine.
 */
import AxeBuilder from '@axe-core/playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
beforeAll(async () => {
  c = await demarrerConsole('console-a11y');
}, 240_000);
afterAll(async () => {
  await c.fermer();
}, 60_000);

const ECRANS = [
  'tableau',
  'clients',
  'extensions',
  'applications',
  'domaines',
  'donnees',
  'sauvegardes',
  'infrastructure',
  'securite',
  'acces',
  'services',
  'facturation',
  'support',
  'autonomie',
  'sessions',
];

describe('ADM-07 — accessibilité de chaque écran', () => {
  it('ADM-07 : les quinze entrées de la console n’ont aucune violation grave et parlent français', async () => {
    const page = await c.ouvrir('super_administrateur', '#/tableau');
    for (const e of ECRANS) {
      const avant = c.appels.length;
      await page.goto(`${c.origine}/#/${e}`);
      await page.waitForSelector('h1');
      await page.waitForTimeout(400);
      const violations = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
        ['serious', 'critical'].includes(v.impact ?? ''),
      );
      expect([e, violations.map((v) => v.id)]).toEqual([e, []]);
      // Chaque écran se charge SANS erreur de l'API (hors flux temps réel, et hors facturation dont les routes sont à fusionner,
      // et hors écrans à jeton qui attendent le jeton) : une requête mal formée serait rendue en alerte ici.
      if (!['facturation', 'applications', 'donnees'].includes(e)) {
        const refus = c.appels.slice(avant).filter((a) => a.startsWith('  -> ') && !a.includes('/api/v1/eve'));
        expect([e, refus]).toEqual([e, []]);
        expect([e, await page.locator('[role="alert"]').allInnerTexts()]).toEqual([e, []]);
      }
      // Hors des identifiants techniques (<code> : actions du journal d'audit, droits de la table), jamais un jeton du catalogue.
      const texte = await page.evaluate(() => {
        const copie = document.querySelector('main')?.cloneNode(true) as HTMLElement;
        copie.querySelectorAll('code').forEach((x) => {
          x.remove();
        });
        return copie.textContent;
      });
      expect([
        e,
        /\b(nav|commun|erreur|domaines|applications|sauvegardes|securite|services|facturation|autonomie)\.[a-z_]+/.test(
          texte,
        ),
      ]).toEqual([e, false]);
    }
    expect(await page.getAttribute('html', 'lang')).toBe('fr');
    // Les liens « Clients » et « Extensions » restent uniques par nom : tests/e2e/panneau-api.test.ts les désigne ainsi.
    expect(await page.getByRole('link', { name: 'Clients' }).count()).toBe(1);
    expect(await page.getByRole('link', { name: 'Extensions' }).count()).toBe(1);
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 240_000);

  it('ADM-07 : le portail locataire est accessible et ne charge rien hors de son origine', async () => {
    const page = await c.ouvrir('support', '#/applications', '/portail.html');
    await page.waitForSelector('#acces-jeton');
    const violations = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
      ['serious', 'critical'].includes(v.impact ?? ''),
    );
    expect(violations.map((v) => v.id)).toEqual([]);
    expect(await page.getAttribute('html', 'lang')).toBe('fr');
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 60_000);
});
