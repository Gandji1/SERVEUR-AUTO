/**
 * ADM-12 — les règles de secrets existent en double : TypeScript (apps/api/src/donnees/secrets.ts, masquage
 * avant stockage) et SQL (fonction sans_secret, contrôle en base). Ce test de propriétés, sur PostgreSQL 18.6
 * réel en UTF8, prouve qu'elles rendent le même verdict, et que tout document masqué est admis par la base.
 */
import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ABREVIATIONS_FINALES,
  CleRefusee,
  masquerSecrets,
  METADONNEES,
  NOMS_SECRETS,
  sansSecret,
} from '../../apps/api/src/donnees/secrets.js';
import { baseDeTest } from './base.js';

const graine = Number(process.env['FC_SEED']);
let pool: pg.Pool;
let fermer: () => Promise<void>;
beforeAll(async () => ({ pool, fermer } = await baseDeTest()), 120_000);
afterAll(async () => fermer(), 60_000);

const MOTS = [
  'password',
  'Passwort',
  'pass',
  'pwd',
  'pw',
  'mdp',
  'secret',
  'secretariat',
  'token',
  'tokens',
  'jeton',
  'cookie',
  'api',
  'key',
  'private',
  'cle',
  'privee',
  'mot',
  'de',
  'passe',
  'client',
  'access',
  'tsig',
  'bearer',
  'id',
  'ref',
  'max',
  'minute',
  'par',
  'empreinte',
  'expiration',
  'consentement',
  'portees',
  'nom',
  'etat',
  'user',
  'allow',
  'through',
  'passage',
  'passerelle',
  'by',
  'version',
  'actif',
  'hash',
  'scopes',
  'x',
];
const SEPARATEURS = ['_', '-', '.', ''];
const cle = fc.oneof(
  fc
    .tuple(
      fc.array(fc.constantFrom(...MOTS), { minLength: 1, maxLength: 4 }),
      fc.constantFrom(...SEPARATEURS),
      fc.boolean(),
    )
    .map(([m, sep, camel]) =>
      camel ? m.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('') : m.join(sep || '_'),
    ),
  fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 }),
  fc.constantFrom('pаssword', 'pass​word', 'clé_privée', 'ABCDef', 'APIKey', 'XMLHttpToken', 'a'.repeat(65)),
);
// En-tête de clé privée composé à l'exécution (convention du kit, tests/kit/test_kit.py) : ce n'est pas une clé.
const ENTETE_CLE = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
const SECRETS = [
  `eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.${'c'.repeat(10)}`,
  'Bearer abcdefghijklmnopqrstu',
  'Basic dXNlcjpwYXNz',
  'Basic configuration',
  'postgres://u:p@h/db',
  ENTETE_CLE,
  `ghp_${'a'.repeat(36)}`,
  `sk-${'z'.repeat(24)}`,
  `snk_${'0'.repeat(72)}`,
  '[masqué]',
  'sops:chemin/fichier.yaml#cle',
  'a'.repeat(64),
  '2026-11-29T10:00:00.000Z',
  '0190a000-0000-7000-8000-000000000001',
  'taches:lire',
];
const scalaire = fc.oneof(
  fc.constantFrom(...SECRETS),
  fc.string({ maxLength: 20 }).filter((s) => !s.includes('\u0000')),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
);
const { doc } = fc.letrec<{ doc: unknown }>((tie) => ({
  doc: fc.oneof(
    { depthSize: 'small' },
    scalaire,
    fc.array(tie('doc'), { maxLength: 3 }),
    fc.dictionary(cle, tie('doc'), { maxKeys: 4 }).map((o) => ({ ...o })),
  ),
}));

async function verdictsSql(docs: readonly unknown[]): Promise<boolean[]> {
  const r = await pool.query<{ ok: boolean }>(
    'SELECT sans_secret(d) AS ok FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS t(d, n) ORDER BY n',
    [JSON.stringify(docs)],
  );
  return r.rows.map((l) => l.ok);
}

