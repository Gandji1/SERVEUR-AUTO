import { describe, expect, it } from 'vitest';
import { appliquer, controlerDefinition, MACHINES } from '../../contracts/src/machines.js';

describe('ADM-08 — machine « organisation » (contracts/machines/organisation.json)', () => {
  const m = MACHINES.organisation;

  it('ADM-08 : la définition est saine (déterministe, sans impasse ni état inaccessible)', () => {
    expect(controlerDefinition(m)).toEqual([]);
    expect(m.initial).toBe('ACTIVE');
  });

  it('ADM-08 : suspendre puis réactiver ramène à ACTIVE ; supprimer est possible depuis ACTIVE et SUSPENDUE', () => {
    expect(appliquer(m, 'ACTIVE', 'suspendre')).toMatchObject({ ok: true, etat: 'SUSPENDUE' });
    expect(appliquer(m, 'SUSPENDUE', 'reactiver')).toMatchObject({ ok: true, etat: 'ACTIVE' });
    expect(appliquer(m, 'ACTIVE', 'supprimer')).toMatchObject({ ok: true, etat: 'SUPPRIMEE' });
    expect(appliquer(m, 'SUSPENDUE', 'supprimer')).toMatchObject({ ok: true, etat: 'SUPPRIMEE' });
  });

  it('ADM-08 : transitions interdites — double suspension, réactivation d’un actif, tout depuis SUPPRIMEE', () => {
    expect(appliquer(m, 'SUSPENDUE', 'suspendre').ok).toBe(false);
    expect(appliquer(m, 'ACTIVE', 'reactiver').ok).toBe(false);
    for (const e of ['suspendre', 'reactiver', 'supprimer']) expect(appliquer(m, 'SUPPRIMEE', e).ok).toBe(false);
  });

  it('ADM-08 : la suppression est gardée par la suppression préalable des applications (APP-02)', () => {
    const t = m.transitions.find((x) => x.evenement === 'supprimer');
    expect(t?.garde).toBe('applications_supprimees');
  });
});
