/**
 * DAT-08 (T2-06) — une montée de version majeure est répétée sur une copie restaurée avant production.
 * Essai sur PostgreSQL réel : source en version 17 peuplée, montée vers la version cible figée (versions.lock),
 * puis écarts injectés dans la copie montée, qui doivent être détectés. Conteneurs préfixés souverain-montee-,
 * supprimés en fin d'essai, même en cas d'échec.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = new URL('../../infra/platform/cnpg/repeter-montee-majeure.sh', import.meta.url).pathname;
const IMAGE_ANCIENNE = 'mirror.gcr.io/library/postgres:17';
const SOURCE = `souverain-montee-source-${String(process.pid)}`;

const docker = (args: string[], entree?: string): string =>
  execFileSync('docker', args, { encoding: 'utf8', input: entree, maxBuffer: 64 * 1024 * 1024 });
const script = (args: string[]): { code: number; sortie: string; erreur: string } => {
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 300_000 });
  return { code: r.status ?? -1, sortie: r.stdout, erreur: r.stderr };
};
const psql = (conteneur: string, base: string, requete: string): string =>
  docker(
    [
      'exec',
      '-i',
      conteneur,
      'psql',
      '-U',
      'postgres',
      '-d',
      base,
      '-X',
      '-A',
      '-t',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      '-',
    ],
    requete,
  ).trim();
const cle = (sortie: string, nom: string): string => {
  const v = new RegExp(`^${nom}=(.+)$`, 'm').exec(sortie)?.[1];
  if (!v) throw new Error(`clé ${nom} absente de la sortie`);
  return v;
};
const conteneursRestants = (motif: string): string[] =>
  docker(['ps', '-a', '--filter', `name=${motif}`, '--format', '{{.Names}}'])
    .split('\n')
    .filter(Boolean);
/** Contenu observable de la source : doit rester strictement identique avant et après la répétition. */
const etatSource = (): string =>
  psql(
    SOURCE,
    'appdb',
    `select md5(string_agg(c::text, '|' order by c::text)) from (
       select id::text || nom || coalesce(v::text, '') c from commandes
       union all select 'role:' || rolname from pg_roles) q;
     select xact_commit > 0 from pg_stat_database where datname = 'appdb';`,
  ).split('\n')[0] ?? '';

let idRepetition = '';
let cible = '';
afterAll(() => {
  // Nettoyage inconditionnel : la répétition (si elle a laissé des conteneurs) puis la source de l'essai.
  if (idRepetition) spawnSync('bash', [SCRIPT, 'nettoyer', idRepetition]);
  spawnSync('sh', ['-c', `docker ps -aq --filter name='^${SOURCE}$' | xargs -r docker rm -f -v`]);
}, 120_000);

