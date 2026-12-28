/**
 * T3-01 (CLU-05) — la configuration de la garde de maintenance vient de l'ENVIRONNEMENT, en échec fermé : absente,
 * aucune garde (vidange et retrait refusés par le plan de contrôle) ; à moitié posée ou invalide, le démarrage est
 * refusé en nommant la variable. La lecture de la grappe par kubectl est éprouvée par tests/infra/maintenance-kubectl.test.ts
 * et, câblée dans demarrer(), par tests/integration/noeuds-cablage.test.ts.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { executerKubectl, maintenanceDeLEnvironnement } from '../../apps/api/src/infra/maintenance-env.js';

const dossier = mkdtempSync(join(tmpdir(), 'maintenance-env-'));
const faux = join(dossier, 'kubectl');
writeFileSync(faux, '#!/bin/sh\nif [ "$1" = "echec" ]; then echo "boum" >&2; exit 3; fi\necho "args: $*"\n');
chmodSync(faux, 0o755);
afterAll(() => {
  rmSync(dossier, { recursive: true, force: true });
});

const complet = { SOUVERAIN_MAINTENANCE_KUBECTL: faux, SOUVERAIN_MAINTENANCE_STATEFULSETS: '[]' };

describe('CLU-05 — configuration de la garde de maintenance (échec fermé)', () => {
  it('CLU-05 : aucune variable SOUVERAIN_MAINTENANCE_* → aucune garde (vidange et retrait refusés en aval)', () => {
    expect(maintenanceDeLEnvironnement({ SOUVERAIN_PROFIL: 'dev' })).toBeUndefined();
    expect(maintenanceDeLEnvironnement({ SOUVERAIN_MAINTENANCE_KUBECTL: '' })).toBeUndefined();
  });

  it('CLU-05 : configuration complète → une garde ; à moitié posée → refus qui nomme la variable manquante', () => {
    expect(maintenanceDeLEnvironnement(complet)).toBeDefined();
    for (const nom of Object.keys(complet)) {
      const reste = Object.fromEntries(Object.entries(complet).filter(([k]) => k !== nom));
      expect(() => maintenanceDeLEnvironnement(reste), nom).toThrow(nom);
    }
  });

  it('CLU-05 : valeurs invalides refusées en nommant la variable (chemin relatif, JSON, famille, nom)', () => {
    const invalides: [string, string][] = [
      ['SOUVERAIN_MAINTENANCE_KUBECTL', 'kubectl'],
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', 'pas du json'],
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', '{}'],
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', '[{"famille":"etcd","namespace":"a","nom":"b"}]'],
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', '[{"famille":"garage","namespace":"a b","nom":"b"}]'],
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', '[{"famille":"garage","namespace":"objets"}]'],
    ];
    for (const [nom, v] of invalides)
      expect(() => maintenanceDeLEnvironnement({ ...complet, [nom]: v }), `${nom}=${v}`).toThrow(nom);
    expect(
      maintenanceDeLEnvironnement({
        ...complet,
        SOUVERAIN_MAINTENANCE_STATEFULSETS: '[{"famille":"garage","namespace":"objets","nom":"garage"}]',
      }),
    ).toBeDefined();
  });

  it('CLU-05 : kubectl est lancé sans shell (arguments non interprétés) ; un échec remonte en erreur', async () => {
    const k = executerKubectl(faux);
    expect(await k(['get', 'nodes; touch /tmp/pwn'])).toBe('args: get nodes; touch /tmp/pwn\n');
    await expect(k(['echec'])).rejects.toThrow('boum');
  });
});
