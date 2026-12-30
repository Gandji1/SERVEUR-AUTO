/**
 * APP-17, CLI-30 — le choix « hors connexion » dans la console (écran Applications) et dans le portail (« Déposer du code »),
 * sur navigateur réel, API et PostgreSQL réels : l'option est visible, expliquée en français, désactivée par défaut ; la console
 * la modifie après confirmation (journal d'audit) ; le portail la joint au déploiement ; aucune violation grave (axe).
 * Le dépôt du portail est simulé côté navigateur (route interceptée) : le stockage présigné n'est pas atteignable ici.
 */
import AxeBuilder from '@axe-core/playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import type { Moteur } from '../../apps/api/src/domaine/applications.js';
import { creerSite } from '../integration/hors-connexion-banc.js';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
beforeAll(async () => {
  const moteur = {
    get pool() {
      return c.b.pool;
    },
    grappe: undefined as never,
    chaine: undefined as never,
    registreInterne: 'registre.interne:5000',
    quotas: { memoireOctets: 2 ** 40, processeurMillicoeurs: 10 ** 6, disqueOctets: 2 ** 50 },
    modeleEspace: '',
  } as Moteur;
  c = await demarrerConsole('console-hc', { config: { moteur } });
}, 240_000);
afterAll(async () => {
  await c.fermer();
}, 60_000);

const graves = async (page: Page): Promise<string[]> =>
  (await new AxeBuilder({ page }).analyze()).violations
    .filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))
    .map((v) => v.id);
const offlineDe = async (id: string): Promise<unknown> =>
  (
    await c.b.proprietaire.query<{ manifeste: { spec: { offline?: unknown } } }>(
      'SELECT manifeste FROM applications WHERE id = $1',
      [id],
    )
  ).rows[0]?.manifeste.spec.offline;

async function ouvrir(l: { organisationId: string; jeton: string }, hash: string, chemin: string): Promise<Page> {
  const page = await c.ouvrir('super_administrateur', hash, chemin);
  await page.fill('#acces-org', l.organisationId);
  await page.fill('#acces-jeton', l.jeton);
  await page.click('button:text("Ouvrir")');
  return page;
}

