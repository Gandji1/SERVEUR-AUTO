/**
 * T4-01, T4-02 — règles pures de l'accès sans installation (contracts/src/acces.ts) : CLI-01, CLI-05, CLI-18, CLI-25,
 * CLI-29, INV-09, AUT-16, PKI-11, CLI-03 (empreinte), E-01 (origines), E-02 (échelle).
 */
import { describe, expect, it } from 'vitest';
import {
  analyserNomAcces,
  consentementSuffit,
  ConfigurationDomainesInvalide,
  decider,
  domainesActifs,
  ECHELLE,
  empreinteLisible,
  empreinteSha256,
  estNomAcces,
  evaluerAmorcage,
  hoteOrigineN0,
  lireConfigurationDomaines,
  MESSAGE_ACTIVATION,
  PROCEDURE_N2,
  PROPOSITION_N2,
  rolesContenusPour,
  suffixesPsl,
  verifierEmpreinte,
  type ContexteActivation,
  type Niveau,
} from '../../contracts/src/acces.js';

const EXT = new Set(['bni', 'xyz']);
const NIVEAUX = (...n: Niveau[]): ReadonlySet<Niveau> => new Set(n);
const base: ContexteActivation = {
  passerelleJoignable: true,
  clientRequis: false,
  consentements: NIVEAUX(),
  propositionDejaFaite: false,
};

describe('CLI-01 — libellés exacts (E-02 §3)', () => {
  it('CLI-01 : le message d’activation est exactement celui du TDR', () => {
    expect(MESSAGE_ACTIVATION).toBe('Pour accéder à ce site, veuillez cliquer sur Oui.');
  });
  it('CLI-25 : la proposition après ouverture a un libellé distinct de celui de l’activation', () => {
    expect(PROPOSITION_N2.texte).toBe('Installer l’accès direct SouverainNet pour une navigation plus rapide ?');
    expect(PROPOSITION_N2.texte).not.toBe(MESSAGE_ACTIVATION);
    expect([PROPOSITION_N2.oui, PROPOSITION_N2.plusTard, PROPOSITION_N2.lien]).toEqual([
      'Oui',
      'Plus tard',
      'Ce que cela installe',
    ]);
  });
});

describe('CLI-18, CLI-25, CLI-29, E-02 — échelle d’activation', () => {
  it('CLI-18 : passerelle joignable → ouverture immédiate en N0, aucun message bloquant', () => {
    const d = decider(base);
    expect(d.ouvrir).toBe('N0');
    expect(d.afficherMessage).toBe(false);
  });
  it('CLI-25 : la proposition d’un niveau supérieur vient APRÈS l’ouverture, une seule fois par session', () => {
    expect(decider(base).proposer).toBe('N2');
    expect(decider({ ...base, propositionDejaFaite: true }).proposer).toBeNull();
  });
  it('CLI-01 : le message exact n’apparaît qu’au blocage (passerelle injoignable ou client requis) — E-02 §2', () => {
    for (const c of [
      { ...base, passerelleJoignable: false },
      { ...base, clientRequis: true },
    ]) {
      const d = decider(c);
      expect(d.afficherMessage).toBe(true);
      expect(d.ouvrir).toBeNull();
      expect(d.proposer).toBeNull();
    }
  });
  it('CLI-29 : au blocage, le « Oui » vaut consentement à la procédure N2 ; le site s’ouvre en N2 une fois consenti', () => {
    const bloque = { ...base, passerelleJoignable: false };
    expect(decider(bloque).ouiVautProcedureN2).toBe(true);
    expect(decider({ ...bloque, consentements: NIVEAUX('N2') }).ouvrir).toBe('N2');
    expect(decider(base).ouiVautProcedureN2).toBe(false);
    expect(PROCEDURE_N2).toContain('confirmations_du_systeme');
  });
  it('E-02 §4 : le « Oui » de N1 ne vaut jamais consentement N2 ; N3 relève de l’organisation seule', () => {
    expect(consentementSuffit('N2', NIVEAUX('N1'))).toBe(false);
    expect(consentementSuffit('N1', NIVEAUX('N1'))).toBe(true);
    expect(consentementSuffit('N0', NIVEAUX())).toBe(true);
    expect(consentementSuffit('N3', NIVEAUX('N1', 'N2'))).toBe(false);
    expect(consentementSuffit('N3', NIVEAUX(), true)).toBe(true);
    // Bloqué avec seulement N1 accepté : le site ne s’ouvre pas en N2.
    expect(decider({ ...base, passerelleJoignable: false, consentements: NIVEAUX('N1') }).ouvrir).toBeNull();
  });
  it('CLI-26 : N3 n’est jamais proposé à un visiteur ; un appareil administré ne reçoit aucune proposition', () => {
    expect(ECHELLE.find((e) => e.niveau === 'N3')?.propose_au_visiteur).toBe(false);
    expect(decider({ ...base, appareilAdministre: true }).proposer).toBeNull();
    expect(ECHELLE.map((e) => e.niveau)).toEqual(['N0', 'N1', 'N2', 'N3', 'N4']);
    expect(ECHELLE[0]?.installation).toBe('aucune');
  });
});

