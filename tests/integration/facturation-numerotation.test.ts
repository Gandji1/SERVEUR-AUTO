/**
 * T5-06 — FIN-02 : factures numérotées SANS TROU, sous concurrence et après arrêt brutal du processus en cours d'émission.
 * Preuve qui compte (plan §7.6) : PostgreSQL réel ; émissions simultanées dans un processus puis dans quatre processus
 * séparés ; un processus tué (SIGKILL) entre l'attribution du numéro et la validation ; l'application ne peut ni sauter
 * ni brûler un numéro. Le code lancé dans les processus enfants est le code COMPILÉ de ce dépôt (aucune copie, aucun double).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emettreAvoir, emettreFacture } from '../../apps/api/src/domaine/facturation.js';
import { ErreurMetier } from '../../apps/api/src/domaine/erreurs.js';
import {
  publierPlan,
  verifierSerie,
  creerSerie,
  publierParametres,
} from '../../apps/api/src/domaine/facturation-tarifs.js';
import { transaction } from '../../apps/api/src/donnees/base.js';
import { baseDeTest } from './base.js';
import {
  configurerFacturation,
  ctx,
  locataireMesure,
  moisPasse,
  nouvelleApplication,
  nouvelleOrganisation,
  poserMesures,
  preparerPlateforme,
  PARAMETRES_ESSAI,
  PRIX_ESSAI,
  type BancFacturation,
} from './facturation-banc.js';
import { preparerArbre, type Arbre } from './outils/arbres-versions.js';

let pool: pg.Pool;
let proprietaire: pg.Pool;
let urlApp = '';
let fermer: () => Promise<void>;
let plateforme: BancFacturation['plateforme'];
let arbre: Arbre;
let script = '';
const MOIS = moisPasse(2);
const x = ctx();

const SCRIPT_ENFANT = (dist: string): string => `
import { creerPool } from '${dist}/donnees/base.js';
import { emettreFacture } from '${dist}/domaine/facturation.js';
const [, , urlApp, mode, mois, ...organisations] = process.argv;
const pool = creerPool(urlApp, { max: 4 });
const x = { auteur: 'essai:enfant', correlation: 'enfant' };
if (mode === 'bloquer') {
  await emettreFacture(pool, x, organisations[0], mois, {
    apresNumero: async () => {
      process.stdout.write('NUMERO_PRIS\\n');
      await new Promise(() => undefined);
    },
  });
} else {
  const r = await Promise.all(organisations.map((o) => emettreFacture(pool, x, o, mois)));
  process.stdout.write(JSON.stringify(r.map((f) => [f.facture.numero, f.creee])) + '\\n');
  await pool.end();
}
`;

function lancerEnfant(
  mode: 'bloquer' | 'emettre',
  organisations: string[],
): { enfant: ChildProcess; sortie: Promise<string>; pret: Promise<void> } {
  const enfant = spawn(process.execPath, [script, urlApp, mode, MOIS, ...organisations], {
    cwd: arbre.dossier,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  let resolvePret: () => void = () => undefined;
  const pret = new Promise<void>((ok) => {
    resolvePret = ok;
  });
  enfant.stdout.on('data', (d: Buffer) => {
    out += d.toString();
    if (out.includes('NUMERO_PRIS')) resolvePret();
  });
  enfant.stderr.on('data', (d: Buffer) => {
    err += d.toString();
  });
  const sortie = new Promise<string>((ok, ko) => {
    enfant.on('exit', (code, signal) => {
      if (code === 0 || signal === 'SIGKILL') ok(out);
      else ko(new Error(`enfant ${String(code)} : ${err}`));
    });
  });
  return { enfant, sortie, pret };
}

async function locataires(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await locataireMesure(pool, plateforme, MOIS)).organisationId);
  return ids;
}
const nums = (v: { numero: string }[]): number[] =>
  v.map((f) => Number(f.numero.split('-').at(-1))).sort((a, b) => a - b);

beforeAll(async () => {
  const b = await baseDeTest();
  ({ pool, proprietaire, fermer, urlApp } = b);
  plateforme = await preparerPlateforme(pool);
  await configurerFacturation(pool);
  arbre = preparerArbre();
  script = join(arbre.dossier, 'enfant-facturation.mjs');
  writeFileSync(script, SCRIPT_ENFANT(join(arbre.dossier, 'apps/api/dist')));
}, 300_000);
afterAll(async () => {
  arbre.detruire();
  await fermer();
});

describe('FIN-02 — factures simultanées : numéros uniques et consécutifs', () => {
  it('FIN-02 : 24 émissions simultanées de locataires différents → numéros 1 à 24, sans trou ni doublon', async () => {
    const ids = await locataires(24);
    const r = await Promise.all(ids.map((id) => emettreFacture(pool, x, id, MOIS)));
    expect(r.every((e) => e.creee)).toBe(true);
    expect(nums(r.map((e) => e.facture))).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    const v = await verifierSerie(pool, 'f-mere');
    expect(v).toMatchObject({ documents: 24, dernier: 24, doublons: 0, trous: [], sansTrou: true });
  });

  it('FIN-02 : 12 émissions simultanées du MÊME locataire et du même mois → une seule facture, les autres rendent la même, aucun numéro perdu', async () => {
    const [org] = await locataires(1);
    const avant = (await verifierSerie(pool, 'f-mere')).dernier;
    const r = await Promise.all(Array.from({ length: 12 }, () => emettreFacture(pool, x, org as string, MOIS)));
    expect(r.filter((e) => e.creee)).toHaveLength(1);
    expect(new Set(r.map((e) => e.facture.id)).size).toBe(1);
    const v = await verifierSerie(pool, 'f-mere');
    expect(v.dernier).toBe(avant + 1);
    expect(v.sansTrou).toBe(true);
  });

  it('FIN-02 : quatre processus (le nôtre et trois enfants), 10 émissions chacun, en même temps → numéros consécutifs sans doublon', async () => {
    const avant = (await verifierSerie(pool, 'f-mere')).dernier;
    const lots = [await locataires(10), await locataires(10), await locataires(10), await locataires(10)];
    const enfants = lots.slice(1).map((lot) => lancerEnfant('emettre', lot));
    const locale = Promise.all((lots[0] as string[]).map((id) => emettreFacture(pool, x, id, MOIS)));
    const [propres, ...sorties] = await Promise.all([locale, ...enfants.map((e) => e.sortie)]);
    const numeros = [
      ...propres.map((e) => e.facture.numero),
      ...sorties.flatMap((s) => (JSON.parse(s.trim()) as [string, boolean][]).map(([n]) => n)),
    ];
    expect(new Set(numeros).size).toBe(40);
    const v = await verifierSerie(pool, 'f-mere');
    expect(v).toMatchObject({ dernier: avant + 40, doublons: 0, trous: [], sansTrou: true });
  }, 240_000);

  it('FIN-02 : les avoirs ont leur propre série, également sans trou sous concurrence (partiels simultanés d’une même facture, plafonnés)', async () => {
    const [org] = await locataires(1);
    const { facture } = await emettreFacture(pool, x, org as string, MOIS);
    // 7650 hors taxes au total : 10 avoirs de 1000 simultanés → 7 acceptés au plus (plafond), jamais davantage.
    const essais = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        transaction(pool, (c) =>
          emettreAvoir(c, x, facture.id, {
            motif: `essai ${String(i)}`,
            lignes: [{ libelle: 'partiel', montantHt: 1000 }],
          }),
        ),
      ),
    );
    let ok = essais.filter((e) => e.status === 'fulfilled').length;
    expect(ok).toBeGreaterThanOrEqual(1);
    expect(ok).toBeLessThanOrEqual(7);
    // Un refus est soit métier (plafond atteint), soit un conflit de sérialisation (40001, rien n'est écrit, à rejouer).
    for (const e of essais)
      if (e.status === 'rejected')
        expect(e.reason instanceof ErreurMetier || (e.reason as { code?: string }).code === '40001').toBe(true);
    // Les refus de sérialisation sont rejoués un par un : au total exactement 7 avoirs, jamais un de plus, aucun trou.
    for (let i = 0; i < 10 && ok < 7; i++) {
      await transaction(pool, (c) =>
        emettreAvoir(c, x, facture.id, {
          motif: `reprise ${String(i)}`,
          lignes: [{ libelle: 'partiel', montantHt: 1000 }],
        }),
      );
      ok++;
    }
    expect(ok).toBe(7);
    expect(
      await transaction(pool, (c) =>
        emettreAvoir(c, x, facture.id, { motif: 'au-delà', lignes: [{ libelle: 'x', montantHt: 1000 }] }),
      ).catch((e: unknown) => (e as ErreurMetier).code),
    ).toBe('CREDIT_EXCEEDS_INVOICE');
    const v = await verifierSerie(pool, 'a-mere');
    expect(v).toMatchObject({ doublons: 0, trous: [], sansTrou: true });
    const { rows } = await pool.query<{ ht: string }>(
      'SELECT sum(total_ht)::text AS ht FROM avoirs WHERE facture_id = $1',
      [facture.id],
    );
    expect(Number(rows[0]?.ht)).toBeLessThanOrEqual(facture.totalHt);
  });
});

describe('FIN-02 — arrêt brutal du processus en cours d’émission, puis reprise', () => {
  it('FIN-02 : un processus tué (SIGKILL) APRÈS l’attribution du numéro et AVANT la validation ne laisse ni trou ni doublon ; son numéro est repris', async () => {
    const [a, b, c] = await locataires(3);
    const base = (await verifierSerie(pool, 'f-mere')).dernier;
    const bloque = lancerEnfant('bloquer', [a as string]);
    await bloque.pret;
    // Le processus mort-vivant tient le verrou de la série avec le numéro base + 1 NON validé : une émission concurrente attend.
    const attente = emettreFacture(pool, x, b as string, MOIS);
    const trop = await Promise.race([
      attente.then(() => 'terminee'),
      new Promise((ok) => {
        setTimeout(() => {
          ok('en attente');
        }, 800);
      }),
    ]);
    expect(trop).toBe('en attente');
    expect((await verifierSerie(pool, 'f-mere')).dernier).toBe(base);
    bloque.enfant.kill('SIGKILL');
    await bloque.sortie;
    // Reprise : l'émission en attente reçoit le numéro que le processus tué n'a jamais validé.
    const rb = await attente;
    expect(rb.facture.numero.endsWith(String(base + 1).padStart(6, '0'))).toBe(true);
    // Rien du locataire tué n'a survécu : ni relevé, ni facture ; rejouer l'émission produit la suivante.
    const reste = await pool.query('SELECT 1 FROM releves_usage WHERE organisation_id = $1', [a]);
    expect(reste.rowCount).toBe(0);
    const ra = await emettreFacture(pool, x, a as string, MOIS);
    expect(ra.creee).toBe(true);
    expect(ra.facture.numero.endsWith(String(base + 2).padStart(6, '0'))).toBe(true);
    const rc = await emettreFacture(pool, x, c as string, MOIS);
    expect(rc.facture.numero.endsWith(String(base + 3).padStart(6, '0'))).toBe(true);
    expect(await verifierSerie(pool, 'f-mere')).toMatchObject({
      dernier: base + 3,
      doublons: 0,
      trous: [],
      sansTrou: true,
    });
  }, 120_000);

  it('FIN-02 : la connexion du processus en cours d’émission coupée par la base (pg_terminate_backend) : même garantie', async () => {
    const [a, b] = await locataires(2);
    const base = (await verifierSerie(pool, 'f-mere')).dernier;
    const bloque = lancerEnfant('bloquer', [a as string]);
    await bloque.pret;
    const tues = await proprietaire.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'souverain_app' AND state = 'idle in transaction' AND query LIKE '%factures_lignes%' OR (usename = 'souverain_app' AND state = 'idle in transaction' AND xact_start < now() - interval '0 seconds' AND pid <> pg_backend_pid() AND query LIKE '%INSERT INTO factures%')",
    );
    expect(tues.rowCount).toBeGreaterThanOrEqual(1);
    bloque.enfant.kill('SIGKILL');
    await bloque.sortie;
    const rb = await emettreFacture(pool, x, b as string, MOIS);
    expect(rb.facture.numero.endsWith(String(base + 1).padStart(6, '0'))).toBe(true);
    expect((await verifierSerie(pool, 'f-mere')).sansTrou).toBe(true);
  }, 120_000);

  it('FIN-02 : un échec APRÈS l’attribution du numéro (exception dans la transaction) rend le numéro : aucun trou', async () => {
    const [a] = await locataires(1);
    const avant = await verifierSerie(pool, 'f-mere');
    await expect(
      emettreFacture(pool, x, a as string, MOIS, {
        apresNumero: () => Promise.reject(new Error('panne simulée après le numéro')),
      }),
    ).rejects.toThrow('panne simulée');
    expect(await verifierSerie(pool, 'f-mere')).toMatchObject({ dernier: avant.dernier, sansTrou: true });
    const r = await emettreFacture(pool, x, a as string, MOIS);
    expect(r.facture.numero.endsWith(String(avant.dernier + 1).padStart(6, '0'))).toBe(true);
  });
});

describe('FIN-02 — cas d’échec : aucun numéro consommé, aucune écriture', () => {
  it('FIN-02 : usage non tarifable (classe sans plan) → 409 BILLING_UNPRICEABLE, rien d’écrit, aucun numéro pris', async () => {
    const b = await baseDeTest();
    try {
      const p = await preparerPlateforme(b.pool);
      await transaction(b.pool, async (c) => {
        await publierParametres(c, x, PARAMETRES_ESSAI, new Date());
        await publierPlan(
          c,
          x,
          {
            classe: 'bronze',
            libelle: 'seul plan',
            effetLe: new Date('2020-01-01T00:00:00Z'),
            prix: PRIX_ESSAI.bronze,
          },
          new Date(),
        );
        await creerSerie(c, x, { code: 'f-mere', type: 'facture', region: 'mere', prefixe: 'FAC-MERE', largeur: 6 });
      });
      const org = await nouvelleOrganisation(b.pool);
      const app = await nouvelleApplication(b.pool, p, org, 'or');
      await poserMesures(b.pool, org, app, MOIS, { memoire: 100, trafic: 100 });
      const e = await emettreFacture(b.pool, x, org, MOIS).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(ErreurMetier);
      expect((e as ErreurMetier).code).toBe('BILLING_UNPRICEABLE');
      expect((e as ErreurMetier).erreurs?.[0]?.message).toContain('« or »');
      expect((await b.pool.query('SELECT dernier FROM series_numerotation')).rows[0]).toEqual({ dernier: '0' });
      expect((await b.pool.query('SELECT 1 FROM releves_usage')).rowCount).toBe(0);
      expect((await b.pool.query('SELECT 1 FROM factures')).rowCount).toBe(0);
    } finally {
      await b.fermer();
    }
  });

  it('FIN-02 : sans paramètres publiés → 409 BILLING_NOT_CONFIGURED ; sans série de la région locale → 409 BILLING_SERIES_MISSING (E-35) ; mois non clos → 409', async () => {
    const b = await baseDeTest();
    try {
      const p = await preparerPlateforme(b.pool);
      const org = await nouvelleOrganisation(b.pool);
      const app = await nouvelleApplication(b.pool, p, org, 'bronze');
      await poserMesures(b.pool, org, app, MOIS, { memoire: 100 });
      const code = async (mois = MOIS): Promise<string> =>
        ((await emettreFacture(b.pool, x, org, mois).catch((e: unknown) => e)) as ErreurMetier).code;
      expect(await code()).toBe('BILLING_NOT_CONFIGURED');
      await configurerFacturation(b.pool, {}, { series: false });
      expect(await code()).toBe('BILLING_SERIES_MISSING');
      // Une série d'UNE AUTRE région ne sert pas : chaque région numérote la sienne (INV-08).
      await transaction(b.pool, (c) =>
        creerSerie(c, x, { code: 'f-autre', type: 'facture', region: 'autre', prefixe: 'FAC-AUTRE', largeur: 6 }),
      );
      expect(await code()).toBe('BILLING_SERIES_MISSING');
      const futur = new Date();
      futur.setUTCMonth(futur.getUTCMonth() + 1);
      expect(await code(futur.toISOString().slice(0, 7))).toBe('BILLING_PERIOD_OPEN');
      await transaction(b.pool, (c) =>
        creerSerie(c, x, { code: 'f-mere', type: 'facture', region: 'mere', prefixe: 'FAC-MERE', largeur: 6 }),
      );
      expect(await code(moisPasse(5))).toBe('BILLING_NO_USAGE');
    } finally {
      await b.fermer();
    }
  });
});

describe('FIN-02 — la base protège la numérotation contre l’application elle-même', () => {
  it('FIN-02 : l’application ne peut ni modifier une série, ni appeler l’attribution, ni forcer un numéro', async () => {
    await expect(
      pool.query("UPDATE series_numerotation SET dernier = dernier + 5 WHERE code = 'f-mere'"),
    ).rejects.toThrow('permission denied');
    // Une série neuve naît à zéro, quel que soit le dernier fourni : impossible de commencer à 500 ou de réserver une plage.
    await pool.query(
      "INSERT INTO series_numerotation (code, type, region, prefixe, largeur, dernier, cree_par) VALUES ('x-zz', 'avoir', 'zz', 'X', 6, 500, 'essai')",
    );
    expect((await pool.query("SELECT dernier::text FROM series_numerotation WHERE code = 'x-zz'")).rows[0]).toEqual({
      dernier: '0',
    });
    await transaction(pool, (c) =>
      creerSerie(c, x, { code: 'f-zz', type: 'facture', region: 'zz', prefixe: 'ZZ', largeur: 6 }),
    );
    expect((await pool.query("SELECT dernier::text FROM series_numerotation WHERE code = 'f-zz'")).rows[0]).toEqual({
      dernier: '0',
    });
    await expect(pool.query('SELECT facturation_numeroter()')).rejects.toThrow(/trigger|permission/i);
    // Le propriétaire des tables lui-même ne peut avancer que de un.
    await expect(
      proprietaire.query("UPDATE series_numerotation SET dernier = dernier + 5 WHERE code = 'f-mere'"),
    ).rejects.toThrow("n'avance que de un");
    await expect(
      proprietaire.query("UPDATE series_numerotation SET dernier = dernier - 1 WHERE code = 'f-mere'"),
    ).rejects.toThrow("n'avance que de un");
    await expect(proprietaire.query("DELETE FROM series_numerotation WHERE code = 'f-mere'")).rejects.toThrow(
      'immuable',
    );
  });

  it('FIN-02 : un numéro fourni à l’insertion est ignoré ; la série d’une autre région est refusée ; une facture sans lignes ne peut être validée', async () => {
    const [org] = await locataires(1);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const rel = await c.query<{ id: string }>(
        "INSERT INTO releves_usage (organisation_id, periode_debut, periode_fin) VALUES ($1, $2::timestamptz, $2::timestamptz + interval '1 month') RETURNING id",
        [org, `${moisPasse(7)}-01T00:00:00Z`],
      );
      const forge = await c.query<{ numero: string; numero_texte: string }>(
        `INSERT INTO factures (organisation_id, releve_id, serie, numero, numero_texte, periode_debut, periode_fin, devise, decimales,
           parametres_version, taxes, mentions, total_ht, total_taxes, total_ttc, echeance_le, emise_par)
         VALUES ($1, $2, 'f-mere', 999999, 'FAC-FORGE-999999', $3::timestamptz, $3::timestamptz + interval '1 month', 'XOF', 0, 1, '[]', '[]', 0, 0, 0, now(), 'essai')
         RETURNING numero::text, numero_texte`,
        [org, rel.rows[0]?.id, `${moisPasse(7)}-01T00:00:00Z`],
      );
      const attendu = (await verifierSerie(pool, 'f-mere')).dernier + 1;
      expect(Number(forge.rows[0]?.numero)).toBe(attendu);
      expect(forge.rows[0]?.numero_texte).toBe(`FAC-MERE-${String(attendu).padStart(6, '0')}`);
      // Sans lignes, la validation échoue (contrainte différée) : aucune facture vide n'existe.
      await expect(c.query('COMMIT')).rejects.toThrow('déséquilibrée');
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
    const c2 = await pool.connect();
    try {
      await c2.query('BEGIN');
      const rel = await c2.query<{ id: string }>(
        "INSERT INTO releves_usage (organisation_id, periode_debut, periode_fin) VALUES ($1, $2::timestamptz, $2::timestamptz + interval '1 month') RETURNING id",
        [org, `${moisPasse(8)}-01T00:00:00Z`],
      );
      await expect(
        c2.query(
          `INSERT INTO factures (organisation_id, releve_id, serie, periode_debut, periode_fin, devise, decimales, parametres_version, taxes, mentions,
             total_ht, total_taxes, total_ttc, echeance_le, emise_par)
           VALUES ($1, $2, 'f-zz', $3::timestamptz, $3::timestamptz + interval '1 month', 'XOF', 0, 1, '[]', '[]', 0, 0, 0, now(), 'essai')`,
          [org, rel.rows[0]?.id, `${moisPasse(8)}-01T00:00:00Z`],
        ),
      ).rejects.toThrow('appartient à la région zz');
    } finally {
      await c2.query('ROLLBACK').catch(() => undefined);
      c2.release();
    }
    expect((await verifierSerie(pool, 'f-mere')).sansTrou).toBe(true);
  });
});
