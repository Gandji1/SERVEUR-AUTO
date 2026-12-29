/**
 * A4, écran « Sauvegardes » (TDR §11.2, BAK-02, BAK-04, BAK-06, ADM-01) : panneau de production, API réelle, dépôt du site de
 * sauvegarde en mémoire (le dépôt réel est Garage), chiffrement par le binaire `age` réel, clés d'essai générées à la volée.
 * Exercice de perte de site : consigné par l'API, jamais joué ici (ENG-07).
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import { sauvegarder, type MoteurSauvegardes } from '../../apps/api/src/domaine/sauvegardes.js';
import { creerApplication } from '../integration/application-essai.js';
import { DepotMemoire, genererCles, octets, SourceMemoire, SourcesMemoire } from '../integration/sauvegardes-banc.js';
import { demarrerConsole, type Console } from './console-banc.js';

const cles = genererCles();
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
let c: Console;
let moteur: MoteurSauvegardes;
const TEXTE = 'contenu-secret-de-la-base-A4';

beforeAll(async () => {
  c = await demarrerConsole('console-sauvegardes');
  moteur = {
    pool: c.b.pool,
    depot,
    chiffreur: new ChiffreurAge(),
    destinataire: cles.destinataire,
    identite: () => Promise.resolve(cles.identite),
    sources,
    maintenant: () => new Date(),
  };
  (c.b.config as { sauvegardes?: MoteurSauvegardes }).sauvegardes = moteur;
}, 240_000);
afterAll(async () => {
  await c.fermer();
}, 60_000);

async function jeu(): Promise<{ appId: string; source: SourceMemoire }> {
  const l = await c.b.locataire();
  const app = await creerApplication(c.b, l);
  const source = new SourceMemoire(new Map([['base_a', octets(TEXTE)]]));
  sources.parSujet.set(`application:${app.id}`, source);
  await sauvegarder(moteur, `application:${app.id}`, { declencheur: 'manuelle', auteur: 'essai:console' });
  return { appId: app.id, source };
}
const alertes = (page: import('playwright-core').Page): Promise<string[]> =>
  page.locator('[role="alert"]').allInnerTexts();

describe('A4 — écran Sauvegardes sur l’API réelle', () => {
  it('BAK-02, BAK-04 : lister, télécharger CHIFFRÉ, restaurer vers un espace isolé, refus de suppression sous rétention', async () => {
    const { appId, source } = await jeu();
    const page = await c.ouvrir('super_administrateur', '#/sauvegardes');
    await page.waitForSelector('h1:text("Sauvegardes")');
    await page.fill('#sau-app', appId);
    await page.click('button:text("Afficher les sauvegardes")');
    const ligne = page.locator('tbody tr').first();
    await ligne.waitFor({ timeout: 15_000 });
    expect(await ligne.innerText()).toContain('jamais restaurée : non prouvée');
    // BAK-04 : le fichier téléchargé est chiffré (en-tête age), jamais le contenu en clair.
    const [telechargement] = await Promise.all([
      page.waitForEvent('download'),
      page.click('button:text("Télécharger base_a (chiffré)")'),
    ]);
    const brut = readFileSync((await telechargement.path()) ?? '');
    expect(brut.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    expect(brut.includes(Buffer.from(TEXTE))).toBe(false);
    // Restauration d'un élément vers un espace isolé : la source reçoit les octets d'origine.
    await ligne.getByRole('button', { name: 'Restaurer' }).click();
    await page.getByLabel('Des éléments choisis').check();
    await page.getByLabel('base_a').check();
    await page.fill('#sau-espace', 'essai_a4');
    await page.click('button:text("Lancer la restauration")');
    await page.locator('#sau-res').waitFor({ timeout: 30_000 });
    expect(source.restaurations).toHaveLength(1);
    expect(source.restaurations[0]).toMatchObject({ nom: 'base_a', cible: { lieu: 'isole', espace: 'essai_a4' } });
    expect(new TextDecoder().decode(source.restaurations[0]?.octets)).toBe(TEXTE);
    // Restauration partielle : l'écran ne prétend pas à une conformité qu'il n'a pas contrôlée.
    expect(await page.locator('main').innerText()).toContain('aucun contrôle de conformité');
    // BAK-02 : la rétention court encore, le serveur refuse la suppression ; message en français.
    await ligne.getByRole('button', { name: 'Demander la suppression' }).click();
    await page.getByRole('dialog').getByRole('textbox').fill('CONFIRMER');
    await page.getByRole('dialog').getByRole('button', { name: 'Confirmer' }).click();
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringMatching(/rétention|dernière/));
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('ADM-01 : un rôle sans le droit de restaurer est refusé par le serveur — « rôle ne permet pas », rien restauré', async () => {
    const { appId, source } = await jeu();
    const page = await c.ouvrir('auditeur', '#/sauvegardes');
    await page.fill('#sau-app', appId);
    await page.click('button:text("Afficher les sauvegardes")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('rôle ne permet pas'));
    expect(source.restaurations).toHaveLength(0);
    await page.context().close();
  }, 60_000);

  it('ADM-05 : erreur 500 puis session expirée', async () => {
    const { appId } = await jeu();
    const page = await c.ouvrir('super_administrateur', '#/sauvegardes');
    await page.fill('#sau-app', appId);
    c.pannes.erreur500 = /\/backups/;
    await page.click('button:text("Afficher les sauvegardes")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('Erreur du serveur'));
    c.pannes.erreur500 = undefined;
    c.pannes.expiree = true;
    await page.click('button:text("Afficher les sauvegardes")');
    await page.waitForURL(/\/api\/v1\/connexion/, { timeout: 15_000 });
    c.pannes.expiree = false;
    await page.context().close();
  }, 60_000);
});
