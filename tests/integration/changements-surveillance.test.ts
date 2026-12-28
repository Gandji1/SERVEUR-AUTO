/**
 * EXP-06 — défense en profondeur : le journal chaîné des changements est revérifié PÉRIODIQUEMENT par le processus
 * réel (demarrer) et toute rupture (contenu, chaîne, ancre) alerte les astreintes ; une vérification qui échoue alerte
 * aussi. Les verrous de la base (rôle de l'approbateur, journal en ajout seul) sont éprouvés par changements*.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demanderChangement, empreinteChangement } from '../../apps/api/src/domaine/changements.js';
import { surveillerJournalChangements } from '../../apps/api/src/domaine/surveillance-changements.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { demarrer } from '../../apps/api/src/principal.js';
import { baseDeTest } from './base.js';

let base: Awaited<ReturnType<typeof baseDeTest>>;
let recepteur: Server;
let url = '';
const recus: { message: string; champs?: Record<string, unknown> }[] = [];

beforeAll(async () => {
  base = await baseDeTest();
  recepteur = createServer((req, rep) => {
    let corps = '';
    req.on('data', (m: Buffer) => (corps += m.toString()));
    req.on('end', () => {
      recus.push(JSON.parse(corps) as { message: string; champs?: Record<string, unknown> });
      rep.writeHead(204).end();
    });
  });
  await new Promise<void>((ok) => recepteur.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${String((recepteur.address() as AddressInfo).port)}/alerte`;
  await transaction(base.pool, (c) =>
    demanderChangement(
      c,
      { auteur: 'oidc:demandeur-1', correlation: randomBytes(8).toString('hex') },
      {
        titre: 'Mise à jour du paramètre de délai',
        description: 'Passe le délai de l’application d’exemple de 30 à 45 secondes.',
        cible: 'parametre',
        empreinte: empreinteChangement({ delai: 45 }),
      },
    ),
  );
}, 120_000);
afterAll(async () => {
  recepteur.close();
  await base.fermer();
});

const ecrire = async (sql: string, p: unknown[]): Promise<void> => {
  await base.proprietaire.query('ALTER TABLE journal_changements DISABLE TRIGGER journal_changements_ajout_seul');
  try {
    await base.proprietaire.query(sql, p);
  } finally {
    await base.proprietaire.query('ALTER TABLE journal_changements ENABLE TRIGGER journal_changements_ajout_seul');
  }
};
const alertesChangements = (): typeof recus => recus.filter((a) => a.message.includes('journal des changements'));

describe('EXP-06 — surveillance du journal des changements', () => {
  it('EXP-06 : journal sain → aucune alerte ; rupture de contenu → alerte avec rang et motif ; panne de la vérification → alerte', async () => {
    const alertes: { m: string; champs: Record<string, unknown> }[] = [];
    const alerter = (m: string, champs: Record<string, unknown>): void => void alertes.push({ m, champs });
    expect(await surveillerJournalChangements(base.pool, alerter)).toBe(true);
    expect(alertes).toEqual([]);
    const original = (
      await base.proprietaire.query<{ auteur: string }>('SELECT auteur FROM journal_changements WHERE rang = 1')
    ).rows[0]?.auteur;
    await ecrire('UPDATE journal_changements SET auteur = $1 WHERE rang = 1', ['oidc:intrus']);
    expect(await surveillerJournalChangements(base.pool, alerter)).toBe(false);
    expect(alertes).toHaveLength(1);
    expect(alertes[0]?.champs).toEqual({ rang: 1, motif: 'contenu' });
    await ecrire('UPDATE journal_changements SET auteur = $1 WHERE rang = 1', [original ?? '']);
    expect(await surveillerJournalChangements(base.pool, alerter)).toBe(true);
    const casse = { query: () => Promise.reject(new Error('base injoignable')) } as unknown as typeof base.pool;
    expect(await surveillerJournalChangements(casse, alerter)).toBe(false);
    expect(alertes).toHaveLength(2);
    expect(alertes[1]?.m).toContain('vérification en échec');
  });

  it('EXP-06 : le processus démarré revérifie le journal tout seul — une altération alerte les astreintes (rang, motif)', async () => {
    recus.length = 0;
    const s = await demarrer(
      {
        SOUVERAIN_PROFIL: 'dev',
        SOUVERAIN_PG_MIGRATION: base.url,
        SOUVERAIN_PG_APP: base.urlApp,
        SOUVERAIN_ECOUTE: '127.0.0.1:0',
        SOUVERAIN_ALERTES_URL: url,
      },
      { surveillanceMs: 60_000, alertesMs: 60_000, changementsMs: 100 },
    );
    const original = (
      await base.proprietaire.query<{ auteur: string }>('SELECT auteur FROM journal_changements WHERE rang = 1')
    ).rows[0]?.auteur;
    try {
      await new Promise((ok) => setTimeout(ok, 500));
      expect(alertesChangements()).toEqual([]); // journal sain : silence
      await ecrire('UPDATE journal_changements SET auteur = $1 WHERE rang = 1', ['oidc:intrus']);
      await expect.poll(() => alertesChangements().length, { timeout: 15_000 }).toBeGreaterThan(0);
      expect(alertesChangements()[0]?.champs).toMatchObject({ rang: 1, motif: 'contenu' });
    } finally {
      await ecrire('UPDATE journal_changements SET auteur = $1 WHERE rang = 1', [original ?? '']);
      await s.fermer();
    }
  }, 120_000);
});