describe('CLI-05 — noms acceptés par la redirection (aucune redirection ouverte)', () => {
  it('CLI-05 : un nom valide d’une extension déclarée est accepté, mis en minuscules', () => {
    const n = analyserNomAcces('Shop.Boutique.BNI', EXT);
    expect(estNomAcces(n) && n).toMatchObject({ nom: 'shop.boutique.bni', extension: 'bni' });
  });
  it.each([
    ['https://evil.example/', 'FORME'],
    ['//evil.example', 'FORME'],
    ['evil.example/x', 'FORME'],
    ['boutique.bni@evil.example', 'FORME'],
    ['boutique.bni\r\nLocation: x', 'FORME'],
    ['boutique.bni%2f..', 'FORME'],
    ['boutique.bni.', 'ETIQUETTE'],
    ['.bni', 'ETIQUETTE'],
    ['bni', 'FORME'],
    ['boutique.com', 'EXTENSION_NON_DECLAREE'],
    ['boutique.bni.evil.com', 'EXTENSION_NON_DECLAREE'],
    ['bout--ique.bni', 'ETIQUETTE'],
    ['a.bni', 'ETIQUETTE'],
    ['bôutique.bni', 'FORME'],
    ['', 'FORME'],
    [`${'a'.repeat(64)}.bni`, 'ETIQUETTE'],
    [`${'ab.'.repeat(100)}bni`, 'LONGUEUR'],
  ] as const)('CLI-05 : « %s » refusé (%s)', (brut, refus) => {
    expect(analyserNomAcces(brut, EXT)).toBe(refus);
  });
  it('CLI-05 : aucune extension n’est codée en dur — sans déclaration, tout est refusé', () => {
    expect(analyserNomAcces('boutique.bni', new Set())).toBe('EXTENSION_NON_DECLAREE');
  });
});

describe('E-01 — une origine par nom, forme aplatie', () => {
  it('CLI-18 : boutique.bni → boutique--bni.c.<domaine> ; sous-domaine aplati ; génération suffixée', () => {
    expect(hoteOrigineN0('boutique.bni', 1, 'contenus.example', EXT)).toBe('boutique--bni.c.contenus.example');
    expect(hoteOrigineN0('shop.boutique.bni', 1, 'contenus.example', EXT)).toBe(
      'shop--boutique--bni.c.contenus.example',
    );
    expect(hoteOrigineN0('boutique.bni', 3, 'contenus.example', EXT)).toBe('boutique--bni--g3.c.contenus.example');
  });
  it('INV-09 : au-delà de 63 octets, origine de repli « h » + 26 caractères, sans « -- »', () => {
    const long = `${'a'.repeat(30)}.${'b'.repeat(30)}.bni`;
    const h = hoteOrigineN0(long, 1, 'contenus.example', EXT) ?? '';
    expect(h).toMatch(/^h[a-z2-7]{26}\.c\.contenus\.example$/);
    expect(h.includes('--')).toBe(false);
  });
  it('E-01 : deux noms distincts, deux origines distinctes ; un nom hors extensions déclarées n’a aucune origine', () => {
    const a = hoteOrigineN0('boutique.bni', 1, 'c.example', EXT);
    const b = hoteOrigineN0('pirate.bni', 1, 'c.example', EXT);
    expect(a).not.toBe(b);
    expect(hoteOrigineN0('boutique.com', 1, 'c.example', EXT)).toBeNull();
    expect(hoteOrigineN0('boutique.bni/x', 1, 'c.example', EXT)).toBeNull();
  });
  it('E-01 §1, D2 : une extension alignée n’est servie que sous le domaine des extensions alignées', () => {
    expect(rolesContenusPour('xyz', new Set(['xyz']))).toEqual(['contenus_alignees']);
    expect(rolesContenusPour('bni', new Set(['xyz']))).toEqual(['contenus', 'contenus_secours']);
  });
});