beforeAll(() => {
  docker(['pull', '-q', IMAGE_ANCIENNE]);
  docker([
    'run',
    '-d',
    '--name',
    SOURCE,
    '-e',
    'POSTGRES_PASSWORD=essai',
    '-e',
    'POSTGRES_INITDB_ARGS=--locale=C.UTF-8 --encoding=UTF8',
    IMAGE_ANCIENNE,
  ]);
  for (let i = 0; ; i++) {
    try {
      docker(['exec', SOURCE, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-Atc', 'select 1']);
      break;
    } catch (e) {
      if (i > 90) throw e;
      execFileSync('sleep', ['1']);
    }
  }
  psql(
    SOURCE,
    'postgres',
    `create role lecteur nologin;
     create role app_montee login createdb password 'x';
     grant lecteur to app_montee;
     create database appdb owner app_montee;
     create database archives owner app_montee;`,
  );
  psql(
    SOURCE,
    'appdb',
    `create extension pgcrypto;
     create extension pg_trgm;
     create table commandes (
       id bigserial primary key, nom text not null, v jsonb, montant numeric(12,2), le timestamptz not null);
     insert into commandes (nom, v, montant, le)
       select 'cmd-é-' || i, jsonb_build_object('i', i, 'tags', array['a', 'b' || i % 7]), i * 1.25,
              timestamptz '2026-01-01 00:00:00+00' + i * interval '37 minutes'
       from generate_series(1, 3000) i;
     create index commandes_nom_trgm on commandes using gin (nom gin_trgm_ops);
     create table digests (id int primary key, h text);
     insert into digests select i, encode(digest('graine' || i, 'sha256'), 'hex') from generate_series(1, 200) i;
     grant select on commandes to lecteur;`,
  );
  psql(
    SOURCE,
    'archives',
    `create table pieces (id int primary key, texte text); insert into pieces select i, repeat('x', i % 50) from generate_series(1, 100) i;`,
  );
}, 240_000);

describe('DAT-08 — répétition de la montée de version majeure sur une copie restaurée', () => {
  it('DAT-08 : la copie restaurée de la version 17 monte vers la version cible sans écart, la source reste intacte', () => {
    const avant = etatSource();
    const r = script(['repeter', '--source', SOURCE, '--garder']);
    idRepetition = /^SOUVERAIN_MONTEE_ID=(\S+)$/m.exec(r.sortie)?.[1] ?? '';
    expect(r.code, r.erreur).toBe(0);
    expect(r.sortie).toContain('VERIFICATION=identique');
    expect(cle(r.sortie, 'VERSION_SOURCE')).toBe('17');
    expect(cle(r.sortie, 'VERSION_CIBLE')).toBe('18');
    cible = cle(r.sortie, 'CIBLE');
    expect(cible).toBe(`souverain-montee-${idRepetition}-cible`);
    // La copie montée est réellement en version 18 et porte les données de la source.
    expect(psql(cible, 'postgres', 'show server_version_num;')).toMatch(/^18\d{4}$/);
    expect(psql(cible, 'appdb', 'select count(*) from commandes;')).toBe('3000');
    expect(psql(cible, 'archives', 'select count(*) from pieces;')).toBe('100');
    expect(psql(cible, 'appdb', "select string_agg(extname, ',' order by extname) from pg_extension;")).toBe(
      'pg_trgm,pgcrypto,plpgsql',
    );
    expect(psql(cible, 'postgres', "select count(*) from pg_roles where rolname in ('lecteur','app_montee');")).toBe(
      '2',
    );
    // La source n'a pas bougé.
    expect(psql(SOURCE, 'postgres', 'show server_version_num;')).toMatch(/^17\d{4}$/);
    expect(etatSource()).toBe(avant);
    expect(psql(SOURCE, 'appdb', 'select count(*) from commandes;')).toBe('3000');
  }, 300_000);

  it('DAT-08 : la vérification autonome accepte la copie montée intacte', () => {
    const r = script(['verifier', '--source', SOURCE, '--cible', cible]);
    expect(r.code, r.erreur).toBe(0);
  }, 120_000);

  it('DAT-08 : une donnée altérée dans la copie après la montée est détectée (sortie non nulle)', () => {
    psql(cible, 'appdb', "update commandes set nom = 'altere' where id = 42;");
    const r = script(['verifier', '--source', SOURCE, '--cible', cible]);
    expect(r.code).not.toBe(0);
    expect(r.erreur).toContain('écart entre source et cible');
    expect(r.erreur).toMatch(/^[-+]table public\.commandes /m);
    // Même altération réparée : la vérification repasse, preuve que la détection porte bien sur cette ligne.
    psql(cible, 'appdb', "update commandes set nom = 'cmd-é-42' where id = 42;");
    expect(script(['verifier', '--source', SOURCE, '--cible', cible]).code).toBe(0);
  }, 120_000);

  it('DAT-08 : une ligne supprimée, un rôle renommé et une extension retirée sont détectés', () => {
    const attendu: [string, string, string][] = [
      ['appdb', 'delete from digests where id = 1;', 'table public.digests'],
      ['postgres', 'alter role lecteur rename to lecteur_x;', 'role lecteur'],
      ['appdb', 'drop extension pg_trgm cascade;', 'extension pg_trgm'],
    ];
    for (const [base, requete, trace] of attendu) {
      psql(cible, base, requete);
      const r = script(['verifier', '--source', SOURCE, '--cible', cible]);
      expect(r.code, requete).not.toBe(0);
      expect(r.erreur, requete).toContain(trace);
    }
  }, 180_000);

  it('DAT-08 : les conteneurs de la répétition sont supprimés par « nettoyer »', () => {
    expect(conteneursRestants(`souverain-montee-${idRepetition}-`)).toHaveLength(2);
    expect(script(['nettoyer', idRepetition]).code).toBe(0);
    expect(conteneursRestants(`souverain-montee-${idRepetition}-`)).toEqual([]);
    expect(psql(SOURCE, 'appdb', 'select count(*) from commandes;')).toBe('3000');
  }, 120_000);

  it('DAT-08 : une source absente fait échouer la répétition sans rien laisser', () => {
    const r = script(['repeter', '--source', 'souverain-montee-inexistante', '--id', 'echec01']);
    expect(r.code).not.toBe(0);
    expect(conteneursRestants('souverain-montee-echec01-')).toEqual([]);
  }, 120_000);

  it('DAT-08 : un échec en cours de répétition (version cible non supérieure) ne laisse aucun conteneur, un succès non gardé non plus', () => {
    const r = script(['repeter', '--source', SOURCE, '--id', 'echec02']);
    expect(r.code).toBe(0);
    expect(conteneursRestants('souverain-montee-echec02-')).toEqual([]);
    const refus = spawnSync('bash', [SCRIPT, 'repeter', '--source', SOURCE, '--id', 'echec03'], {
      encoding: 'utf8',
      env: { ...process.env, SOUVERAIN_MONTEE_IMAGE_CIBLE: IMAGE_ANCIENNE },
      timeout: 300_000,
    });
    expect(refus.status).not.toBe(0);
    expect(refus.stderr).toContain("n'est pas plus récente");
    expect(conteneursRestants('souverain-montee-echec03-')).toEqual([]);
  }, 300_000);
});
