/**
 * T3-08 — AUT-04, AUT-05 (erratum E-04) : logique de la politique de déverrouillage des disques. Ces essais jouent la DÉCISION sur des
 * disponibilités FABRIQUÉES (TPM, registres PCR, Tang) : ils ne prouvent PAS qu'un disque réel s'ouvre ou se refuse. La preuve exigée
 * par E-04 (disque extrait, autre support, deux Tang arrêtés, repli Shamir sur LUKS2, mise à jour du noyau) exige TPM 2.0, démarrage
 * sécurisé et deux Tang sur le matériel du MOA : NON VÉRIFIÉ (ENG-07 ; infra/grappe/chiffrement-disques.md,
 * infra/demarrage/essai-deverrouillage-materiel.sh). Mutations : infra/demarrage/mutations.sh.
 */
import { describe, expect, it } from 'vitest';
import {
  creerRepli,
  decider,
  liaisonsRepliNoeud,
  ouvre,
  ouvreLiaisons,
  politiqueNoeud,
  politiqueSocle,
  reconstituerRepli,
  verifierLiaisonsNoeud,
  verifierPolitiqueNoeud,
  verifierPolitiqueSocle,
  type ConfigSss,
  type ContexteDemarrage,
} from '../../apps/api/src/domaine/deverrouillage.js';

const A = 'http://tang-a.site.interne:7500';
const B = 'http://tang-b.site.interne:7500';
const noeud = politiqueNoeud([A, B]);
const dispo = (tpm: boolean, ...tang: string[]) => ({ tpm, tang: new Set(tang) });

describe('AUT-04 E-04 — politique imbriquée : TPM toujours exigé, un Tang suffit', () => {
  it('AUT-04 : la politique du nœud est celle d’E-04 (t=2 ; tpm2 sha256 PCR 7 ; sss t=1 sur deux Tang) et sans violation', () => {
    expect(noeud).toEqual({
      t: 2,
      pins: {
        tpm2: { pcr_bank: 'sha256', pcr_ids: '7' },
        sss: { t: 1, pins: { tang: [{ url: A }, { url: B }] } },
      },
    });
    expect(verifierPolitiqueNoeud(noeud)).toEqual([]);
  });

  it.each([
    ['TPM et Tang A', dispo(true, A), true],
    ['TPM et Tang B', dispo(true, B), true],
    ['TPM et deux Tang', dispo(true, A, B), true],
    ['TPM sans aucun Tang', dispo(true), false],
    ['deux Tang sans TPM (disque emporté sur le réseau)', dispo(false, A, B), false],
    ['un Tang sans TPM', dispo(false, A), false],
    ['ni TPM ni Tang', dispo(false), false],
    ['TPM et un Tang inconnu', dispo(true, 'http://autre:7500'), false],
  ])('AUT-04 : %s → ouvre = %s', (_n, d, attendu) => {
    expect(ouvre(noeud, d)).toBe(attendu);
  });

  it('AUT-04 E-04 pt 1 : la politique PLATE « 2 parmi {TPM, Tang A, Tang B} » ouvre sans TPM : refusée (OUVRE_SANS_TPM)', () => {
    const plate: ConfigSss = {
      t: 2,
      pins: { tpm2: { pcr_bank: 'sha256', pcr_ids: '7' }, tang: [{ url: A }, { url: B }] },
    };
    expect(ouvre(plate, dispo(false, A, B))).toBe(true); // le défaut décrit par E-04
    expect(verifierPolitiqueNoeud(plate)).toContain('OUVRE_SANS_TPM');
  });

  it.each([
    [
      'sans TPM dans la politique',
      { t: 1, pins: { sss: { t: 1, pins: { tang: [{ url: A }, { url: B }] } } } },
      'TPM_ABSENT_DE_LA_POLITIQUE',
    ],
    [
      'un seul Tang',
      { t: 2, pins: { tpm2: { pcr_bank: 'sha256', pcr_ids: '7' }, tang: { url: A } } },
      'MOINS_DE_DEUX_TANG',
    ],
    [
      'les deux Tang exigés (t=2 interne)',
      {
        t: 2,
        pins: {
          tpm2: { pcr_bank: 'sha256', pcr_ids: '7' },
          sss: { t: 2, pins: { tang: [{ url: A }, { url: B }] } },
        },
      },
      'UN_TANG_NE_SUFFIT_PAS',
    ],
    [
      'registres 0 à 9 (le noyau bloque le redémarrage)',
      {
        t: 2,
        pins: {
          tpm2: { pcr_bank: 'sha256', pcr_ids: '0,1,2,3,4,5,6,7,8,9' },
          sss: { t: 1, pins: { tang: [{ url: A }, { url: B }] } },
        },
      },
      'PCR_INATTENDU',
    ],
    [
      'banque sha1',
      {
        t: 2,
        pins: { tpm2: { pcr_bank: 'sha1', pcr_ids: '7' }, sss: { t: 1, pins: { tang: [{ url: A }, { url: B }] } } },
      },
      'BANQUE_PCR_INATTENDUE',
    ],
    [
      'TPM seul (t=1 à la racine) : Tang inutile',
      {
        t: 1,
        pins: { tpm2: { pcr_bank: 'sha256', pcr_ids: '7' }, sss: { t: 1, pins: { tang: [{ url: A }, { url: B }] } } },
      },
      'OUVRE_SANS_TANG',
    ],
    [
      'pin inconnu (échec fermé)',
      {
        t: 2,
        pins: { tpm2: { pcr_bank: 'sha256', pcr_ids: '7' }, sss: { t: 1, pins: { fido: [{ url: A }, { url: B }] } } },
      },
      'MOINS_DE_DEUX_TANG',
    ],
  ] as [string, ConfigSss, string][])('AUT-04 : politique défectueuse (%s) → %s', (_n, p, code) => {
    expect(verifierPolitiqueNoeud(p)).toContain(code);
  });

  it('AUT-04 : politique du nœud avec moins de deux Tang distincts : refusée à la construction', () => {
    expect(() => politiqueNoeud([A])).toThrow(/deux serveurs Tang/);
    expect(() => politiqueNoeud([A, A])).toThrow(/deux serveurs Tang/);
  });

  it('AUT-04 E-04 pt 1 : repli d’imbrication — deux liaisons {TPM + Tang A} et {TPM + Tang B} : mêmes propriétés, jamais sans TPM', () => {
    const l = liaisonsRepliNoeud([A, B]);
    expect(l).toHaveLength(2);
    expect(verifierLiaisonsNoeud(l)).toEqual([]);
    expect(ouvreLiaisons(l, dispo(true, B))).toBe(true);
    expect(ouvreLiaisons(l, dispo(false, A, B))).toBe(false);
    expect(ouvreLiaisons(l, dispo(true))).toBe(false);
    const fautives: ConfigSss[] = [
      { t: 1, pins: { tang: { url: A } } },
      { t: 1, pins: { tang: { url: B } } },
    ];
    expect(verifierLiaisonsNoeud(fautives)).toContain('OUVRE_SANS_TPM');
  });
});

