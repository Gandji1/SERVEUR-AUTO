/**
 * DAT-06 — MariaDB sur la grappe simulée (infra/platform/mariadb) : trois membres Galera sur trois nœuds
 * distincts ; mêmes règles d'isolement que PostgreSQL (une base et un compte dédiés, aucun accès à la base
 * d'autrui, limites de connexions et de durée appliquées par le serveur) ; sauvegarde cohérente et restauration.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  basesAuDessusDeLimite,
  etatQuota,
  nomBaseMariadb,
  SQL_TAILLES_MARIADB,
  sqlAttributionMariadb,
  sqlQuotaMariadb,
} from '../../apps/api/src/domaine/bases-mariadb.js';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
const NS = process.env['SOUVERAIN_NS_DONNEES'] ?? 'souverain-donnees';
const kubectl = (...a: string[]): string =>
  execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', ...a], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
const racine = randomBytes(18).toString('base64url');
/** Requête dans le membre 0, en tant que `compte` (mot de passe par l'environnement, jamais en argument). */
const sql = (compte: string, mdp: string, requete: string, membre = 0): { code: number; sortie: string } => {
  const r = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      `k3d-${NOM}-server-1`,
      'kubectl',
      '-n',
      NS,
      'exec',
      '-i',
      `mariadb-mutualisee-${String(membre)}`,
      '-c',
      'mariadb',
      '--',
      'env',
      `MYSQL_PWD=${mdp}`,
      'mariadb',
      '-h',
      '127.0.0.1',
      '-u',
      compte,
      '-N',
      '-B',
      '-e',
      requete,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  return { code: r.status ?? -1, sortie: `${r.stdout}${r.stderr}`.trim() };
};
const MDP = { a: randomBytes(18).toString('base64url'), b: randomBytes(18).toString('base64url') };

beforeAll(() => {
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'pipe', timeout: 900_000 });
  execFileSync(join(R, 'infra/platform/mariadb/simulation.sh'), ['installer'], { stdio: 'pipe', timeout: 900_000 });
  execFileSync('docker', [
    'exec',
    '-i',
    `k3d-${NOM}-server-1`,
    'sh',
    '-c',
    `kubectl create namespace ${NS} --dry-run=client -o yaml | kubectl apply -f - >/dev/null; ` +
      `kubectl -n ${NS} delete mariadb mariadb-mutualisee --ignore-not-found --wait=true >/dev/null; ` +
      `kubectl -n ${NS} delete pvc -l app.kubernetes.io/instance=mariadb-mutualisee --ignore-not-found >/dev/null; ` +
      `kubectl -n ${NS} delete secret mariadb-racine --ignore-not-found >/dev/null; ` +
      `kubectl -n ${NS} create secret generic mariadb-racine --from-literal=mot-de-passe=${racine} >/dev/null`,
  ]);
  execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], {
    input: readFileSync(join(R, 'infra/platform/mariadb/grappe-mutualisee.yaml'), 'utf8').replace(
      'namespace: souverain-donnees',
      `namespace: ${NS}`,
    ),
  });
  execFileSync(
    'docker',
    [
      'exec',
      `k3d-${NOM}-server-1`,
      'kubectl',
      '-n',
      NS,
      'wait',
      'mariadb/mariadb-mutualisee',
      '--for=condition=Ready',
      '--timeout=900s',
    ],
    { stdio: 'pipe', timeout: 960_000 },
  );
  for (const app of ['a', 'b'] as const) {
    const r = sql(
      'root',
      racine,
      sqlAttributionMariadb(app, MDP[app] + 'x'.repeat(4), {
        connexions: 2,
        dureeRequeteMs: 1000,
        tailleMo: 64,
      }),
    );
    expect(r.code, r.sortie).toBe(0);
  }
}, 1_800_000);

