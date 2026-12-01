/** ADM-10 — réception des notifications du panneau : rien d'inédit n'est perdu, rien n'est affiché deux fois. */
import { describe, expect, it } from 'vitest';
import { Reception, lireEvenement } from '../../apps/web/src/donnees/temps-reel.js';

const msg = (id: string, agregat: string, sequence: number, survenuLe: string) => {
  const m = lireEvenement(
    JSON.stringify({
      id,
      type: 'organisation.creee',
      sequence,
      agregat: { type: 'organisation', id: agregat },
      survenuLe,
    }),
  );
  if (m === undefined) throw new Error('message illisible');
  return m;
};

describe('ADM-10 — réception des notifications', () => {
  it('ADM-10 : deux événements en direct arrivés hors de l’ordre de leurs horodatages sont tous deux affichés', () => {
    const r = new Reception();
    r.fixerOuverture(Date.parse('2026-12-01T10:00:00Z'));
    expect(r.accepter(msg('b', 'B', 1, '2026-12-01T10:00:05Z'), false)).toBe(true);
    expect(r.accepter(msg('a', 'A', 1, '2026-12-01T10:00:01Z'), false)).toBe(true);
    // Même en direct, un événement survenu avant l'ouverture reste affiché (aucune perte possible).
    expect(r.accepter(msg('c', 'C', 1, '2026-12-01T09:59:00Z'), false)).toBe(true);
  });

  it('ADM-10 : après reprise, un événement antérieur à l’ouverture (marge du rejeu) est écarté, le manqué affiché', () => {
    const r = new Reception();
    r.fixerOuverture(Date.parse('2026-12-01T10:00:00Z'));
    expect(r.accepter(msg('x', 'X', 1, '2026-12-01T10:00:10Z'), false)).toBe(true);
    expect(r.dernier).toBe('x');
    expect(r.accepter(msg('v', 'V', 1, '2026-12-01T09:59:30Z'), true)).toBe(false);
    expect(r.accepter(msg('x', 'X', 1, '2026-12-01T10:00:10Z'), true)).toBe(false); // doublon
    expect(r.accepter(msg('y', 'Y', 1, '2026-12-01T10:00:04Z'), true)).toBe(true); // manqué, hors ordre
    expect(r.dernier).toBe('y');
  });

  it('ADM-10 : sans heure d’ouverture connue, rien n’est écarté hormis les doublons', () => {
    const r = new Reception();
    r.fixerOuverture(Number.NaN);
    expect(r.accepter(msg('v', 'V', 1, '2020-01-01T00:00:00Z'), true)).toBe(true);
    expect(r.accepter(msg('v', 'V', 1, '2020-01-01T00:00:00Z'), true)).toBe(false);
  });

  it('ADM-10 : un événement inconnu est annoncé par un libellé du catalogue, pas par son code seul', () => {
    const m = lireEvenement(
      JSON.stringify({
        id: 'i',
        type: 'zzz.inconnu',
        sequence: 1,
        agregat: { type: 'z', id: 'z' },
        survenuLe: '2026-12-01T10:00:00Z',
      }),
    );
    expect(m?.texte).toContain('Événement (zzz.inconnu)');
  });
});
