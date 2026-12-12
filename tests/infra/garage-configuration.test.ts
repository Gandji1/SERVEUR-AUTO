/**
 * T2-08 — configuration de Garage (E-17, DAT-09) : contrôle statique du manifeste. Le comportement sur Garage
 * réel (écoute effective, instances, quorum) est éprouvé par tests/grappe/objets.test.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';

const R = new URL('../../', import.meta.url).pathname;
type Doc = Record<string, unknown>;
const docs = parseAllDocuments(readFileSync(join(R, 'infra/platform/garage/grappe-objets.yaml'), 'utf8')).map(
  (d) => d.toJSON() as Doc,
);
const configMap = docs.find((d) => d['kind'] === 'ConfigMap') as { data: Record<string, string> };
const service = docs.find((d) => d['kind'] === 'Service') as { spec: { ports: { name: string }[] } };
// Les commentaires sont écartés : seul le réglage effectif compte.
const toml = (configMap.data['garage.toml'] ?? '').replace(/^\s*#.*$/gm, '');

describe('DAT-09 / E-17 — configuration de Garage', () => {
  it('DAT-09 : métadonnées et données synchronisées sur disque avant acquittement (E-17 §2)', () => {
    expect(toml).toMatch(/^\s*metadata_fsync = true$/m);
    expect(toml).toMatch(/^\s*data_fsync = true$/m);
  });

  it('DAT-09 : l’API d’administration n’écoute que sur la boucle locale et n’est pas dans le Service (E-17 §1)', () => {
    expect(toml).toMatch(/\[admin\]\s*\n\s*api_bind_addr = "127\.0\.0\.1:3903"/);
    expect(toml).not.toContain('[::]');
    expect(service.spec.ports.map((p) => p.name).sort()).toEqual(['rpc', 's3']);
  });
});
