/**
 * T0-07 — prototype « PKI » (erratum E-18, S1). Racine et intermédiaire contraints (lab/prototypes/pki/emettre.sh) ;
 * vérification par OpenSSL et par x509 de Go (client de bureau, ADR-15). Témoin : sans exclusion des adresses
 * IP ni sous-arbre courriel, la racine privée peut usurper un service joint par son adresse.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const RACINE = new URL('../..', import.meta.url).pathname;
const PKI = join(RACINE, 'lab/prototypes/pki');
const dossier = mkdtempSync(join(tmpdir(), 'pki-'));
const verificateur = join(dossier, 'verifier');

beforeAll(() => {
  execFileSync('go', ['build', '-o', verificateur, '.'], { cwd: join(PKI, 'verifier'), stdio: 'ignore' });
  for (const mode of ['stricte', 'sans-exclusion-ip'])
    execFileSync(join(PKI, 'emettre.sh'), [join(dossier, mode), mode], { stdio: 'ignore' });
}, 120_000);
afterAll(() => {
  rmSync(dossier, { recursive: true, force: true });
});

function verdicts(mode: string, feuille: string, nom: string): { openssl: boolean; go: boolean } {
  const d = join(dossier, mode);
  const o = spawnSync(
    'openssl',
    ['verify', '-CAfile', join(d, 'racine.pem'), '-untrusted', join(d, 'inter.pem'), join(d, `${feuille}.pem`)],
    { encoding: 'utf8' },
  );
  const g = spawnSync(verificateur, [join(d, 'racine.pem'), join(d, 'inter.pem'), join(d, `${feuille}.pem`), nom], {
    encoding: 'utf8',
  });
  return { openssl: o.stdout.trim().endsWith(': OK'), go: g.stdout.trim() === 'accepte' };
}

describe('PKI-01 — contraintes de noms de l’autorité privée (E-18)', () => {
  it('PKI-01 : un nom des extensions souveraines est accepté par OpenSSL et Go', () => {
    expect(verdicts('stricte', 'boutique', 'boutique.bni')).toEqual({ openssl: true, go: true });
  });

  it.each([
    ['public', 'google.com'],
    ['ippublique', '8.8.8.8'],
    ['ipprivee', '10.0.0.1'],
    ['courriel', ''],
  ])('PKI-01 : %s refusé par OpenSSL et Go (aucune usurpation possible)', (feuille, nom) => {
    expect(verdicts('stricte', feuille, nom)).toEqual({ openssl: false, go: false });
  });

  it('E-18 (témoin) : sans exclusion IP ni sous-arbre courriel, IP et courriel sont acceptés — le défaut est réel', () => {
    expect(verdicts('sans-exclusion-ip', 'ippublique', '8.8.8.8')).toEqual({ openssl: true, go: true });
    expect(verdicts('sans-exclusion-ip', 'courriel', '').openssl).toBe(true);
    expect(verdicts('sans-exclusion-ip', 'public', 'google.com')).toEqual({ openssl: false, go: false });
  });
});
