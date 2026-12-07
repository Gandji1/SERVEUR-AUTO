/**
 * T2-06 — DAT-02 : une grappe PostgreSQL DÉDIÉE (modèle infra/platform/cnpg/grappe-dediee.yaml) est réellement
 * instanciée sur la grappe simulée : trois instances sur trois nœuds, une seule base d'application, la même
 * garantie de durabilité que la grappe mutualisée.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const NOM = 'souverain-grappe-essai';
const NS = 'donnees';
const APP = 'oressai';
const GRAPPE = `pg-dediee-${APP}`;
const docker = (...a: string[]): string =>
  execFileSync('docker', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const kubectl = (...a: string[]): string => docker('exec', `k3d-${NOM}-server-1`, 'kubectl', ...a);
const attendre = async (quoi: string, essais: number, cond: () => boolean): Promise<void> => {
  for (let i = 0; i < essais; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`délai dépassé : ${quoi}`);
};
interface Pod {
  metadata: { name: string; labels: Record<string, string> };
  spec: { nodeName: string };
}
const instances = (): Pod[] =>
  (JSON.parse(kubectl('-n', NS, 'get', 'pods', '-l', `cnpg.io/cluster=${GRAPPE}`, '-o', 'json')) as { items: Pod[] })
    .items;
const primaire = (): string => {
  const p = instances().find((x) => x.metadata.labels['cnpg.io/instanceRole'] === 'primary');
  if (p === undefined) throw new Error('aucun primaire');
  return p.metadata.name;
};
const prets = (): number => {
  try {
    return (
      (
        JSON.parse(kubectl('-n', NS, 'get', 'cluster', GRAPPE, '-o', 'json')) as {
          status?: { readyInstances?: number };
        }
      ).status?.readyInstances ?? 0
    );
  } catch {
    return 0;
  }
};
const psql = (pod: string, sql: string): string =>
  docker(
    'exec',
    `k3d-${NOM}-server-1`,
    'kubectl',
    '-n',
    NS,
    'exec',
    pod,
    '-c',
    'postgres',
    '--',
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
    '-d',
    APP,
    '-t',
    '-A',
    '-c',
    sql,
  );

beforeAll(async () => {
  execFileSync(join(R, 'infra/grappe/simulation.sh'), ['creer'], { stdio: 'ignore', timeout: 900_000 });
  execFileSync(join(R, 'infra/platform/cnpg/simulation.sh'), ['installer'], { stdio: 'pipe', timeout: 900_000 });
  try {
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
  // Le modèle est rempli comme le fera le moteur de déploiement (T2-11) : @APP@ et @TAILLE@.
  const manifeste = readFileSync(join(R, 'infra/platform/cnpg/grappe-dediee.yaml'), 'utf8')
    .replaceAll('@APP@', APP)
    .replaceAll('@TAILLE@', '1Gi');
  expect(manifeste).not.toMatch(/@[A-Z]+@/);
  execFileSync('docker', ['exec', '-i', `k3d-${NOM}-server-1`, 'kubectl', 'apply', '-f', '-'], { input: manifeste });
  await attendre('3 instances prêtes', 450, () => prets() === 3);
}, 2_400_000);

afterAll(() => {
  try {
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

describe('T2-06 — grappe PostgreSQL dédiée (DAT-02)', () => {
  it('DAT-02 : trois instances sur trois nœuds distincts, avec la base et le propriétaire de l’application', () => {
    const pods = instances();
    expect(pods).toHaveLength(3);
    expect(new Set(pods.map((p) => p.spec.nodeName)).size).toBe(3);
    expect(
      psql(primaire(), `SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_database WHERE datname = '${APP}'`),
    ).toBe(APP);
  }, 120_000);

  it('DAT-02 : aucune autre base d’application à côté — la séparation est une machine à part', () => {
    const bases = psql(
      primaire(),
      "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname NOT IN ('postgres') ORDER BY 1",
    )
      .split('\n')
      .filter((l) => l !== '');
    expect(bases).toEqual([APP]);
  }, 120_000);

  it('DAT-02 et DAT-03 : la même garantie de durabilité que la grappe mutualisée', () => {
    expect(psql(primaire(), 'SHOW synchronous_standby_names')).toMatch(/ANY 1/);
    expect(psql(primaire(), 'SHOW password_encryption')).toBe('scram-sha-256');
  }, 120_000);
});
