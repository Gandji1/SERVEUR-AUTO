/** DNS-02, DNS-17, DNS-18 et D1 — création d'une extension du réseau souverain, règle partagée API et panneau. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { controlerExtension, lireRacinePublique, NOMS_SPECIAUX } from '../../contracts/src/extensions.js';

const texte = readFileSync(new URL('../../contracts/racine-publique.txt', import.meta.url), 'utf8');
const racine = lireRacinePublique(texte);

describe('DNS-02 — extensions sans collision avec la racine publique', () => {
  it('DNS-02 : l’instantané IANA est complet et daté', () => {
    expect(texte.split('\n')[0]).toMatch(/^# Version \d{10}, Last Updated /);
    expect(racine.size).toBeGreaterThan(1400);
    for (const p of ['com', 'org', 'africa', 'bj', 'fr', 'xn--90ais']) expect(racine.has(p), p).toBe(true);
  });

  it('D1 et DNS-02 : les quatre extensions retenues sont libres', () => {
    for (const e of ['bni', 'afriq', 'zeta', 'souverain']) expect(controlerExtension(e, racine).refus, e).toBeNull();
  });

  it('DNS-02 : une extension déléguée sur Internet est refusée, quelle que soit sa casse ou son point initial', () => {
    for (const e of ['com', '.africa', 'BJ', ' fr '])
      expect(controlerExtension(e, racine).refus, e).toBe('RACINE_PUBLIQUE');
  });

  it('DNS-17 : noms à usage spécial refusés ; étiquette invalide refusée ; doublon refusé', () => {
    for (const e of NOMS_SPECIAUX) expect(controlerExtension(e, racine).refus, e).not.toBeNull();
    expect(controlerExtension('internal', racine).refus).toBe('NOM_SPECIAL');
    expect(controlerExtension('a', racine).refus).toBe('LONGUEUR');
    expect(controlerExtension('bé', racine).refus).toBe('CARACTERE');
    expect(controlerExtension('-bni', racine).refus).toBe('TIRET_BORD');
    expect(controlerExtension('b--n', racine).refus).toBe('DOUBLE_TIRET');
    expect(controlerExtension('123', racine).refus).toBe('SANS_LETTRE');
    expect(controlerExtension('bni', racine, new Set(['bni'])).refus).toBe('EXISTE_DEJA');
  });

  it('DNS-18 a : une variante à une lettre d’une extension publique est signalée, pas refusée', () => {
    const v = controlerExtension('comx', racine);
    expect(v.refus).toBeNull();
    expect(v.voisines).toContain('com');
    expect(controlerExtension('souverain', racine).voisines).toEqual([]);
  });
});
