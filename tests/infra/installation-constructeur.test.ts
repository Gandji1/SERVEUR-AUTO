/**
 * APP-05, ENG-01, ENG-08 — rôle d'installation « constructeur » (BuildKit sans privilèges, ADR-55) : simulation exacte, image par
 * empreinte de versions.lock, refus « version à figer par le MOA » si la section manque ou n'est pas par empreinte, valeur à
 * poser dans l'API affichée. NON VÉRIFIÉ : application sur une grappe réelle.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

const R = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const lock = readFileSync(join(R, 'versions.lock'), 'utf8');
const dossiers: string[] = [];
afterAll(() => {
  for (const d of dossiers) rmSync(d, { recursive: true, force: true });
});
function simuler(lockEssai?: string): { code: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'h44-ctr-'));
  dossiers.push(dir);
  mkdirSync(join(dir, 'racine'));
  const inv = parse(readFileSync(join(R, 'infra/installation/inventaire.exemple.yaml'), 'utf8')) as {
    machines: { nom: string; roles: string[] }[];
  };
  const m = inv.machines.find((x) => x.nom === 'poly-1');
  if (m === undefined) throw new Error('machine poly-1 absente');
  m.roles = [...m.roles, 'constructeur'];
  writeFileSync(join(dir, 'inv.yaml'), stringify(inv));
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: process.env['HOME'] ?? '/root',
    SOUVERAIN_RACINE: join(dir, 'racine'),
    SOUVERAIN_MOTEUR: '/bin/true',
    SOUVERAIN_PREFLIGHT_SANS_RACINE: '1',
  };
  if (lockEssai !== undefined) {
    writeFileSync(join(dir, 'versions.lock'), lockEssai);
    env['SOUVERAIN_VERSIONS_LOCK'] = join(dir, 'versions.lock');
  }
  const r = spawnSync(
    'bash',
    [
      `${R}/infra/installation/installer.sh`,
      '--inventaire',
      join(dir, 'inv.yaml'),
      '--machine',
      'poly-1',
      '--role',
      'constructeur',
      '--simuler',
    ],
    { cwd: R, encoding: 'utf8', env, timeout: 120_000 },
  );
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('APP-05 — rôle constructeur (BuildKit sans privilèges)', () => {
  it('APP-05 : la section [buildkit] est figée par empreinte et renvoie à ADR-55', () => {
    expect(lock).toMatch(/^\[buildkit\]\nadr = ADR-55\nversion = \S+\nimage = \S+\nempreinte = sha256:[0-9a-f]{64}$/m);
  });
  it('ENG-08 : --simuler affiche l’espace, ne contient aucun secret, et réussit', () => {
    const r = simuler();
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('espace-construction-sources.yaml');
    expect(r.out).toMatch(/construction-sources/);
    expect(r.out).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
  });
  it('ENG-01 : sans section [buildkit], le rôle REFUSE (« version à figer par le MOA »), rien n’est inventé', () => {
    const sans = lock.replace(/\[buildkit\][\s\S]*?(?=\n\[|$)/, '');
    expect(sans).not.toContain('[buildkit]');
    const r = simuler(sans);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toMatch(/figer par le MOA|buildkit/);
  });
  it('ENG-01 : une image sans empreinte est refusée', () => {
    const r = simuler(lock.replace(/(\[buildkit\][\s\S]*?empreinte = )sha256:[0-9a-f]{64}/, '$1latest'));
    expect(r.code, r.out).not.toBe(0);
  });
});
