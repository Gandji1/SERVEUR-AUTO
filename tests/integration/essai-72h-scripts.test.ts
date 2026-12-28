/**
 * AUT-17, AUT-15 (TST-38) : scripts de lancement et de relevé de l'essai de 72 h (infra/essais-longs/tst-38/). Ils sont exécutés ici
 * contre PostgreSQL réel POUR LEURS GARDES (pas de reprise, pas de relevé avant t0 + 72 h, codes de sortie) ; l'essai de 72 h réelles
 * lui-même est « non vérifié » : il demande le banc d'essais longs. Le plan de contrôle doit être compilé (tsc -b, apps/api/dist).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseDeTest } from './base.js';

const DIR = new URL('../../infra/essais-longs/tst-38/', import.meta.url).pathname;
let url: string;
let fermer: () => Promise<void>;
let donnees: string;
beforeAll(async () => {
  ({ url, fermer } = await baseDeTest());
  donnees = mkdtempSync(join(tmpdir(), 'tst38-'));
}, 120_000);
afterAll(async () => {
  rmSync(donnees, { recursive: true, force: true });
  await fermer();
}, 60_000);

const lancerScript = (nom: string, args: string[] = [], env: Record<string, string> = {}) =>
  spawnSync('bash', [join(DIR, nom), ...args], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', TST38_DONNEES: donnees, SOUVERAIN_JOURNAL_URL: url, ...env },
  });

describe('AUT-17 : scripts de l’essai de 72 h (gardes seulement ; l’essai réel est non vérifié)', () => {
  it('AUT-17 : le plan de contrôle compilé est présent (tsc -b)', () => {
    expect(existsSync(new URL('../../apps/api/dist/outils/compte-rendu-autonomie.js', import.meta.url))).toBe(true);
  });

  it('AUT-17 : le relevé refuse tant que l’essai n’est pas lancé (code 2)', () => {
    expect(lancerScript('releve.sh').status).toBe(2);
  });

  it('AUT-17 : le lancement fige t0 et rappelle le protocole ; un second lancement est refusé (reprise = essai invalidé)', () => {
    const a = lancerScript('lancer.sh');
    expect(a.status, a.stderr).toBe(0);
    expect(readFileSync(join(donnees, 'debut.txt'), 'utf8')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/);
    expect(a.stdout).toContain('AUCUNE intervention humaine');
    const b = lancerScript('lancer.sh');
    expect(b.status).toBe(1);
    expect(b.stderr).toMatch(/invalide l'essai/);
  });

  it('AUT-17 : le relevé final avant t0 + 72 h est refusé (code 3, non vérifié) ; le relevé intermédiaire n’est jamais « atteint »', () => {
    const final = lancerScript('releve.sh');
    expect(final.status).toBe(3);
    expect(final.stderr).toMatch(/essai en cours/);
    writeFileSync(join(donnees, 'pannes.txt'), '3\n');
    writeFileSync(join(donnees, 'debut.txt'), `${new Date(Date.now() - 3_600_000).toISOString().slice(0, 19)}Z\n`);
    const inter = lancerScript('releve.sh', ['--en-cours']);
    expect([1, 3]).toContain(inter.status);
    const c = JSON.parse(readFileSync(join(donnees, 'compte-rendu-intermediaire.json'), 'utf8')) as { verdict: string };
    expect(c.verdict).not.toBe('atteint');
  });

  it('AUT-17 : un essai dont t0 est antérieur de plus de 72 h produit le compte rendu final sur [t0, t0 + 72 h]', () => {
    rmSync(join(donnees, 'pannes.txt'));
    writeFileSync(join(donnees, 'debut.txt'), '2026-01-01T00:00:00Z\n');
    const r = lancerScript('releve.sh');
    expect(r.status).toBe(3); // journal sans source coupée à t0 : non vérifié, jamais atteint
    const c = JSON.parse(readFileSync(join(donnees, 'compte-rendu.json'), 'utf8')) as {
      verdict: string;
      fenetre: { debut: string; fin: string; heures: number };
    };
    expect(c.fenetre).toEqual({ debut: '2026-01-01T00:00:00.000Z', fin: '2026-01-04T00:00:00.000Z', heures: 72 });
    expect(c.verdict).toBe('non_verifie');
  });
});
