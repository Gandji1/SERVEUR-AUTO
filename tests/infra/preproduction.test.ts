/**
 * T2-14 — EXP-05 : la pré-production est une grappe SÉPARÉE de trois machines, aux versions de la production, que le
 * script infra/preprod/preprod.sh ne confond jamais avec la grappe d'essai partagée ni avec une production (ENG-10).
 * Vérifications sans grappe ; l'essai sur la grappe est dans tests/grappe/preproduction.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  empreinteVersions,
  kubectlPreproduction,
  lireVersionsLock,
  nomPreproductionValide,
  versionsProduction,
} from '../../apps/api/src/outils/preproduction.js';

const R = new URL('../../', import.meta.url).pathname;
const lire = (f: string): string => readFileSync(`${R}${f}`, 'utf8');
const script = (nom: string, commande = 'nom-valide'): { rc: number | null; sortie: string } => {
  const r = spawnSync('bash', [`${R}infra/preprod/preprod.sh`, commande], {
    env: { ...process.env, SOUVERAIN_PREPROD: nom },
    encoding: 'utf8',
  });
  return { rc: r.status, sortie: `${r.stdout}${r.stderr}` };
};

describe('EXP-05, ENG-10 — nom de la grappe de pré-production', () => {
  const refuses = [
    'souverain-grappe-essai',
    'production',
    'prod',
    'c2-prod',
    'prod-preprod',
    'preprod-prod',
    'Preprod',
    'a_preprod',
    '',
  ];
  const acceptes = ['c2-preprod', 'souverain-preprod', 'preprod'];

  it('EXP-05 : le script refuse la grappe d’essai partagée et tout nom qui n’est pas de pré-production', () => {
    for (const n of refuses.filter((x) => x !== '')) {
      const r = script(n);
      expect(r.rc, n).not.toBe(0);
      expect(r.sortie, n).toMatch(/refus|invalide/);
    }
    for (const n of acceptes) expect(script(n).rc, n).toBe(0);
  });

  it('ENG-10 : le code de mesure applique la même règle que le script, et ne vise jamais une autre grappe', () => {
    for (const n of refuses) {
      expect(nomPreproductionValide(n), n).toBe(false);
      expect(() => kubectlPreproduction(n), n).toThrow('pas une grappe de pré-production');
    }
    for (const n of acceptes) {
      expect(nomPreproductionValide(n), n).toBe(true);
      expect(script(n).rc, n).toBe(0);
    }
    for (const n of refuses.filter((x) => x !== '')) expect(script(n, 'detruire').rc, `détruire ${n}`).not.toBe(0);
  });
});

describe('EXP-05 — mêmes versions que la production', () => {
  const lock = lireVersionsLock(lire('versions.lock'));

  it('EXP-05 : l’image k3s de la pré-production est la version figée de versions.lock', () => {
    const version = lock['k3s']?.version ?? '';
    expect(version).toMatch(/^v\d+\.\d+\.\d+\+k3s\d+$/);
    expect(lire('infra/grappe/simulation.sh')).toContain(`rancher/k3s:${version.replace('+', '-')}`);
    // Le script la dérive de versions.lock : aucune version écrite à la main.
    const s = lire('infra/preprod/preprod.sh');
    expect(s).toContain('versions.lock');
    expect(s).not.toMatch(/rancher\/k3s:v\d/);
    expect(s).toContain('--servers 3 --agents 0');
  });

  it('EXP-05 : les images système et d’essai importées sont celles de la simulation de grappe (même empreinte)', () => {
    const refs = (t: string): string[] =>
      [...t.matchAll(/mirror\.gcr\.io\/[^\s"=]+@sha256:[0-9a-f]{64}/g)].map((m) => m[0]).sort();
    const simulation = new Set(refs(lire('infra/grappe/simulation.sh')));
    const preprod = refs(lire('infra/preprod/preprod.sh'));
    expect(preprod.length).toBeGreaterThanOrEqual(6);
    for (const r of preprod) expect(simulation.has(r), r).toBe(true);
  });

  it('EXP-05 : l’empreinte des versions change dès qu’une version diverge (k3s ou image)', () => {
    const ref = lire('infra/preprod/exemple/reference.yaml');
    const prod = versionsProduction(lock, ref);
    expect(prod.k3s).toBe(lock['k3s']?.version);
    expect(prod.images).toEqual(['docker.io/library/busybox:1.37.0']);
    const base = empreinteVersions(prod);
    expect(empreinteVersions({ ...prod, images: [...prod.images] })).toBe(base);
    expect(empreinteVersions({ ...prod, k3s: 'v1.36.5+k3s1' })).not.toBe(base);
    expect(empreinteVersions({ ...prod, images: ['docker.io/library/busybox:1.37.1'] })).not.toBe(base);
    expect(empreinteVersions({ ...prod, images: [...prod.images, 'docker.io/library/alpine:3'] })).not.toBe(base);
  });

  it('EXP-05 : le changement d’essai ne modifie que le paramètre : image et structure identiques à la référence', () => {
    const ref = lire('infra/preprod/exemple/reference.yaml');
    const chg = lire('infra/preprod/exemple/changement-delai.yaml');
    const refDeploiement = ref.slice(ref.indexOf('kind: Deployment'));
    const chgDeploiement = chg.slice(chg.indexOf('kind: Deployment'));
    expect(refDeploiement.replace("value: '30'", "value: '45'")).toBe(chgDeploiement);
  });
});
