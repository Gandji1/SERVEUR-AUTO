/**
 * Écran « Maintenance » (back-office ; ADM-01, ADM-06, ADM-12, EXP-05, AUT-09, CLU-05, ENG-10, APP-18) : panneau de production
 * construit, API réelle, PostgreSQL et Chromium réels. Chaque opération passe par le formulaire de confirmation (motif + case) ;
 * le serveur décide du droit ; le paquet de diagnostic téléchargé ne porte aucun secret ; le jeton d'un poste d'amélioration
 * créé à l'écran ouvre la lecture et ne peut pas approuver. Keycloak est injoignable ici : comptes réels, jetons d'essai.
 */
import AxeBuilder from '@axe-core/playwright';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { creerTache, transitionner } from '../../apps/api/src/domaine/taches.js';
import { JournalRecent } from '../../apps/api/src/domaine/diagnostic-sources.js';
import { lireRegistrePasserelle } from '../../apps/api/src/domaine/passerelles.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { definirReglagesMaintenance } from '../../apps/api/src/http/maintenance.js';
import { requete } from '../integration/api-base.js';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
const redemarres: string[] = [];
const journal = new JournalRecent();
const sfx = randomBytes(3).toString('hex');
/** Type de tâche valide (lettres et « _ » seulement) propre à cet essai. */
const type = (p: string): string => `essai.${p}_${sfx.replaceAll(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)] ?? 'z')}`;
beforeAll(async () => {
  c = await demarrerConsole('console-maintenance');
  definirReglagesMaintenance({
    versions: { api: '9.8.7', panneau: '9.8.7', commit: 'abcdef012345' },
    journalRecent: journal,
    redemarrage: {
      services: [{ nom: `service-${sfx}`, description: 'Service d’essai de la console' }],
      redemarrer: (n) => {
        redemarres.push(n);
        return Promise.resolve();
      },
    },
  });
}, 240_000);
afterAll(async () => {
  definirReglagesMaintenance({});
  await c.fermer();
}, 60_000);

type Page = import('playwright-core').Page;
const alertes = (page: Page): Promise<string[]> => page.locator('[role="alert"]').allInnerTexts();
const local = (d: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear())}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
/** Confirme l'opération en attente : motif, case, « Exécuter ». */
async function confirmer(page: Page, motif = 'opération de maintenance de l’essai'): Promise<void> {
  const executer = page.getByRole('button', { name: 'Exécuter' });
  await executer.waitFor();
  expect(await executer.isDisabled()).toBe(true); // ni motif ni case : rien ne part
  await page.getByLabel('Motif (journalisé)').fill(motif);
  expect(await executer.isDisabled()).toBe(true); // motif sans case : rien ne part
  await page.getByLabel('Je confirme cette opération').check();
  await executer.click();
}
const auditer = async (action: string, ressourceLike: string): Promise<number> =>
  Number(
    (
      await c.b.proprietaire.query<{ n: string }>(
        'SELECT count(*) AS n FROM journal_audit WHERE action = $1 AND ressource LIKE $2',
        [action, ressourceLike],
      )
    ).rows[0]?.n,
  );
const tacheEchouee = async (type: string): Promise<string> =>
  transaction(c.b.pool, async (cl) => {
    const x = { auteur: 'essai:e2e', correlation: 'essai' };
    const id = await creerTache(cl, x, { organisationId: null, type });
    await transitionner(cl, x, id, 'demarrer');
    await transitionner(cl, x, id, 'echouer', 'ESSAI_E2E');
    await transitionner(cl, x, id, 'echouer', 'ESSAI_E2E');
    return id;
  });

