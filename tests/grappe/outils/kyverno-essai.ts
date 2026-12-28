import { execFileSync, spawnSync } from 'node:child_process';
import type { ZotTls } from './registre-tls.js';

/**
 * Configuration de l'admission Kyverno (SEC-11) pour un essai de grappe qui déploie de VRAIS pods de locataires :
 * Kyverno vérifie la signature de chaque image en interrogeant le registre en TLS. Il lui faut donc (1) l'autorité
 * du registre d'essai (ConfigMap kyverno/souverain-ca-interne) et (2) la clé publique de signature (emplacement
 * `cle-1` de kube-system/souverain-cles-cosign). Les valeurs précédentes sont rendues par la fonction de retour ;
 * rien d'autre n'est touché. Les essais de grappe s'exécutent l'un après l'autre (verrou /tmp/grappe.lock).
 */
export function configurerKyverno(grappe: string, zot: ZotTls, clePublique: string): () => void {
  const kubectl = (...a: string[]): string =>
    execFileSync('docker', ['exec', `k3d-${grappe}-server-1`, 'kubectl', ...a], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  const lire = (ns: string, cm: string, cle: string): string =>
    spawnSync(
      'docker',
      [
        'exec',
        `k3d-${grappe}-server-1`,
        'kubectl',
        '-n',
        ns,
        'get',
        'configmap',
        cm,
        '-o',
        `jsonpath={.data.${cle.replaceAll('.', '\\.')}}`,
      ],
      { encoding: 'utf8' },
    ).stdout.trim();
  const poser = (ns: string, cm: string, cle: string, valeur: string): void => {
    kubectl('-n', ns, 'patch', 'configmap', cm, '--type', 'merge', '-p', JSON.stringify({ data: { [cle]: valeur } }));
  };
  const attendre = (): void => {
    for (const d of ['kyverno-admission-controller', 'kyverno-reports-controller'])
      kubectl('-n', 'kyverno', 'rollout', 'status', `deployment/${d}`, '--timeout=300s');
  };
  const caAvant = lire('kyverno', 'souverain-ca-interne', 'ca.crt');
  const cleAvant = lire('kube-system', 'souverain-cles-cosign', 'cle-1');
  if (caAvant !== zot.ca.trim()) {
    poser('kyverno', 'souverain-ca-interne', 'ca.crt', zot.ca);
    // La racine est lue au premier usage : les contrôleurs repartent pour la prendre en compte.
    kubectl(
      '-n',
      'kyverno',
      'rollout',
      'restart',
      'deployment/kyverno-admission-controller',
      'deployment/kyverno-reports-controller',
    );
  }
  attendre();
  poser('kube-system', 'souverain-cles-cosign', 'cle-1', clePublique);
  return () => {
    // L'autorité reste celle du dernier essai (le prochain la remplace s'il en a une autre) ; la clé est rendue.
    spawnSync('docker', [
      'exec',
      `k3d-${grappe}-server-1`,
      'kubectl',
      '-n',
      'kube-system',
      'patch',
      'configmap',
      'souverain-cles-cosign',
      '--type',
      'merge',
      '-p',
      JSON.stringify({ data: { 'cle-1': cleAvant } }),
    ]);
  };
}
