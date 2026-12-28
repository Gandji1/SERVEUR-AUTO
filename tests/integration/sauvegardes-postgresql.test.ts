/**
 * T3-03 — TST-11 : restaurer une application (toutes ses bases), UNE base seule, puis à un instant donné
 * (PostgreSQL), avec contrôle des données. BAK-02, BAK-04.
 * Banc : PostgreSQL 18.6 RÉEL (image figée par empreinte) avec archivage des journaux (WAL) réel ; la sauvegarde
 * logique (pg_dump), la copie physique (pg_basebackup) et la reconstitution à un instant (recovery_target_time,
 * dans un second conteneur isolé) sont réelles ; chiffrement age réel. Le dépôt de sauvegarde (Garage) est en
 * mémoire et la transposition à CloudNativePG + plugin Barman Cloud (E-25 §1, T0-07) n'est PAS vérifiée ici.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { ChiffreurAge } from '../../apps/api/src/domaine/sauvegardes-chiffrement.js';
import {
  archiverJournaux,
  restaurer,
  restaurerAInstant,
  sauvegarder,
  type MoteurSauvegardes,
  type PorteJournaux,
  type PorteRecuperation,
  type SegmentEnAttente,
  type SourceSujet,
  type Sujet,
} from '../../apps/api/src/domaine/sauvegardes.js';
import {
  executerLocal,
  SourcePostgresql,
  sourcePour,
  type Executeur,
} from '../../apps/api/src/domaine/sauvegardes-sources.js';
import { baseDeTest } from './base.js';
import { creerApplicationEtat, DepotMemoire, genererCles, SourcesMemoire } from './sauvegardes-banc.js';

const NOM = `h1-bak-${String(process.pid)}`;
const SRC = `${NOM}-src`;
const REC = `${NOM}-rec`;
const TAILLE_SEGMENT = 1024 * 1024;
const verrou = readFileSync(new URL('../../versions.lock', import.meta.url), 'utf8');
const section = /\[postgresql\][^[]*?image = (\S+)\s+empreinte = (\S+)/.exec(verrou);
const IMAGE = `${section?.[1] ?? ''}@${section?.[2] ?? ''}`;
const cles = genererCles();
const docker = (...a: string[]): string => execFileSync('docker', a, { encoding: 'utf8', stdio: 'pipe' }).trim();
const dans = (conteneur: string): Executeur => ({
  executer: (argv, entree) =>
    executerLocal(['docker', 'exec', '-i', '-e', 'PGUSER=postgres', conteneur, ...argv], entree),
});
const src = dans(SRC);
const sql = async (base: string, requete: string): Promise<string> =>
  new TextDecoder().decode(await src.executer(['psql', '-X', '-qAt', '-d', base, '-c', requete])).trim();
const pause = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
const empreinte = (base: string, table: string): Promise<string> =>
  sql(base, `SELECT coalesce(md5(string_agg(id::text || ':' || v, ',' ORDER BY id)), 'vide') FROM ${table}`);

/** Journaux produits par la grappe d'essai : dossier d'archivage du conteneur source. */
const journaux: PorteJournaux = {
  async enAttente(): Promise<SegmentEnAttente[]> {
    const l = new TextDecoder().decode(
      await src.executer([
        'sh',
        '-c',
        'cd /tmp/arch && for f in *; do [ -f "$f" ] && stat -c \'%.9Y %n\' "$f"; done; true',
      ]),
    );
    return l
      .split('\n')
      .filter((x) => /^\d+\.\d+ [0-9A-F]{24}$/.test(x))
      .map((x) => ({
        nom: x.slice(x.indexOf(' ') + 1),
        produitLe: new Date(Number(x.slice(0, x.indexOf(' '))) * 1000),
      }));
  },
  lire: (_g, s) => src.executer(['cat', `/tmp/arch/${s}`]),
  acquitter: async (_g, s) => {
    await src.executer(['rm', '-f', `/tmp/arch/${s}`]);
  },
};

