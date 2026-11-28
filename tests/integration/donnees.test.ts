/** T1-07 — modèle de données, événements, réconciliateurs, sur un PostgreSQL 18.6 réel (ENG-06). */
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Consommateur } from '../../contracts/src/evenements.js';
import { auditer, verifierChaine } from '../../apps/api/src/donnees/audit.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { enregistrerEvenement, publier, type EvenementPublie } from '../../apps/api/src/donnees/evenements.js';
import { ErreurIdempotence, executerUneFois } from '../../apps/api/src/donnees/idempotence.js';
import { migrer } from '../../apps/api/src/donnees/migrations.js';
import { reconcilier, type Cible } from '../../apps/api/src/donnees/reconciliateur.js';
import { baseDeTest, MIGRATIONS } from './base.js';

let pool: pg.Pool;
let fermer: () => Promise<void>;
beforeAll(async () => ({ pool, fermer } = await baseDeTest()), 120_000);
afterAll(async () => fermer());

const correlation = (): string => randomBytes(16).toString('hex');

async function creerOrganisation(c: pg.PoolClient, identifiant: string): Promise<string> {
  const r = await c.query<{ id: string }>('INSERT INTO organisations (identifiant, nom) VALUES ($1, $2) RETURNING id', [
    identifiant,
    identifiant,
  ]);
  const id = r.rows[0]?.id ?? '';
  await enregistrerEvenement(c, {
    agregatType: 'organisation',
    agregatId: id,
    type: 'organisation.creee',
    donnees: { identifiant },
    correlation: correlation(),
  });
  return id;
}

describe('ADM-11 — identifiants, dates, suppression logique', () => {
  it('ADM-11 : identifiants UUID v7 croissants, dates en UTC', async () => {
    const ids = await transaction(pool, async (c) => [
      await creerOrganisation(c, 'adm-un'),
      await creerOrganisation(c, 'adm-deux'),
    ]);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect((ids[0] ?? '') < (ids[1] ?? '')).toBe(true);
    const tz = await pool.query<{ tz: string }>("SELECT current_setting('TimeZone') AS tz");
    expect(tz.rows[0]?.tz).toBe('UTC');
  });

  it('ADM-11 : une suppression logique conserve la ligne et libère l’identifiant', async () => {
    await transaction(pool, async (c) => {
      const id = await creerOrganisation(c, 'adm-logique');
      await c.query('UPDATE organisations SET supprime_le = now(), etat = $2 WHERE id = $1', [id, 'SUPPRIMEE']);
      await creerOrganisation(c, 'adm-logique');
    });
    const n = await pool.query<{ n: string }>(
      "SELECT count(*) AS n FROM organisations WHERE identifiant = 'adm-logique'",
    );
    expect(n.rows[0]?.n).toBe('2');
  });
});

