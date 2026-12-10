/** T1-07 — modèle de données, événements, idempotence, audit, sur PostgreSQL 18.6 réel et sous le rôle applicatif. */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUIDv7 } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Consommateur } from '../../contracts/src/evenements.js';
import { auditer, sceller, verifierChaine } from '../../apps/api/src/donnees/audit.js';
import { creerPool, transaction } from '../../apps/api/src/donnees/base.js';
import { publier, type EvenementPublie } from '../../apps/api/src/donnees/evenements.js';
import { ErreurIdempotence, executerUneFois, type Portee } from '../../apps/api/src/donnees/idempotence.js';
import { controlerCompatibilite, migrer } from '../../apps/api/src/donnees/migrations.js';
import { reconcilier, type Cible } from '../../apps/api/src/donnees/reconciliateur.js';
import { changerEtatOrganisation, creerOrganisation, type Contexte } from '../../apps/api/src/domaine/organisations.js';
import { choisirGrappe, motifsDeScission, type EtatGrappe } from '../../apps/api/src/domaine/grappes-postgresql.js';
import { baseDeTest, MIGRATIONS } from './base.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let urlApp: string;
let nomBase: string;
let fermer: () => Promise<void>;
beforeAll(async () => ({ pool, proprietaire, urlApp, nom: nomBase, fermer } = await baseDeTest()), 120_000);
afterAll(async () => fermer(), 60_000);

const ctx = (): Contexte => ({ auteur: 'op:essai', correlation: randomBytes(16).toString('hex') });
const creer = (identifiant: string): Promise<string> =>
  transaction(pool, (c) => creerOrganisation(c, ctx(), identifiant, identifiant));

describe('ADM-11 — identifiants, dates, suppression logique', () => {
  it('ADM-11 : identifiants UUID v7 croissants', async () => {
    const a = await creer('adm-un');
    const b = await creer('adm-deux');
    for (const id of [a, b])
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });

  it('ADM-11 : la session applicative est en UTC même si la base a un autre fuseau par défaut', async () => {
    await proprietaire.query(`ALTER DATABASE ${nomBase} SET timezone = 'Asia/Tokyo'`);
    const p = creerPool(urlApp);
    try {
      const r = await p.query<{ tz: string }>("SELECT current_setting('TimeZone') AS tz");
      expect(r.rows[0]?.tz).toBe('UTC');
    } finally {
      await p.end();
      await proprietaire.query(`ALTER DATABASE ${nomBase} RESET timezone`);
    }
  });

  it('ADM-11 : suppression logique seulement — la suppression physique est refusée, même au propriétaire', async () => {
    const id = await creer('adm-logique');
    await transaction(pool, (c) => changerEtatOrganisation(c, ctx(), id, 'SUPPRIMEE'));
    await creer('adm-logique');
    const n = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM organisations WHERE identifiant = 'adm-logique'",
    );
    expect(n.rows[0]?.n).toBe(2);
    await expect(pool.query('DELETE FROM organisations WHERE id = $1', [id])).rejects.toThrow();
    await expect(proprietaire.query('DELETE FROM organisations WHERE id = $1', [id])).rejects.toThrow(
      'suppression logique seulement',
    );
  });
});