/** Reconstitution à un instant : second conteneur, copie physique + journaux, arrêt à l'instant, dump de la base. */
const recuperation: PorteRecuperation = {
  async recuperer(d) {
    docker('run', '-d', '--rm', '--name', REC, IMAGE, 'sleep', '3600');
    try {
      const rec = dans(REC);
      await rec.executer(['sh', '-c', 'mkdir -p /tmp/data /tmp/wal && chmod 700 /tmp/data']);
      await rec.executer(['tar', '-xf', '-', '-C', '/tmp/data'], d.base);
      for (const s of d.segments) await rec.executer(['sh', '-c', `cat > /tmp/wal/${s.nom}`], s.octets);
      const cible = d.instant.toISOString().replace('T', ' ').replace('Z', '+00');
      await rec.executer([
        'sh',
        '-c',
        `touch /tmp/data/recovery.signal && printf "restore_command = 'cp /tmp/wal/%%f %%p'\\nrecovery_target_time = '${cible}'\\nrecovery_target_action = 'promote'\\narchive_mode = off\\n" >> /tmp/data/postgresql.auto.conf && rm -f /tmp/data/postmaster.pid`,
      ]);
      await rec
        .executer([
          'pg_ctl',
          '-D',
          '/tmp/data',
          '-l',
          '/tmp/rec.log',
          '-o',
          '-c listen_addresses=localhost',
          '-w',
          '-t',
          '60',
          'start',
        ])
        .catch(async (e: unknown) => {
          const j = new TextDecoder().decode(await rec.executer(['cat', '/tmp/rec.log']).catch(() => new Uint8Array()));
          throw new Error(`${String(e)} ${j.slice(-1500)}`);
        });
      for (let i = 0; i < 60; i++) {
        const r = new TextDecoder()
          .decode(await rec.executer(['psql', '-X', '-qAt', '-d', 'postgres', '-c', 'SELECT pg_is_in_recovery()']))
          .trim();
        if (r === 'f') break;
        await pause(500);
      }
      return await rec.executer(['pg_dump', '-Fc', '--no-owner', '-d', d.baseDeDonnees]);
    } finally {
      try {
        docker('rm', '-f', REC);
      } catch {
        /* déjà retiré */
      }
    }
  },
};

let pool: pg.Pool;
let proprietaire: pg.Pool;
let fermer: () => Promise<void>;
const depot = new DepotMemoire();
const sources = new SourcesMemoire();
const moteur = (o: Partial<MoteurSauvegardes> = {}): MoteurSauvegardes => ({
  pool,
  depot,
  chiffreur: new ChiffreurAge(),
  destinataire: cles.destinataire,
  identite: () => Promise.resolve(cles.identite),
  sources,
  journaux,
  grappes: ['g1'],
  tailleSegment: TAILLE_SEGMENT,
  recuperation,
  ...o,
});

beforeAll(async () => {
  ({ pool, proprietaire, fermer } = await baseDeTest());
  docker(
    'run',
    '-d',
    '--rm',
    '--name',
    SRC,
    IMAGE,
    'bash',
    '-c',
    'mkdir -p /tmp/arch && initdb -D /tmp/d -U postgres --auth=trust --encoding=UTF8 --locale=C --wal-segsize=1 >/dev/null && exec postgres -D /tmp/d -c listen_addresses=localhost -c wal_level=replica -c archive_mode=on -c "archive_command=cp %p /tmp/arch/%f.tmp && mv /tmp/arch/%f.tmp /tmp/arch/%f" -c max_wal_senders=4',
  );
  for (let i = 0; i < 60; i++) {
    try {
      await src.executer(['pg_isready', '-h', 'localhost']);
      break;
    } catch {
      await pause(1000);
    }
  }
  await sql('postgres', 'CREATE DATABASE app_a');
  await sql('postgres', 'CREATE DATABASE app_b');
  for (const b of ['app_a', 'app_b']) await sql(b, 'CREATE TABLE t (id int PRIMARY KEY, v text)');
}, 180_000);
afterAll(async () => {
  for (const c of [SRC, REC])
    try {
      docker('rm', '-f', c);
    } catch {
      /* absent */
    }
  await fermer();
});

