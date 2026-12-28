/**
 * CLU-22, TST-36, INV-04 : machine de reconstruction après perte du quorum (lecture seule puis écriture) et garde
 * d'intégrité avant écriture (fonctions pures). Échec fermé : tout contrôle absent ou négatif refuse l'écriture.
 */
import { describe, expect, it } from 'vitest';
import {
  MACHINES,
  controlerDefinition,
  ecritureAutorisee,
  evaluerIntegrite,
  lectureAutorisee,
  transiterReconstruction,
  type ConstatIntegrite,
  type EvenementReconstruction,
} from '@souverainnet/contracts';

const sain: ConstatIntegrite = {
  chaine: { ok: true },
  ancre: { ok: true },
  empreintesSauvegarde: [{ element: 'controle.dump', attendue: 'aa', observee: 'aa' }],
  dernierConfirme: { rang: 10, empreinte: 'ff' },
  reconstruit: { dernierRang: 10, empreinteAuRangConfirme: 'ff' },
};
const avecEtcd: ConstatIntegrite = {
  ...sain,
  etcd: { membresAttendus: 3, membresSains: 2, instantane: { element: 'etcd.snap', attendue: 'bb', observee: 'bb' } },
};
const SANS = { exigerEtcd: false };

describe('CLU-22 : machine de reconstruction', () => {
  it('CLU-22 : la définition est saine et l’écriture n’est permise que dans l’état nominal', () => {
    expect(controlerDefinition(MACHINES.reconstructionQuorum)).toEqual([]);
    const ecr = Object.keys(MACHINES.reconstructionQuorum.etats).filter(ecritureAutorisee);
    expect(ecr).toEqual(['ECRITURE']);
    expect(ecritureAutorisee('INCONNU')).toBe(false);
    expect(lectureAutorisee('INCONNU')).toBe(false);
    expect(['QUORUM_PERDU', 'RECONSTRUCTION'].some(lectureAutorisee)).toBe(false);
    expect(['LECTURE_SEULE', 'INTEGRITE_REFUSEE', 'ECRITURE'].every(lectureAutorisee)).toBe(true);
  });
  it('CLU-22 : perte, reconstruction, lecture seule, puis écriture seulement sur verdict positif', () => {
    let e = 'ECRITURE';
    const suite: [EvenementReconstruction, string][] = [
      ['perdre_quorum', 'QUORUM_PERDU'],
      ['demarrer_reconstruction', 'RECONSTRUCTION'],
      ['reconstruction_terminee', 'LECTURE_SEULE'],
    ];
    for (const [ev, vers] of suite) {
      const r = transiterReconstruction(e, ev);
      expect(r).toMatchObject({ ok: true, etat: vers });
      e = vers;
      expect(ecritureAutorisee(e)).toBe(false);
    }
    const r = transiterReconstruction(e, 'integrite_verifiee', evaluerIntegrite(sain, SANS));
    expect(r).toMatchObject({ ok: true, etat: 'ECRITURE' });
  });
  it('INV-04 : sans verdict, ou avec un verdict négatif, le retour à l’écriture est refusé', () => {
    expect(transiterReconstruction('LECTURE_SEULE', 'integrite_verifiee')).toMatchObject({ ok: false });
    const ko = evaluerIntegrite({ ...sain, chaine: { ok: false, detail: 'x' } }, SANS);
    expect(transiterReconstruction('LECTURE_SEULE', 'integrite_verifiee', ko)).toMatchObject({ ok: false });
    // un verdict dont le drapeau est vrai mais qui porte des motifs n'est jamais accepté
    expect(
      transiterReconstruction('LECTURE_SEULE', 'integrite_verifiee', { ok: true, motifs: ['CHAINE_ROMPUE'] }),
    ).toMatchObject({ ok: false });
    expect(transiterReconstruction('LECTURE_SEULE', 'integrite_refusee')).toMatchObject({
      ok: true,
      etat: 'INTEGRITE_REFUSEE',
    });
  });
  it('CLU-22 : on ne saute aucune étape ; l’intégrité refusée se reprend par une nouvelle reconstruction', () => {
    const ok = evaluerIntegrite(sain, SANS);
    for (const e of ['ECRITURE', 'QUORUM_PERDU', 'RECONSTRUCTION', 'INTEGRITE_REFUSEE'])
      expect(transiterReconstruction(e, 'integrite_verifiee', ok)).toMatchObject({ ok: false });
    expect(transiterReconstruction('ECRITURE', 'reconstruction_terminee')).toMatchObject({ ok: false });
    expect(transiterReconstruction('QUORUM_PERDU', 'reconstruction_terminee')).toMatchObject({ ok: false });
    expect(transiterReconstruction('INTEGRITE_REFUSEE', 'demarrer_reconstruction')).toMatchObject({
      ok: true,
      etat: 'RECONSTRUCTION',
    });
    // la perte du quorum pendant une reconstruction ou en lecture seule ramène à l'état perdu, jamais à l'écriture
    for (const e of ['RECONSTRUCTION', 'LECTURE_SEULE', 'INTEGRITE_REFUSEE', 'QUORUM_PERDU'])
      expect(transiterReconstruction(e, 'perdre_quorum')).toMatchObject({ ok: true, etat: 'QUORUM_PERDU' });
  });
});

