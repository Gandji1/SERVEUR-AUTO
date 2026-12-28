/**
 * T3-01 (CLU-05) — la configuration de la garde de maintenance vient de l'ENVIRONNEMENT, en échec fermé : absente,
 * aucune garde (vidange et retrait refusés par le plan de contrôle) ; à moitié posée ou invalide, le démarrage est
 * refusé en nommant la variable. La lecture de la grappe par kubectl est éprouvée par tests/infra/maintenance-kubectl.test.ts
 * et, câblée dans demarrer(), par tests/integration/noeuds-cablage.test.ts.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// Profil `dev` : la liste vide de groupes n'est admise qu'au banc (S4-5, voir plus bas).
const complet = {
  SOUVERAIN_PROFIL: 'dev',
  SOUVERAIN_MAINTENANCE_KUBECTL: faux,
  SOUVERAIN_MAINTENANCE_STATEFULSETS: '[]',
};
const requisesMaintenance = Object.keys(complet).filter((k) => k.startsWith('SOUVERAIN_MAINTENANCE_'));

describe('CLU-05 — configuration de la garde de maintenance (échec fermé)', () => {
  it('CLU-05 : aucune variable SOUVERAIN_MAINTENANCE_* → aucune garde (vidange et retrait refusés en aval)', () => {
    expect(maintenanceDeLEnvironnement({ SOUVERAIN_PROFIL: 'dev' })).toBeUndefined();
    expect(maintenanceDeLEnvironnement({ SOUVERAIN_MAINTENANCE_KUBECTL: '' })).toBeUndefined();
  });

  it('CLU-05 : configuration complète → une garde ; à moitié posée → refus qui nomme la variable manquante', () => {
    expect(maintenanceDeLEnvironnement(complet)).toBeDefined();
    for (const nom of requisesMaintenance) {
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
      // S4-4 : un nom ne peut pas commencer par un tiret (une option de kubectl, jamais un nom).
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', '[{"famille":"garage","namespace":"-objets","nom":"garage"}]'],
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', '[{"famille":"garage","namespace":"objets","nom":"--all"}]'],
      ['SOUVERAIN_MAINTENANCE_STATEFULSETS', '[{"famille":"garage","namespace":"objets","nom":".garage"}]'],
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

  it('CLU-05 (S4-5) : en profil prod (ou sans profil), SOUVERAIN_MAINTENANCE_STATEFULSETS=[] est refusé — un groupe oublié serait absent du quorum', () => {
    const prod = { ...complet, SOUVERAIN_PROFIL: 'prod' };
    expect(() => maintenanceDeLEnvironnement(prod)).toThrow('SOUVERAIN_MAINTENANCE_STATEFULSETS');
    const sansProfil = Object.fromEntries(Object.entries(complet).filter(([k]) => k !== 'SOUVERAIN_PROFIL')); // défaut : prod (principal.ts)
    expect(() => maintenanceDeLEnvironnement(sansProfil)).toThrow('SOUVERAIN_MAINTENANCE_STATEFULSETS');
    // Une liste non vide reste admise en prod ; la liste vide reste admise au banc.
    expect(
      maintenanceDeLEnvironnement({
        ...prod,
        SOUVERAIN_MAINTENANCE_STATEFULSETS: '[{"famille":"garage","namespace":"objets","nom":"garage"}]',
      }),
    ).toBeDefined();
    expect(maintenanceDeLEnvironnement(complet)).toBeDefined();
  });

  it('CLU-05 (S3-2) : kubectl ne reçoit AUCUN secret de l’environnement du plan de contrôle (liste blanche : PATH, KUBECONFIG, HOME)', async () => {
    const sortie = join(dossier, 'env.txt');
    const espion = join(dossier, 'kubectl-env');
    writeFileSync(espion, `#!/bin/sh\nenv > '${sortie}'\necho '{}'\n`);
    chmodSync(espion, 0o755);
    const secrets = {
      SOUVERAIN_PG_APP: 'postgres://app:mot-de-passe-app@bd/souverain',
      SOUVERAIN_PG_MIGRATION: 'postgres://mig:mot-de-passe-mig@bd/souverain',
      SOUVERAIN_VALKEY: 'redis://:mot-de-passe-valkey@cache',
      KUBECONFIG: '/etc/kube/config',
    };
    const avant = { ...process.env };
    Object.assign(process.env, secrets);
    try {
      await executerKubectl(espion)(['get', 'nodes']);
    } finally {
      for (const k of Object.keys(secrets)) Reflect.deleteProperty(process.env, k);
      Object.assign(process.env, Object.fromEntries(Object.entries(avant).filter(([k]) => k in secrets)));
    }
    const vu = readFileSync(sortie, 'utf8');
    expect(vu).not.toMatch(/SOUVERAIN_/);
    expect(vu).not.toMatch(/mot-de-passe/);
    expect(vu).toMatch(/^PATH=/m); // le nécessaire reste transmis
    expect(vu).toMatch(/^KUBECONFIG=\/etc\/kube\/config$/m);
  });
});
