/**
 * DAT-14 — contrôle du chiffrement des disques d'un nœud : infra/materiel/verifier-chiffrement.sh.
 * Ces essais jouent la LOGIQUE du script sur des sorties de lsblk/dmsetup FABRIQUÉES (tests/infra/fixtures).
 * Ils ne prouvent PAS que les disques du MOA sont chiffrés : cela reste « non vérifié sur matériel » tant que
 * le script n'a pas été exécuté sur chaque nœud réel.
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const R = new URL('../../', import.meta.url).pathname;
const F = (n: string): string => `${R}tests/infra/fixtures/${n}`;
const lancer = (lsblk: string, dm?: string): { code: number | null; err: string; out: string } => {
  const r = spawnSync(
    `${R}infra/materiel/verifier-chiffrement.sh`,
    ['--lsblk', F(lsblk), ...(dm ? ['--dmsetup-table', F(dm)] : [])],
    { encoding: 'utf8' },
  );
  return { code: r.status, err: r.stderr, out: r.stdout };
};

describe('DAT-14 — verifier-chiffrement.sh (sorties fabriquées, non vérifié sur matériel)', () => {
  it('DAT-14 : tous les volumes montés sous un volume chiffré confirmé par dmsetup : code 0', () => {
    const r = lancer('lsblk-chiffre.json', 'dmsetup-chiffre.txt');
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('/var/lib/garage');
  });

  it('DAT-14 : un volume de données en clair : code 1, et le point de montage est nommé', () => {
    const r = lancer('lsblk-donnees-en-clair.json', 'dmsetup-chiffre.txt');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/EN CLAIR\s+\/var\/lib\/garage/);
  });

  it('DAT-14 : un « crypt » que dmsetup ne confirme pas, ou à chiffre nul : code 1', () => {
    const absent = lancer('lsblk-chiffre.json', 'dmsetup-sans-donnees.txt');
    expect(absent.code).toBe(1);
    expect(absent.err).toMatch(/donnees n'est pas confirmé/);
    const nul = lancer('lsblk-chiffre.json', 'dmsetup-cipher-null.txt');
    expect(nul.code).toBe(1);
    expect(nul.err).toContain('cipher_null');
  });

  it('DAT-14 : sortie illisible ou aucun volume monté : code 2, jamais 0', () => {
    expect(lancer('lsblk-illisible.txt', 'dmsetup-chiffre.txt').code).toBe(2);
    expect(lancer('lsblk-rien-monte.json', 'dmsetup-chiffre.txt').code).toBe(2);
  });
});
