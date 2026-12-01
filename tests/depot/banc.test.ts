/** T0-03 — banc P0 décrit en code (ENG-08). Exécution réelle : NON VÉRIFIÉE ici (pas de KVM) ; voir docs/suivi/L0.md. */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const R = new URL('../..', import.meta.url).pathname;

describe('ENG-08 — infrastructure du banc décrite en code', () => {
  it.each(['lab/banc/p0.sh', 'lab/prototypes/cnpg/bascule.sh'])(
    'ENG-08 : %s est un script bash syntaxiquement valide',
    (s) => {
      expect(spawnSync('bash', ['-n', `${R}${s}`]).status).toBe(0);
    },
  );

  it('ENG-08 : le banc reproduit les rôles de P1 (3 polyvalents, 2 socles, sauvegarde, observateur) avec TPM et démarrage sécurisé', () => {
    const s = readFileSync(`${R}lab/banc/p0.sh`, 'utf8');
    for (const m of ['poly-1', 'poly-2', 'poly-3', 'socle-1', 'socle-2', 'sauvegarde', 'observateur'])
      expect(s).toContain(`"${m}:`);
    expect(s).toContain('--tpm');
    expect(s).toContain('loader_secure=yes');
    expect(s).toMatch(/sha256sum -c/);
  });

  it('CLU-14 et E-34 : configuration k3s de référence — 200 pods, /23, double pile, éviction ≤ 60 s, secrets chiffrés', () => {
    const c = parse(readFileSync(`${R}lab/banc/k3s-config.yaml`, 'utf8')) as Record<string, unknown>;
    expect(c['kubelet-arg']).toContain('max-pods=200');
    // Masques par nœud : arguments du gestionnaire de contrôleurs ; k3s ignore une clé de premier niveau inconnue.
    expect(c['kube-controller-manager-arg']).toEqual(
      expect.arrayContaining(['node-cidr-mask-size-ipv4=23', 'node-cidr-mask-size-ipv6=64']),
    );
    expect(Object.keys(c).filter((k) => k.startsWith('node-cidr'))).toEqual([]);
    expect(String(c['cluster-cidr'])).toContain('fd42::/56');
    expect(c['secrets-encryption']).toBe(true);
    expect(c['flannel-backend']).toBe('wireguard-native');
    expect(c['kube-apiserver-arg']).toEqual(expect.arrayContaining(['default-unreachable-toleration-seconds=60']));
  });

  it('CLU-14, E-20 et E-34 : configuration des agents — 200 pods, jeton propre au nœud, adresse virtuelle', () => {
    const c = parse(readFileSync(`${R}lab/banc/k3s-agent-config.yaml`, 'utf8')) as Record<string, unknown>;
    expect(c['kubelet-arg']).toContain('max-pods=200');
    expect(c['token-file']).toBe('/etc/rancher/k3s/token');
    expect(c['server']).toBe('https://10.60.0.10:6443');
  });

  it('DAT-03 : la grappe PostgreSQL de référence impose une réplique synchrone confirmée et l’anti-affinité stricte', () => {
    const g = parse(readFileSync(`${R}infra/platform/cnpg/grappe-mutualisee.yaml`, 'utf8')) as {
      spec: {
        instances: number;
        postgresql: { synchronous: Record<string, unknown> };
        affinity: Record<string, unknown>;
      };
    };
    expect(g.spec.instances).toBe(3);
    expect(g.spec.postgresql.synchronous).toEqual({ method: 'any', number: 1, dataDurability: 'required' });
    expect(g.spec.affinity['podAntiAffinityType']).toBe('required');
  });

  it('AUT-13 : le manifeste de l’opérateur est archivé dans le dépôt avec son empreinte', () => {
    const attendu = readFileSync(`${R}infra/platform/cnpg/cnpg-1.30.2.yaml.sha256`, 'utf8').split(' ')[0];
    const r = spawnSync('sha256sum', [`${R}infra/platform/cnpg/cnpg-1.30.2.yaml`], { encoding: 'utf8' });
    expect(r.stdout.split(' ')[0]).toBe(attendu);
  });
});
