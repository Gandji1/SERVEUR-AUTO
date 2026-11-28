/** E-08 et INF-16 : calculateur du bilan d'énergie (infra/energie/bilan.py). */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const OUTIL = new URL('../../infra/energie/bilan.py', import.meta.url).pathname;
const d = mkdtempSync(join(tmpdir(), 'energie-'));
afterAll(() => {
  rmSync(d, { recursive: true, force: true });
});

function calculer(
  lignes: string,
  options: string[] = [],
): { code: number | null; sortie: Record<string, number>; erreur: string } {
  const f = join(d, `r${String(Math.random()).slice(2)}.csv`);
  writeFileSync(f, `equipement,quantite,watts\n${lignes}`);
  const r = spawnSync('python3', ['-I', OUTIL, f, ...options], { encoding: 'utf8' });
  return {
    code: r.status,
    sortie: r.status === 0 ? (JSON.parse(r.stdout) as Record<string, number>) : {},
    erreur: r.stderr,
  };
}

describe('E-08 — bilan d’énergie mesuré', () => {
  it('E-08 : retrouve le calcul publié du TDR quand ses hypothèses sont reprises (sans vieillissement ni recharge)', () => {
    // TDR l. 432 : 4 × 250 W + 150 W de réseau + 900 W de climatisation = 2,05 kW → 68 kWh pour 24 h, 14,6 kWc.
    const r = calculer('machines,4,250\nreseau,1,150\nclimatisation,1,900\n', [
      '--clim',
      '0',
      '--soh',
      '1',
      '--recharge-jours',
      '1e9',
    ]);
    expect(r.sortie).toMatchObject({ puissance_kw: 2.05, energie_kwh: 49.2, batteries_kwh: 68.3, champ_kwc: 14.6 });
  });

  it('E-08 : P1 réel (5 machines sur site, climatisation proportionnelle, fin de vie, recharge en 3 jours)', () => {
    const r = calculer('polyvalent,3,250\nsocle,2,120\nrouteurs,2,40\ncommutateurs,2,60\nauxiliaires,1,50\n');
    expect(r.code).toBe(0);
    expect(r.sortie['informatique_kw']).toBe(1.24); // 3×250 + 2×120 + 2×40 + 2×60 + 50 = 1 240 W
    expect(r.sortie['puissance_kw']).toBeCloseTo(1.674, 3);
    expect(r.sortie['batteries_kwh']).toBeCloseTo((1.674 * 24) / (0.8 * 0.9 * 0.8), 0);
    expect(r.sortie['champ_kwc']).toBeCloseTo((1.674 * 24 + (1.674 * 24) / 3) / (4.5 * 0.75), 0);
  });

  it('E-08 : 48 h d’autonomie doublent l’énergie et les batteries', () => {
    const a = calculer('m,1,1000\n').sortie;
    const b = calculer('m,1,1000\n', ['--autonomie', '48']).sortie;
    expect(b['batteries_kwh']).toBeCloseTo(2 * (a['batteries_kwh'] ?? 0), 0);
  });

  it('E-08 : entrée vide, valeur négative ou paramètre hors bornes refusés', () => {
    expect(calculer('').code).not.toBe(0);
    expect(calculer('m,1,-5\n').erreur).toContain('valeur négative');
    expect(calculer('m,1,100\n', ['--dod', '2']).erreur).toContain('dod hors bornes');
  });
});
