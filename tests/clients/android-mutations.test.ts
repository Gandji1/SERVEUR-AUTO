/**
 * Mutations du noyau Android (clients/android/outils/mutations-android.sh) : douze règles sont cassées une à une dans une
 * COPIE du module Kotlin ; chacune doit faire échouer au moins un essai `gradle :noyau:test` (ENG-07 : la preuve de
 * détection est exécutée, non déclarée). Le dépôt n'est jamais modifié : les sources visées sont relues avant et après.
 *
 * Règles couvertes : CLI-28 (ordre de la chaîne de repli), CLI-21 (une seule passerelle), CLI-12 (signature non vérifiée,
 * retour en arrière, Ed25519 de repli), CLI-19 et CLI-26 (décision sans consentement), INV-02 (repli sur le résolveur du
 * système), CLI-01 et CLI-14 (proxy borné), AUT-16 (deux bureaux identiques), CLI-05 (nom douteux).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RACINE } from './outils/agent.js';

const ANDROID = join(RACINE, 'clients/android');
const VISES = ['Repli.kt', 'Configuration.kt', 'Politique.kt', 'Proxy.kt', 'Signature.kt'].map((f) =>
  join(ANDROID, 'noyau/src/main/kotlin/net/souverain/client', f),
);

describe('CLI-28 CLI-21 CLI-12 CLI-19 CLI-14 INV-02 : mutations du noyau Android détectées', () => {
  it("chaque mutation fait échouer un essai, aucune ne survit, le code est restauré à l'identique", () => {
    const avant = VISES.map((f) => readFileSync(f, 'utf8'));
    const r = spawnSync('bash', [join(ANDROID, 'outils/mutations-android.sh')], {
      encoding: 'utf8',
      timeout: 1_800_000,
      maxBuffer: 64 << 20,
    });
    const lignes = r.stdout.split('\n').filter((l) => /^M\d+ /.test(l));
    expect(lignes).toHaveLength(12);
    for (const l of lignes) expect(l, l).toMatch(/^M\d+ ROUGE /);
    expect(r.stdout).toContain('survivantes ou inapplicables : 0');
    expect(r.status).toBe(0);
    expect(VISES.map((f) => readFileSync(f, 'utf8'))).toEqual(avant);
  }, 1_800_000);
});
