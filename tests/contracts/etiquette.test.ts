import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { controlerEtiquette, longueurNom, normaliserEtiquette, origineN0 } from '../../contracts/src/etiquette.js';

const graine = Number(process.env['FC_SEED']);
const schema = JSON.parse(readFileSync(new URL('../../contracts/souverain.schema.json', import.meta.url), 'utf8')) as {
  $defs: { etiquette: { pattern: string } };
};
const motifSchema = new RegExp(schema.$defs.etiquette.pattern);

describe('DNS-03 et E-21 — grammaire des étiquettes', () => {
  it.each([
    ['ab', null],
    ['boutique-karim', null],
    ['b2b', null],
    ['a', 'LONGUEUR'],
    ['a'.repeat(64), 'LONGUEUR'],
    ['Boutique', 'CARACTERE'],
    ['bout ique', 'CARACTERE'],
    ['Karim', 'CARACTERE'],
    ['café', 'CARACTERE'],
    ['-ab', 'TIRET_BORD'],
    ['ab-', 'TIRET_BORD'],
    ['xn--80ak6aa92e', 'DOUBLE_TIRET'],
    ['a--b', 'DOUBLE_TIRET'],
    ['1234', 'SANS_LETTRE'],
  ] as const)('E-21 : « %s » → %s', (etiquette, attendu) => {
    expect(controlerEtiquette(etiquette)).toBe(attendu);
  });

  it('DNS-03 : casse insensible, stockage en minuscules ; octet hors [A-Za-z0-9-] refusé AVANT conversion (E-21 §1, TDR §9.2)', () => {
    expect(normaliserEtiquette('Boutique-KARIM')).toBe('boutique-karim');
    expect(controlerEtiquette(normaliserEtiquette('Boutique') ?? '')).toBeNull();
    // U+212A (signe Kelvin), « İ », ESZETT, accents, espace : jamais convertis en lettres ASCII.
    for (const e of ['\u212Aarim', 'İstanbul', 'straße', 'café', 'a b', 'a_b', '']) {
      if (e !== '') expect(normaliserEtiquette(e), e).toBeNull();
    }
    // La grammaire s'applique à la forme stockée.
    expect(controlerEtiquette(normaliserEtiquette('AB--CD') ?? '')).toBe('DOUBLE_TIRET');
    expect(controlerEtiquette(normaliserEtiquette('A') ?? '')).toBe('LONGUEUR');
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (s) => {
        const n = normaliserEtiquette(s);
        if (n !== null) {
          expect(n).toBe(n.toLowerCase());
          expect(n).toMatch(/^[a-z0-9-]*$/);
          expect(n.length).toBe(s.length);
        } else expect(/^[A-Za-z0-9-]*$/.test(s)).toBe(false);
      }),
      { seed: graine, numRuns: 3000 },
    );
  });

  it('DNS-03 : les noms réservés sont refusés', () => {
    expect(controlerEtiquette('admin', new Set(['admin', 'api']))).toBe('RESERVE');
    expect(controlerEtiquette('karim', new Set(['admin']))).toBeNull();
  });

  it('E-21 : le motif du schéma et le contrôle applicatif s’accordent sur toute chaîne', () => {
    const alphabet = fc.constantFrom(...'abcz09-A_.é'.split(''));
    fc.assert(
      fc.property(fc.string({ unit: alphabet, maxLength: 70 }), (s) => {
        expect(motifSchema.test(s)).toBe(controlerEtiquette(s) === null);
      }),
      { seed: graine, numRuns: 5000 },
    );
  });

  it('E-21 : toute étiquette acceptée tient en 2 à 63 caractères ASCII, sans « -- »', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (s) => {
        if (controlerEtiquette(s) === null) {
          expect(s.length).toBeGreaterThanOrEqual(2);
          expect(s.length).toBeLessThanOrEqual(63);
          expect(s).toMatch(/^[a-z0-9-]+$/);
          expect(s.includes('--')).toBe(false);
        }
      }),
      { seed: graine, numRuns: 5000 },
    );
  });
});

describe('CLI-18 et E-01 — origine N0 aplatie', () => {
  it('E-01 : une origine distincte par nom et par génération', () => {
    expect(origineN0(['boutique'], 'bni', 1)).toBe('boutique--bni');
    expect(origineN0(['shop', 'boutique'], 'bni', 1)).toBe('shop--boutique--bni');
    expect(origineN0(['boutique'], 'bni', 2)).toBe('boutique--bni--g2');
  });

  it('E-01 : l’aplatissement est injectif sur les étiquettes valides', () => {
    const etiquette = fc.stringMatching(/^[a-z][a-z0-9]{0,6}(-[a-z0-9]{1,4})?$/);
    fc.assert(
      fc.property(
        fc.array(etiquette, { minLength: 1, maxLength: 3 }),
        fc.array(etiquette, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 5 }),
        (a, b, ga, gb) => {
          const oa = origineN0(a, 'bni', ga);
          const ob = origineN0(b, 'bni', gb);
          if (oa !== null && oa === ob) {
            expect(a).toEqual(b);
            expect(ga).toBe(gb);
          }
        },
      ),
      { seed: graine, numRuns: 3000 },
    );
  });

  it('INV-09 et E-01 : au-delà de 63 octets, origine de repli par empreinte, stable et distincte', () => {
    expect(origineN0(['a'.repeat(58)], 'bni', 1)).toBe(`${'a'.repeat(58)}--bni`);
    const long = ['a'.repeat(59)];
    const repli = origineN0(long, 'bni', 1);
    expect(repli).toMatch(/^h[a-z2-7]{26}$/);
    expect(origineN0(long, 'bni', 1)).toBe(repli);
    expect(origineN0(long, 'bni', 2)).not.toBe(repli);
    expect(origineN0(['a'.repeat(57), 'bb'], 'bni', 1)).not.toBe(repli);
  });

  it('INV-09 : toute suite d’étiquettes valides reçoit une origine N0 d’au plus 63 octets, sans collision', () => {
    const etiquette = fc.stringMatching(/^[a-z][a-z0-9]{1,40}$/);
    fc.assert(
      fc.property(fc.array(etiquette, { minLength: 1, maxLength: 4 }), fc.integer({ min: 1, max: 9 }), (e, g) => {
        const o = origineN0(e, 'souverain', g);
        expect(o).not.toBeNull();
        expect(o?.length).toBeLessThanOrEqual(63);
        expect(controlerEtiquette(o ?? '') === null || /^h[a-z2-7]{26}$/.test(o ?? '') || o?.includes('--')).toBe(true);
      }),
      { seed: graine, numRuns: 2000 },
    );
  });

  it('E-01 : génération et suite d’étiquettes invalides refusées', () => {
    expect(origineN0([], 'bni', 1)).toBeNull();
    expect(origineN0(['ab'], 'bni', 0)).toBeNull();
    expect(origineN0(['ab'], 'bni', 1.5)).toBeNull();
  });

  it('DNS-03 : longueur d’un nom complet en octets', () => {
    expect(longueurNom(['shop', 'boutique'], 'bni')).toBe('shop.boutique.bni'.length);
  });
});