describe('ADM-12 — aucun secret en clair dans la base', () => {
  it('ADM-12 : aucune colonne nommée comme un secret qui ne soit une référence ou une empreinte', async () => {
    const r = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'
        AND column_name ~* '(mot_?de_?passe|password|secret|token|jeton|cle_?privee|private_?key|api_?key|cle_?api|credential)'`,
    );
    for (const c of r.rows) expect(c.column_name, `${c.table_name}.${c.column_name}`).toMatch(/_(ref|empreinte)$/);
  });

  it('ADM-12 : un secret glissé dans une réponse conservée ou un événement est masqué avant stockage', async () => {
    const secret = randomBytes(24).toString('hex');
    await executerUneFois(
      pool,
      { organisation: 'o', principal: 'p', operation: 'creerJeton' },
      'cle-secret-1',
      {},
      async (c) => {
        await creerOrganisation(c, ctx(), 'adm-secret', 'adm-secret');
        return { statut: 201, reponse: { jeton: secret, apiKey: secret } };
      },
    );
    const tout = await proprietaire.query(
      'SELECT (SELECT json_agg(i) FROM idempotence i)::text AS i, (SELECT json_agg(e) FROM evenements_sortants e)::text AS e',
    );
    expect(JSON.stringify(tout.rows)).not.toContain(secret);
  });
});

describe('ADM-13 — état et événement dans la même transaction', () => {
  it('ADM-13 : une modification d’état sans événement est refusée à la validation', async () => {
    const id = await creer('adm-sans-ev');
    await expect(
      transaction(pool, (c) =>
        c.query("UPDATE organisations SET nom = 'nouveau nom', version = version + 1 WHERE id = $1", [id]),
      ),
    ).rejects.toThrow('modifié sans événement');
    await expect(
      transaction(pool, (c) => c.query("INSERT INTO organisations (identifiant, nom) VALUES ('adm-nu', 'adm-nu')")),
    ).rejects.toThrow('modifié sans événement');
  });

  it('ADM-13 : une panne avant validation n’écrit ni état ni événement (code de production)', async () => {
    await expect(
      transaction(pool, async (c) => {
        await creerOrganisation(c, ctx(), 'adm-annulee', 'adm-annulee');
        throw new Error('panne simulée après écriture');
      }),
    ).rejects.toThrow('panne simulée');
    const c = await pool.connect();
    await c.query('BEGIN');
    await creerOrganisation(c, ctx(), 'adm-coupure', 'adm-coupure');
    const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    await proprietaire.query('SELECT pg_terminate_backend($1)', [pid]);
    await expect(c.query('COMMIT')).rejects.toThrow();
    c.release(true);
    const r = await pool.query<{ e: number; v: number }>(
      "SELECT (SELECT count(*)::int FROM organisations WHERE identifiant IN ('adm-annulee','adm-coupure')) AS e, (SELECT count(*)::int FROM evenements_sortants WHERE donnees->>'identifiant' IN ('adm-annulee','adm-coupure')) AS v",
    );
    expect(r.rows[0]).toEqual({ e: 0, v: 0 });
  });

  it('ADM-13 : 30 changements concurrents d’un même agrégat — versions et séquences continues, aucune perdue', async () => {
    const id = await creer('adm-concurrent');
    const allers = Array.from({ length: 30 }, (_, i) =>
      transaction(pool, (c) => changerEtatOrganisation(c, ctx(), id, i % 2 === 0 ? 'SUSPENDUE' : 'ACTIVE')).catch(
        (e: unknown) => e,
      ),
    );
    const issues = await Promise.all(allers);
    const reussies = issues.filter((x) => typeof x === 'number').length;
    const seq = await pool.query<{ s: string }>(
      'SELECT sequence AS s FROM evenements_sortants WHERE agregat_id = $1 ORDER BY sequence',
      [id],
    );
    expect(seq.rows.map((r) => Number(r.s))).toEqual(Array.from({ length: reussies + 1 }, (_, i) => i + 1));
    const v = await pool.query<{ version: string }>('SELECT version FROM organisations WHERE id = $1', [id]);
    expect(Number(v.rows[0]?.version)).toBe(reussies + 1);
  });

  it('ADM-13 et INV-07 : deux publieurs en parallèle, panne avant marquage — ordre par agrégat respecté, effet unique', async () => {
    const id = await creer('adm-publiee');
    for (const e of ['SUSPENDUE', 'ACTIVE', 'SUSPENDUE'] as const)
      await transaction(pool, (c) => changerEtatOrganisation(c, ctx(), id, e));
    const consommateur = new Consommateur();
    const vus: number[] = [];
    const puits = async (e: EvenementPublie): Promise<void> => {
      if (e.agregat.id === id) vus.push(e.sequence);
      consommateur.appliquer(
        { ...e, version: 1, survenuLe: '2026-11-28T00:00:00Z', correlation: 'a'.repeat(32) },
        () => undefined,
      );
    };
    await expect(
      publier(pool, async (e) => {
        await puits(e);
        throw new Error('publieur tombé');
      }),
    ).rejects.toThrow();
    while ((await Promise.all([publier(pool, puits, 1), publier(pool, puits, 1)])).some((n) => n > 0));
    expect(vus.filter((s, i) => i === 0 || s !== vus[i - 1])).toEqual([1, 2, 3, 4].filter((s) => vus.includes(s)));
    expect([...vus].sort((a, b) => a - b)).toEqual(vus);
    expect((await pool.query('SELECT 1 FROM evenements_sortants WHERE publie_le IS NULL')).rowCount).toBe(0);
  });
});

describe('INV-05 — réconciliateur', () => {
  it('INV-05 : converge, signale une dérive persistante, et n’est pas arrêté par une erreur', async () => {
    const reel = new Map<string, number>([
      ['a', 1],
      ['orpheline', 7],
    ]);
    const cible: Cible<number> = {
      lireReel: async (k) => reel.get(k),
      listerReel: async () => [...reel.keys()],
      appliquer: async (k, v) => {
        if (k === 'panne') throw new Error('injoignable');
        if (k !== 'c') reel.set(k, v);
      },
      egal: (a, b) => a === b,
    };
    const signales: string[] = [];
    const issues = await reconcilier(
      new Map([
        ['a', 1],
        ['panne', 9],
        ['b', 2],
        ['c', 3],
      ]),
      cible,
      (k) => signales.push(k),
    );
    expect(Object.fromEntries(issues)).toEqual({
      a: 'conforme',
      panne: 'derive',
      b: 'applique',
      c: 'derive',
      orpheline: 'orpheline',
    });
    expect(signales).toEqual(['panne', 'c', 'orpheline']);
    // Une ressource orpheline est signalée, jamais supprimée d'office.
    expect(reel.has('orpheline')).toBe(true);
  });
});

describe('INV-07 — idempotence (E-22)', () => {
  const portee: Portee = { organisation: 'org-1', principal: 'utilisateur-1', operation: 'creerOrganisation' };

  it('INV-07 : 50 requêtes concurrentes avec la même clé — un seul effet ; les autres reçoivent 409 ou la réponse conservée', async () => {
    const tentative = () =>
      executerUneFois(pool, portee, 'cle-0001', { identifiant: 'inv-c' }, async (c) => ({
        statut: 201,
        reponse: { id: await creerOrganisation(c, ctx(), 'inv-c', 'inv-c') },
      })).catch((e: unknown) => e);
    const r = await Promise.all(Array.from({ length: 50 }, tentative));
    expect((await pool.query("SELECT 1 FROM organisations WHERE identifiant = 'inv-c'")).rowCount).toBe(1);
    for (const x of r) if (x instanceof Error) expect(x).toMatchObject({ statut: 409 });
    const ok = r.filter((x): x is { reponse: { id: string } } => !(x instanceof Error));
    expect(new Set(ok.map((x) => x.reponse.id)).size).toBe(1);
  });

  it('INV-07 : pendant une opération longue, la même clé reçoit aussitôt 409 (sans attendre)', async () => {
    let liberer: () => void = () => undefined;
    const longue = executerUneFois(pool, portee, 'cle-longue', { x: 1 }, async () => {
      await new Promise<void>((ok) => (liberer = ok));
      return { statut: 200, reponse: 'fini' };
    });
    await new Promise((ok) => setTimeout(ok, 100));
    const debut = Date.now();
    await expect(
      executerUneFois(pool, portee, 'cle-longue', { x: 1 }, async () => ({ statut: 200, reponse: 'double' })),
    ).rejects.toMatchObject({ statut: 409 });
    expect(Date.now() - debut).toBeLessThan(1000);
    liberer();
    expect(await longue).toEqual({ statut: 200, reponse: 'fini', rejoue: false });
  });

  it('INV-07 et E-22 : corps canonique, autre corps → 422, autre portée indépendante, échec → clé libérée, réservation expirée reprise', async () => {
    await executerUneFois(pool, portee, 'cle-0002', { a: 1, b: 2 }, async () => ({ statut: 200, reponse: 'ok' }));
    expect(
      await executerUneFois(pool, portee, 'cle-0002', { b: 2, a: 1 }, async () => ({ statut: 500, reponse: 'jamais' })),
    ).toEqual({ statut: 200, reponse: 'ok', rejoue: true });
    await expect(
      executerUneFois(pool, portee, 'cle-0002', { a: 9 }, async () => ({ statut: 200, reponse: 'non' })),
    ).rejects.toBeInstanceOf(ErreurIdempotence);
    expect(
      (
        await executerUneFois(pool, { ...portee, organisation: 'org-2' }, 'cle-0002', { a: 9 }, async () => ({
          statut: 200,
          reponse: 'autre',
        }))
      ).rejoue,
    ).toBe(false);
    await expect(
      executerUneFois(pool, portee, 'cle-0003', {}, async () => {
        throw new Error('opération en échec');
      }),
    ).rejects.toThrow('opération en échec');
    expect(
      (await executerUneFois(pool, portee, 'cle-0003', {}, async () => ({ statut: 200, reponse: 'reprise' }))).reponse,
    ).toBe('reprise');
    await proprietaire.query(
      "INSERT INTO idempotence (portee_empreinte, cle, corps_empreinte, etat, reserve_jusqu_a, detenteur) SELECT portee_empreinte, 'cle-orpheline', corps_empreinte, 'EN_COURS', now() - interval '1 minute', uuidv7() FROM idempotence WHERE cle = 'cle-0003'",
    );
    expect(
      (await executerUneFois(pool, portee, 'cle-orpheline', {}, async () => ({ statut: 200, reponse: 'reprise' })))
        .rejoue,
    ).toBe(false);
    await expect(
      executerUneFois(pool, portee, 'court', {}, async () => ({ statut: 200, reponse: '' })),
    ).rejects.toMatchObject({ statut: 400 });
  });
});

const ADR = new Set(['ADR-37', 'ADR-60']);

describe('ENG-09 — migrations versionnées et compatibles', () => {
  it('ENG-09 : rejouer ne fait rien ; une migration modifiée après application est refusée', async () => {
    expect(await migrer(proprietaire, MIGRATIONS)).toEqual([]);
    const d = mkdtempSync(join(tmpdir(), 'migr-'));
    cpSync(MIGRATIONS, d, { recursive: true });
    writeFileSync(join(d, '0001_socle.sql'), `${readFileSync(join(d, '0001_socle.sql'), 'utf8')}\n-- modifiée\n`);
    await expect(migrer(proprietaire, d)).rejects.toThrow('modifiée après application');
  });

  it('ENG-09 : une migration incompatible avec une mise à jour progressive est refusée sauf rupture approuvée par ADR', () => {
    for (const sql of [
      'ALTER TABLE a DROP COLUMN b;',
      'ALTER TABLE a RENAME COLUMN b TO c;',
      'ALTER TABLE a ALTER COLUMN b TYPE int;',
      'ALTER TABLE a ALTER COLUMN b SET NOT NULL;',
      'ALTER TABLE a ADD COLUMN b text NOT NULL;',
    ]) {
      expect(controlerCompatibilite('0002_x.sql', sql, ADR), sql).toHaveLength(1);
    }
    expect(controlerCompatibilite('0002_x.sql', "ALTER TABLE a ADD COLUMN b text NOT NULL DEFAULT 'x';", ADR)).toEqual(
      [],
    );
    expect(
      controlerCompatibilite('0002_x.sql', '-- souverain: rupture-approuvee ADR-60\nALTER TABLE a DROP COLUMN b;', ADR),
    ).toEqual([]);
  });
});

describe('ADM-06 — journal d’audit scellé, ajout seul', () => {
  it('ADM-06 : 60 écritures concurrentes sans interblocage ; chaîne scellée continue et intègre', async () => {
    const r = await Promise.allSettled(
      Array.from({ length: 60 }, (_, i) =>
        transaction(pool, (c) =>
          auditer(c, { auteur: `op:${String(i)}`, action: 'essai.concurrent', ressource: `r/${String(i)}` }),
        ),
      ),
    );
    expect(r.filter((x) => x.status === 'rejected')).toEqual([]);
    await sceller(pool);
    expect(await verifierChaine(pool)).toBeNull();
    const n = await pool.query<{ n: number; max: string }>(
      'SELECT count(*)::int AS n, max(rang) AS max FROM journal_audit WHERE rang IS NOT NULL',
    );
    expect(Number(n.rows[0]?.max)).toBe(n.rows[0]?.n);
  });

  it('ADM-06 : pas de fourche sous isolation sérialisable (écrivain lent puis écrivain rapide)', async () => {
    const lent = await pool.connect();
    await lent.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await lent.query('SELECT count(*) FROM journal_audit');
    await transaction(pool, (c) => auditer(c, { auteur: 'rapide', action: 'essai.fourche', ressource: 'r' }));
    await auditer(lent, { auteur: 'lent', action: 'essai.fourche', ressource: 'r' });
    await lent.query('COMMIT');
    lent.release();
    await sceller(pool);
    expect(await verifierChaine(pool)).toBeNull();
  });

  it('ADM-06 : le contenu scellé distingue avant et après permutés, et masque les secrets', async () => {
    const r = await proprietaire.query<{ a: string; b: string }>(
      "SELECT jsonb_build_object('avant', '{\"x\":1}'::jsonb, 'apres', NULL)::text AS a, jsonb_build_object('avant', NULL, 'apres', '{\"x\":1}'::jsonb)::text AS b",
    );
    expect(r.rows[0]?.a).not.toBe(r.rows[0]?.b);
    await transaction(pool, (c) =>
      auditer(c, { auteur: 'x', action: 'essai.secret', ressource: 'p', apres: { a: 1, motDePasse: 'secret' } }),
    );
    await sceller(pool);
    const m = await pool.query<{ apres: Record<string, string> | null }>(
      "SELECT apres FROM journal_audit WHERE action = 'essai.secret'",
    );
    expect(m.rows[0]?.apres?.['motDePasse']).toBe('[masqué]');
  });

  it('ADM-06 : le rôle applicatif ne peut ni modifier, ni supprimer, ni vider, ni désactiver la protection', async () => {
    for (const sql of [
      "UPDATE journal_audit SET auteur = 'pirate'",
      'DELETE FROM journal_audit',
      'TRUNCATE journal_audit',
      'ALTER TABLE journal_audit DISABLE TRIGGER journal_audit_ajout_seul',
      "SELECT set_config('souverain.scellement','oui',false); UPDATE journal_audit SET auteur = 'pirate'",
    ]) {
      await expect(pool.query(sql), sql).rejects.toThrow();
    }
  });

  it('ADM-06 : une altération directe par un administrateur qui contourne les déclencheurs est détectée', async () => {
    const c = await proprietaire.connect();
    try {
      await c.query('SET session_replication_role = replica');
      await c.query("UPDATE journal_audit SET auteur = 'pirate' WHERE rang = 1");
    } finally {
      await c.query('SET session_replication_role = origin');
      c.release();
    }
    expect(await verifierChaine(pool)).toEqual({ rang: 1, motif: 'contenu' });
  });

  it('ADM-06 : contenu scellé ET colonnes réécrits de façon cohérente, sans rechaîner — rompt la chaîne', async () => {
    const c = await proprietaire.connect();
    try {
      await c.query('SET session_replication_role = replica');
      // Le faussaire rend le contenu scellé cohérent avec la colonne altérée : seule l'empreinte le trahit.
      await c.query(
        "UPDATE journal_audit SET auteur = 'faussaire', contenu_scelle = jsonb_set(contenu_scelle::jsonb, '{auteur}', '\"faussaire\"')::text WHERE rang = 1",
      );
    } finally {
      await c.query('SET session_replication_role = origin');
      c.release();
    }
    expect(await verifierChaine(pool)).toEqual({ rang: 1, motif: 'chaine' });
  });
});

describe('DNS-06 — unicité partielle des noms (E-21)', () => {
  it('DNS-06 : 20 réservations concurrentes d’un même nom — un seul succès ; ré-enregistrement une fois libéré', async () => {
    const org = await creer('dns-org');
    const reserver = (): Promise<unknown> =>
      transaction(pool, async (c) => {
        const r = await c.query<{ id: string; version: string }>(
          "INSERT INTO domaines (etiquette, extension, organisation_id, etat) VALUES ('boutique', 'bni', $1, 'RESERVE') RETURNING id, version",
          [org],
        );
        const l = r.rows[0];
        await c.query(
          "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('nom', $1, $2, 'nom.reserve', '{}', 'x')",
          [l?.id, l?.version],
        );
      });
    const r = await Promise.allSettled(Array.from({ length: 20 }, reserver));
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('INV-06 — une technologie par fonction', () => {
  it('INV-06 : la table fonction → technologie n’attribue jamais deux lignes à une fonction, et Web Push en est absent', () => {
    const lignes = readFileSync(new URL('../../docs/adr/fonctions.md', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => /^\| [^-F]/.test(l))
      .map((l) => l.split('|').map((x) => x.trim()));
    const fonctions = lignes.map((l) => l[1]);
    expect(fonctions.length).toBeGreaterThan(30);
    expect(new Set(fonctions).size).toBe(fonctions.length);
    expect(lignes.some((l) => /web push/i.test(l[2] ?? ''))).toBe(false);
  });

  it('INV-06 : une seule couche de réplication par donnée (§6.4) — aucune donnée déjà répliquée ne repose sur une couche qui réplique', () => {
    const tdr = readFileSync(new URL('../../docs/tdr/SouverainNet_TDR_v2.1.md', import.meta.url), 'utf8');
    const section = tdr.slice(tdr.indexOf('### 6.4 '), tdr.indexOf('### 6.5 '));
    const lignes = section
      .split('\n')
      .filter((l) => l.startsWith('|') && !/^\|\s*(Donnée|-)/.test(l))
      .map((l) => l.split('|').map((x) => x.trim()));
    expect(lignes.length, 'tableau §6.4 illisible').toBeGreaterThanOrEqual(6);
    const donnees = lignes.map((l) => l[1] ?? '');
    // Une donnée, une seule ligne : deux lignes vaudraient deux couches pour la même donnée.
    expect(new Set(donnees).size).toBe(donnees.length);
    /** Technologies qui répliquent par elles-mêmes : les empiler viole INV-06. */
    const replique = /postgresql|galera|garage|longhorn|etcd|mariadb/i;
    for (const [, donnee, couche, support] of lignes) {
      const seRéplique =
        replique.test(couche ?? '') || /\b\d+\s*(instances|membres|copies|répliques)/i.test(couche ?? '');
      if (!seRéplique) {
        // Seule exception admise : une donnée sans durabilité exigée (cache).
        expect(`${couche ?? ''} ${support ?? ''}`.toLowerCase(), donnee ?? '').toMatch(/aucune durabilité|mémoire/);
        continue;
      }
      const nom = donnee ?? '';
      expect(support ?? '', `${nom} : le support doit être local`).toMatch(/local|locaux/i);
      expect(replique.test(support ?? ''), `${nom} : support lui-même répliqué`).toBe(false);
    }
  });

  it('INV-06 : TOUTE grappe de base du dépôt exige une classe de stockage locale, déclarée et non répliquée', () => {
    const racine = new URL('../../', import.meta.url).pathname;
    // Parcours du dépôt, et non une liste écrite en dur : une grappe ajoutée ailleurs doit être contrôlée
    // elle aussi (angle mort relevé par la vérification du 2026-12-02).
    const fichiers = execFileSync('git', ['ls-files', '*.yaml', '*.yml'], { cwd: racine, encoding: 'utf8' })
      .split('\n')
      .filter((f) => f && !f.startsWith('docs/') && !f.includes('cnpg-1.30.2.yaml'));
    /** Classes de stockage admises : locales, sans réplication propre (§6.4). */
    const localeAdmise = /^local-path$|^local(-|$)/;
    let grappes = 0;
    for (const f of fichiers) {
      const texte = readFileSync(join(racine, f), 'utf8');
      if (!/^kind: Cluster$/m.test(texte)) continue;
      for (const doc of texte.split(/^---$/m)) {
        if (!/^kind: Cluster$/m.test(doc)) continue;
        const g = parse(doc) as {
          metadata: { name: string };
          spec?: { instances?: number; storage?: { storageClass?: string } };
        };
        grappes += 1;
        const classe = g.spec?.storage?.storageClass ?? '';
        // Assertion POSITIVE : le champ absent vaut « classe par défaut de la grappe », que rien n'épingle
        // dans le dépôt — Longhorn s'installe habituellement comme classe par défaut, et PostgreSQL à trois
        // instances sur trois répliques fait neuf copies, ce que le §6.4 interdit en toutes lettres.
        expect(classe, `${f} : ${g.metadata.name} ne déclare pas de classe de stockage`).not.toBe('');
        expect(classe, `${f} : ${g.metadata.name} : classe non locale`).toMatch(localeAdmise);
        expect(g.spec?.instances ?? 0, `${f} : ${g.metadata.name}`).toBeGreaterThanOrEqual(1);
      }
    }
    expect(grappes, 'aucune grappe de base trouvée dans le dépôt').toBeGreaterThanOrEqual(2);
  });
});

describe('Défauts de la seconde vérification — non-régression', () => {
  it('ADM-06 et ADM-12 (A) : l’application est connectée sans privilège, et RESET ROLE ne rend aucun droit', async () => {
    const c = await pool.connect();
    try {
      const r = await c.query<{ u: string; s: boolean }>(
        'RESET ROLE; SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s',
      );
      expect((r as unknown as { rows: { u: string; s: boolean }[] }[])[1]?.rows[0]).toEqual({
        u: 'souverain_app',
        s: false,
      });
    } finally {
      c.release();
    }
  });

  it('ADM-06 (B) : l’application ne peut pas insérer une entrée d’audit pré-scellée ni antidatée', async () => {
    await expect(
      pool.query(
        "INSERT INTO journal_audit (auteur, action, ressource, rang, contenu_scelle, empreinte_precedente, empreinte) VALUES ('p','x','r',1,'{}','\\x00','\\x00')",
      ),
    ).rejects.toThrow('permission denied');
    await expect(
      pool.query("INSERT INTO journal_audit (auteur, action, ressource, date) VALUES ('p','x','r','2000-01-01')"),
    ).rejects.toThrow('permission denied');
  });

  it('ADM-13 (D) : un événement enregistré est immuable ; seul son marquage de publication change', async () => {
    const id = await creer('adm-immuable');
    await expect(
      pool.query('UPDATE evenements_sortants SET donnees = \'{"falsifie":true}\' WHERE agregat_id = $1', [id]),
    ).rejects.toThrow('permission denied');
    await pool.query('UPDATE evenements_sortants SET publie_le = now() WHERE agregat_id = $1', [id]);
  });

  it('ADM-13 : modifier un état sans changer sa version est refusé ; une insertion commence en version 1', async () => {
    const id = await creer('adm-version');
    await expect(
      transaction(pool, (c) => c.query("UPDATE organisations SET nom = 'autre nom' WHERE id = $1", [id])),
    ).rejects.toThrow('incrémente la version');
    await expect(
      transaction(pool, (c) =>
        c.query("UPDATE organisations SET nom = 'autre nom', version = version + 2 WHERE id = $1", [id]),
      ),
    ).rejects.toThrow('incrémente la version');
    await expect(
      transaction(pool, (c) =>
        c.query("INSERT INTO organisations (identifiant, nom, version) VALUES ('adm-v5', 'adm-v5', 5)"),
      ),
    ).rejects.toThrow('version 1');
  });

  it('ADM-11 : un identifiant qui n’est pas un UUID v7 est refusé', async () => {
    await expect(
      transaction(pool, (c) =>
        c.query(
          "INSERT INTO organisations (id, identifiant, nom) VALUES ('00000000-0000-4000-8000-000000000001', 'adm-v4', 'adm-v4')",
        ),
      ),
    ).rejects.toThrow('check constraint');
  });

  it('INV-07 (C) : une réservation expirée reprise pendant l’opération — un seul effet, l’ancienne opération est annulée', async () => {
    const portee: Portee = { organisation: 'org-c', principal: 'p', operation: 'creerOrganisation' };
    let liberer: () => void = () => undefined;
    const lente = executerUneFois(
      pool,
      portee,
      'cle-volee',
      {},
      async (c) => {
        await new Promise<void>((ok) => (liberer = ok));
        return {
          statut: 201,
          reponse: { id: await creerOrganisation(c, ctx(), 'inv-volee-lente', 'inv-volee-lente') },
        };
      },
      1,
    ).catch((e: unknown) => e);
    await new Promise((ok) => setTimeout(ok, 1500));
    const rapide = await executerUneFois(pool, portee, 'cle-volee', {}, async (c) => ({
      statut: 201,
      reponse: { id: await creerOrganisation(c, ctx(), 'inv-volee-rapide', 'inv-volee-rapide') },
    }));
    liberer();
    expect(await lente).toMatchObject({ code: 'IDEMPOTENCY_RESERVATION_LOST' });
    expect(rapide.rejoue).toBe(false);
    const n = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM organisations WHERE identifiant LIKE 'inv-volee-%'",
    );
    expect(n.rows[0]?.n).toBe(1);
  });

  it('transaction() : une connexion rompue n’est jamais remise dans le pool (pool d’une seule connexion)', async () => {
    const p = creerPool(urlApp, { max: 1 });
    try {
      await expect(
        transaction(p, async (c) => {
          const pid = (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
          await proprietaire.query('SELECT pg_terminate_backend($1)', [pid]);
          await c.query('SELECT 1');
        }),
      ).rejects.toThrow();
      // Comportement exigé : le pool reste utilisable. node-postgres retire déjà de lui-même un client en erreur ;
      // release(rompue) dans transaction() le garantit aussi. Ce test prouve le comportement, pas cette seule ligne.
      expect((await p.query<{ n: number }>('SELECT 1 AS n')).rows[0]?.n).toBe(1);
    } finally {
      await p.end();
    }
  });

  it('ENG-09 : migrer() refuse une migration incompatible et une rupture qui cite un ADR inexistant', async () => {
    const d = mkdtempSync(join(tmpdir(), 'migr-'));
    cpSync(MIGRATIONS, d, { recursive: true });
    writeFileSync(join(d, '0002_casse.sql'), 'ALTER TABLE organisations DROP COLUMN nom;\n');
    await expect(migrer(proprietaire, d, ADR)).rejects.toThrow('incompatible');
    writeFileSync(
      join(d, '0002_casse.sql'),
      '-- souverain: rupture-approuvee ADR-99\nALTER TABLE organisations DROP COLUMN nom;\n',
    );
    await expect(migrer(proprietaire, d, ADR)).rejects.toThrow('ADR introuvable');
    expect(controlerCompatibilite('0002_x.sql', 'DROP FUNCTION f();', ADR)).toHaveLength(1);
    expect(controlerCompatibilite('0002_x.sql', 'ALTER TABLE a ADD CONSTRAINT c CHECK (x > 0);', ADR)).toHaveLength(1);
    expect(
      controlerCompatibilite('0002_x.sql', 'ALTER TABLE a ADD CONSTRAINT c CHECK (x > 0) NOT VALID;', ADR),
    ).toEqual([]);
  });

  it('ADM-12 : une valeur secrète reconnaissable est masquée même sous un nom de clé anodin', async () => {
    const jwt = `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`;
    await executerUneFois(
      pool,
      { organisation: 'o', principal: 'p', operation: 'x' },
      'cle-valeur-1',
      {},
      async () => ({ statut: 200, reponse: { valeur: jwt, entete: `Bearer ${'z'.repeat(30)}` } }),
    );
    const r = await proprietaire.query<{ t: string }>(
      "SELECT reponse::text AS t FROM idempotence WHERE cle = 'cle-valeur-1'",
    );
    expect(r.rows[0]?.t).not.toContain(jwt);
    expect(r.rows[0]?.t).not.toContain('z'.repeat(30));
  });
});

describe('Défauts de la troisième vérification — non-régression', () => {
  it('ADM-11 : un UUID de variante non RFC (version illisible) est refusé', async () => {
    await expect(
      transaction(pool, (c) =>
        c.query(
          "INSERT INTO organisations (id, identifiant, nom) VALUES ('01900000-0000-7000-c000-000000000003', 'adm-variante', 'adm-variante')",
        ),
      ),
    ).rejects.toThrow('check constraint');
  });

  it('ADM-13 : un événement inséré dans une autre transaction ne valide pas une modification d’état', async () => {
    const id = await creer('adm-fantome');
    await pool.query(
      "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', $1, 2, 'organisation.suspendue', '{}', 'x')",
      [id],
    );
    await expect(
      transaction(pool, (c) => c.query("UPDATE organisations SET etat = 'SUSPENDUE', version = 2 WHERE id = $1", [id])),
    ).rejects.toThrow('modifié sans événement');
  });

  it('ADM-13 : l’application ne peut insérer un événement déjà publié, antidaté ou attribué à une autre transaction', async () => {
    for (const colonne of ['publie_le', 'survenu_le', 'transaction_ecriture']) {
      const valeur = colonne === 'transaction_ecriture' ? "'1'::xid8" : 'now()';
      await expect(
        pool.query(
          `INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation, ${colonne}) VALUES ('organisation', uuidv7(), 1, 'organisation.creee', '{}', 'x', ${valeur})`,
        ),
      ).rejects.toThrow('permission denied');
    }
  });

  it('ADM-12 : la base refuse un secret en clair, même écrit en SQL direct ; une valeur masquée est admise', async () => {
    const essais: [string, unknown[]][] = [
      [
        'UPDATE organisations SET quotas = \'{"motDePasse":"hunter2"}\', version = version + 1 WHERE identifiant = \'adm-un\'',
        [],
      ],
      [
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', uuidv7(), 1, 'organisation.creee', '{\"a\":{\"password\":\"hunter2\"}}', 'x')",
        [],
      ],
      [
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', uuidv7(), 1, 'organisation.creee', $1, 'x')",
        [JSON.stringify({ note: `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}` })],
      ],
      [
        "INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le) VALUES (convert_to('jeton-en-clair', 'UTF8'), 'mere', '{wrk}', now())",
        [],
      ],
    ];
    for (const [sql, params] of essais) await expect(pool.query(sql, params), sql).rejects.toThrow('check constraint');
    await pool.query(
      "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', uuidv7(), 1, 'organisation.creee', '{\"password\":\"[masqué]\"}', 'x')",
    );
  });

  it('ADM-06 : le contenu scellé nomme toujours avant et après — une permutation change l’empreinte', async () => {
    await transaction(pool, async (c) => {
      await auditer(c, { auteur: 'x', action: 'essai.nommage', ressource: 'p', avant: { a: 1 } });
    });
    await sceller(pool);
    const r = await pool.query<{ s: string }>(
      "SELECT contenu_scelle AS s FROM journal_audit WHERE action = 'essai.nommage'",
    );
    const contenu = JSON.parse(r.rows[0]?.s ?? '{}') as Record<string, unknown>;
    expect(contenu).toMatchObject({ avant: { a: 1 }, apres: null });
    expect(Object.keys(contenu)).toEqual(expect.arrayContaining(['avant', 'apres', 'id', 'date']));
  });

  it('INV-07 : une réservation reprise et encore en cours ailleurs — l’ancienne opération échoue, un seul effet', async () => {
    const portee: Portee = { organisation: 'org-d', principal: 'p', operation: 'creerOrganisation' };
    let libererLente: () => void = () => undefined;
    let libererReprise: () => void = () => undefined;
    const lente = executerUneFois(
      pool,
      portee,
      'cle-detenteur',
      {},
      async (c) => {
        await new Promise<void>((ok) => (libererLente = ok));
        return { statut: 201, reponse: { id: await creerOrganisation(c, ctx(), 'inv-det-lente', 'inv-det-lente') } };
      },
      1,
    ).catch((e: unknown) => e);
    await new Promise((ok) => setTimeout(ok, 1500));
    const reprise = executerUneFois(pool, portee, 'cle-detenteur', {}, async (c) => {
      await new Promise<void>((ok) => (libererReprise = ok));
      return { statut: 201, reponse: { id: await creerOrganisation(c, ctx(), 'inv-det-reprise', 'inv-det-reprise') } };
    });
    await new Promise((ok) => setTimeout(ok, 200));
    libererLente();
    expect(await lente).toMatchObject({ code: 'IDEMPOTENCY_RESERVATION_LOST' });
    libererReprise();
    expect((await reprise).rejoue).toBe(false);
    const n = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM organisations WHERE identifiant LIKE 'inv-det-%'",
    );
    expect(n.rows[0]?.n).toBe(1);
  });
});

describe('Défauts de la quatrième vérification — non-régression', () => {
  const evenement = (type: string, id: string, sequence: number, donnees = '{}', correlation = 'x'): string =>
    `INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('${type}', '${id}', ${String(sequence)}, '${type}.essai', '${donnees}', '${correlation}')`;

  it('ADM-11 : l’identifiant et la date de création sont immuables, même au propriétaire', async () => {
    const id = await creer('adm-identite');
    await expect(
      transaction(pool, async (c) => {
        const r = await c.query<{ n: string }>('SELECT uuidv7()::text AS n');
        const nouveau = r.rows[0]?.n ?? '';
        await c.query('UPDATE organisations SET id = $2, version = version + 1 WHERE id = $1', [id, nouveau]);
        await c.query(evenement('organisation', nouveau, 2));
      }),
    ).rejects.toThrow('permission denied');
    await expect(
      transaction(proprietaire, async (c) => {
        await c.query('UPDATE organisations SET id = uuidv7(), version = version + 1 WHERE id = $1', [id]);
      }),
    ).rejects.toThrow('identité immuable');
    await expect(
      proprietaire.query(
        "UPDATE organisations SET cree_le = now() - interval '1 day', version = version + 1 WHERE id = $1",
        [id],
      ),
    ).rejects.toThrow('identité immuable');
    const n = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM organisations WHERE id = $1', [id]);
    expect(n.rows[0]?.n).toBe(1);
  });

  it('ADM-11 : TRUNCATE est refusé au propriétaire, y compris en cascade', async () => {
    for (const table of [
      'organisations CASCADE',
      'domaines',
      'utilisateurs CASCADE',
      'appartenances',
      'jetons_inscription CASCADE',
      'noeuds CASCADE',
      'evenements_sortants CASCADE',
    ])
      await expect(proprietaire.query(`TRUNCATE ${table}`), table).rejects.toThrow('suppression logique seulement');
  });

  it('ADM-12 : une clé secrète refuse toute valeur autre que « [masqué] », sous toutes ses formes', async () => {
    const refuses = [
      { password: ['hunter2'] },
      { password: 123456 },
      { password: { v: 'hunter2' } },
      { password: null },
      { password: true },
      { pwd: 'x' },
      { pass: 'x' },
      { userPass: 'x' },
      { mdp: 'x' },
      { 'mot de passe': 'x' },
      { 'mot-de-passe': 'x' },
      { pаssword: 'x' }, // a cyrillique
      { 'pass​word': 'x' }, // espace sans chasse
      { ｐassword: 'x' }, // p pleine chasse
    ];
    for (const d of refuses)
      await expect(
        pool.query(evenement('organisation', randomUUIDv7(), 1, JSON.stringify(d))),
        JSON.stringify(d),
      ).rejects.toThrow('evenements_sans_secret');
    // Noms anodins qui contiennent « pass » : admis (aucun faux positif sur le vocabulaire du projet).
    for (const d of [
      { passerelle: 'p' },
      { passage: 'p' },
      { compass: 'p' },
      { etat: 'ACTIVE' },
      { password: '[masqué]' },
    ])
      await pool.query(evenement('organisation', randomUUIDv7(), 1, JSON.stringify(d)));
  });

  it('ADM-12 : un secret reconnaissable est refusé dans les colonnes texte (corrélation, audit)', async () => {
    const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`;
    await expect(
      pool.query(evenement('organisation', randomUUIDv7(), 1, '{}', `Bearer ${'z'.repeat(20)}`)),
    ).rejects.toThrow('evenements_sans_secret');
    for (const colonne of ['auteur', 'action', 'ressource'])
      await expect(
        pool.query(
          `INSERT INTO journal_audit (auteur, action, ressource) VALUES ($1, $2, $3)`,
          ['auteur', 'action', 'ressource'].map((c) => (c === colonne ? jwt : c)),
        ),
        colonne,
      ).rejects.toThrow('journal_audit_sans_secret');
  });

  it('ADM-12 : la réponse conservée par l’idempotence refuse un secret en clair écrit en SQL direct', async () => {
    await expect(
      pool.query(
        "INSERT INTO idempotence (portee_empreinte, cle, corps_empreinte, etat, statut, reponse, reserve_jusqu_a, detenteur) VALUES ('\\x01', 'cle-sql-directe', '\\x02', 'TERMINEE', 201, '{\"token\":\"abc\"}', now(), uuidv7())",
      ),
    ).rejects.toThrow('idempotence_sans_secret');
  });

  it('ADM-12 : quotas d’organisation — refus par la contrainte de secret, l’événement étant présent', async () => {
    const id = await creer('adm-quotas');
    await expect(
      transaction(pool, async (c) => {
        await c.query(evenement('organisation', id, 2));
        await c.query('UPDATE organisations SET quotas = $2, version = 2 WHERE id = $1', [
          id,
          '{"motDePasse":"hunter2"}',
        ]);
      }),
    ).rejects.toThrow('organisations_sans_secret');
  });

  it('ADM-13 : un jeton d’inscription et une appartenance ne changent pas sans événement', async () => {
    const empreinte = randomBytes(32);
    await expect(
      transaction(pool, (c) =>
        c.query(
          "INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le) VALUES ($1, 'mere', '{wrk}', now())",
          [empreinte],
        ),
      ),
    ).rejects.toThrow('modifié sans événement');
    const jeton = randomUUIDv7();
    await transaction(pool, async (c) => {
      await c.query(
        "INSERT INTO jetons_inscription (id, jeton_empreinte, region, roles, expire_le) VALUES ($1, $2, 'mere', '{wrk}', now())",
        [jeton, empreinte],
      );
      await c.query(evenement('jeton', jeton, 1));
    });
    await expect(
      transaction(pool, (c) =>
        c.query('UPDATE jetons_inscription SET consomme_le = now(), version = 2 WHERE id = $1', [jeton]),
      ),
    ).rejects.toThrow('modifié sans événement');

    const u = randomUUIDv7();
    await transaction(pool, async (c) => {
      await c.query("INSERT INTO utilisateurs (id, sujet_oidc, realm) VALUES ($1, $2, 'plateforme')", [
        u,
        `sujet-${u}`,
      ]);
      await c.query(evenement('utilisateur', u, 1));
    });
    await expect(
      transaction(pool, (c) =>
        c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [u]),
      ),
    ).rejects.toThrow('sans nouvelle version de l');
    // Un événement ancien de l'utilisateur ne suffit pas : il faut la nouvelle version, dans cette transaction.
    await transaction(pool, async (c) => {
      await c.query('UPDATE utilisateurs SET version = 2 WHERE id = $1', [u]);
      await c.query(evenement('utilisateur', u, 2));
      await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'auditeur')", [u]);
    });
    const r = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM appartenances WHERE utilisateur_id = $1',
      [u],
    );
    expect(r.rows[0]?.n).toBe(1);
  });
});

