/**
 * A4, écran « Facturation » (TDR §11.2, FIN-01 à FIN-06) — NON VÉRIFIÉ CONTRE L'API RÉELLE. Les routes /billing sont dans la
 * branche de T5-06 (h36), pas encore fusionnée, et absentes de contracts/openapi.yaml. Ce fichier éprouve l'ÉCRAN, dans un
 * navigateur réel, contre une DOUBLURE de ces routes qui reproduit les formes de apps/api/src/http/facturation.ts (h36) :
 * la doublure répond à la place de l'API pour /api/v1/billing/* seulement (le reste de l'API est réel). À refaire sur l'API
 * réelle après la fusion de h36 : remplacer `c.double` par l'absence de doublure, avec les comptes réels du banc.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demarrerConsole, type Console } from './console-banc.js';

let c: Console;
beforeAll(async () => {
  c = await demarrerConsole('console-facturation');
  expect(
    (
      await c.api('super_administrateur', 'POST', '/api/v1/organizations', {
        nom: 'Atelier Facture',
        identifiant: 'atelier-facture',
      })
    ).statut,
  ).toBe(201);
}, 240_000);
afterAll(async () => {
  await c.fermer();
}, 60_000);

interface Paiement {
  id: string;
  montant: number;
  mode: string;
  reference: string;
  recuLe: string;
}
interface Facture {
  id: string;
  organisationId: string;
  numero: string;
  devise: string;
  decimales: number;
  statut: string;
  totalHt: number;
  totalTaxes: number;
  totalTtc: number;
  solde: number;
  paye: number;
  credite: number;
  echeanceLe: string;
  emiseLe: string;
  lignes: unknown[];
  paiements: Paiement[];
  avoirs: { id: string; numero: string; motif: string; totalTtc: number }[];
}
const factures: Facture[] = [];
const corps = (s: string): Record<string, unknown> => (s === '' ? {} : (JSON.parse(s) as Record<string, unknown>));

function doublure(methode: string, url: string, brut: string): { statut: number; corps: unknown } | undefined {
  const u = new URL(url, 'http://x');
  const p = u.pathname.replace('/api/v1/billing', '');
  if (!url.startsWith('/api/v1/billing')) return undefined;
  if (methode === 'GET' && p === '/invoices') return { statut: 200, corps: { elements: factures, suivant: null } };
  const m = /^\/invoices\/([^/]+)(?:\/(payments|credit-notes))?$/.exec(p);
  const f = factures.find((x) => x.id === m?.[1]);
  if (methode === 'GET' && m && !m[2])
    return f
      ? { statut: 200, corps: f }
      : { statut: 404, corps: { code: 'INVOICE_NOT_FOUND', status: 404, title: 'Not Found' } };
  if (methode === 'POST' && p === '/invoices') {
    const o = corps(brut);
    const n: Facture = {
      id: `0190a0b0-0000-7000-8000-00000000000${String(factures.length + 1)}`,
      organisationId: String(o['organisationId']),
      numero: `F-2027-${String(factures.length + 1).padStart(6, '0')}`,
      devise: 'XOF',
      decimales: 0,
      statut: 'EMISE',
      totalHt: 10000,
      totalTaxes: 1800,
      totalTtc: 11800,
      solde: 11800,
      paye: 0,
      credite: 0,
      echeanceLe: '2027-06-30T00:00:00Z',
      emiseLe: '2027-06-01T00:00:00Z',
      lignes: [],
      paiements: [],
      avoirs: [],
    };
    factures.push(n);
    return { statut: 201, corps: n };
  }
  if (methode === 'POST' && m?.[2] === 'payments' && f) {
    const o = corps(brut);
    const montant = Number(o['montant']);
    if (montant > f.solde)
      return { statut: 409, corps: { code: 'PAYMENT_EXCEEDS_BALANCE', status: 409, title: 'Conflict' } };
    f.paiements.push({
      id: `p${String(f.paiements.length + 1)}`,
      montant,
      mode: String(o['mode']),
      reference: String(o['reference']),
      recuLe: String(o['recuLe']),
    });
    f.paye += montant;
    f.solde -= montant;
    if (f.solde === 0) f.statut = 'PAYEE';
    return { statut: 201, corps: f };
  }
  if (methode === 'POST' && m?.[2] === 'credit-notes' && f) {
    f.avoirs.push({ id: 'a1', numero: 'A-2027-000001', motif: String(corps(brut)['motif']), totalTtc: f.solde });
    f.credite += f.solde;
    f.solde = 0;
    return { statut: 201, corps: f };
  }
  if (methode === 'GET' && p === '/plans')
    return {
      statut: 200,
      corps: {
        elements: [
          { id: 'pl1', classe: 'bronze', version: 1, libelle: 'Bronze mensuel', effetLe: '2027-01-01T00:00:00Z' },
        ],
      },
    };
  if (methode === 'GET' && p === '/reminders') return { statut: 200, corps: { elements: [] } };
  if (methode === 'POST' && p === '/reminders/actions/run') return { statut: 200, corps: { evaluees: 0, creees: 0 } };
  if (methode === 'GET' && p === '/exports/accounting')
    return { statut: 200, corps: 'journal;numero;montant\nVE;F-2027-000001;11800\n' };
  return { statut: 404, corps: { code: 'NOT_FOUND', status: 404, title: 'Not Found' } };
}

const alertes = (page: import('playwright-core').Page): Promise<string[]> =>
  page.locator('[role="alert"]').allInnerTexts();

describe('A4 — écran Facturation (doublure des routes /billing de h36 : NON VÉRIFIÉ contre l’API réelle)', () => {
  it('FIN-01, FIN-03 : émettre une facture, la lire, enregistrer un paiement partiel puis excessif (refusé), émettre l’avoir du reliquat, exporter', async () => {
    c.double = doublure;
    const page = await c.ouvrir('super_administrateur', '#/facturation');
    await page.waitForSelector('h1:text("Facturation")');
    await page.fill('#fac-mois', '2027-05');
    await page.selectOption('#fac-org', { label: 'Atelier Facture' });
    await page.click('button:text("Émettre pour ce client")');
    const ligne = page.locator('tr', { has: page.locator('th', { hasText: 'F-2027-000001' }) });
    await ligne.waitFor({ timeout: 15_000 });
    await ligne.getByRole('button', { name: 'Ouvrir F-2027-000001' }).click();
    await page.getByRole('heading', { name: 'Facture F-2027-000001' }).waitFor({ timeout: 15_000 });
    expect(await page.locator('#fac-detail').locator('xpath=..').innerText()).toContain('TTC 11800 XOF');
    await page.fill('#pai-montant', '5000');
    await page.fill('#pai-ref', 'VIR-001');
    await page.fill('#pai-date', '2027-06-05');
    await page.click('button:text("Enregistrer le paiement")');
    await page.locator('td', { hasText: 'VIR-001' }).waitFor({ timeout: 15_000 });
    await page.fill('#pai-montant', '999999');
    await page.fill('#pai-ref', 'VIR-002');
    await page.click('button:text("Enregistrer le paiement")');
    await expect
      .poll(() => alertes(page), { timeout: 15_000 })
      .toContainEqual(expect.stringContaining('dépasse le solde'));
    await page.fill('#avo-motif', 'Geste commercial');
    await page.click('button:text("Émettre un avoir pour le reliquat")');
    await expect.poll(() => page.locator('main').innerText(), { timeout: 15_000 }).toContain('solde 0 XOF');
    await page.fill('#exp-du', '2027-05-01');
    await page.fill('#exp-au', '2027-05-31');
    const [csv] = await Promise.all([page.waitForEvent('download'), page.click('button:text("Exporter en CSV")')]);
    expect(csv.suggestedFilename()).toBe('export-comptable.csv');
    expect(c.externes).toEqual([]);
    await page.context().close();
  }, 120_000);

  it('ADM-05 : erreur 500 puis session expirée sur la facturation', async () => {
    const page = await c.ouvrir('super_administrateur', '#/facturation');
    await page.waitForSelector('h1:text("Facturation")');
    c.pannes.erreur500 = /\/billing\/invoices/;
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