const echantillon = (n: number, g: number): unknown[] =>
  fc.sample(doc, { numRuns: n, seed: g }).filter((d) => !JSON.stringify(d).includes('\\u0000'));

describe('ADM-12 — règles jumelles TypeScript et SQL', () => {
  it('ADM-12 : sur 600 documents générés, sansSecret (TypeScript) et sans_secret (SQL) rendent le même verdict', async () => {
    const docs = echantillon(600, graine);
    const sql = await verdictsSql(docs);
    const ecarts = docs.filter((d, i) => sansSecret(d) !== sql[i]).map((d) => JSON.stringify(d));
    expect(ecarts).toEqual([]);
    // Le générateur produit bien les deux verdicts (sinon le test serait vide de sens).
    expect(sql.filter(Boolean).length).toBeGreaterThan(50);
    expect(sql.filter((v) => !v).length).toBeGreaterThan(50);
  });

  it('ADM-12 : corpus exhaustif — chaque nom de secret × chaque métadonnée × chaque type de valeur, même verdict', async () => {
    const valeurs: unknown[] = [
      ...SECRETS,
      0,
      3.5,
      true,
      false,
      null,
      [],
      ['taches:lire'],
      ['0190a000-0000-7000-8000-000000000001'],
      { a: 1 },
    ];
    const noms = [
      ...NOMS_SECRETS,
      ...ABREVIATIONS_FINALES,
      'api_key',
      'motDePasse',
      'clientSecret',
      'accessKey',
      'cle_privee',
    ];
    const docs: unknown[] = [];
    for (const n of noms)
      for (const m of ['', ...Object.keys(METADONNEES), 'nom', 'type'])
        for (const v of valeurs)
          docs.push(
            { [m === '' ? n : `${n}_${m}`]: v },
            { [m === '' ? n : `${n}${m.charAt(0).toUpperCase()}${m.slice(1)}`]: v },
          );
    expect(docs.length).toBeGreaterThan(10_000);
    const sql = await verdictsSql(docs);
    const ecarts = docs.filter((d, i) => sansSecret(d) !== sql[i]).map((d) => JSON.stringify(d));
    expect(ecarts.slice(0, 20)).toEqual([]);
  });

  it('ADM-12 : corpus indépendant écrit à la main — verdict attendu fixé ici, vérifié sur les deux implémentations', async () => {
    // Attendu écrit indépendamment des constantes du code : un retrait d'un seul côté ne peut pas passer inaperçu.
    const corpus: [unknown, boolean][] = [
      [{ password: 'x' }, false],
      [{ passwd: 'x' }, false],
      [{ passWord: 'x' }, false],
      [{ Pass_Word: 'x' }, false],
      [{ password1: 'x' }, false],
      [{ pass_phrase: 'x' }, false],
      [{ cle_secrete: 'x' }, false],
      [{ encryption_key: 'x' }, false],
      [{ signing_key: 'x' }, false],
      [{ master_key: 'x' }, false],
      [{ token_max: 5 }, true],
      [{ token_max: 'cinq' }, false],
      [{ jeton_id: '0190a0b0-0000-7000-8000-000000000001' }, true],
      [{ password_ref: 'x:hunter2' }, false],
      [{ secret_ref: 'pw:MySecretP4ssw0rd' }, false],
      [{ secret_ref: 'sops:clusters/mere/pg.yaml#app' }, true],
      [{ password_hash: 'A'.repeat(43) }, false],
      [{ password_hash: 'a'.repeat(64) }, true],
      [{ h: 'Basic dXNlcjpwYXNz' }, false],
      [{ h: 'Basic configuration' }, true],
      [{ u: 'redis://:motdepasse@h:6379' }, false],
      [{ u: 'https://exemple.bni/chemin?access_token=abcdefghij' }, false],
      [{ u: 'https://exemple.bni/chemin?page=2' }, true],
      [{ k: `sk_live_${'a'.repeat(24)}` }, false],
      [{ k: `AIza${'b'.repeat(35)}` }, false],
      [{ b: 'Bearer abcdefghijklmnopqrstu' }, false],
      [{ b: 'Bearer abcdefghijklmnopqrstu' }, false],
      [{ b: 'Bearer﻿abcdefghijklmnopqrstu' }, false],
      [{ b: 'Bearer court' }, true],
      [{ passerelle: 'p', passage: 'p', bypass: 'p', secretariat: 's' }, true],
      [{ allowPassThrough: true, cookie_consentement: false, tokens_par_minute: 60 }, true],
    ];
    const sql = await verdictsSql(corpus.map(([d]) => d));
    corpus.forEach(([d, attendu], i) => {
      expect(sansSecret(d), `TS ${JSON.stringify(d)}`).toBe(attendu);
      expect(sql[i], `SQL ${JSON.stringify(d)}`).toBe(attendu);
    });
  });

  it('ADM-12 : vocabulaire figé — chaque nom et chaque locution de secret est refusé des deux côtés (liste écrite ici)', async () => {
    // Liste tenue à la main, indépendante des constantes : retirer un nom du code fait échouer ce test.
    const noms = [
      'password',
      'passwords',
      'passwd',
      'passphrase',
      'passwort',
      'motdepasse',
      'mdp',
      'secret',
      'secrets',
      'token',
      'tokens',
      'jeton',
      'jetons',
      'credential',
      'credentials',
      'authorization',
      'cookie',
      'cookies',
      'bearer',
      'tsig',
      'apikey',
      'privatekey',
      'clepriv',
      'secrete',
      'secretes',
      'pass',
      'pwd',
      'pw',
      'api_key',
      'private_key',
      'cle_privee',
      'cle_api',
      'mot_de_passe',
      'client_secret',
      'access_key',
      'pass_word',
      'pass_phrase',
      'encryption_key',
      'signing_key',
      'secret_key',
      'master_key',
      'auth_key',
      'cle_secrete',
      'cle_de_chiffrement',
      'cle_chiffrement',
      'cle_maitresse',
      'cle_de_signature',
      'cle_signature',
    ];
    const docs = noms.map((n) => ({ [n]: 'valeur-en-clair' }));
    const sql = await verdictsSql(docs);
    noms.forEach((n, i) => {
      expect(sansSecret(docs[i]), `TS ${n}`).toBe(false);
      expect(sql[i], `SQL ${n}`).toBe(false);
    });
  });

  it('ADM-12 : valeurs Unicode générées — même verdict des deux côtés', async () => {
    const espaces = [' ', ' ', ' ', '　', '﻿', ' ', ' ', '\t'];
    const docs = fc
      .sample(
        fc.tuple(
          fc.constantFrom('Bearer', 'Basic', 'bearer'),
          fc.constantFrom(...espaces),
          fc.string({ unit: 'grapheme', minLength: 0, maxLength: 24 }),
        ),
        { numRuns: 300, seed: graine + 2 },
      )
      .map(([a, e, b]) => ({ v: `${a}${e}${b}` }))
      .filter((d) => !JSON.stringify(d).includes('\\u0000'));
    const sql = await verdictsSql(docs);
    expect(docs.filter((d, i) => sansSecret(d) !== sql[i]).map((d) => JSON.stringify(d))).toEqual([]);
  });

  it('ADM-12 : tout document masqué est admis par la base ; une clé invalide est refusée, jamais masquée', async () => {
    const masques: unknown[] = [];
    let refusees = 0;
    for (const d of echantillon(600, graine + 1)) {
      try {
        masques.push(masquerSecrets(d));
      } catch (e) {
        expect(e).toBeInstanceOf(CleRefusee);
        expect(sansSecret(d)).toBe(false);
        refusees++;
      }
    }
    expect(refusees).toBeGreaterThan(0);
    for (const m of masques) expect(sansSecret(m), JSON.stringify(m)).toBe(true);
    expect((await verdictsSql(masques)).every(Boolean)).toBe(true);
  });
});