describe('TST-11 — restauration d’une application, d’une base seule (BAK-02)', () => {
  let appId = '';
  let sauvegardeId = '';
  const avant: Record<string, string> = {};
  it('BAK-02 TST-11 : sauvegarde manuelle de deux bases réelles (pg_dump), chiffrées, déposées', async () => {
    appId = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    sources.parSujet.set(`application:${appId}`, sourcePour(new SourcePostgresql(src, ['app_a', 'app_b'])));
    await sql('app_a', "INSERT INTO t SELECT g, 'a-' || g FROM generate_series(1, 200) g");
    await sql('app_b', "INSERT INTO t SELECT g, 'b-' || g FROM generate_series(1, 50) g");
    avant['app_a'] = await empreinte('app_a', 't');
    avant['app_b'] = await empreinte('app_b', 't');
    const r = await sauvegarder(moteur(), `application:${appId}` as Sujet, {
      declencheur: 'manuelle',
      auteur: 'essai',
    });
    sauvegardeId = r.id;
    expect(r.elements).toEqual(['app_a', 'app_b']);
    for (const o of depot.objets.values()) expect(Buffer.from(o).includes('a-100')).toBe(false);
  });

  const abimer = async (): Promise<void> => {
    await sql('app_a', "UPDATE t SET v = 'CORROMPU'; DELETE FROM t WHERE id > 150");
    await sql('app_b', 'DELETE FROM t WHERE id % 2 = 0');
  };

  it('BAK-02 TST-11 : restauration complète — les deux bases retrouvent exactement leurs données (somme du contenu)', async () => {
    await abimer();
    expect(await empreinte('app_a', 't')).not.toBe(avant['app_a']);
    await restaurer(moteur(), { sauvegardeId, cible: { lieu: 'origine' }, auteur: 'essai' });
    expect(await empreinte('app_a', 't')).toBe(avant['app_a']);
    expect(await empreinte('app_b', 't')).toBe(avant['app_b']);
    expect(await sql('app_a', 'SELECT count(*) FROM t')).toBe('200');
  });

  it('BAK-02 TST-11 : restauration d’UNE seule base — l’autre base n’est pas touchée', async () => {
    await abimer();
    const autreAvant = await empreinte('app_a', 't');
    await restaurer(moteur(), { sauvegardeId, elements: ['app_b'], cible: { lieu: 'origine' }, auteur: 'essai' });
    expect(await empreinte('app_b', 't')).toBe(avant['app_b']);
    expect(await empreinte('app_a', 't'), 'app_a garde son état abîmé').toBe(autreAvant);
    expect(autreAvant).not.toBe(avant['app_a']);
  });

  it('BAK-02 TST-11 : restauration vers un espace isolé — la copie est conforme, l’origine reste intacte', async () => {
    const origine = await empreinte('app_a', 't');
    await restaurer(moteur(), {
      sauvegardeId,
      elements: ['app_a'],
      cible: { lieu: 'isole', espace: 't1' },
      auteur: 'essai',
    });
    expect(await empreinte('iso_t1_app_a', 't')).toBe(avant['app_a']);
    expect(await empreinte('app_a', 't')).toBe(origine);
  });

  it('BAK-04 TST-11 : un objet altéré dans le dépôt n’est jamais restauré (somme refusée), les données ne bougent pas', async () => {
    const cle = [...depot.objets.keys()].find((k) => k.endsWith('/app_b.age')) ?? '';
    const o = depot.objets.get(cle) ?? new Uint8Array();
    const sain = o.slice();
    o[o.length - 5] = (o[o.length - 5] ?? 0) ^ 0x55;
    const etat = await empreinte('app_b', 't');
    await expect(
      restaurer(moteur(), { sauvegardeId, elements: ['app_b'], cible: { lieu: 'origine' }, auteur: 'essai' }),
    ).rejects.toMatchObject({ code: 'BACKUP_CORRUPTED' });
    expect(await empreinte('app_b', 't')).toBe(etat);
    depot.objets.set(cle, sain);
  });
});

