/**
 * ADM-06 — ancre hors site du journal d'audit : ce que la chaîne seule ne voit pas, quand l'attaquant contrôle
 * la base (connexion du propriétaire, déclencheurs contournés) — troncature de la fin, réécriture rechaînée —
 * est détecté par comparaison avec la copie du site de sauvegarde (ajout seul).
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ancrer,
  dossierAncre,
  entrepotDossier,
  surveillerAudit,
  verifierAncre,
} from '../../apps/api/src/donnees/ancre-audit.js';
import { auditer, sceller, verifierChaine } from '../../apps/api/src/donnees/audit.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
let dossier = '';
beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  dossier = mkdtempSync(join(tmpdir(), 'ancre-'));
}, 120_000);
afterAll(async () => {
  await fermer();
  rmSync(dossier, { recursive: true, force: true });
}, 60_000);

async function journal(n: number): Promise<void> {
  for (let i = 0; i < n; i++)
    await transaction(pool, (c) =>
      auditer(c, { auteur: 'essai', action: 'essai.action', ressource: `r/${String(i)}` }),
    );
  await sceller(pool);
}

/** En tant qu'administrateur de la base, déclencheurs contournés. */
async function enAdministrateur(f: (c: pg.PoolClient) => Promise<void>): Promise<void> {
  const c = await proprietaire.connect();
  try {
    await c.query('SET session_replication_role = replica');
    await f(c);
  } finally {
    await c.query('SET session_replication_role = origin');
    c.release();
  }
}

describe('ADM-06 — ancre hors site du journal d’audit', () => {
  it('ADM-06 : l’ancre recopie les entrées scellées par segments, en ajout seul, et concorde avec la base', async () => {
    const e = entrepotDossier(dossier);
    await journal(5);
    expect(await ancrer(pool, e)).toBe(5);
    await journal(3);
    expect(await ancrer(pool, e)).toBe(3);
    expect(await ancrer(pool, e)).toBe(0);
    expect(await e.lister()).toHaveLength(2);
    await expect(e.ajouter((await e.lister())[0] ?? '', 'x')).rejects.toThrow();
    expect(await verifierAncre(pool, e)).toBeNull();
  });

  it('ADM-06 : une troncature de la fin du journal par l’administrateur de la base est détectée', async () => {
    const e = entrepotDossier(dossier);
    await enAdministrateur(async (c) => {
      await c.query('DELETE FROM journal_audit WHERE rang >= 7');
    });
    expect(await verifierChaine(pool)).toBeNull(); // la chaîne restante est intacte : seule l'ancre le voit
    expect(await verifierAncre(pool, e)).toEqual({ rang: 7, motif: 'troncature' });
  });

  it('ADM-06 : une réécriture rechaînée de toute la base est détectée', async () => {
    const e = entrepotDossier(dossier);
    await enAdministrateur(async (c) => {
      const r = await c.query<{ rang: string; contenu_scelle: string }>(
        'SELECT rang, contenu_scelle FROM journal_audit WHERE rang IS NOT NULL ORDER BY rang',
      );
      let precedente = Buffer.from([0]);
      for (const l of r.rows) {
        const contenu =
          l.rang === '1'
            ? JSON.stringify({ ...(JSON.parse(l.contenu_scelle) as object), auteur: 'faussaire' })
            : l.contenu_scelle;
        const empreinte = createHash('sha256')
          .update(Buffer.concat([precedente, Buffer.from(contenu, 'utf8')]))
          .digest();
        await c.query(
          "UPDATE journal_audit SET contenu_scelle = $2, empreinte = $3, empreinte_precedente = $4, auteur = CASE WHEN rang = 1 THEN 'faussaire' ELSE auteur END WHERE rang = $1",
          [l.rang, contenu, empreinte, precedente],
        );
        precedente = empreinte;
      }
    });
    expect(await verifierChaine(pool)).toBeNull(); // rechaînée : invisible à la chaîne
    expect(await verifierAncre(pool, e)).toEqual({ rang: 1, motif: 'ancre' });
  });

  it('ADM-06 : une copie altérée sur le site de sauvegarde est elle-même détectée', async () => {
    const autre = mkdtempSync(join(tmpdir(), 'ancre-alteree-'));
    try {
      const e = entrepotDossier(autre);
      writeFileSync(
        join(autre, 'audit-000000000001-000000000001.ndjson'),
        `${JSON.stringify({ rang: 1, contenu: '{}', empreinte: '00', precedente: '00' })}\n`,
      );
      expect(await verifierAncre(pool, e)).toMatchObject({ motif: 'copie' });
    } finally {
      rmSync(autre, { recursive: true, force: true });
    }
  });
});

