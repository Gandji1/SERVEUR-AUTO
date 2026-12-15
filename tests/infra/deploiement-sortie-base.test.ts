/**
 * APP-12 (réseau fermé, seules les connexions déclarées sont ouvertes) — la NetworkPolicy « sortie-base » d'une
 * application ouvre le port de SA base, vers les SEULS pods qui l'exposent, jamais vers tout l'espace de données.
 * Essai sans grappe : le moteur de déploiement fabrique les objets, on lit le sélecteur.
 */
import { describe, expect, it } from 'vitest';
import type { Manifeste } from '@souverainnet/contracts';
import { BASES_PAR_DEFAUT, objetsCharge } from '../../apps/api/src/domaine/deploiement.js';

const IMAGE = `registre.souverain.internal:5000/org/site@sha256:${'a'.repeat(64)}`;
const manifeste = (moteur: string | undefined): Manifeste =>
  ({
    apiVersion: 'souverain/v1',
    kind: 'Application',
    metadata: { name: 'essai', organization: 'org' },
    spec: {
      domain: 'essai.exemple',
      template: 'web',
      class: 'argent',
      region: 'mere',
      source: { image: IMAGE },
      port: 8080,
      resources: { limits: { cpu: '100m', memory: '64Mi' } },
      health: { readiness: '/ok', liveness: '/ok' },
      services: moteur === undefined ? {} : { database: { engine: moteur } },
    },
  }) as unknown as Manifeste;

interface Regle {
  to: { namespaceSelector?: unknown; podSelector?: { matchLabels?: Record<string, string> } }[];
  ports: { port: number }[];
}
const sortie = (moteur: string | undefined): Regle[] | undefined => {
  const p = objetsCharge('essai', manifeste(moteur), IMAGE).find(
    (o) => o.kind === 'NetworkPolicy' && (o.metadata as { name: string }).name === 'sortie-base',
  );
  return (p?.['spec'] as { egress: Regle[] } | undefined)?.egress;
};

describe('APP-12 — sortie-base resserrée aux pods de la base', () => {
  it.each([
    ['postgresql', 'cnpg.io/poolerName', 'pg-mutualisee-1-pooler-rw', 5432],
    ['mariadb', 'app.kubernetes.io/instance', 'mariadb-mutualisee', 3306],
  ])('APP-12 : %s — espace ET pods désignés, un seul port', (moteur, cle, valeur, port) => {
    const e = sortie(moteur);
    expect(e).toHaveLength(1);
    expect(e?.[0]?.ports).toEqual([{ protocol: 'TCP', port }]);
    expect(e?.[0]?.to).toHaveLength(1);
    const dest = e?.[0]?.to[0];
    expect(dest?.namespaceSelector).toEqual({
      matchLabels: { 'kubernetes.io/metadata.name': BASES_PAR_DEFAUT[moteur]?.espace },
    });
    // Sans podSelector non vide, la règle ouvrirait le port à tout l'espace de données.
    expect(dest?.podSelector?.matchLabels).toEqual({ [cle]: valeur });
  });

  it('APP-12 : une application sans base n’ouvre aucune sortie', () => {
    expect(sortie(undefined)).toBeUndefined();
  });
});