describe('Défauts de la cinquième vérification — non-régression', () => {
  /** Crée, en propriétaire, une ligne de chaque agrégat avec son événement ; renvoie table → identifiant. */
  async function lignes(): Promise<Record<string, string>> {
    return transaction(proprietaire, async (c) => {
      const ev = async (type: string, id: string, org: string | null = null): Promise<string> => {
        const r = await c.query<{ id: string }>(
          "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation, organisation_id) VALUES ($1, $2, 1, replace($1, '_', '') || '.essai', '{}', 'x', $3) RETURNING id",
          [type, id, org],
        );
        return r.rows[0]?.id ?? '';
      };
      const un = async (sql: string, p: unknown[]): Promise<string> =>
        (await c.query<{ id: string }>(sql, p)).rows[0]?.id ?? '';
      const ident = `cinq-${randomBytes(4).toString('hex')}`;
      const org = await un('INSERT INTO organisations (identifiant, nom) VALUES ($1, $1) RETURNING id', [ident]);
      await ev('organisation', org, org);
      const u = await un("INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme') RETURNING id", [
        ident,
      ]);
      await ev('utilisateur', u);
      const d = await un(
        "INSERT INTO domaines (etiquette, extension, organisation_id, etat) VALUES ($1, 'bni', $2, 'ACTIF') RETURNING id",
        [ident, org],
      );
      await ev('nom', d, org);
      const j = await un(
        "INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le) VALUES ($1, 'mere', '{wrk}', now() + interval '1 hour') RETURNING id",
        [randomBytes(32)],
      );
      await ev('jeton', j);
      const t = await un("INSERT INTO taches (organisation_id, type) VALUES ($1, 'essai.identite') RETURNING id", [
        org,
      ]);
      await ev('tache', t, org);
      const ja = await un(
        "INSERT INTO jetons_api (organisation_id, cree_par, nom, portees, empreinte, expire_le) VALUES ($1, $2, 'n', '{taches:lire}', $3, now() + interval '1 day') RETURNING id",
        [org, u, randomBytes(32)],
      );
      await ev('jeton_api', ja, org);
      const k = await un(
        "INSERT INTO crochets (organisation_id, url, types) VALUES ($1, 'https://exemple.bni/c', '{*}') RETURNING id",
        [org],
      );
      const e = await ev('crochet', k, org);
      const l = await un('INSERT INTO livraisons_crochet (crochet_id, evenement_id) VALUES ($1, $2) RETURNING id', [
        k,
        e,
      ]);
      return {
        organisations: org,
        utilisateurs: u,
        domaines: d,
        jetons_inscription: j,
        taches: t,
        jetons_api: ja,
        crochets: k,
        livraisons_crochet: l,
        evenements_sortants: e,
      };
    });
  }

  it('ADM-11 : identifiant et date de création immuables sur chaque table, même au propriétaire ; l’application n’a aucun droit sur ces colonnes', async () => {
    const ids = await lignes();
    for (const [table, id] of Object.entries(ids)) {
      if (table === 'evenements_sortants') {
        // ADM-13 : un événement ne change que par sa publication, une fois, même pour le propriétaire.
        for (const set of [
          'id = uuidv7()',
          "survenu_le = '1990-01-01'",
          'donnees = \'{"refait":1}\'',
          'transaction_ecriture = pg_current_xact_id()',
        ])
          await expect(
            proprietaire.query(`UPDATE evenements_sortants SET ${set} WHERE id = $1`, [id]),
            set,
          ).rejects.toThrow('un événement est immuable');
        await proprietaire.query('UPDATE evenements_sortants SET publie_le = now() WHERE id = $1', [id]);
        await expect(
          proprietaire.query('UPDATE evenements_sortants SET publie_le = now() WHERE id = $1', [id]),
        ).rejects.toThrow('un événement est immuable');
        continue;
      }
      await expect(proprietaire.query(`UPDATE ${table} SET id = uuidv7() WHERE id = $1`, [id]), table).rejects.toThrow(
        'identité immuable',
      );
      await expect(
        proprietaire.query(`UPDATE ${table} SET cree_le = now() - interval '1 day' WHERE id = $1`, [id]),
        table,
      ).rejects.toThrow('identité immuable');
      await expect(pool.query(`UPDATE ${table} SET id = uuidv7() WHERE id = $1`, [id]), table).rejects.toThrow(
        'permission denied',
      );
      await expect(pool.query(`UPDATE ${table} SET cree_le = now() WHERE id = $1`, [id]), table).rejects.toThrow(
        'permission denied',
      );
    }
  });

  it('ADM-11 : DELETE et TRUNCATE refusés au propriétaire sur toutes les tables de l’état et de l’historique', async () => {
    await lignes();
    const tables = [
      'organisations',
      'utilisateurs',
      'appartenances',
      'domaines',
      'jetons_inscription',
      'evenements_sortants',
      'taches',
      'jetons_api',
      'crochets',
      'livraisons_crochet',
      'journal_audit',
    ];
    for (const t of tables) {
      await expect(proprietaire.query(`DELETE FROM ${t}`), t).rejects.toThrow(
        t === 'journal_audit' ? 'ajout seul' : 'suppression logique seulement',
      );
      await expect(proprietaire.query(`TRUNCATE ${t} CASCADE`), t).rejects.toThrow(
        t === 'journal_audit' ? 'ajout seul' : 'suppression logique seulement',
      );
    }
  });

  it('ADM-11 : la date de création n’est jamais fournie (forcée à l’instant) ; un UUID v7 daté d’un autre instant est refusé', async () => {
    const r = await transaction(pool, async (c) => {
      const o = await c.query<{ id: string; cree_le: Date }>(
        "INSERT INTO organisations (identifiant, nom, cree_le) VALUES ('adm-antidate', 'adm-antidate', '1990-01-01') RETURNING id, cree_le",
      );
      const l = o.rows[0];
      if (!l) throw new Error('rien');
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', $1, 1, 'organisation.creee', '{}', 'x')",
        [l.id],
      );
      return l;
    }).catch((e: unknown) => e);
    // Le rôle applicatif n'a pas même le droit d'écrire cree_le ; le propriétaire voit sa valeur remplacée.
    expect(String(r)).toContain('permission denied');
    const p = await transaction(proprietaire, async (c) => {
      const o = await c.query<{ id: string; cree_le: Date }>(
        "INSERT INTO organisations (identifiant, nom, cree_le) VALUES ('adm-antidate', 'adm-antidate', '1990-01-01') RETURNING id, cree_le",
      );
      const l = o.rows[0];
      if (!l) throw new Error('rien');
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', $1, 1, 'organisation.creee', '{}', 'x')",
        [l.id],
      );
      return l;
    });
    expect(Math.abs(p.cree_le.getTime() - Date.now())).toBeLessThan(60_000);
    for (const id of [
      '00000000-0001-7000-8000-000000000001',
      `${(Date.now() + 3_600_000)
        .toString(16)
        .padStart(12, '0')
        .replace(/^(.{8})(.{4})$/, '$1-$2')}-7000-8000-000000000001`,
    ])
      await expect(
        proprietaire.query("INSERT INTO organisations (id, identifiant, nom) VALUES ($1, 'adm-1970', 'adm-1970')", [
          id,
        ]),
        id,
      ).rejects.toThrow('daté hors de l');
  });

  it('ADM-13 : une insertion de jeton d’inscription en version 2 est refusée, même avec son événement', async () => {
    await expect(
      transaction(pool, async (c) => {
        const r = await c.query<{ id: string }>(
          "INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le, version) VALUES ($1, 'mere', '{wrk}', now(), 2) RETURNING id",
          [randomBytes(32)],
        );
        await c.query(
          "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('jeton', $1, 2, 'jeton.essai', '{}', 'x')",
          [r.rows[0]?.id],
        );
      }),
    ).rejects.toThrow('commence en version 1');
  });

  it('ADM-13 et ADM-01 : leurres — un événement sans nouvelle version, ou celui d’un autre utilisateur, n’autorise pas un rôle', async () => {
    const creerUtilisateur = async (): Promise<string> => {
      const u = randomUUIDv7();
      await transaction(pool, async (c) => {
        await c.query("INSERT INTO utilisateurs (id, sujet_oidc, realm) VALUES ($1, $2, 'plateforme')", [u, `s-${u}`]);
        await c.query(
          "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 1, 'utilisateur.cree', '{}', 'x')",
          [u],
        );
      });
      return u;
    };
    const u = await creerUtilisateur();
    const autre = await creerUtilisateur();
    // Leurre 1 : événement de séquence 2 sans que l'utilisateur passe en version 2.
    await expect(
      transaction(pool, async (c) => {
        await c.query(
          "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 2, 'utilisateur.role', '{}', 'x')",
          [u],
        );
        await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [u]);
      }),
    ).rejects.toThrow('sans nouvelle version de l');
    // Leurre 2 : nouvelle version et événement d'un AUTRE utilisateur dans la même transaction.
    await expect(
      transaction(pool, async (c) => {
        await c.query('UPDATE utilisateurs SET version = 2 WHERE id = $1', [autre]);
        await c.query(
          "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 2, 'utilisateur.role', '{}', 'x')",
          [autre],
        );
        await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", [u]);
      }),
    ).rejects.toThrow('sans nouvelle version de l');
    const r = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM appartenances WHERE utilisateur_id = $1',
      [u],
    );
    expect(r.rows[0]?.n).toBe(0);
  });

  it('ADM-11 et ADM-13 : un rôle se retire logiquement, avec une version de l’utilisateur ; ni restauration, ni changement, ni suppression', async () => {
    const u = randomUUIDv7();
    await transaction(pool, async (c) => {
      await c.query("INSERT INTO utilisateurs (id, sujet_oidc, realm) VALUES ($1, $2, 'plateforme')", [u, `s-${u}`]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 1, 'utilisateur.cree', '{}', 'x')",
        [u],
      );
      await c.query("INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'auditeur')", [u]);
    });
    await expect(
      transaction(pool, (c) => c.query('UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1', [u])),
    ).rejects.toThrow('sans nouvelle version de l');
    await transaction(pool, async (c) => {
      await c.query('UPDATE utilisateurs SET version = 2 WHERE id = $1', [u]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 2, 'utilisateur.role_retire', '{}', 'x')",
        [u],
      );
      await c.query('UPDATE appartenances SET supprime_le = now() WHERE utilisateur_id = $1', [u]);
    });
    await expect(
      proprietaire.query('UPDATE appartenances SET supprime_le = NULL WHERE utilisateur_id = $1', [u]),
    ).rejects.toThrow('ne se modifie que par son retrait');
    await expect(
      proprietaire.query("UPDATE appartenances SET role = 'super_administrateur' WHERE utilisateur_id = $1", [u]),
    ).rejects.toThrow('ne se modifie que par son retrait');
    await expect(
      pool.query("UPDATE appartenances SET role = 'super_administrateur' WHERE utilisateur_id = $1", [u]),
    ).rejects.toThrow('permission denied');
    await expect(proprietaire.query('DELETE FROM appartenances WHERE utilisateur_id = $1', [u])).rejects.toThrow(
      'suppression logique seulement',
    );
  });

  it('ADM-12 (I automatisé) : toute colonne de texte, tableau ou JSON porte le contrôle de secret ou une énumération', async () => {
    const r = await proprietaire.query<{ t: string; c: string }>(
      `SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.table_name <> 'schema_migrations'
          AND (c.data_type IN ('text', 'jsonb', 'json', 'character varying', 'ARRAY'))`,
    );
    expect(r.rows.length).toBeGreaterThan(20);
    const nonCouvertes: string[] = [];
    for (const { t, c } of r.rows) {
      const k = await proprietaire.query<{ d: string }>(
        `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'c'`,
        [t],
      );
      const mot = new RegExp(`\\b${c}\\b`);
      const couverte = k.rows.some(({ d }) => mot.test(d) && (/sans_secret\(/.test(d) || /= ANY \(ARRAY\[/.test(d)));
      if (!couverte) nonCouvertes.push(`${t}.${c}`);
    }
    expect(nonCouvertes).toEqual([]);
  });

  it('ADM-12 : la base d’essai est en UTF8 et collation C, comme la grappe de production (manifeste CNPG)', async () => {
    const r = await pool.query<{ e: string; c: string }>(
      "SELECT current_setting('server_encoding') AS e, datcollate AS c FROM pg_database WHERE datname = current_database()",
    );
    expect(r.rows[0]).toEqual({ e: 'UTF8', c: 'C' });
    const m = readFileSync(new URL('../../infra/platform/cnpg/grappe-mutualisee.yaml', import.meta.url), 'utf8');
    expect(m).toMatch(/initdb:\s+encoding: UTF8\s+localeCollate: C\s+localeCType: C/);
  });

  const inserer = (donnees: unknown): Promise<unknown> =>
    pool.query(
      "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('organisation', uuidv7(), 1, 'organisation.essai', $1, 'x')",
      [JSON.stringify(donnees)],
    );

  it('ADM-12 : clés à caractères non ASCII, invisibles ou combinants — refusées par construction', async () => {
    for (const k of [
      'p⁦assword',
      'pa͏ssword',
      'p᠎assword',
      'pas\u{e0020}sword',
      'paśsword',
      '\u{1d429}assword',
      'pɑssword',
      'seㅤcret',
      's ecret',
      'clé_privée',
      'cléApi',
      'échéance',
      'mot de passe',
    ])
      await expect(inserer({ [k]: 'x' }), k).rejects.toThrow('evenements_sans_secret');
  });

  it('ADM-12 : secrets reconnus sous un nom anodin, et noms de secret supplémentaires', async () => {
    const refuses: unknown[] = [
      { dsn: 'postgres://admin:hunter2@db' },
      { h: 'Basic dXNlcjpodW50ZXIy' },
      { k: ['-----BEGIN', 'PGP PRIVATE KEY BLOCK-----'].join(' ') },
      { k: `github_pat_${'a'.repeat(50)}` },
      { k: `sk-${'a'.repeat(30)}` },
      { [`eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.${'c'.repeat(10)}`]: 1 },
      { Passwort: 'x' },
      { pw: 'x' },
      { userPwd: 'x' },
      { password_id: 'hunter2' },
      { jetons_max: 'hunter2' },
      { secret_ref: 'hunter2' },
      { secret_ref: 'sops:postgres://a:b@c' },
      { tsig_nom: 'x' },
    ];
    for (const d of refuses) await expect(inserer(d), JSON.stringify(d)).rejects.toThrow('evenements_sans_secret');
  });

  it('ADM-12 : métadonnées de secret au bon type et mots voisins admis (pas de faux positif)', async () => {
    const admis: unknown[] = [
      { jeton_id: randomUUIDv7() },
      { jetons_max: 10 },
      { secret_ref: 'sops:clusters/mere/pg.yaml#app' },
      { tokens_par_minute: 60 },
      { secretariat: 'accueil' },
      { cookie_consentement: true },
      { allowPassThrough: true },
      { userPassage: 'x' },
      { passerelle: 'p' },
      { bypass: 'x' },
      { passeport: 'x' },
      { token_expiration: '2026-12-01T00:00:00.000Z' },
      { portees: ['taches:lire'] },
      { cle_empreinte: 'a'.repeat(64) },
      { motif: 'Basic configuration' },
      { password: '[masqué]' },
    ];
    for (const d of admis) await inserer(d);
  });

  it('ADM-12 : le sujet OIDC a la forme d’un identifiant (pas de texte libre)', async () => {
    for (const sujet of ['sujet avec espaces', 'a'.repeat(256), 'sujet<script>'])
      await expect(
        pool.query("INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme')", [sujet]),
        sujet,
      ).rejects.toThrow('check constraint');
  });

  it('ADM-12 : un secret reconnaissable est refusé dans chaque colonne de texte libre', async () => {
    const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`;
    const essais: [string, string, unknown[]][] = [
      ['organisations.nom', "INSERT INTO organisations (identifiant, nom) VALUES ('adm-nom-jwt', $1)", [jwt]],
      ['utilisateurs.sujet_oidc', "INSERT INTO utilisateurs (sujet_oidc, realm) VALUES ($1, 'plateforme')", [jwt]],
      [
        'jetons_inscription.region',
        "INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le) VALUES ($2, $1, '{wrk}', now())",
        [jwt, randomBytes(32)],
      ],
      [
        'jetons_inscription.roles',
        "INSERT INTO jetons_inscription (jeton_empreinte, region, roles, expire_le) VALUES ($2, 'mere', ARRAY[$1], now())",
        [jwt, randomBytes(32)],
      ],
      [
        'domaines.extension',
        "INSERT INTO domaines (etiquette, extension, etat) VALUES ('adm', $1, 'DISPONIBLE')",
        [jwt],
      ],
      [
        'idempotence.cle',
        "INSERT INTO idempotence (portee_empreinte, cle, corps_empreinte, etat, reserve_jusqu_a, detenteur) VALUES ('\\x01', $1, '\\x02', 'EN_COURS', now(), uuidv7())",
        [jwt],
      ],
      [
        'evenements_sortants.agregat_type',
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ($1, uuidv7(), 1, 'a.b', '{}', 'x')",
        [jwt],
      ],
    ];
    for (const [col, sql, p] of essais) await expect(pool.query(sql, p), col).rejects.toThrow('check constraint');
  });
});

describe('Défauts de la septième vérification — non-régression', () => {
  it('ADM-13 : à l’insertion, même le propriétaire ne choisit ni la transaction d’un événement ni sa publication', async () => {
    const id = await creer('adm-sept-a');
    // Tentative : événement de la version 2 attribué à la transaction suivante, puis changement sans événement.
    await transaction(proprietaire, async (c) => {
      const r = await c.query<{ t: string }>(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation, transaction_ecriture, publie_le) VALUES ('organisation', $1, 2, 'organisation.modifiee', '{}', 'x', (pg_current_xact_id()::text::bigint + 1)::text::xid8, now()) RETURNING transaction_ecriture::text AS t, publie_le",
        [id],
      );
      const x = await c.query<{ t: string }>('SELECT pg_current_xact_id()::text AS t');
      expect(r.rows[0]?.t).toBe(x.rows[0]?.t);
      expect((r.rows[0] as unknown as { publie_le: Date | null }).publie_le).toBeNull();
    });
    await expect(
      transaction(proprietaire, (c) =>
        c.query("UPDATE organisations SET nom = 'sans evenement', version = 2 WHERE id = $1", [id]),
      ),
    ).rejects.toThrow('modifié sans événement');
  });

  it('ADM-13 : réécrire la transaction d’un événement ET le publier en même temps est refusé au propriétaire', async () => {
    const id = await creer('adm-sept-b');
    const e = (await pool.query<{ id: string }>('SELECT id FROM evenements_sortants WHERE agregat_id = $1', [id]))
      .rows[0]?.id;
    for (const set of [
      'transaction_ecriture = pg_current_xact_id(), publie_le = now()',
      'donnees = \'{"x":1}\', publie_le = now()',
      'sequence = 9, publie_le = now()',
    ])
      await expect(proprietaire.query(`UPDATE evenements_sortants SET ${set} WHERE id = $1`, [e]), set).rejects.toThrow(
        'un événement est immuable',
      );
  });

  it('ADM-11 : la date d’un événement est forcée à l’instant, même pour le propriétaire', async () => {
    const id = await creer('adm-sept-c');
    const r = await transaction(proprietaire, async (c) => {
      await c.query("UPDATE organisations SET nom = 'deux', version = 2 WHERE id = $1", [id]);
      return c.query<{ s: Date }>(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation, survenu_le) VALUES ('organisation', $1, 2, 'organisation.modifiee', '{}', 'x', '1990-01-01') RETURNING survenu_le AS s",
        [id],
      );
    });
    expect(Math.abs((r.rows[0]?.s.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
  });
});

describe('Défauts de la huitième vérification — non-régression', () => {
  it('ADM-13 : le rôle applicatif ne peut pas créer de table temporaire (masquage d’une table du schéma)', async () => {
    await expect(pool.query('CREATE TEMP TABLE evenements_sortants (x int)')).rejects.toThrow('permission denied');
  });

  it('ADM-13 et ADM-01 : une table temporaire homonyme ne trompe pas les déclencheurs (search_path épinglé)', async () => {
    const id = await creer('adm-huit');
    const u = randomUUIDv7();
    await transaction(pool, async (c) => {
      await c.query("INSERT INTO utilisateurs (id, sujet_oidc, realm) VALUES ($1, $2, 'plateforme')", [u, `s-${u}`]);
      await c.query(
        "INSERT INTO evenements_sortants (agregat_type, agregat_id, sequence, type, donnees, correlation) VALUES ('utilisateur', $1, 1, 'utilisateur.cree', '{}', 'x')",
        [u],
      );
    });
    const c = await proprietaire.connect();
    try {
      await c.query(
        'CREATE TEMP TABLE evenements_sortants (agregat_type text, agregat_id uuid, sequence bigint, transaction_ecriture xid8)',
      );
      for (const [sql, p] of [
        ["UPDATE organisations SET nom = 'masque', version = version + 1 WHERE id = $1", id],
        ["INSERT INTO appartenances (utilisateur_id, role) VALUES ($1, 'super_administrateur')", u],
      ] as const) {
        await c.query('BEGIN');
        try {
          await c.query(sql, [p]);
          await c.query(
            "INSERT INTO pg_temp.evenements_sortants SELECT 'organisation', $1::uuid, 2, pg_current_xact_id()",
            [id],
          );
          await c.query(
            "INSERT INTO pg_temp.evenements_sortants SELECT 'utilisateur', $1::uuid, 1, pg_current_xact_id()",
            [u],
          );
          await expect(c.query('COMMIT')).rejects.toThrow(/sans événement|sans nouvelle version/);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
        }
      }
    } finally {
      await c.query('DROP TABLE IF EXISTS pg_temp.evenements_sortants').catch(() => undefined);
      c.release();
    }
    const r = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM appartenances WHERE utilisateur_id = $1 AND role = 'super_administrateur'",
      [u],
    );
    expect(r.rows[0]?.n).toBe(0);
  });
});

describe('ADM-13 — défense en profondeur (neuvième vérification)', () => {
  it('ADM-13 : toute fonction du schéma épingle son search_path, pg_temp en dernier (fonctions futures comprises)', async () => {
    const r = await proprietaire.query<{ f: string; config: string[] | null }>(
      "SELECT p.proname AS f, p.proconfig AS config FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'",
    );
    expect(r.rows.length).toBeGreaterThan(10);
    const fautives = r.rows
      .filter((l) => {
        const sp = (l.config ?? []).find((c) => c.startsWith('search_path='));
        return sp === undefined || !/pg_temp$/.test(sp) || sp.includes('"$user"');
      })
      .map((l) => l.f);
    expect(fautives).toEqual([]);
  });
});

describe('T2-06 — attribution des bases et seuils de scission (DAT-02, DAT-05)', () => {
  const grappe = (n: Partial<EtatGrappe> & { nom: string }): EtatGrappe => ({
    bases: 0,
    disqueUtiliseOctets: 0,
    disqueTotalOctets: 1_000_000,
    latenceP95Ms: 0,
    ...n,
  });

  it('DAT-05 : une grappe est scindée dès qu’elle ATTEINT 100 bases, 70 % de son disque ou sa cible de latence', () => {
    expect(motifsDeScission(grappe({ nom: 'g', bases: 99 }))).toEqual([]);
    expect(motifsDeScission(grappe({ nom: 'g', bases: 100 }))).toEqual(['bases']);
    expect(motifsDeScission(grappe({ nom: 'g', disqueUtiliseOctets: 699_999 }))).toEqual([]);
    expect(motifsDeScission(grappe({ nom: 'g', disqueUtiliseOctets: 700_000 }))).toEqual(['disque']);
    expect(motifsDeScission(grappe({ nom: 'g', latenceP95Ms: 399 }))).toEqual([]);
    expect(motifsDeScission(grappe({ nom: 'g', latenceP95Ms: 400 }))).toEqual(['latence']);
    // Les seuils sont cumulables : un rapport les donne tous, pas le premier atteint.
    expect(motifsDeScission(grappe({ nom: 'g', bases: 120, latenceP95Ms: 900 })).sort()).toEqual(['bases', 'latence']);
  });

  it('DAT-01 et DAT-02 : Or reçoit une grappe dédiée, Bronze et Argent la grappe mutualisée la moins chargée', () => {
    const mutualisees = [grappe({ nom: 'pg-1', bases: 40 }), grappe({ nom: 'pg-2', bases: 7 })];
    expect(choisirGrappe('or', mutualisees)).toEqual({ dediee: true });
    expect(choisirGrappe('argent', mutualisees)).toEqual({ dediee: false, grappe: 'pg-2' });
    expect(choisirGrappe('bronze', mutualisees)).toEqual({ dediee: false, grappe: 'pg-2' });
    // Une application statique n'a pas de base : le refus est explicite, jamais une grappe par défaut.
    expect(choisirGrappe('statique', mutualisees)).toHaveProperty('refus');
  });

  it('DAT-05 : une grappe qui a atteint un seuil n’accueille plus de base — la scission vient d’abord', () => {
    const pleines = [grappe({ nom: 'pg-1', bases: 100 }), grappe({ nom: 'pg-2', disqueUtiliseOctets: 800_000 })];
    expect(choisirGrappe('argent', pleines)).toHaveProperty('refus');
    // Une seule grappe encore sous les seuils suffit à accueillir.
    expect(choisirGrappe('argent', [...pleines, grappe({ nom: 'pg-3', bases: 3 })])).toEqual({
      dediee: false,
      grappe: 'pg-3',
    });
  });

  it('DAT-02 : le modèle de grappe dédiée porte la même garantie de durabilité que la mutualisée', () => {
    const dediee = readFileSync(new URL('../../infra/platform/cnpg/grappe-dediee.yaml', import.meta.url), 'utf8');
    const m = parse(dediee) as { spec?: { postgresql?: { synchronous?: Record<string, unknown> } } };
    expect(m.spec?.postgresql?.synchronous).toEqual({ method: 'any', number: 1, dataDurability: 'required' });
    // INV-06 : une seule couche de réplication, ici aussi.
    expect(dediee).toContain('storageClass: local-path');
    // D8 : les données de santé restent interdites tant que JUR-04 n'est pas attesté ; le modèle le rappelle.
    expect(dediee).toContain('JUR-04');
  });
});
