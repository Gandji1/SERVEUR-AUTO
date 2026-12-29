/**
 * DNS-09, E-14 §2 — SOUVERAIN_PLAGES_PUBLIQUES : plages publiques du MOA où un A/AAAA de locataire peut pointer.
 * Absentes : aucune (tout A/AAAA refusé) ; mal formées : démarrage refusé.
 */
import { describe, expect, it } from 'vitest';
import { plagesPubliquesDeLEnvironnement } from '../../apps/api/src/principal.js';

describe('DNS-09 — lecture de SOUVERAIN_PLAGES_PUBLIQUES', () => {
  it('DNS-09 : variable absente ou vide : aucune plage (tout A/AAAA de locataire est refusé)', () => {
    expect(plagesPubliquesDeLEnvironnement({})).toBeUndefined();
    expect(plagesPubliquesDeLEnvironnement({ SOUVERAIN_PLAGES_PUBLIQUES: ' , ' })).toBeUndefined();
  });

  it('DNS-09 : plages IPv4 et IPv6 lues, espaces ignorés', () => {
    expect(plagesPubliquesDeLEnvironnement({ SOUVERAIN_PLAGES_PUBLIQUES: '41.79.0.0/16, 2c0f:f7a8::/32' })).toEqual([
      '41.79.0.0/16',
      '2c0f:f7a8::/32',
    ]);
  });

  it('DNS-09 : une plage mal formée refuse le démarrage (jamais d’erreur à la première écriture)', () => {
    for (const v of ['41.79.0.0', '41.79.0.0/33', 'abc/8', '41.79.0.0/16/1', '2c0f::/129', '41.79.0.0/x'])
      expect(() => plagesPubliquesDeLEnvironnement({ SOUVERAIN_PLAGES_PUBLIQUES: v }), v).toThrow('plage invalide');
  });
});