describe('TST-11 — restauration à un instant donné (PostgreSQL, BAK-02)', () => {
  let appId = '';
  let instant = new Date();
  it('BAK-02 TST-11 : la base reconstituée à l’instant T contient les écritures confirmées avant T, aucune après', async () => {
    await sql('postgres', 'CREATE DATABASE app_p');
    await sql('app_p', 'CREATE TABLE t (id int PRIMARY KEY, v text)');
    await sql('app_p', "INSERT INTO t SELECT g, 'avant-copie-' || g FROM generate_series(1, 3) g");
    appId = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const sujet = `application:${appId}` as Sujet;
    const srcPg: SourceSujet = sourcePour(new SourcePostgresql(src, ['app_p'], 'g1'));
    sources.parSujet.set(sujet, srcPg);
    await archiverJournaux(moteur(), 'g1'); // journaux antérieurs à la copie
    const copie = await sauvegarder(moteur(), sujet, { declencheur: 'manuelle', auteur: 'essai' });
    expect(copie.elements).toEqual(['app_p', 'g1']);
    await pause(1100);
    await sql('app_p', "INSERT INTO t SELECT g, 'avant-T-' || g FROM generate_series(4, 6) g");
    await pause(1100);
    instant = new Date(
      await sql('app_p', 'SELECT to_char(clock_timestamp() AT TIME ZONE \'UTC\', \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\')'),
    );
    await pause(1100);
    await sql('app_p', "INSERT INTO t SELECT g, 'apres-T-' || g FROM generate_series(7, 9) g");
    await sql('app_p', 'SELECT pg_switch_wal()');
    // L'archivage est réel : on attend qu'un segment produit après T soit disponible, puis on l'archive (chiffré).
    for (let i = 0; i < 40; i++) {
      const en = await journaux.enAttente('g1');
      if (en.some((s) => s.produitLe >= instant)) break;
      await pause(500);
    }
    const n = await archiverJournaux(moteur(), 'g1');
    expect(n.archives).toBeGreaterThan(0);
    expect(await sql('app_p', 'SELECT count(*) FROM t')).toBe('9');

    const r = await restaurerAInstant(moteur(), {
      applicationId: appId,
      grappe: 'g1',
      baseDeDonnees: 'app_p',
      instant,
      cible: { lieu: 'isole', espace: 'pitr' },
      auteur: 'essai',
    });
    expect(r.sauvegarde).toBe(copie.id);
    expect(await sql('iso_pitr_app_p', "SELECT string_agg(v, ',' ORDER BY id) FROM t")).toBe(
      'avant-copie-1,avant-copie-2,avant-copie-3,avant-T-4,avant-T-5,avant-T-6',
    );
    expect(await sql('app_p', 'SELECT count(*) FROM t'), 'la base d’origine n’est pas touchée').toBe('9');
  }, 240_000);

  it('BAK-02 : un instant postérieur aux journaux archivés ou antérieur à toute copie est refusé, jamais approché', async () => {
    const futur = new Date(Date.now() + 3_600_000);
    const base = {
      applicationId: appId,
      grappe: 'g1',
      baseDeDonnees: 'app_p',
      cible: { lieu: 'isole', espace: 'x' } as const,
      auteur: 'essai',
    };
    await expect(restaurerAInstant(moteur(), { ...base, instant: futur })).rejects.toMatchObject({
      code: 'RESTORE_POINT_UNAVAILABLE',
    });
    await expect(
      restaurerAInstant(moteur(), { ...base, instant: new Date(Date.now() - 86_400_000) }),
    ).rejects.toMatchObject({
      code: 'RESTORE_POINT_UNAVAILABLE',
    });
    await expect(restaurerAInstant(moteur({ recuperation: undefined }), { ...base, instant })).rejects.toMatchObject({
      code: 'PITR_UNAVAILABLE',
    });
  });

  it('BAK-02 : un trou dans les journaux archivés (segment manquant) est détecté et refusé', async () => {
    const id = await creerApplicationEtat(proprietaire, 'EN_SERVICE');
    const t = new Date(Date.now() - 600_000);
    const s = await pool.query<{ id: string }>(
      "INSERT INTO sauvegardes (sujet, application_id, declencheur, auteur, debut, reference) VALUES ($1, $2, 'manuelle', 'essai', $3, true) RETURNING id",
      [`application:${id}`, id, t],
    );
    const sid = s.rows[0]?.id ?? '';
    const h = 'a'.repeat(64);
    await pool.query(
      "INSERT INTO elements_sauvegarde (sauvegarde_id, nature, nom, cle_depot, taille_claire, taille_chiffree, sha256_clair, sha256_chiffre, journal_debut) VALUES ($1, 'base-physique', 'g2', $2, 1, 1, $3, $3, '000000010000000000000005')",
      [sid, `sauvegardes/essai/${sid}/g2.age`, h],
    );
    await pool.query("UPDATE sauvegardes SET etat = 'REUSSIE', fin = $2, retention_jusqu_a = $3 WHERE id = $1", [
      sid,
      new Date(t.getTime() + 1000),
      new Date(t.getTime() + 86_400_000),
    ]);
    for (const [i, n] of ['000000010000000000000005', '000000010000000000000007'].entries())
      await pool.query(
        "INSERT INTO journaux_archives (grappe, segment, produit_le, archive_le, cle_depot, taille_chiffree, sha256_clair, sha256_chiffre) VALUES ('g2', $1, $2, now(), $3, 1, $4, $4)",
        [n, new Date(t.getTime() + 60_000 * (i + 1)), `journaux/g2/${n}.age`, h],
      );
    await expect(
      restaurerAInstant(moteur(), {
        applicationId: id,
        grappe: 'g2',
        baseDeDonnees: 'x',
        instant: new Date(t.getTime() + 90_000),
        cible: { lieu: 'origine' },
        auteur: 'essai',
      }),
    ).rejects.toMatchObject({
      code: 'RESTORE_POINT_UNAVAILABLE',
      message: expect.stringContaining('discontinus') as string,
    });
  });
});