describe('AUT-04 E-04 pt 4 — socle : TPM seul', () => {
  it('AUT-04 : socle = tpm2 seul, PCR 7 (7 et 11 si image unifiée), sans Tang ; sans TPM il reste fermé', () => {
    expect(verifierPolitiqueSocle(politiqueSocle(false), false)).toEqual([]);
    expect(verifierPolitiqueSocle(politiqueSocle(true), true)).toEqual([]);
    expect(ouvre(politiqueSocle(false), dispo(true))).toBe(true);
    expect(ouvre(politiqueSocle(false), dispo(false, A, B))).toBe(false);
    // Un socle chiffré par l'autre socle (Tang) : les deux s'attendent après coupure totale.
    expect(verifierPolitiqueSocle(noeud, false)).toContain('TANG_SUR_LE_SOCLE');
    // Image unifiée sans PCR 11, ou PCR 11 sans image unifiée.
    expect(verifierPolitiqueSocle(politiqueSocle(false), true)).toContain('PCR_INATTENDU');
    expect(verifierPolitiqueSocle(politiqueSocle(true), false)).toContain('PCR_INATTENDU');
  });
});

describe('AUT-04 E-04 — décision au démarrage (preuve exigée, sur contextes fabriqués : NON VÉRIFIÉ sur matériel)', () => {
  const sain: ContexteDemarrage = {
    tpmPresent: true,
    demarrageSecurise: true,
    pcrMesures: { 7: 'aa', 4: 'k1', 11: 'u1' },
    pcrScelles: { 7: 'aa', 4: 'k0', 11: 'u0' },
    tangEnMarche: [A, B],
    surReseauGestion: true,
  };
  const issue = (c: Partial<ContexteDemarrage>, p = noeud) => decider(p, { ...sain, ...c });

  it('AUT-04 : démarrage normal : ouvert, sans saisie', () => {
    expect(issue({})).toEqual({ issue: 'ouvert' });
  });
  it('AUT-04 : un Tang arrêté : ouverture', () => {
    expect(issue({ tangEnMarche: [B] })).toEqual({ issue: 'ouvert' });
    expect(issue({ tangEnMarche: [A] })).toEqual({ issue: 'ouvert' });
  });
  it('AUT-04 AUT-05 : deux Tang arrêtés : refus (le repli de Shamir est le seul chemin)', () => {
    expect(issue({ tangEnMarche: [] })).toEqual({ issue: 'refus', motifs: ['AUCUN_TANG_JOIGNABLE'] });
  });
  it('AUT-04 : disque extrait (autre machine : pas de TPM, autre réseau) : refus', () => {
    const r = issue({ tpmPresent: false, demarrageSecurise: false, surReseauGestion: false });
    expect(r.issue).toBe('refus');
    expect((r as unknown as { motifs: string[] }).motifs).toEqual(
      expect.arrayContaining(['TPM_ABSENT', 'AUCUN_TANG_JOIGNABLE']),
    );
  });
  it('AUT-04 : nœud hors du réseau de gestion (Tang injoignable), même avec son TPM : refus', () => {
    expect(issue({ surReseauGestion: false })).toEqual({ issue: 'refus', motifs: ['AUCUN_TANG_JOIGNABLE'] });
  });
  it('AUT-04 : démarrage depuis un autre support (PCR 7 différent) : refus, même avec les deux Tang', () => {
    expect(issue({ pcrMesures: { ...sain.pcrMesures, 7: 'bb' } })).toEqual({
      issue: 'refus',
      motifs: ['PCR_DIFFERENT'],
    });
  });
  it('AUT-04 : démarrage sécurisé désactivé : refus', () => {
    expect(issue({ demarrageSecurise: false })).toEqual({ issue: 'refus', motifs: ['DEMARRAGE_NON_SECURISE'] });
  });
  it('AUT-04 : sans TPM : refus, même avec les deux Tang (c’est le défaut de la politique plate)', () => {
    expect(issue({ tpmPresent: false })).toEqual({ issue: 'refus', motifs: ['TPM_ABSENT'] });
  });
  it('AUT-04 AUT-14 : mise à jour du noyau (PCR 4 et 11 changent, PCR 7 identique) : redémarrage sans saisie', () => {
    expect(issue({ pcrMesures: { 7: 'aa', 4: 'k2', 11: 'u2' } })).toEqual({ issue: 'ouvert' });
  });
  it('AUT-04 : un registre supprimé de la mesure est un refus, jamais une égalité d’indéfinis', () => {
    expect(issue({ pcrMesures: {}, pcrScelles: {} })).toEqual({ issue: 'refus', motifs: ['PCR_DIFFERENT'] });
  });
  it('AUT-04 E-04 pt 4 : socle : ouvert par le TPM seul, sans aucun Tang ; refus si PCR 7 ou PCR 11 diffère (image unifiée)', () => {
    const s = politiqueSocle(true);
    const scelle = { pcrScelles: sain.pcrMesures };
    expect(issue({ ...scelle, tangEnMarche: [], surReseauGestion: false }, s)).toEqual({ issue: 'ouvert' });
    expect(issue({ ...scelle, pcrMesures: { ...sain.pcrMesures, 11: 'x' } }, s)).toEqual({
      issue: 'refus',
      motifs: ['PCR_DIFFERENT'],
    });
    expect(issue({ ...scelle, pcrMesures: { ...sain.pcrMesures, 7: 'x' } }, s).issue).toBe('refus');
  });
});