describe('ADM-12 — aucun secret en clair dans la base', () => {
  it('ADM-12 : aucune colonne nommée comme un secret qui ne soit pas une référence ou une empreinte', async () => {
    const r = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'
        AND column_name ~* '(mot_?de_?passe|password|secret|token|jeton|cle_privee|private_?key)'`,
    );
    for (const c of r.rows) expect(c.column_name, `${c.table_name}.${c.column_name}`).toMatch(/_(ref|empreinte)$/);
  });

  it('ADM-12 : un jeton d’inscription n’est conservé que par son empreinte', async () => {
    const jeton = randomBytes(32).toString('base64url');
    await pool.query(
      "INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le) VALUES ($1, 'mere', '{wrk}', now() + interval '1 hour')",
      [createHash('sha256').update(jeton).digest()],
    );
    const tout = await pool.query('SELECT * FROM jetons_inscription');
    expect(JSON.stringify(tout.rows)).not.toContain(jeton);
  });
});

describe('ADM-13 et INV-05 — état et événement dans la même transaction', () => {
  it('ADM-13 : un échec après l’écriture de l’état annule aussi l’événement, et inversement', async () => {
    await expect(
      transaction(pool, async (c) => {
        await creerOrganisation(c, 'adm-annulee');
        throw new Error('panne simulée après écriture');
      }),
    ).rejects.toThrow('panne simulée');
    const etat = await pool.query("SELECT 1 FROM organisations WHERE identifiant = 'adm-annulee'");
    const ev = await pool.query("SELECT 1 FROM evenements_sortants WHERE donnees->>'identifiant' = 'adm-annulee'");
    expect([etat.rowCount, ev.rowCount]).toEqual([0, 0]);
  });

  it('ADM-13 : base arrêtée brutalement entre écriture et validation — ni état ni événement orphelin', async () => {
    const c = await pool.connect();
    await c.query('BEGIN');
    await creerOrganisation(c, 'adm-coupure');
    const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    await pool.query('SELECT pg_terminate_backend($1)', [pid]);
    await expect(c.query('COMMIT')).rejects.toThrow();
    c.release(true);
    const etat = await pool.query("SELECT 1 FROM organisations WHERE identifiant = 'adm-coupure'");
    const ev = await pool.query("SELECT 1 FROM evenements_sortants WHERE donnees->>'identifiant' = 'adm-coupure'");
    expect([etat.rowCount, ev.rowCount]).toEqual([0, 0]);
  });

  it('ADM-13 et INV-07 : publieur interrompu après remise — l’événement est republié, l’effet reste unique', async () => {
    await transaction(pool, async (c) => creerOrganisation(c, 'adm-publiee'));
    const consommateur = new Consommateur();
    const effets: string[] = [];
    const puits = (e: EvenementPublie): void => {
      consommateur.appliquer(
        { ...e, version: 1, survenuLe: '2026-11-28T00:00:00Z', correlation: 'a'.repeat(32) },
        (x) => effets.push(x.id),
      );
    };
    await expect(
      publier(pool, async (e) => {
        puits(e);
        throw new Error('publieur tombé avant marquage');
      }),
    ).rejects.toThrow();
    while (
      (await publier(pool, async (e) => {
        puits(e);
      })) > 0
    );
    const restants = await pool.query('SELECT 1 FROM evenements_sortants WHERE publie_le IS NULL');
    expect(restants.rowCount).toBe(0);
    expect(new Set(effets).size).toBe(effets.length);
  });

  it('INV-05 : le réconciliateur fait converger le réel vers le désiré et signale une dérive persistante', async () => {
    const reel = new Map<string, number>([['a', 1]]);
    const refuse = new Set(['c']);
    const cible: Cible<number> = {
      lireReel: async (k) => reel.get(k),
      appliquer: async (k, v) => {
        if (!refuse.has(k)) reel.set(k, v);
      },
      egal: (a, b) => a === b,
    };
    const derives: string[] = [];
    const desires = new Map([
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ]);
    const issues = await reconcilier(desires, cible, (k) => derives.push(k));
    expect(Object.fromEntries(issues)).toEqual({ a: 'conforme', b: 'applique', c: 'derive' });
    expect(derives).toEqual(['c']);
    expect(Object.fromEntries(await reconcilier(new Map([['b', 2]]), cible, () => undefined))).toEqual({
      b: 'conforme',
    });
  });
});

describe('INV-07 — idempotence avec portée (E-22)', () => {
  const portee = 'org-1|utilisateur-1|creerOrganisation';
  it('INV-07 : 50 requêtes concurrentes avec la même clé produisent un seul effet et la même réponse', async () => {
    const corps = { identifiant: 'inv-concurrente' };
    const tentative = () =>
      executerUneFois(pool, portee, 'cle-0001', corps, async (c) => ({
        statut: 201,
        reponse: { id: await creerOrganisation(c, 'inv-concurrente') },
      })).catch((e: unknown) => e);
    const r = await Promise.all(Array.from({ length: 50 }, tentative));
    const n = await pool.query("SELECT count(*)::int AS n FROM organisations WHERE identifiant = 'inv-concurrente'");
    expect(n.rows[0]).toEqual({ n: 1 });
    const reussites = r.filter(
      (x): x is { statut: number; reponse: { id: string }; rejoue: boolean } => !(x instanceof Error),
    );
    expect(new Set(reussites.map((x) => x.reponse.id)).size).toBe(1);
    for (const x of r) if (x instanceof Error) expect(x).toBeInstanceOf(ErreurIdempotence);
  });

  it('INV-07 et E-22 : même clé et autre corps → 422 ; même clé dans une autre portée → effet indépendant', async () => {
    await executerUneFois(pool, portee, 'cle-0002', { a: 1 }, async () => ({ statut: 200, reponse: 'ok' }));
    await expect(
      executerUneFois(pool, portee, 'cle-0002', { a: 2 }, async () => ({ statut: 200, reponse: 'non' })),
    ).rejects.toMatchObject({ statut: 422 });
    const autre = await executerUneFois(
      pool,
      'org-2|utilisateur-9|creerOrganisation',
      'cle-0002',
      { a: 2 },
      async () => ({ statut: 200, reponse: 'autre' }),
    );
    expect(autre).toEqual({ statut: 200, reponse: 'autre', rejoue: false });
    const rejeu = await executerUneFois(pool, portee, 'cle-0002', { a: 1 }, async () => ({
      statut: 500,
      reponse: 'jamais',
    }));
    expect(rejeu).toEqual({ statut: 200, reponse: 'ok', rejoue: true });
  });
});

describe('ENG-09 — migrations versionnées et rejouables', () => {
  it('ENG-09 : rejouer les migrations ne fait rien ; une migration modifiée après application est refusée', async () => {
    expect(await migrer(pool, MIGRATIONS)).toEqual([]);
    const d = mkdtempSync(join(tmpdir(), 'migr-'));
    cpSync(MIGRATIONS, d, { recursive: true });
    writeFileSync(join(d, '0001_socle.sql'), `${readFileSync(join(d, '0001_socle.sql'), 'utf8')}\n-- modifiée\n`);
    await expect(migrer(pool, d)).rejects.toThrow('modifiée après application');
  });
});

describe('ADM-06 — journal d’audit chaîné et non modifiable', () => {
  it('ADM-06 : la chaîne est intègre, les secrets masqués, et toute modification refusée', async () => {
    await transaction(pool, async (c) => {
      await auditer(c, {
        auteur: 'sa:edmond',
        action: 'organisation.suspendre',
        ressource: 'organisation/1',
        avant: { etat: 'ACTIVE' },
        apres: { etat: 'SUSPENDUE', motDePasse: 'x' },
      });
      await auditer(c, { auteur: 'op:ama', action: 'noeud.approuver', ressource: 'noeud/2', adresse: '10.60.0.5' });
    });
    expect(await verifierChaine(pool)).toBeNull();
    const masque = await pool.query<{ apres: Record<string, string> }>(
      "SELECT apres FROM journal_audit WHERE action = 'organisation.suspendre'",
    );
    expect(masque.rows[0]?.apres['motDePasse']).toBe('[masqué]');
    await expect(pool.query("UPDATE journal_audit SET auteur = 'pirate'")).rejects.toThrow('ajout seul');
    await expect(pool.query('DELETE FROM journal_audit')).rejects.toThrow('ajout seul');
  });

  it('ADM-06 : une altération directe (déclencheurs contournés) est détectée par la vérification', async () => {
    await pool.query('ALTER TABLE journal_audit DISABLE TRIGGER journal_audit_ajout_seul');
    await pool.query(
      "UPDATE journal_audit SET auteur = 'pirate' WHERE numero = (SELECT min(numero) FROM journal_audit)",
    );
    await pool.query('ALTER TABLE journal_audit ENABLE TRIGGER journal_audit_ajout_seul');
    expect(await verifierChaine(pool)).not.toBeNull();
  });
});

describe('DNS-06 — unicité partielle des noms (E-21)', () => {
  it('DNS-06 : 20 réservations concurrentes d’un même nom — un seul succès ; ré-enregistrement possible une fois libéré', async () => {
    const org = await transaction(pool, async (c) => creerOrganisation(c, 'dns-org'));
    const r = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        pool.query(
          "INSERT INTO domaines (etiquette, extension, organisation_id, etat) VALUES ('boutique', 'bni', $1, 'RESERVE')",
          [org],
        ),
      ),
    );
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    await pool.query("UPDATE domaines SET etat = 'DISPONIBLE' WHERE etiquette = 'boutique'");
    await pool.query(
      "INSERT INTO domaines (etiquette, extension, organisation_id, etat) VALUES ('boutique', 'bni', $1, 'RESERVE')",
      [org],
    );
  });
});

describe('INV-06 — une technologie par fonction', () => {
  it('INV-06 : la table fonction → technologie n’attribue jamais deux lignes à une même fonction ni Web Push', () => {
    const lignes = readFileSync(new URL('../../docs/adr/fonctions.md', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => /^\| [^-F]/.test(l))
      .map((l) => l.split('|').map((x) => x.trim()));
    const fonctions = lignes.map((l) => l[1]);
    expect(fonctions.length).toBeGreaterThan(30);
    expect(new Set(fonctions).size).toBe(fonctions.length);
    expect(lignes.some((l) => /web push/i.test(l[2] ?? ''))).toBe(false);
  });
});