describe('ADM-06 — ancre : copie amputée, fichier piégé, contenu seul altéré, alertes', () => {
  let p2: pg.Pool;
  let prop2: pg.Pool;
  let fermer2: () => Promise<void>;
  let d2 = '';
  beforeAll(async () => {
    ({ pool: p2, proprietaire: prop2, fermer: fermer2 } = await baseDeTest());
    d2 = mkdtempSync(join(tmpdir(), 'ancre2-'));
    for (let i = 0; i < 6; i++)
      await transaction(p2, (c) =>
        auditer(c, { auteur: 'essai', action: 'essai.action', ressource: `r/${String(i)}` }),
      );
    await sceller(p2);
    const e = entrepotDossier(d2);
    await ancrer(p2, e);
    for (let i = 0; i < 3; i++)
      await transaction(p2, (c) =>
        auditer(c, { auteur: 'essai', action: 'essai.action', ressource: `s/${String(i)}` }),
      );
    await sceller(p2);
    await ancrer(p2, e);
  }, 120_000);
  afterAll(async () => {
    await fermer2();
    rmSync(d2, { recursive: true, force: true });
  }, 60_000);

  it('ADM-06 : un contenu scellé altéré seul (empreinte intacte) est détecté par l’ancre', async () => {
    const c = await prop2.connect();
    try {
      await c.query('SET session_replication_role = replica');
      await c.query("UPDATE journal_audit SET contenu_scelle = replace(contenu_scelle, 'r/0', 'r/X') WHERE rang = 1");
      expect(await verifierAncre(p2, entrepotDossier(d2))).toEqual({ rang: 1, motif: 'ancre' });
      await c.query("UPDATE journal_audit SET contenu_scelle = replace(contenu_scelle, 'r/X', 'r/0') WHERE rang = 1");
    } finally {
      await c.query('SET session_replication_role = origin');
      c.release();
    }
    expect(await verifierAncre(p2, entrepotDossier(d2))).toBeNull();
  });

  it('ADM-06 : un segment supprimé du site de sauvegarde est détecté, jamais recopié en silence ; alerte', async () => {
    const dernier = readdirSync(d2).sort().at(-1) ?? '';
    chmodSync(d2, 0o755);
    rmSync(join(d2, dernier));
    const e = entrepotDossier(d2);
    expect(await verifierAncre(p2, e)).toEqual({ rang: 7, motif: 'copie' });
    await expect(ancrer(p2, e)).rejects.toThrow('amputée');
    const alertes: string[] = [];
    await surveillerAudit(p2, e, (m) => alertes.push(m));
    expect(alertes).toEqual([
      'ancre hors site du journal d’audit en échec',
      'journal d’audit : écart avec l’ancre hors site',
    ]);
  });

  it('ADM-06 : un fichier piégé dans l’ancre est une copie altérée (alerte), jamais une exception muette', async () => {
    writeFileSync(join(d2, 'audit-999999999998-999999999999.ndjson'), 'pas du json\n');
    expect(await verifierAncre(p2, entrepotDossier(d2))).toEqual({ rang: 0, motif: 'copie' });
    const alertes: string[] = [];
    await surveillerAudit(p2, entrepotDossier(d2), (m) => alertes.push(m));
    expect(alertes).toContain('journal d’audit : écart avec l’ancre hors site');
  });

  it('ADM-06 : une chaîne rompue en base déclenche l’alerte de la surveillance', async () => {
    const c = await prop2.connect();
    try {
      await c.query('SET session_replication_role = replica');
      await c.query("UPDATE journal_audit SET empreinte_precedente = decode(repeat('ab', 32), 'hex') WHERE rang = 2");
    } finally {
      await c.query('SET session_replication_role = origin');
      c.release();
    }
    const alertes: string[] = [];
    await surveillerAudit(p2, entrepotDossier(d2), (m) => alertes.push(m));
    expect(alertes).toContain('journal d’audit : chaîne rompue');
  });

  it('ADM-06 : en production, pas de démarrage sans dossier d’ancre', () => {
    expect(() => dossierAncre({}, true)).toThrow('SOUVERAIN_ANCRE_AUDIT requis');
    expect(dossierAncre({}, false)).toBeUndefined();
    expect(dossierAncre({ SOUVERAIN_ANCRE_AUDIT: '/sauvegarde/audit' }, true)).toBe('/sauvegarde/audit');
  });
});
