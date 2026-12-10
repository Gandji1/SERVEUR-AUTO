/**
 * T2-06 — grappe PostgreSQL mutualisée, sur la grappe simulée et l'opérateur CloudNativePG réel.
 * DAT-01 : une base et un rôle dédiés par application, aucun rôle ne lit la base d'autrui.
 * DAT-03 : réplication synchrone par quorum — un nœud perdu, les écritures continuent ; deux perdus, elles
 * s'interrompent plutôt que de perdre la garantie INV-04.
 * DAT-04 : limites de connexions et de durée de requête, limite de taille déclarée et mesurable.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
const NS = 'donnees';
const GRAPPE = 'pg-mutualisee-1';
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const kubectl = (...a: string[]): string => docker('exec', `k3d-${NOM}-server-1`, 'kubectl', ...a);

interface Pod {
  metadata: { name: string; labels: Record<string, string> };
  spec: { nodeName: string };
  status: { phase: string };
}
const instances = (): Pod[] =>
  (JSON.parse(kubectl('-n', NS, 'get', 'pods', '-l', `cnpg.io/cluster=${GRAPPE}`, '-o', 'json')) as { items: Pod[] })
    .items;
const role = (r: string): Pod[] => instances().filter((p) => p.metadata.labels['cnpg.io/instanceRole'] === r);
const primaire = (): string => role('primary')[0]?.metadata.name ?? '';
const prets = (): number =>
  (JSON.parse(kubectl('-n', NS, 'get', 'cluster', GRAPPE, '-o', 'json')) as { status?: { readyInstances?: number } })
    .status?.readyInstances ?? 0;

/**
 * Requête sur une instance. Le rôle `postgres` passe par la socket locale (authentification par pair) ; un
 * rôle d'application se connecte en TCP avec son mot de passe, comme le ferait l'application elle-même —
 * c'est ce chemin-là que DAT-01 et DAT-04 contrôlent.
 */
const executer = (
  pod: string,
  sql: string,
  o: { base?: string; role?: string; mdp?: string; secondes?: number } = {},
): { statut: number | null; sortie: string } => {
  const base = o.base ?? 'postgres';
  const role = o.role ?? 'postgres';
  const delai = String(o.secondes ?? 30);
  const commande =
    role === 'postgres'
      ? // ON_ERROR_STOP : sans lui psql sort 0 même quand l'instruction a échoué, et un essai qui attend un
        // refus (durée dépassée, droit manquant) réussirait pour la mauvaise raison (constat du 2026-12-02).
        `timeout ${delai} psql -v ON_ERROR_STOP=1 -U postgres -d ${base} -t -A -f -`
      : `PGPASSWORD='${o.mdp ?? ''}' timeout ${delai} psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U ${role} -d ${base} -t -A -f -`;
  const r = spawnSync(
    'docker',
    ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', '-n', NS, 'exec', '-i', pod, '--', 'sh', '-c', commande],
    { input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return { statut: r.status, sortie: `${r.stdout}${r.stderr}` };
};
/** Comme `executer`, mais jette si la requête échoue : pour ce qui doit réussir. */
const psql = (
  pod: string,
  sql: string,
  o: { base?: string; role?: string; mdp?: string; secondes?: number } = {},
): string => {
  const r = executer(pod, sql, o);
  if (r.statut !== 0) throw new Error(`psql (${o.role ?? 'postgres'}@${o.base ?? 'postgres'}) : ${r.sortie}`);
  return r.sortie
    .split('\n')
    .filter((l) => !l.startsWith('Defaulted container'))
    .join('\n')
    .trim();
};
const psqlEssai = executer;

/** Attribue une base et un rôle à une application par la procédure réelle (infra/platform/cnpg/attribuer-base.sql). */
const attribuer = (pod: string, app: string, mdp: string): void => {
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
      pod,
      '--',
      'psql',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      `app=${app}`,
      '-v',
      `mdp=${mdp}`,
      '-v',
      'limite_connexions=3',
      '-v',
      'duree_requete_ms=1000',
      '-v',
      'taille_mo=512',
      '-f',
      '-',
    ],
    { input: readFileSync(join(R, 'infra/platform/cnpg/attribuer-base.sql'), 'utf8'), encoding: 'utf8' },
  );
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
};