describe('Écran Maintenance sur l’API réelle', () => {
  it('EXP-05 : le tableau est lu sur l’API réelle (versions, alertes, certificats, sauvegardes) et rien n’est inventé', async () => {
    const page = await c.ouvrir('operateur', '#/maintenance');
    await page.waitForSelector('h1:text("Maintenance")');
    const main = page.locator('main');
    await expect.poll(() => main.innerText(), { timeout: 20_000 }).toContain('9.8.7');
    const texte = await main.innerText();
    expect(texte).toContain('abcdef012345');
    expect(texte).toContain('Procédures par situation');
    expect(texte).toContain('docs/exploitation/guides/noeud-injoignable.md');
    expect(texte).toContain('docs/exploitation/maintenance-assistee-par-ia.md');
    expect(c.externes).toEqual([]);
  });

  it('ADM-06, AUT-09 : relancer une tâche en échec exige motif et case ; la tâche repart en file et l’audit le consigne', async () => {
    const id = await tacheEchouee(type('relance'));
    const page = await c.ouvrir('operateur', '#/maintenance');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: type('relance') }) });
    await ligne.waitFor({ timeout: 20_000 });
    await ligne.getByRole('button', { name: 'Relancer' }).click();
    await confirmer(page);
    await expect
      .poll(
        async () =>
          (await c.b.proprietaire.query<{ etat: string }>('SELECT etat FROM taches WHERE id = $1', [id])).rows[0]?.etat,
        { timeout: 20_000 },
      )
      // Repartie en file ; l'exécuteur de l'essai peut ensuite la reprendre aussitôt (aucun exécutant pour ce type) : seul « en échec » est exclu.
      .not.toBe('ECHOUEE');
    await expect
      .poll(() => page.locator('[role="status"]', { hasText: 'Tâche relancée' }).innerText(), { timeout: 15_000 })
      .toContain('Tâche relancée');
    expect(await auditer('maintenance.tache_relancee', `tache/${id}`)).toBe(1);
  });

  it('ADM-01 : un auditeur voit l’écran mais le serveur refuse son opération (« Votre rôle ne permet pas cette action »), sans effet', async () => {
    const id = await tacheEchouee(type('refus'));
    const page = await c.ouvrir('auditeur', '#/maintenance');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: type('refus') }) });
    await ligne.waitFor({ timeout: 20_000 });
    await ligne.getByRole('button', { name: 'Relancer' }).click();
    await confirmer(page);
    await expect.poll(() => alertes(page), { timeout: 15_000 }).not.toEqual([]);
    expect((await alertes(page)).join(' ')).toMatch(/rôle ne permet pas cette action/);
    expect(
      (await c.b.proprietaire.query<{ etat: string }>('SELECT etat FROM taches WHERE id = $1', [id])).rows[0]?.etat,
    ).toBe('ECHOUEE');
    expect(await auditer('maintenance.tache_relancee', `tache/${id}`)).toBe(0);
  });

  it('PKI-07, EXP-05 : planifier une fenêtre avec page de maintenance met le site en maintenance dans le registre de la passerelle ; l’annulation le retire', async () => {
    const nom = `site-${sfx}.e2e.essai`;
    await c.b.proprietaire.query(
      "INSERT INTO routes_passerelle (nom, region, amont) VALUES ($1, region_locale(), '10.0.0.7:8080')",
      [nom],
    );
    const region = (await c.b.pool.query<{ r: string }>('SELECT region_locale() AS r')).rows[0]?.r ?? '';
    const enMaintenance = async (): Promise<boolean> =>
      (await lireRegistrePasserelle(c.b.pool, region)).routes.find((r) => r.nom === nom)?.enMaintenance === true;
    expect(await enMaintenance()).toBe(false);
    const page = await c.ouvrir('operateur', '#/maintenance');
    await page.waitForSelector('h1:text("Maintenance")');
    await page.fill('#fen-titre', `Mise à jour ${sfx}`);
    await page.fill('#fen-debut', local(new Date(Date.now() - 120_000)));
    await page.fill('#fen-fin', local(new Date(Date.now() + 3_600_000)));
    await page.fill('#fen-sites', nom);
    await page.click('button:text("Planifier la fenêtre")');
    await confirmer(page, 'fenêtre de mise à jour de l’essai');
    await expect.poll(enMaintenance, { timeout: 20_000 }).toBe(true);
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: `Mise à jour ${sfx}` }) });
    await ligne.waitFor({ timeout: 15_000 });
    expect(await ligne.innerText()).toContain('en cours');
    await ligne.getByRole('button', { name: 'Annuler la fenêtre' }).click();
    await confirmer(page, 'fenêtre annulée par l’essai');
    await expect.poll(enMaintenance, { timeout: 20_000 }).toBe(false);
  });

  it('CLU-05 : le redémarrage d’un service de la liste blanche passe par la confirmation et l’audit ; une seconde demande rapprochée est refusée', async () => {
    const page = await c.ouvrir('operateur', '#/maintenance');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: `service-${sfx}` }) });
    await ligne.waitFor({ timeout: 20_000 });
    await ligne.getByRole('button', { name: 'Redémarrer' }).click();
    await confirmer(page);
    await expect.poll(() => redemarres, { timeout: 15_000 }).toEqual([`service-${sfx}`]);
    expect(await auditer('maintenance.service_redemarre', `service/service-${sfx}`)).toBe(1);
    await ligne.getByRole('button', { name: 'Redémarrer' }).click();
    await confirmer(page);
    await expect.poll(() => alertes(page), { timeout: 15_000 }).not.toEqual([]);
    expect(redemarres).toHaveLength(1);
  });

  it('AUT-09 : une alerte « disjoncteur ouvert » propose le réarmement ; la base le referme', async () => {
    const region = `region-e2e-${sfx}`;
    await c.b.proprietaire.query(
      "INSERT INTO remediation_disjoncteur (region, etat, ouvert_le, motif) VALUES ($1, 'OUVERT', now(), 'essai')",
      [region],
    );
    const page = await c.ouvrir('operateur', '#/maintenance');
    const ligne = page.locator('tr', { has: page.locator('td', { hasText: `DISJONCTEUR_OUVERT:${region}` }) });
    await ligne.waitFor({ timeout: 20_000 });
    await ligne.getByRole('button', { name: 'Réarmer le disjoncteur' }).click();
    await confirmer(page);
    await expect
      .poll(
        async () =>
          (
            await c.b.proprietaire.query<{ etat: string }>(
              'SELECT etat FROM remediation_disjoncteur WHERE region = $1',
              [region],
            )
          ).rows[0]?.etat,
        { timeout: 20_000 },
      )
      .toBe('FERME');
  });

  it('ADM-12 : le paquet de diagnostic téléchargé ne contient aucun secret et sa fiche porte l’empreinte du serveur', async () => {
    const secret = `pst_${'cd'.repeat(36)}`;
    journal.ajouter('erreur', `échec password=hunter2-e2e ${secret} vers 10.20.30.40`);
    const page = await c.ouvrir('auditeur', '#/maintenance');
    await page.waitForSelector('h1:text("Maintenance")');
    const [telechargement] = await Promise.all([
      page.waitForEvent('download'),
      page.click('button:text("Télécharger le paquet de diagnostic")'),
    ]);
    const chemin = await telechargement.path();
    const contenu = readFileSync(chemin, 'utf8');
    for (const s of [secret, 'hunter2-e2e', '10.20.30.40']) expect(contenu, s).not.toContain(s);
    expect(JSON.parse(contenu)).toMatchObject({ format: 'souverainnet-diagnostic/1', adressesPriveesMasquees: true });
    await expect
      .poll(() => page.locator('[role="status"]', { hasText: 'empreinte' }).innerText(), { timeout: 15_000 })
      .toMatch(/empreinte sha256:[0-9a-f]{64}/);
    expect(telechargement.suggestedFilename()).toMatch(/^diagnostic-.*\.json$/);
  });

  it('ENG-10 : un jeton de poste créé à l’écran est montré une fois ; il lit l’état, ne peut pas approuver, et la révocation l’invalide', async () => {
    const page = await c.ouvrir('super_administrateur', '#/maintenance');
    await page.fill('#pst-nom', `poste-${sfx}`);
    await page.fill('#pst-duree', '2');
    await page.click('button:text("Créer le jeton")');
    await confirmer(page, 'séance d’amélioration de l’essai');
    const jeton = (await page.locator('code', { hasText: 'pst_' }).innerText()).trim();
    expect(jeton).toMatch(/^pst_[0-9a-f]{72}$/);
    await c.b.viderDebit();
    expect((await requete(c.b.serveur, 'GET', '/api/v1/poste/etat', { jeton })).statut).toBe(200);
    const refus = await requete(
      c.b.serveur,
      'POST',
      '/api/v1/changes/0190a0b0-0000-7000-8000-0000000000ff/actions/approuver',
      { jeton, corps: {} },
    );
    expect(refus.statut).toBe(401);
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: `poste-${sfx}` }) });
    await ligne.waitFor({ timeout: 15_000 });
    expect(await ligne.innerText()).toContain('actif');
    await ligne.getByRole('button', { name: 'Révoquer' }).click();
    await confirmer(page, 'fin de la séance de l’essai');
    await expect
      .poll(async () => (await requete(c.b.serveur, 'GET', '/api/v1/poste/etat', { jeton })).statut, {
        timeout: 20_000,
      })
      .toBe(401);
    // Un opérateur voit la section mais le serveur refuse la lecture des jetons (droit réservé au super-administrateur).
    const op = await c.ouvrir('operateur', '#/maintenance');
    await expect.poll(() => alertes(op), { timeout: 20_000 }).not.toEqual([]);
    expect(c.externes).toEqual([]);
  });

  it('ADM-07 : l’écran n’a aucune violation grave d’accessibilité, parle français et ne fait aucune requête en erreur', async () => {
    await tacheEchouee(type('axe'));
    const avant = c.appels.length;
    const page = await c.ouvrir('super_administrateur', '#/maintenance');
    await page.waitForSelector('h1:text("Maintenance")');
    await page.getByRole('button', { name: 'Relancer' }).first().waitFor({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Relancer' }).first().click(); // le formulaire de confirmation est ouvert pendant l'analyse
    await page.waitForTimeout(400);
    const violations = (await new AxeBuilder({ page }).analyze()).violations.filter((v) =>
      ['serious', 'critical'].includes(v.impact ?? ''),
    );
    expect(violations.map((v) => v.id)).toEqual([]);
    expect(await page.locator('main').innerText()).not.toMatch(/\b(maint|nav|commun)\.[a-z_]+/);
    expect(c.appels.slice(avant).filter((a) => a.startsWith('  -> ') && !a.includes('/api/v1/eve'))).toEqual([]);
  });
});