describe('INV-04, CLU-22 : garde d’intégrité avant écriture', () => {
  it('CLU-22 : un constat complet et sain donne un verdict positif', () => {
    expect(evaluerIntegrite(sain, SANS)).toEqual({ ok: true, motifs: [] });
    expect(evaluerIntegrite(avecEtcd, { exigerEtcd: true })).toEqual({ ok: true, motifs: [] });
  });
  it.each([
    ['chaîne non contrôlée', { chaine: undefined }, 'CHAINE_NON_CONTROLEE'],
    ['chaîne rompue', { chaine: { ok: false, detail: 'rang 3' } }, 'CHAINE_ROMPUE'],
    ['ancre non contrôlée', { ancre: undefined }, 'ANCRE_NON_CONTROLEE'],
    ['ancre en écart', { ancre: { ok: false, detail: 'troncature' } }, 'ANCRE_EN_ECART'],
    ['sauvegarde non contrôlée', { empreintesSauvegarde: undefined }, 'SAUVEGARDE_NON_CONTROLEE'],
    ['sauvegarde sans élément', { empreintesSauvegarde: [] }, 'SAUVEGARDE_NON_CONTROLEE'],
    [
      'empreinte de sauvegarde différente',
      { empreintesSauvegarde: [{ element: 'a', attendue: 'aa', observee: 'ab' }] },
      'SAUVEGARDE_EMPREINTE_DIFFERENTE',
    ],
    [
      'empreinte attendue vide',
      { empreintesSauvegarde: [{ element: 'a', attendue: '', observee: '' }] },
      'SAUVEGARDE_EMPREINTE_DIFFERENTE',
    ],
    ['dernier état confirmé inconnu', { dernierConfirme: undefined }, 'ETAT_CONFIRME_INCONNU'],
    ['état reconstruit inconnu', { reconstruit: undefined }, 'ETAT_CONFIRME_INCONNU'],
    [
      'écriture confirmée perdue',
      { reconstruit: { dernierRang: 9, empreinteAuRangConfirme: 'ff' } },
      'ECRITURE_CONFIRMEE_PERDUE',
    ],
    [
      'empreinte au rang confirmé différente',
      { reconstruit: { dernierRang: 12, empreinteAuRangConfirme: 'ee' } },
      'EMPREINTE_CONFIRMEE_DIFFERENTE',
    ],
    [
      'rang confirmé absent de la base reconstruite',
      { reconstruit: { dernierRang: 12, empreinteAuRangConfirme: undefined } },
      'EMPREINTE_CONFIRMEE_DIFFERENTE',
    ],
  ] as const)('INV-04 : %s refuse l’écriture', (_n, defaut, motif) => {
    const v = evaluerIntegrite({ ...sain, ...defaut } as ConstatIntegrite, SANS);
    expect(v.ok).toBe(false);
    expect(v.motifs).toEqual([motif]);
  });
  it('INV-04 : une base reconstruite plus avancée que l’ancre est acceptée (rang supérieur, même empreinte)', () => {
    const v = evaluerIntegrite({ ...sain, reconstruit: { dernierRang: 14, empreinteAuRangConfirme: 'ff' } }, SANS);
    expect(v.ok).toBe(true);
  });
  it('CLU-22 : etcd exigé : constat absent, quorum non rétabli ou instantané différent refusent', () => {
    expect(evaluerIntegrite(sain, { exigerEtcd: true }).motifs).toEqual(['ETCD_NON_CONTROLE']);
    const e = avecEtcd.etcd;
    if (e === undefined) throw new Error('banc');
    expect(evaluerIntegrite({ ...avecEtcd, etcd: { ...e, membresSains: 1 } }, { exigerEtcd: true }).motifs).toEqual([
      'ETCD_QUORUM_NON_RETABLI',
    ]);
    expect(
      evaluerIntegrite({ ...avecEtcd, etcd: { ...e, membresAttendus: 0, membresSains: 0 } }, { exigerEtcd: true })
        .motifs,
    ).toEqual(['ETCD_QUORUM_NON_RETABLI']);
    expect(
      evaluerIntegrite(
        { ...avecEtcd, etcd: { ...e, instantane: { element: 'x', attendue: 'bb', observee: 'bc' } } },
        { exigerEtcd: true },
      ).motifs,
    ).toEqual(['ETCD_INSTANTANE_DIFFERENT']);
    expect(
      evaluerIntegrite(
        { ...avecEtcd, etcd: { ...e, instantane: { element: 'x', attendue: '', observee: '' } } },
        { exigerEtcd: true },
      ).motifs,
    ).toEqual(['ETCD_INSTANTANE_DIFFERENT']);
    // etcd non exigé : un constat défectueux n'est pas évalué
    expect(evaluerIntegrite({ ...avecEtcd, etcd: { ...e, membresSains: 0 } }, SANS).ok).toBe(true);
  });
  it('CLU-22 : plusieurs défauts sont tous rapportés', () => {
    const v = evaluerIntegrite(
      {
        chaine: undefined,
        ancre: undefined,
        empreintesSauvegarde: undefined,
        dernierConfirme: undefined,
        reconstruit: undefined,
      },
      SANS,
    );
    expect(v.motifs).toEqual([
      'CHAINE_NON_CONTROLEE',
      'ANCRE_NON_CONTROLEE',
      'SAUVEGARDE_NON_CONTROLEE',
      'ETAT_CONFIRME_INCONNU',
    ]);
  });
});