describe('DAT-06 — MariaDB : Galera à trois membres, isolement, restauration', () => {
  it('DAT-06 : trois membres Galera sur trois nœuds distincts, grappe de taille 3', () => {
    const pods = JSON.parse(
      kubectl('-n', NS, 'get', 'pods', '-l', 'app.kubernetes.io/instance=mariadb-mutualisee', '-o', 'json'),
    ) as {
      items: { spec: { nodeName: string }; status: { phase: string } }[];
    };
    const actifs = pods.items.filter((p) => p.status.phase === 'Running');
    expect(actifs).toHaveLength(3);
    expect(new Set(actifs.map((p) => p.spec.nodeName)).size).toBe(3);
    expect(sql('root', racine, "SHOW STATUS LIKE 'wsrep_cluster_size'").sortie).toMatch(/wsrep_cluster_size\s+3/);
  });

  it('DAT-06 et DAT-01 : chaque application a sa base et son compte ; aucune ne lit ni ne voit la base d’autrui', () => {
    const a = (q: string) => sql('app_a', MDP.a + 'xxxx', q);
    const b = (q: string) => sql('app_b', MDP.b + 'xxxx', q);
    expect(
      a('CREATE TABLE app_a.t (id INT PRIMARY KEY, v TEXT); INSERT INTO app_a.t VALUES (1, "secret-de-a")').code,
    ).toBe(0);
    // La donnée écrite sur le membre 0 est lue sur le membre 2 (réplication Galera).
    expect(sql('app_a', MDP.a + 'xxxx', 'SELECT v FROM app_a.t', 2).sortie).toBe('secret-de-a');
    const lecture = b('SELECT v FROM app_a.t');
    expect(lecture.code).not.toBe(0);
    expect(lecture.sortie).toMatch(/denied/i);
    expect(b('SHOW DATABASES').sortie.split('\n')).not.toContain('app_a');
    expect(b('CREATE DATABASE autre').sortie).toMatch(/denied/i);
    expect(b('GRANT SELECT ON app_b.* TO app_a').sortie).toMatch(/denied/i);
  });

  it('DAT-06 et DAT-04 : limites de connexions et de durée de requête appliquées par le serveur', () => {
    const lente = sql('app_a', MDP.a + 'xxxx', 'SELECT SLEEP(5)');
    expect(lente.sortie).toMatch(/max_statement_time|interrupted|^1$/i);
    // Deux connexions permises : la troisième, ouverte pendant que deux sont tenues ouvertes, est refusée.
    // Voir le test dédié « sessions réellement simultanées » (déterministe, sans minutage).
    const limites = sql(
      'root',
      racine,
      "SELECT limite_mo, limite_connexions, duree_requete_ms FROM plateforme.limites_bases WHERE base = 'app_a'",
    );
    expect(limites.sortie.split(/\s+/)).toEqual(['64', '2', '1000']);
  }, 120_000);

  it('DAT-06 : sauvegarde cohérente, perte de la base, restauration complète', () => {
    const a = (q: string) => sql('app_a', MDP.a + 'xxxx', q);
    expect(a('INSERT INTO app_a.t VALUES (2, "deux"), (3, "trois")').code).toBe(0);
    const dump = spawnSync(
      'docker',
      [
        'exec',
        '-i',
        `k3d-${NOM}-server-1`,
        'kubectl',
        '-n',
        NS,
        'exec',
        'mariadb-mutualisee-1',
        '-c',
        'mariadb',
        '--',
        'env',
        `MYSQL_PWD=${racine}`,
        'mariadb-dump',
        '-h',
        '127.0.0.1',
        '-u',
        'root',
        '--single-transaction',
        '--databases',
        'app_a',
      ],
      { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 << 20 },
    );
    expect(dump.status, dump.stderr).toBe(0);
    expect(dump.stdout).toContain('CREATE TABLE `t`');
    expect(sql('root', racine, 'DROP DATABASE app_a').code).toBe(0);
    expect(a('SELECT count(*) FROM app_a.t').code).not.toBe(0);
    const restauration = spawnSync(
      'docker',
      [
        'exec',
        '-i',
        `k3d-${NOM}-server-1`,
        'kubectl',
        '-n',
        NS,
        'exec',
        '-i',
        'mariadb-mutualisee-0',
        '-c',
        'mariadb',
        '--',
        'env',
        `MYSQL_PWD=${racine}`,
        'mariadb',
        '-h',
        '127.0.0.1',
        '-u',
        'root',
      ],
      { input: dump.stdout, encoding: 'utf8', timeout: 120_000 },
    );
    expect(restauration.status, restauration.stderr).toBe(0);
    expect(a('SELECT group_concat(v ORDER BY id) FROM app_a.t').sortie).toBe('secret-de-a,deux,trois');
    // Restauré sur un membre, présent sur les autres.
    expect(sql('app_a', MDP.a + 'xxxx', 'SELECT count(*) FROM app_a.t', 2).sortie).toBe('3');
  }, 300_000);

  it('DAT-06 et DAT-04 : la supervision mesure la taille réelle et signale la base qui dépasse sa limite déclarée', () => {
    expect(sql('root', racine, 'CREATE TABLE app_b.gros (id INT AUTO_INCREMENT PRIMARY KEY, v LONGTEXT)').code).toBe(0);
    const sonde = () => basesAuDessusDeLimite(sql('root', racine, SQL_TAILLES_MARIADB).sortie).map((b) => b.base);
    expect(sonde()).not.toContain('app_b');
    // app_b a une limite déclarée de 64 Mo : on la dépasse avec ~70 Mo de données réelles.
    const r = sql(
      'root',
      racine,
      'SET SESSION max_statement_time=0; INSERT INTO app_b.gros (v) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 70) SELECT REPEAT("x", 1000000) FROM n',
    );
    expect(r.code, r.sortie).toBe(0);
    // Les statistiques InnoDB sont rafraîchies en différé : la supervision les actualise avant de mesurer.
    expect(sql('root', racine, 'ANALYZE TABLE app_b.gros').code).toBe(0);
    expect(sonde()).toContain('app_b');
    // Une autre base existante, sous sa limite, n'est pas signalée.
    expect(sonde()).not.toContain('app_a');
  }, 120_000);

  it('DAT-06 et DAT-04 : la limite de connexions refuse la troisième de deux sessions réellement simultanées', async () => {
    // Deux sessions tenues ouvertes (entrée standard gardée ouverte, aucun minutage) : on attend, par la liste des
    // processus vue de root, que les deux soient établies, puis on tente la troisième.
    const tenir = () => {
      const p = spawn(
        'docker',
        [
          'exec',
          '-i',
          `k3d-${NOM}-server-1`,
          'kubectl',
          '-n',
          NS,
          'exec',
          '-i',
          'mariadb-mutualisee-0',
          '-c',
          'mariadb',
          '--',
          'env',
          `MYSQL_PWD=${MDP.b}xxxx`,
          'mariadb',
          '-h',
          '127.0.0.1',
          '-u',
          'app_b',
        ],
        { stdio: ['pipe', 'ignore', 'ignore'] },
      );
      p.stdin.write('SELECT 1;\n');
      return p;
    };
    const sessions = [tenir(), tenir()];
    try {
      const comptees = (): number =>
        Number(sql('root', racine, "SELECT count(*) FROM information_schema.processlist WHERE user = 'app_b'").sortie);
      for (let i = 0; i < 100 && comptees() < 2; i++) await new Promise((r) => setTimeout(r, 500));
      expect(comptees()).toBe(2);
      const troisieme = sql('app_b', MDP.b + 'xxxx', 'SELECT 1');
      expect(troisieme.code).not.toBe(0);
      expect(troisieme.sortie).toMatch(/max_user_connections|1226/i);
    } finally {
      for (const p of sessions) p.stdin.end();
      await new Promise((r) => setTimeout(r, 1000));
      for (const p of sessions) p.kill();
    }
    // Une fois les sessions fermées, la connexion est de nouveau acceptée.
    for (let i = 0; i < 20 && sql('app_b', MDP.b + 'xxxx', 'SELECT 1').code !== 0; i++)
      await new Promise((r) => setTimeout(r, 500));
    expect(sql('app_b', MDP.b + 'xxxx', 'SELECT 1').sortie).toBe('1');
  }, 120_000);

  it('DAT-06 et DAT-01 : les jokers _ et % du GRANT sont échappés ; noms réservés refusés ; les trois sondes du vérificateur échouent', () => {
    const mdp = (c: string) => `${c}${'z'.repeat(24)}`;
    const l = { connexions: 2, dureeRequeteMs: 1000, tailleMo: 64 };
    for (const app of ['m_sql', 'mxsql']) {
      const r = sql('root', racine, sqlAttributionMariadb(app, mdp(app), l));
      expect(r.code, r.sortie).toBe(0);
    }
    // Sonde 1 : `app_a` ne couvre pas `app_xa` ni `appxa` ; `app_m_sql` ne couvre pas `app_mxsql`.
    expect(
      sql('root', racine, 'CREATE TABLE app_mxsql.s (v TEXT); INSERT INTO app_mxsql.s VALUES ("autrui")').code,
    ).toBe(0);
    const voisin = sql('app_m_sql', mdp('m_sql'), 'SELECT v FROM app_mxsql.s');
    expect(voisin.code).not.toBe(0);
    expect(voisin.sortie).toMatch(/denied/i);
    expect(sql('app_m_sql', mdp('m_sql'), 'SHOW DATABASES').sortie.split('\n').sort()).toEqual([
      'app_m_sql',
      'information_schema',
    ]);
    // Sonde 2 : aucun droit sur la base `mysql` du serveur.
    const mysqlBase = sql('app_m_sql', mdp('m_sql'), 'SELECT count(*) FROM mysql.global_priv');
    expect(mysqlBase.code).not.toBe(0);
    expect(mysqlBase.sortie).toMatch(/denied/i);
    // Sonde 3 : aucune écriture dans la base de la plateforme.
    const plateforme = sql(
      'app_a',
      MDP.a + 'xxxx',
      "UPDATE plateforme.limites_bases SET limite_mo = 999999 WHERE base = 'app_b'",
    );
    expect(plateforme.code).not.toBe(0);
    expect(plateforme.sortie).toMatch(/denied/i);
    expect(sql('root', racine, "SELECT limite_mo FROM plateforme.limites_bases WHERE base = 'app_b'").sortie).toBe(
      '64',
    );
    // Les applications aux noms réservés ou piégés sont refusées avant tout SQL.
    for (const nom of ['mysql', 'sys', 'information_schema', 'performance_schema', 'plateforme', 'a%', 'a`b', "a'b"])
      expect(() => nomBaseMariadb(nom), nom).toThrow(/refusé/);
    expect(nomBaseMariadb('m_sql')).toBe('app_m_sql');
    const grant = sqlAttributionMariadb('m_sql', mdp('m_sql'), l);
    expect(grant).toContain('ON `app\\_m\\_sql`.*');
  }, 120_000);

  it('DAT-06, DAT-04 et E-30 : lecture seule au-delà de 100 % du quota, suspension au-delà de 110 %, restitution', () => {
    const mesure = () =>
      sql('root', racine, SQL_TAILLES_MARIADB)
        .sortie.split('\n')
        .map((x) => x.split('\t'))
        .find(([b]) => b === 'app_b') as string[];
    const etat = () => {
      expect(sql('root', racine, 'ANALYZE TABLE app_b.gros').code).toBe(0);
      const [, limite = '0', taille = '0'] = mesure();
      return etatQuota(Number(taille), Number(limite) * 1024 * 1024);
    };
    const appliquer = (e: Parameters<typeof sqlQuotaMariadb>[1]) => {
      const r = sql('root', racine, sqlQuotaMariadb('b', e));
      expect(r.code, r.sortie).toBe(0);
    };
    const b = (q: string) => sql('app_b', MDP.b + 'xxxx', q);
    // Déjà ~67 Mo pour 64 Mo déclarés (test précédent) : lecture seule.
    expect(etat()).toBe('lecture-seule');
    appliquer('lecture-seule');
    const ecriture = b('INSERT INTO app_b.gros (v) VALUES ("refuse")');
    expect(ecriture.code).not.toBe(0);
    expect(ecriture.sortie).toMatch(/denied/i);
    expect(b('UPDATE app_b.gros SET v = "x" WHERE id = 1').sortie).toMatch(/denied/i);
    expect(b('SELECT count(*) FROM app_b.gros').sortie).toBe('70');
    // Au-delà de 110 % : suspension du compte (connexion refusée).
    expect(
      sql(
        'root',
        racine,
        'SET SESSION max_statement_time=0; INSERT INTO app_b.gros (v) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12) SELECT REPEAT("x", 1000000) FROM n',
      ).code,
    ).toBe(0);
    expect(etat()).toBe('suspendu');
    appliquer('suspendu');
    const suspendu = b('SELECT 1');
    expect(suspendu.code).not.toBe(0);
    expect(suspendu.sortie).toMatch(/locked|denied/i);
    // Libération de place : retour sous le quota, droits et compte restitués.
    expect(sql('root', racine, 'DELETE FROM app_b.gros').code).toBe(0);
    expect(sql('root', racine, 'ANALYZE TABLE app_b.gros').code).toBe(0);
    appliquer('normal');
    expect(b('INSERT INTO app_b.gros (v) VALUES ("ok")').code).toBe(0);
  }, 300_000);

  it('DAT-06 : le SQL d’attribution refuse un identifiant ou une limite invalides (aucune interpolation brute)', () => {
    const l = { connexions: 2, dureeRequeteMs: 1000, tailleMo: 64 };
    expect(() => sqlAttributionMariadb('a`; DROP DATABASE x; --', 'm'.repeat(24), l)).toThrow(/refusé/);
    expect(() => sqlAttributionMariadb('app', 'court', l)).toThrow(/trop court/);
    expect(() => sqlAttributionMariadb('app', 'm'.repeat(24), { ...l, connexions: 0 })).toThrow(/limite/);
    expect(sqlAttributionMariadb('app', "a'b\\c".padEnd(24, 'x'), l)).toContain("IDENTIFIED BY 'a\\'b\\\\c");
  });
});