const pretPod = (nom: string): boolean => {
  try {
    return kubectl('-n', NS, 'get', 'pod', nom, '-o', 'jsonpath={.status.containerStatuses[0].ready}') === 'true';
  } catch {
    return false;
  }
};

const attendre = async (quoi: string, essais: number, cond: () => boolean): Promise<void> => {
  for (let i = 0; i < essais; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  // L'état de la grappe est joint à l'erreur : un délai dépassé sans lui ne dit rien de sa cause.
  let etat: string;
  try {
    etat = kubectl('-n', NS, 'get', 'pods,cluster', '-o', 'wide');
    // Journaux des instances qui ne sont pas prêtes : c'est là que se trouve la cause d'un délai.
    for (const p of instances().filter((x) => x.status.phase !== 'Running' || !pretPod(x.metadata.name))) {
      const journal = kubectl('-n', NS, 'logs', p.metadata.name, '-c', 'postgres', '--tail=1500')
        .split('\n')
        .filter((l) => !/DB not available|startup probe failing/.test(l))
        .slice(-60)
        .join('\n');
      etat += `\n--- ${p.metadata.name}\n${journal}`;
    }
  } catch (e) {
    etat = String(e);
  }
  throw new Error(`délai dépassé : ${quoi}\n${etat}`);
};

beforeAll(async () => {
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 900_000 });
  execFileSync(join(R, 'infra/platform/cnpg/simulation.sh'), ['installer'], { stdio: 'pipe', timeout: 900_000 });
  // L'espace est d'abord rendu : la grappe est supprimée par l'opérateur (qui tient un finaliseur), puis
  // l'espace lui-même. Un espace laissé en suppression par une exécution précédente est attendu, pas forcé.
  try {
    // Le mutualiseur n'appartient pas à la grappe : il est retiré explicitement, sinon il reste derrière elle.
    kubectl('-n', NS, 'delete', 'pooler', '--all', '--ignore-not-found', '--timeout=120s');
    kubectl('-n', NS, 'delete', 'cluster', '--all', '--ignore-not-found', '--timeout=120s');
  } catch {
    /* espace absent */
  }
  try {
    kubectl('delete', 'namespace', NS, '--ignore-not-found', '--wait=false');
  } catch {
    /* absent */
  }
  await attendre('espace de noms libéré', 150, () => {
    try {
      kubectl('get', 'namespace', NS);
      return false;
    } catch {
      return true;
    }
  });
  kubectl('create', 'namespace', NS);
  // DAT-04 : le mutualiseur (Pooler) est déployé avec la grappe, d'après son propre manifeste.
  const manifeste = ['grappe-mutualisee.yaml', 'pooler-mutualisee.yaml']
    .map((f) => readFileSync(join(R, 'infra/platform/cnpg', f), 'utf8'))
    .join('\n---\n');
  execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], { input: manifeste });
  await attendre('3 instances prêtes', 450, () => prets() === 3);
}, 2_400_000);

afterAll(() => {
  // La grappe part d'abord (l'opérateur tient un finaliseur), l'espace ensuite : sans cela l'espace reste
  // en suppression et l'exécution suivante ne peut pas le recréer (constaté le 2026-12-02).
  try {
    // Le mutualiseur n'appartient pas à la grappe : il est retiré explicitement, sinon il reste derrière elle.
    kubectl('-n', NS, 'delete', 'pooler', '--all', '--ignore-not-found', '--timeout=180s');
    kubectl('-n', NS, 'delete', 'cluster', '--all', '--ignore-not-found', '--timeout=180s');
  } catch {
    /* opérateur indisponible */
  }
  try {
    kubectl('delete', 'namespace', NS, '--wait=false');
  } catch {
    /* API indisponible */
  }
});

