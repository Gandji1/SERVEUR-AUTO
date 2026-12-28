/**
 * AUT-08, AUT-09, AUT-10, ENG-14 (E-05, M5) : liste fermée versionnée des actions de remédiation, machine M5 et
 * décisions de mise à l'échelle (fonctions pures).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ACTIONS_REMEDIATION,
  MACHINES,
  TENTATIVES_MAX,
  VERSION_LISTE_REMEDIATION,
  appliquer,
  decisionsEchelle,
  estActionAutorisee,
  type CandidatEchelle,
} from '@souverainnet/contracts';

describe('ENG-14 : liste fermée et versionnée', () => {
  it('ENG-14 : la liste v1 est exactement celle d’AUT-08 ; une action ajoutée change l’empreinte et exige un ADR', () => {
    const noms = Object.keys(ACTIONS_REMEDIATION).sort();
    expect(noms).toEqual([
      'cordonner_noeud',
      'redemarrer_instance',
      'redemarrer_service_systeme',
      'relancer_tache',
      'renouveler_certificat',
      'replacer_sur_autre_noeud',
    ]);
    // Empreinte de la v1 : la modifier suppose un ADR (ENG-01), un test d'injection de panne par action
    // (tests/integration/remediation.test.ts) et l'incrément de VERSION_LISTE_REMEDIATION.
    const empreinte = createHash('sha256').update(noms.join('\n')).digest('hex');
    expect(VERSION_LISTE_REMEDIATION).toBe(1);
    expect(empreinte).toBe('587ad7652ee5aef1f2978652a622523a02921468424bd88b35b26b8404c91fa7');
  });
  it('AUT-09 : aucune action de la liste ne supprime ; la liste est gelée', () => {
    for (const d of Object.values(ACTIONS_REMEDIATION)) expect(d.supprime).toBe(false);
    expect(Object.isFrozen(ACTIONS_REMEDIATION)).toBe(true);
    expect(() => {
      (ACTIONS_REMEDIATION as Record<string, unknown>)['supprimer_volume'] = {};
    }).toThrow();
  });
  it('AUT-08 : seules les actions de la liste sont autorisées (suppression, noms hérités, casse, espaces : refusés)', () => {
    for (const n of Object.keys(ACTIONS_REMEDIATION)) expect(estActionAutorisee(n)).toBe(true);
    for (const n of [
      'supprimer_volume',
      'supprimer_donnees',
      'rm -rf',
      '__proto__',
      'constructor',
      'toString',
      'REDEMARRER_INSTANCE',
      ' redemarrer_instance',
      'redemarrer_instance ',
      '',
    ])
      expect(estActionAutorisee(n)).toBe(false);
  });
});

describe('M5 : machine de remédiation (contracts/machines/remediation.json)', () => {
  const m = MACHINES.remediation;
  it('AUT-09 : une panne se prend, se répare ou s’escalade ; l’escalade ne se quitte que par un opérateur', () => {
    expect(appliquer(m, 'SAINE', 'signaler_panne')).toMatchObject({ ok: true, etat: 'EN_PANNE' });
    expect(appliquer(m, 'EN_PANNE', 'prendre')).toMatchObject({ ok: true, etat: 'EN_REPARATION' });
    expect(appliquer(m, 'EN_REPARATION', 'reussir')).toMatchObject({ ok: true, etat: 'SAINE' });
    expect(appliquer(m, 'EN_REPARATION', 'epuiser')).toMatchObject({ ok: true, etat: 'ESCALADEE' });
    const r = appliquer(m, 'ESCALADEE', 'rearmer');
    expect(r).toMatchObject({ ok: true, etat: 'EN_PANNE' });
    expect(r.ok && r.transition.role).toBe('operateur');
    for (const ev of ['prendre', 'reussir', 'echouer', 'signaler_panne'])
      expect(appliquer(m, 'ESCALADEE', ev).ok).toBe(false);
  });
  it('M5 : une seule prise à la fois (pas de « prendre » depuis EN_REPARATION) et aucun événement de suppression', () => {
    expect(appliquer(m, 'EN_REPARATION', 'prendre').ok).toBe(false);
    expect(m.transitions.some((t) => /suppr|supprim|delete/i.test(t.evenement))).toBe(false);
    expect(TENTATIVES_MAX).toBe(3);
  });
});

const cand = (o: Partial<CandidatEchelle> & { id: string }): CandidatEchelle => ({
  classe: 'bronze',
  instances: 1,
  cible: 1,
  minimum: 1,
  quota: 5,
  memoireOctets: 100,
  cpuMillicoeurs: 100,
  ...o,
});

describe('AUT-10 : mise à l’échelle bornée', () => {
  const large = { memoireOctets: 10_000, cpuMillicoeurs: 10_000 };
  it('AUT-10 : jamais au-delà du quota de l’application', () => {
    const [d] = decisionsEchelle([cand({ id: 'a', cible: 9, quota: 3 })], large);
    expect(d).toMatchObject({ vers: 3, motif: 'quota' });
  });
  it('AUT-10 : jamais au-delà de la capacité restante après perte du plus grand domaine (CLU-17)', () => {
    const [d] = decisionsEchelle([cand({ id: 'a', cible: 5 })], { memoireOctets: 250, cpuMillicoeurs: 10_000 });
    expect(d).toMatchObject({ vers: 3, motif: 'capacite' });
    const [z] = decisionsEchelle([cand({ id: 'a', cible: 5 })], { memoireOctets: 0, cpuMillicoeurs: 0 });
    expect(z).toMatchObject({ vers: 1, motif: 'capacite' });
  });
  it('AUT-10 : les classes supérieures priment (CLU-11) quand la capacité ne suffit pas pour tous', () => {
    const r = decisionsEchelle(
      [cand({ id: 'bronze', classe: 'bronze', cible: 3 }), cand({ id: 'or', classe: 'or', cible: 3 })],
      { memoireOctets: 200, cpuMillicoeurs: 10_000 },
    );
    expect(r.find((x) => x.id === 'or')?.vers).toBe(3);
    expect(r.find((x) => x.id === 'bronze')?.vers).toBe(1);
  });
  it('AUT-10 : une réduction libère la capacité avant tout ajout ; jamais sous le minimum', () => {
    const r = decisionsEchelle(
      [cand({ id: 'bas', instances: 4, cible: 1, minimum: 2 }), cand({ id: 'haut', classe: 'or', cible: 3 })],
      { memoireOctets: 0, cpuMillicoeurs: 0 },
    );
    expect(r.find((x) => x.id === 'bas')).toMatchObject({ vers: 2, motif: 'descendre' });
    expect(r.find((x) => x.id === 'haut')?.vers).toBe(3);
  });
});
