/**
 * DAT-07 — SQLite : une seule instance, mode WAL, sauvegarde cohérente avant copie, restauration contrôlée ;
 * non éligible aux classes Argent et Or ; volume Longhorn (règle de stockage). L'écrivain est un PROCESSUS
 * distinct qui écrit sans arrêt pendant la sauvegarde, comme l'application réelle.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { stockageBase } from '../../apps/api/src/domaine/classes-service.js';
import { restaurerSqlite, sauvegarderSqlite } from '../../apps/api/src/outils/sauvegarde-sqlite.js';

const d = mkdtempSync(join(tmpdir(), 'sqlite-'));
afterAll(() => {
  rmSync(d, { recursive: true, force: true });
});

const ECRIVAIN = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]);
db.exec('PRAGMA busy_timeout = 5000');
const ins = db.prepare('INSERT INTO ecritures (valeur) VALUES (?)');
const fin = Date.now() + Number(process.argv[3]);
let n = 0;
while (Date.now() < fin) { db.exec('BEGIN'); for (let i = 0; i < 20; i++) ins.run('x'.repeat(200)); db.exec('COMMIT'); n += 20; }
console.log(n);
`;

describe('DAT-07 — SQLite', () => {
  it('DAT-07 : sauvegarde cohérente pendant des écritures continues ; restauration intègre et complète', async () => {
    const base = join(d, 'app.db');
    const db = new DatabaseSync(base);
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE ecritures (id INTEGER PRIMARY KEY, valeur TEXT NOT NULL)');
    db.close();
    writeFileSync(join(d, 'ecrivain.cjs'), ECRIVAIN);
    const ecrivain = spawn(process.execPath, [join(d, 'ecrivain.cjs'), base, '4000'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let ecrites = '';
    ecrivain.stdout.on('data', (b: Buffer) => (ecrites += b.toString()));
    await new Promise((ok) => setTimeout(ok, 800));
    // Tout ce qui est validé AVANT le début de la sauvegarde doit s'y trouver.
    const lecteur = new DatabaseSync(base, { readOnly: true });
    const avant = (lecteur.prepare('SELECT max(id) AS m FROM ecritures').get() as { m: number }).m;
    lecteur.close();
    expect(avant).toBeGreaterThan(0);
    const copie = join(d, 'sauvegarde.db');
    sauvegarderSqlite(base, copie);
    expect(ecrivain.exitCode).toBeNull(); // la sauvegarde s'est faite pendant les écritures
    await new Promise<void>((ok) =>
      ecrivain.on('exit', () => {
        ok();
      }),
    );
    expect(Number(ecrites.trim())).toBeGreaterThan(avant); // l'écrivain a continué pendant la sauvegarde
    const restauree = join(d, 'restauree.db');
    restaurerSqlite(copie, restauree);
    const r = new DatabaseSync(restauree, { readOnly: true });
    const lignes = r.prepare('SELECT count(*) AS n, max(id) AS m FROM ecritures').get() as { n: number; m: number };
    const mode = r.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    r.close();
    expect(lignes.m).toBeGreaterThanOrEqual(avant);
    expect(lignes.n).toBe(lignes.m); // aucune ligne perdue au milieu : instantané transactionnel
    expect(mode.journal_mode).toBe('wal');
  }, 60_000);

  it('DAT-07 : une base hors mode WAL est refusée ; une sauvegarde altérée n’est pas restaurée', () => {
    const base = join(d, 'sans-wal.db');
    const db = new DatabaseSync(base);
    db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (x)');
    db.close();
    expect(() => {
      sauvegarderSqlite(base, join(d, 'refus.db'));
    }).toThrow(/mode WAL/);
    const faux = join(d, 'faux.db');
    writeFileSync(faux, 'ceci n’est pas une base SQLite');
    expect(() => {
      restaurerSqlite(faux, join(d, 'jamais.db'));
    }).toThrow();
  });

  it('DAT-07 et DAT-15 : SQLite sur volume Longhorn, PostgreSQL et MariaDB sur disque local', () => {
    expect(stockageBase('sqlite')).toBe('longhorn');
    expect(stockageBase('postgresql')).toBe('local-path');
    expect(stockageBase('mariadb')).toBe('local-path');
    // L'exclusion des classes Argent et Or est prouvée par tests/contracts/manifeste.test.ts (SQLITE_CLASSE).
  });
});
