/**
 * Rôles de données contre une VRAIE grappe Kubernetes (la grappe d'essai partagée « souverain-grappe-essai », k3d) —
 * ENG-08 (rejouable), DAT-01 (PostgreSQL : rôles du plan de contrôle, durabilité synchrone), CLU-09 (instances sur des nœuds
 * distincts), INV-06 (CloudNativePG seul réplique les bases), ENG-07 (sans grappe saine : « non vérifié », jamais un faux succès).
 *
 * Règles d'usage de la grappe partagée : verrou /tmp/grappe.lock, ressources préfixées « h32 », nettoyées à la fin, la grappe
 * n'est jamais arrêtée ni recréée. L'essai exige 4 nœuds Ready (SOUVERAIN_GRAPPE_MIN le baisse pour un essai ponctuel : à dire).
 * Ce que ces essais NE prouvent PAS : Longhorn (iSCSI absent des conteneurs k3d), Garage et Galera sur Kubernetes (images non
 * tirées ici), le basculement sur panne de machine réelle (T3-02, T3-04, T3-09), la reconstruction après perte (T3-09).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const GRAPPE = process.env['SOUVERAIN_GRAPPE_ESSAI'] ?? 'k3d-souverain-grappe-essai';
const MIN = Number(process.env['SOUVERAIN_GRAPPE_MIN'] ?? '4');
const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});

function kubectlDisponible(): { exec: string; prets: string[] } | null {
  if (spawnSync('docker', ['info'], { encoding: 'utf8' }).status !== 0) return null;
  for (const s of ['server-0', 'server-1', 'server-2']) {
    const r = spawnSync(
      'docker',
      [
        'exec',
        `${GRAPPE}-${s}`,
        'kubectl',
        'get',
        'nodes',
        '-o',
        'jsonpath={range .items[*]}{.metadata.name}={.status.conditions[?(@.type=="Ready")].status}{"\\n"}{end}',
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    if (r.status === 0) {
      const prets = r.stdout
        .split('\n')
        .filter((l) => l.endsWith('=True'))
        .map((l) => l.split('=')[0] as string);
      return { exec: `${GRAPPE}-${s}`, prets };
    }
  }
  return null;
}
const g = kubectlDisponible();
const saine = g !== null && g.prets.length >= MIN;

describe.skipIf(!saine)(
  'DAT-01 / CLU-09 / ENG-08 — rôles PostgreSQL du plan de contrôle posés par l’installateur sur un vrai CloudNativePG',
  () => {
    it('grappe à 2 instances sur 2 nœuds étiquetés (zones distinctes) : rôles posés, rejoués sans effet, attributs conformes ; nettoyage', () => {
      const noeuds = (g?.prets ?? []).filter((n) => n.includes('server') || n.includes('agent')).slice(0, 2);
      expect(noeuds.length).toBe(2);
      const dir = mkdtempSync(join(tmpdir(), 'h32-grappe-'));
      dossiers.push(dir);
      const kc = join(dir, 'kubectl');
      writeFileSync(kc, `#!/bin/sh\nexec docker exec -i ${g?.exec as string} kubectl "$@"\n`);
      chmodSync(kc, 0o755);
      const script = `
set -euo pipefail
export INSTALL_DIR=${R}/infra/installation SOUVERAIN_RACINE=${dir}/racine SOUVERAIN_KUBECTL=${kc} SIMULER=0 FORCER=0
. "$INSTALL_DIR/lib/commun.sh"; . "$INSTALL_DIR/lib/donnees.sh"; . "$INSTALL_DIR/roles/plateforme.sh"
NS=h32-pg-${String(process.pid)}
N1=${noeuds[0] as string}; N2=${noeuds[1] as string}
nettoyer() { kc delete namespace $NS --ignore-not-found --wait=false >/dev/null 2>&1 || true; for n in $N1 $N2; do kc label node $n souverain.internal/donnees-postgres- >/dev/null 2>&1 || true; done; }
trap nettoyer EXIT
INV_PORTEURS_POSTGRES="$N1=zone-a $N2=zone-b"; INV_POSTGRES_INSTANCES=2
for n in $N1 $N2; do kc label node $n --overwrite souverain.internal/donnees-postgres=true >/dev/null; done
secret_local pg-migration 24 hex >/dev/null; secret_local pg-app 24 hex >/dev/null
kc create namespace $NS >/dev/null
plateforme_cluster | sed "s/namespace: souverain-controle/namespace: $NS/" | kc apply -f - >/dev/null
kc -n $NS wait --for=condition=Ready cluster/souverain-controle-pg --timeout=420s >/dev/null
plateforme_poser_roles $NS souverain-controle-pg; echo "POSE-1=ok"
plateforme_poser_roles $NS souverain-controle-pg; echo "POSE-2=ok"
pod=$(kc -n $NS get pod -l cnpg.io/cluster=souverain-controle-pg,cnpg.io/instanceRole=primary -o name | head -1)
kc -n $NS exec -i "$pod" -c postgres -- psql -U postgres -d app -At -F, -c "select rolname,rolcanlogin,rolcreaterole,rolsuper,rolinherit,rolbypassrls from pg_roles where rolname like 'souverain_%' order by 1" | sed 's/^/ROLE /'
kc -n $NS exec -i "$pod" -c postgres -- psql -U postgres -d app -At -c "select 'PROPRIETAIRE ' || pg_catalog.pg_get_userbyid(datdba) from pg_database where datname='app'"
kc -n $NS get pod -l cnpg.io/cluster=souverain-controle-pg -o jsonpath='{range .items[*]}NOEUD {.spec.nodeName}{"\\n"}{end}'
`;
      const r = spawnSync('flock', ['-w', '900', '/tmp/grappe.lock', 'bash', '-c', script], {
        encoding: 'utf8',
        timeout: 1_000_000,
      });
      const sortie = r.stdout + r.stderr;
      expect(r.status, sortie).toBe(0);
      expect(sortie).toContain('POSE-1=ok');
      expect(sortie).toContain('POSE-2=ok');
      expect(sortie).toContain('ROLE souverain_app,t,f,f,f,f');
      expect(sortie).toContain('ROLE souverain_migration,t,t,f,t,f');
      expect(sortie).toContain('PROPRIETAIRE souverain_migration');
      const places = sortie
        .split('\n')
        .filter((l) => l.startsWith('NOEUD '))
        .map((l) => l.slice(6))
        .sort();
      expect(places).toEqual([...noeuds].sort());
      // Le nettoyage a retiré l'étiquette des nœuds.
      const etiq = spawnSync(
        'docker',
        [
          'exec',
          g?.exec as string,
          'kubectl',
          'get',
          'nodes',
          '-l',
          'souverain.internal/donnees-postgres=true',
          '-o',
          'name',
        ],
        { encoding: 'utf8' },
      );
      expect(etiq.stdout.trim()).toBe('');
    }, 1_100_000);

    it('le manifeste rendu de la grappe mutualisée est accepté par l’API de la grappe (dry-run serveur : CRD de CloudNativePG)', () => {
      const rendu = spawnSync(
        'python3',
        ['-I', `${R}/infra/installation/lib/rendu.py`, 'postgres', '--repliques', '3', '--volume', '100Gi'],
        {
          input: readFileSync(`${R}/infra/platform/cnpg/grappe-mutualisee.yaml`, 'utf8'),
          encoding: 'utf8',
        },
      );
      expect(rendu.status, rendu.stderr).toBe(0);
      const ns = `h32-dry-${String(process.pid)}`;
      const dir = mkdtempSync(join(tmpdir(), 'h32-dry-'));
      dossiers.push(dir);
      writeFileSync(join(dir, 'm.yaml'), rendu.stdout.replace(/namespace: donnees/g, `namespace: ${ns}`));
      const k = `docker exec -i ${g?.exec as string} kubectl`;
      const r = spawnSync(
        'flock',
        [
          '-w',
          '300',
          '/tmp/grappe.lock',
          'bash',
          '-c',
          `trap '${k} delete namespace ${ns} --ignore-not-found --wait=false >/dev/null 2>&1' EXIT; ${k} create namespace ${ns} >/dev/null && ${k} apply --dry-run=server -f - <${dir}/m.yaml`,
        ],
        { encoding: 'utf8', timeout: 120_000 },
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/cluster\.postgresql\.cnpg\.io\/pg-mutualisee-1 created \(server dry run\)/);
    });
  },
);

describe.skipIf(saine)('ENG-07 — grappe d’essai non saine : « non vérifié », jamais déclaré réussi', () => {
  it('constate l’état de la grappe et l’écrit', () => {
    const etat =
      g === null ? 'grappe injoignable' : `${String(g.prets.length)} nœud(s) Ready pour ${String(MIN)} exigés`;
    expect(etat.length).toBeGreaterThan(0);
    process.stderr.write(`installation-grappe : NON VÉRIFIÉ (${etat})\n`);
  });
});