describe('APP-17 CLI-30 : console — afficher et modifier le hors connexion d’une application', () => {
  it('CLI-30 : désactivé par défaut ; activation en lecture avec confirmation ; manifeste et journal d’audit changés ; axe sans violation grave', async () => {
    const l = await c.b.locataire();
    const s = await creerSite(c.b, l, undefined);
    const page = await ouvrir(l, '#/applications', '/');
    await page.getByRole('heading', { name: 'Hors connexion Internet d’une application' }).waitFor({ timeout: 20_000 });
    await page.selectOption('#hc-application', s.applicationId);
    await page.getByRole('status').filter({ hasText: 'Choix actuel : Désactivé' }).waitFor();
    // Explication en français : la conséquence est dite.
    expect(await page.locator('main').innerText()).toContain(
      'après une première visite en ligne, le site s’ouvre sans Internet',
    );
    await page.getByLabel('Le site peut s’ouvrir sans Internet').check();
    await page.getByLabel(/Pages disponibles hors connexion/).fill('/\n/catalogue/*');
    await page.getByLabel(/Espace maximal sur l’appareil/).fill('12');
    await page.click('button:text("Enregistrer le choix")');
    // Rien n'est changé avant la confirmation.
    await page.getByRole('dialog').waitFor();
    expect(await offlineDe(s.applicationId)).toBeUndefined();
    expect(await graves(page)).toEqual([]);
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmer' }).click();
    await page.getByRole('status').filter({ hasText: 'Choix actuel : Lecture seule' }).waitFor({ timeout: 20_000 });
    expect(await offlineDe(s.applicationId)).toEqual({ level: 'L', routes: ['/', '/catalogue/*'], quotaMb: 12 });
    const j = await c.b.proprietaire.query(
      "SELECT 1 FROM journal_audit WHERE action = 'application.hors_connexion_modifie' AND ressource = $1",
      [`application/${s.applicationId}`],
    );
    expect(j.rowCount).toBe(1);
    expect(await graves(page)).toEqual([]);
    // Désactiver : même chemin, le bloc disparaît.
    await page.getByLabel('Le site peut s’ouvrir sans Internet').uncheck();
    await page.click('button:text("Enregistrer le choix")');
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmer' }).click();
    await page.getByRole('status').filter({ hasText: 'Choix actuel : Désactivé' }).waitFor({ timeout: 20_000 });
    expect(await offlineDe(s.applicationId)).toBeUndefined();
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('APP-17 : un refus du serveur (site non statique sans pages) est dit en français et ne change rien', async () => {
    const l = await c.b.locataire();
    const s = await creerSite(c.b, l, undefined);
    const page = await ouvrir(l, '#/applications', '/');
    await page.getByRole('heading', { name: 'Hors connexion Internet d’une application' }).waitFor({ timeout: 20_000 });
    await page.selectOption('#hc-application', s.applicationId);
    await page.getByLabel('Le site peut s’ouvrir sans Internet').check();
    await page.click('button:text("Enregistrer le choix")');
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmer' }).click();
    await expect
      .poll(() => page.locator('[role="alert"]').allInnerTexts(), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('doit lister les pages'));
    expect(await offlineDe(s.applicationId)).toBeUndefined();
    await page.context().close();
  }, 60_000);
});

describe('APP-17 CLI-30 : portail — « Déposer du code » propose le choix et le joint au déploiement', () => {
  it('CLI-30 : le choix de l’application visée est affiché ; le déploiement porte le choix explicite ; axe sans violation grave', async () => {
    const l = await c.b.locataire();
    const s = await creerSite(c.b, l, { level: 'L', routes: ['/'] });
    const page = await ouvrir(l, '#/depot', '/portail.html');
    const corps: unknown[] = [];
    await page.route('**/api/v1/depots-sources**', async (r) => {
      const req = r.request();
      if (req.url().endsWith('/actions/deployer')) {
        corps.push(JSON.parse(req.postData() ?? '{}'));
        await r.fulfill({ status: 202, contentType: 'application/json', body: '{"tacheId":"t","etat":"EN_FILE"}' });
      } else {
        await r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'dep-1', etat: 'VERIFIE', parties: 1, partieOctets: 1000 }),
        });
      }
    });
    await page.getByRole('heading', { name: 'Déposer du code ou une base de données' }).waitFor({ timeout: 20_000 });
    const interrupteur = page.getByLabel('Le site peut s’ouvrir sans Internet');
    expect(await interrupteur.isChecked()).toBe(false);
    await page.selectOption('select:has(option:text("Aucune pour l’instant"))', s.applicationId);
    await expect.poll(() => interrupteur.isChecked(), { timeout: 15_000 }).toBe(true);
    expect(await page.locator('main').innerText()).toContain(
      'après une première visite en ligne, le site s’ouvre sans Internet',
    );
    await page.getByLabel('Niveau').selectOption('lecture_ecriture_differee');
    await page.getByLabel(/Pages disponibles hors connexion/).fill('/a');
    await page.getByLabel(/Espace maximal sur l’appareil/).fill('7');
    expect(await graves(page)).toEqual([]);
    await page.setInputFiles('input[type=file]:not([webkitdirectory])', {
      name: 'site.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('PK'),
    });
    await page.click('button:text("Déposer")');
    await page.getByRole('button', { name: 'Déployer (code et base ensemble)' }).waitFor({ timeout: 15_000 });
    await page.click('button:text("Déployer (code et base ensemble)")');
    await expect.poll(() => corps.length, { timeout: 15_000 }).toBe(1);
    expect(corps[0]).toEqual({
      applicationId: s.applicationId,
      horsConnexion: { mode: 'lecture_ecriture_differee', routes: ['/a'], quotaMb: 7 },
    });
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('CLI-30 : l’îlot local (non livré) est proposé grisé, jamais sélectionnable', async () => {
    const l = await c.b.locataire();
    const page = await ouvrir(l, '#/depot', '/portail.html');
    await page.getByRole('heading', { name: 'Déposer du code ou une base de données' }).waitFor({ timeout: 20_000 });
    await page.getByLabel('Le site peut s’ouvrir sans Internet').check();
    expect(
      await page.locator('option:text("Îlot local (non livré)")').evaluate((o) => (o as HTMLOptionElement).disabled),
    ).toBe(true);
    await page.context().close();
  }, 60_000);
});