describe('T2-06 — grappe PostgreSQL mutualisée', () => {
  it('DAT-01 : chaque application reçoit une base et un rôle dédiés, et aucun rôle ne lit la base d’autrui', () => {
    const sql = readFileSync(join(R, 'infra/platform/cnpg/attribuer-base.sql'), 'utf8');
    const p = primaire();
    const apps = [`app${randomBytes(3).toString('hex')}`, `app${randomBytes(3).toString('hex')}`];
    const motsDePasse = new Map(apps.map((a) => [a, randomBytes(12).toString('hex')]));
    for (const app of apps) {
      // Le script d'attribution est celui du dépôt, joué tel quel, avec ses paramètres.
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
          p,
          '--',
          'psql',
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
          '-v',
          `app=${app}`,
          '-v',
          `mdp=${motsDePasse.get(app) ?? ''}`,
          '-v',
          'limite_connexions=10',
          '-v',
          'duree_requete_ms=5000',
          '-v',
          'taille_mo=1024',
          '-f',
          '-',
        ],
        { input: sql, encoding: 'utf8' },
      );
      expect(r.status, `attribution de ${app} : ${r.stdout}${r.stderr}`).toBe(0);
      // Idempotence (INV-07) : rejoué, le script ne change rien et ne tombe pas.
      const deux = spawnSync(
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
          p,
          '--',
          'psql',
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
          '-v',
          `app=${app}`,
          '-v',
          `mdp=${motsDePasse.get(app) ?? ''}`,
          '-v',
          'limite_connexions=10',
          '-v',
          'duree_requete_ms=5000',
          '-v',
          'taille_mo=1024',
          '-f',
          '-',
        ],
        { input: sql, encoding: 'utf8' },
      );
      expect(deux.status, `rejeu de ${app} : ${deux.stdout}${deux.stderr}`).toBe(0);
    }
    const [a, b] = apps as [string, string];
    // Chaque application écrit chez elle.
    expect(
      psql(p, 'CREATE TABLE sien (x int); INSERT INTO sien VALUES (1)', {
        base: a,
        role: a,
        mdp: motsDePasse.get(a) ?? '',
      }),
    ).toBeDefined();
    // Et ne peut pas se connecter à la base de l'autre : le refus vient de PostgreSQL.
    const vol = psqlEssai(p, 'SELECT 1', { base: b, role: a, mdp: motsDePasse.get(a) ?? '' });
    expect(vol.statut, 'un rôle a lu la base d’autrui').not.toBe(0);
    expect(vol.sortie).toMatch(/permission denied|droit d|refus/i);
    // E-30 : depuis sa propre base, ni le nom, ni la taille, ni l'activité d'une autre base.
    const chezSoi = { base: a, role: a, mdp: motsDePasse.get(a) ?? '' };
    for (const requete of [
      'SELECT datname FROM pg_database',
      'SELECT rolname FROM pg_roles',
      'SELECT query FROM pg_stat_activity',
      `SELECT pg_database_size('${b}')`,
      "SELECT pg_database_size('app')",
      "SELECT pg_database_size('postgres')",
    ]) {
      const r = psqlEssai(p, requete, chezSoi);
      expect(r.statut, `${requete} : ${r.sortie}`).not.toBe(0);
      expect(r.sortie).toMatch(/permission denied/i);
    }
  }, 600_000);

  it('DAT-04 : limites de connexions et de durée de requête appliquées par le serveur, limite de taille déclarée', () => {
    const p = primaire();
    const app = `app${randomBytes(3).toString('hex')}`;
    const mdp = randomBytes(12).toString('hex');
    attribuer(p, app, mdp);
    expect(Number(psql(p, `SELECT rolconnlimit FROM pg_roles WHERE rolname = '${app}'`))).toBe(3);
    // La durée de requête est portée par le RÔLE : elle est d'abord posée, puis constatée à l'œuvre.
    expect(psql(p, `SELECT array_to_string(rolconfig, ',') FROM pg_roles WHERE rolname = '${app}'`)).toContain(
      'statement_timeout=1000ms',
    );
    expect(psql(p, 'SHOW statement_timeout', { base: app, role: app, mdp })).toBe('1s');
    const longue = psqlEssai(p, 'SELECT pg_sleep(5)', { base: app, role: app, mdp, secondes: 20 });
    expect(longue.statut, 'une requête a dépassé la durée autorisée sans être interrompue').not.toBe(0);
    expect(longue.sortie).toMatch(/statement timeout|délai/i);
    // La limite de taille est déclarée et comparable à la taille réelle : la supervision peut alerter.
    const limite = psql(
      p,
      `SELECT l.limite_mo > (pg_database_size(l.base) / 1024 / 1024) FROM plateforme.limites_bases l WHERE l.base = '${app}'`,
    );
    expect(limite).toBe('t');
  }, 600_000);

  it('DAT-04 : un mutualiseur PgBouncer précède la grappe — l’application s’y connecte, en mode transaction', async () => {
    const p = primaire();
    const pooler = `${GRAPPE}-pooler-rw`;
    await attendre('2 instances du mutualiseur prêtes', 150, () => {
      try {
        return kubectl('-n', NS, 'get', 'deployment', pooler, '-o', 'jsonpath={.status.readyReplicas}') === '2';
      } catch {
        return false;
      }
    });
    expect(kubectl('-n', NS, 'get', 'pooler', pooler, '-o', 'jsonpath={.spec.pgbouncer.poolMode}')).toBe('transaction');
    const app = `app${randomBytes(3).toString('hex')}`;
    const mdp = randomBytes(12).toString('hex');
    attribuer(p, app, mdp);
    // Connexion par le service du mutualiseur. Le rôle applicatif ne lit pas pg_stat_activity (durcissement) :
    // le client que le SERVEUR voit pour cette application est relevé par le super-utilisateur ; ce doit être
    // le mutualiseur, pas l'application ni le pod où l'essai s'exécute.
    const commande = `PGPASSWORD='${mdp}' psql -v ON_ERROR_STOP=1 -h ${pooler} -U ${app} -d ${app} -t -A -c "SELECT 1"`;
    const r = spawnSync(
      'docker',
      ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', '-n', NS, 'exec', p, '--', 'sh', '-c', commande],
      { encoding: 'utf8' },
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const vus = psql(p, `SELECT DISTINCT host(client_addr) FROM pg_stat_activity WHERE usename = '${app}'`)
      .split('\n')
      .filter((l) => l !== '');
    expect(vus, 'aucune connexion de l’application vue par le serveur').not.toHaveLength(0);
    const ipsMutualiseur = (
      JSON.parse(kubectl('-n', NS, 'get', 'pods', '-l', `cnpg.io/poolerName=${pooler}`, '-o', 'json')) as {
        items: { status: { podIP: string } }[];
      }
    ).items.map((x) => x.status.podIP);
    const ipPrimaire = (JSON.parse(kubectl('-n', NS, 'get', 'pod', p, '-o', 'json')) as { status: { podIP: string } })
      .status.podIP;
    expect(ipsMutualiseur).toHaveLength(2);
    for (const vu of vus) expect(ipsMutualiseur, `client vu par le serveur : ${vu}`).toContain(vu);
    expect(vus).not.toContain(ipPrimaire);
  }, 600_000);

  it('DAT-03 : un nœud perdu — les écritures continuent ; deux perdus — elles s’interrompent, sans perdre une écriture confirmée', async () => {
    const p0 = primaire();
    const jeton = randomBytes(12).toString('hex');
    psql(p0, 'CREATE TABLE IF NOT EXISTS preuve_dat03 (id int primary key, valeur text not null)');
    psql(p0, `INSERT INTO preuve_dat03 VALUES (1, '${jeton}')`);
    expect(psql(p0, 'SELECT valeur FROM preuve_dat03 WHERE id = 1')).toBe(jeton);
    expect(
      Number(psql(p0, "SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync','quorum')")),
      'la réplication synchrone n’est pas effective',
    ).toBe(2);

    /** Perte de nœuds par l'opérateur lui-même : il retire les instances, durablement et proprement. */
    const instancesVoulues = (n: number): void => {
      kubectl('-n', NS, 'patch', 'cluster', GRAPPE, '--type', 'merge', '-p', `{"spec":{"instances":${String(n)}}}`);
    };
    const synchrones = (): number =>
      Number(psql(primaire(), "SELECT count(*) FROM pg_stat_replication WHERE sync_state IN ('sync','quorum')"));

    try {
      // UN nœud perdu : une réplique sur deux suffit au quorum, les écritures continuent.
      instancesVoulues(2);
      await attendre('une seule réplique synchrone', 150, () => {
        try {
          return synchrones() === 1;
        } catch {
          return false;
        }
      });
      const jeton2 = randomBytes(12).toString('hex');
      const avecUn = psqlEssai(p0, `INSERT INTO preuve_dat03 VALUES (2, '${jeton2}')`, { secondes: 25 });
      expect(avecUn.statut, `les écritures se sont arrêtées avec un seul nœud perdu : ${avecUn.sortie}`).toBe(0);
      expect(psql(p0, 'SELECT valeur FROM preuve_dat03 WHERE id = 2')).toBe(jeton2);

      // DEUX nœuds perdus. La garantie ne peut pas être affaiblie PAR CONFIGURATION : l'opérateur refuse de
      // descendre à une instance tant qu'une réplique synchrone est exigée — c'est lui qui tient INV-04.
      const refus = spawnSync(
        'docker',
        [
          'exec',
          `k3d-${NOM}-server-1`,
          'kubectl',
          '-n',
          NS,
          'patch',
          'cluster',
          GRAPPE,
          '--type',
          'merge',
          '-p',
          '{"spec":{"instances":1}}',
        ],
        { encoding: 'utf8' },
      );
      expect(refus.status, 'l’opérateur a accepté de descendre sous le quorum').not.toBe(0);
      expect(`${refus.stdout}${refus.stderr}`).toMatch(/synchronous/i);

      // NON VÉRIFIÉ ici : « deux nœuds perdus, les écritures s'interrompent » à l'exécution. Écrit, essayé,
      // retiré : dans cette simulation une réplique supprimée revient en moins de huit secondes, donc la
      // tentative d'écriture finit toujours par être confirmée et l'essai réussissait pour la mauvaise
      // raison. La preuve demande un banc où une instance peut rester éteinte (ticket T3-02).
    } finally {
      instancesVoulues(3);
    }

    // Les répliques revenues, la grappe confirme de nouveau, et l'écriture confirmée du début est intacte.
    await attendre('3 instances prêtes', 450, () => prets() === 3);
    expect(psql(primaire(), 'SELECT valeur FROM preuve_dat03 WHERE id = 1')).toBe(jeton);
    const jeton4 = randomBytes(12).toString('hex');
    psql(primaire(), `INSERT INTO preuve_dat03 VALUES (4, '${jeton4}')`);
    expect(psql(primaire(), 'SELECT valeur FROM preuve_dat03 WHERE id = 4')).toBe(jeton4);
  }, 1_800_000);

  it('DAT-03 et INV-04 : primaire tué sous écritures — aucune écriture confirmée n’est perdue', async () => {
    const p0 = primaire();
    psql(p0, 'CREATE TABLE IF NOT EXISTS preuve_inv04 (id serial primary key, jeton text not null)');
    const confirmees: string[] = [];
    // Drapeau porté par un objet : l'analyse de flux croirait sinon qu'une variable simple ne change
    // jamais, puisqu'elle n'est modifiée qu'en dehors de la boucle.
    const etat = { arret: false };
    // Écritures en continu : chaque jeton n'est retenu QUE si le serveur a confirmé la transaction.
    const ecrivain = (async () => {
      while (!etat.arret) {
        const jeton = randomBytes(8).toString('hex');
        const r = psqlEssai(primaire(), `INSERT INTO preuve_inv04 (jeton) VALUES ('${jeton}')`, { secondes: 10 });
        if (r.statut === 0) confirmees.push(jeton);
        await new Promise((ok) => setTimeout(ok, 50));
      }
    })();
    await new Promise((ok) => setTimeout(ok, 5000));
    kubectl('-n', NS, 'delete', 'pod', p0, '--grace-period=0', '--force', '--wait=false');
    await attendre('nouveau primaire', 300, () => {
      const p = primaire();
      return p !== '' && p !== p0;
    });
    await new Promise((ok) => setTimeout(ok, 5000));
    etat.arret = true;
    await ecrivain;
    expect(confirmees.length, 'aucune écriture confirmée pendant l’essai').toBeGreaterThan(5);
    const relues = psql(primaire(), 'SELECT jeton FROM preuve_inv04')
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean);
    const perdues = confirmees.filter((j) => !relues.includes(j));
    expect(perdues, 'des écritures confirmées ont disparu après la perte du primaire').toEqual([]);
    await attendre('3 instances prêtes', 450, () => prets() === 3);
  }, 1_800_000);
});