describe('AUT-05 — repli de Shamir 3 sur 5, phrase de passe de 128 bits', () => {
  it('AUT-05 : 128 bits ; 3 parts quelconques parmi 5 reconstituent la phrase de passe, pas moins', () => {
    const { passphrase, parts } = creerRepli();
    expect(passphrase).toHaveLength(16);
    expect(parts).toHaveLength(5);
    for (const trio of [
      [0, 1, 2],
      [4, 2, 0],
      [1, 3, 4],
      [0, 1, 2, 3, 4],
    ])
      expect(reconstituerRepli(trio.map((i) => parts[i] as Buffer)).equals(passphrase)).toBe(true);
    expect(() => reconstituerRepli([parts[0], parts[1]] as Buffer[])).toThrow(/3 parts/);
    expect(() => reconstituerRepli([parts[0], parts[0], parts[1]] as Buffer[])).toThrow(/3 parts/);
    expect(() =>
      reconstituerRepli([parts[0] as Buffer, parts[1] as Buffer, (parts[2] as Buffer).subarray(0, 9)]),
    ).toThrow(/longueur/);
  });
  it('AUT-05 E-04 pt 5 : deux parts ne donnent aucune information utile (autre valeur à chaque tirage) ; deux phrases ne se recoupent pas', () => {
    const a = creerRepli();
    const b = creerRepli();
    expect(a.passphrase.equals(b.passphrase)).toBe(false);
    // Avec des parts mélangées entre deux partages, la reconstitution ne rend pas la phrase d'origine.
    const melange = reconstituerRepli([a.parts[0], a.parts[1], b.parts[2]] as Buffer[]);
    expect(melange.equals(a.passphrase)).toBe(false);
    expect(melange.equals(b.passphrase)).toBe(false);
  });
});
