/**
 * T3-01 — outil d'aide à la décision (lecture seule) : un refus de vidange se lit dans le code de sortie et le
 * texte (CLU-05) ; le plan de mise à jour suit les domaines de panne (CLU-06). kubectl est remplacé par un script
 * qui sert l'état d'une grappe d'essai ; l'outil n'écrit jamais.
 */
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lancer } from '../../apps/api/src/outils/maintenance-noeuds.js';

const noeud = (nom: string, serveur: boolean, pret: boolean, zone: string) => ({
  metadata: {
    name: nom,
    labels: { ...(serveur ? { 'node-role.kubernetes.io/etcd': 'true' } : {}), 'topology.kubernetes.io/zone': zone },
  },
  status: {
    allocatable: { memory: '64Gi', cpu: '8' },
    conditions: [{ type: 'Ready', status: pret ? 'True' : 'False' }],
  },
});
function kubectlFactice(s3Pret: boolean): string {
  const d = mkdtempSync(join(tmpdir(), 'h3-kubectl-'));
  const sortie: Record<string, unknown> = {
    nodes: {
      items: [
        noeud('s1', true, true, 'z1'),
        noeud('s2', true, true, 'z1'),
        noeud('s3', true, s3Pret, 'z1'),
        noeud('a1', false, true, 'z2'),
      ],
    },
    pods: { items: [] },
  };
  const f = join(d, 'kubectl');
  writeFileSync(
    f,
    `#!/bin/sh\ncase "$*" in\n  "get nodes -o json") cat <<'EOF'\n${JSON.stringify(sortie['nodes'])}\nEOF\n;;\n  "get pods -A -o json") echo '{"items":[]}' ;;\n  *) echo "the server doesn't have a resource type" >&2; exit 1 ;;\nesac\n`,
  );
  chmodSync(f, 0o755);
  return f;
}
const lire = async (k: string, ...a: string[]): Promise<{ code: number; texte: string }> => {
  let texte = '';
  const code = await lancer({ KUBECTL: k }, a, (t) => (texte += t));
  return { code, texte };
};

describe('CLU-05 et CLU-06 — outil de décision en lecture seule', () => {
  it('CLU-05 : état sain — vidange d’un serveur permise (code 0)', async () => {
    const k = kubectlFactice(true);
    expect(await lire(k, 'evaluer', 's1', 'vidange')).toEqual({ code: 0, texte: 'permis\n' });
    expect((await lire(k, 'etat')).code).toBe(0);
  });

  it('CLU-05 : un autre serveur perdu — vidange refusée (code 1) avec la cause lisible', async () => {
    const k = kubectlFactice(false);
    const r = await lire(k, 'evaluer', 's1', 'vidange');
    expect(r.code).toBe(1);
    expect(r.texte).toContain('REFUSÉ QUORUM_ETCD');
    expect((await lire(k, 'etat')).code).toBe(1);
  });

  it('CLU-06 : le plan met à jour le domaine des serveurs d’abord, un nœud à la fois', async () => {
    const r = await lire(kubectlFactice(true), 'plan');
    expect(r.texte).toBe('z1\ts1\nz1\ts2\nz1\ts3\nz2\ta1\n');
  });

  it('CLU-05 : retrait d’un nœud sans réplique ; usage affiché si la commande est inconnue (code 2)', async () => {
    const k = kubectlFactice(true);
    expect(await lire(k, 'reconstruit', 'a1')).toEqual({ code: 0, texte: 'reconstruites\n' });
    expect((await lire(k, 'inconnu')).code).toBe(2);
  });
});