const D = (role: string, domaine: string, o: Record<string, unknown> = {}): Record<string, unknown> => ({
  role,
  domaine,
  bureau: 'B1',
  emetteur: 'E1',
  expireLe: '2035-01-01T00:00:00Z',
  certificatExpireLe: '2027-06-01T00:00:00Z',
  ...o,
});
const config = (domaines: unknown[], serie = 1): Buffer => Buffer.from(JSON.stringify({ version: 1, serie, domaines }));
const MAINTENANT = new Date('2027-01-15T00:00:00Z');

describe('AUT-16 et PKI-11 — domaines publics du MOA', () => {
  const complete = [
    D('amorcage', 'acces-un.fr', { bureau: 'B1', emetteur: 'E1' }),
    D('amorcage', 'acces-deux.net', { bureau: 'B2', emetteur: 'E2' }),
    D('identite', 'identite-moa.org', { bureau: 'B1' }),
    D('contenus', 'contenus-moa.com', { bureau: 'B1', psl: 'inscrite' }),
    D('contenus_secours', 'contenus-moa.eu', { bureau: 'B2' }),
    D('contenus_alignees', 'alignees-moa.io', { bureau: 'B1' }),
  ];
  it('AUT-16 : deux domaines, deux bureaux, deux extensions, deux émetteurs : aucun écart', () => {
    const c = lireConfigurationDomaines(config(complete), EXT);
    expect(evaluerAmorcage(c, MAINTENANT)).toEqual([]);
  });
  it('AUT-16 : un seul domaine d’amorçage, un bureau, une extension, un émetteur : écarts signalés (pilote)', () => {
    const c = lireConfigurationDomaines(config([D('amorcage', 'acces-un.fr'), D('contenus', 'contenus-moa.com')]), EXT);
    expect(evaluerAmorcage(c, MAINTENANT)).toEqual([
      'AMORCAGE_MOINS_DE_DEUX',
      'BUREAU_UNIQUE',
      'EXTENSION_UNIQUE',
      'EMETTEUR_UNIQUE',
      'CONTENUS_SANS_SECOURS_DISTINCT',
    ]);
  });
  it('AUT-16 : deux domaines sous la même extension ou chez le même bureau ne comptent pas pour deux', () => {
    const meme = lireConfigurationDomaines(
      config([
        ...complete.slice(2),
        D('amorcage', 'a.fr', { bureau: 'B1' }),
        D('amorcage', 'b.fr', { bureau: 'B1', emetteur: 'E2' }),
      ]),
      EXT,
    );
    const ecarts = evaluerAmorcage(meme, MAINTENANT);
    expect(ecarts).toContain('BUREAU_UNIQUE');
    expect(ecarts).toContain('EXTENSION_UNIQUE');
    expect(ecarts).not.toContain('EMETTEUR_UNIQUE');
  });
  it('AUT-16, PKI-11 : alerte à 90 jours pour le domaine, à 30 jours pour le certificat', () => {
    const proche = (champ: string, jours: number): Buffer =>
      config(
        complete.map((d, i) =>
          i === 0
            ? { ...d, [champ]: new Date(MAINTENANT.getTime() + jours * 86_400_000).toISOString().replace('.000', '') }
            : d,
        ),
      );
    expect(evaluerAmorcage(lireConfigurationDomaines(proche('expireLe', 89), EXT), MAINTENANT)).toContain(
      'DOMAINE_EXPIRATION_PROCHE',
    );
    expect(evaluerAmorcage(lireConfigurationDomaines(proche('expireLe', 91), EXT), MAINTENANT)).not.toContain(
      'DOMAINE_EXPIRATION_PROCHE',
    );
    expect(evaluerAmorcage(lireConfigurationDomaines(proche('certificatExpireLe', 29), EXT), MAINTENANT)).toContain(
      'CERTIFICAT_EXPIRATION_PROCHE',
    );
    expect(evaluerAmorcage(lireConfigurationDomaines(proche('certificatExpireLe', 31), EXT), MAINTENANT)).not.toContain(
      'CERTIFICAT_EXPIRATION_PROCHE',
    );
  });
  it('CLI-21 : un domaine perdu ne compte plus ; les autres continuent de servir', () => {
    const c = lireConfigurationDomaines(config(complete.map((d, i) => (i === 0 ? { ...d, etat: 'perdu' } : d))), EXT);
    expect(domainesActifs(c, 'amorcage').map((d) => d.domaine)).toEqual(['acces-deux.net']);
    expect(evaluerAmorcage(c, MAINTENANT)).toContain('AMORCAGE_MOINS_DE_DEUX');
  });
  it('E-01 §3 : suffixes à inscrire sur la PSL = c.<domaine> de chaque domaine de contenus', () => {
    const c = lireConfigurationDomaines(config(complete), EXT);
    expect(suffixesPsl(c)).toEqual(['c.alignees-moa.io', 'c.contenus-moa.com', 'c.contenus-moa.eu']);
  });
  it.each([
    ['domaine sous une extension souveraine', [D('amorcage', 'acces.bni')]],
    ['domaines imbriqués', [D('amorcage', 'a.fr'), D('contenus', 'c.a.fr')]],
    ['domaine en double', [D('amorcage', 'a.fr'), D('contenus', 'a.fr')]],
    ['rôle inconnu', [D('pirate', 'a.fr')]],
    ['clé inconnue', [D('amorcage', 'a.fr', { secret: 'x' })]],
    ['domaine mal formé', [D('amorcage', 'a b.fr')]],
    ['date mal formée', [D('amorcage', 'a.fr', { expireLe: 'demain' })]],
    ['état inconnu', [D('amorcage', 'a.fr', { etat: 'ouvert' })]],
    ['liste vide', []],
  ])('E-01, INV-02 : configuration refusée — %s', (_n, domaines) => {
    expect(() => lireConfigurationDomaines(config(domaines), EXT)).toThrow(ConfigurationDomainesInvalide);
  });
  it('refus : JSON illisible, version ou série invalide, clé supplémentaire au niveau racine', () => {
    for (const brut of [
      '{',
      '[]',
      JSON.stringify({ version: 2, serie: 1, domaines: [D('amorcage', 'a.fr')] }),
      JSON.stringify({ version: 1, serie: 0, domaines: [D('amorcage', 'a.fr')] }),
      JSON.stringify({ version: 1, serie: 1, domaines: [D('amorcage', 'a.fr')], extra: 1 }),
    ])
      expect(() => lireConfigurationDomaines(brut, EXT)).toThrow(ConfigurationDomainesInvalide);
  });
});

describe('CLI-03 — empreinte vérifiable du fichier de repli', () => {
  const fichier = Buffer.from('{"version":1}');
  it('CLI-03 : l’empreinte SHA-256 se vérifie ; majuscules, espaces et deux-points tolérés ; un octet de différence refuse', () => {
    const h = empreinteSha256(fichier);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(verifierEmpreinte(fichier, h)).toBe(true);
    expect(verifierEmpreinte(fichier, empreinteLisible(h).toUpperCase())).toBe(true);
    expect(verifierEmpreinte(Buffer.from('{"version":2}'), h)).toBe(false);
    expect(verifierEmpreinte(fichier, h.slice(0, 63))).toBe(false);
    expect(verifierEmpreinte(fichier, '')).toBe(false);
    expect(empreinteLisible(h).split(' ')).toHaveLength(16);
  });
});
