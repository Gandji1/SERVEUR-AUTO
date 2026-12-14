/** DNS-18 — garde-fous contre l'hameçonnage des extensions alignées (E-21 §2, E-03 §5, E-12 §3). */
import { describe, expect, it } from 'vitest';
import {
  certificatPublicInterdit,
  controlerEtiquetteTrompeuse,
  distanceDamerauLevenshtein,
  estExtensionAlignee,
  etiquettesProches,
  NOMS_NOTOIRES,
  nomsNotoiresContenus,
  replierConfusions,
} from '../../contracts/src/hameconnage.js';
import { controlerExtension, lireRacinePublique } from '../../contracts/src/extensions.js';
import { readFileSync } from 'node:fs';

const racine = lireRacinePublique(
  readFileSync(new URL('../../contracts/racine-publique.txt', import.meta.url), 'utf8'),
);

const NOMS = NOMS_NOTOIRES.map((x) => x.nom);

describe('DNS-18 a — étiquettes trompeuses refusées', () => {
  it('DNS-18 a/c : une étiquette com, net, org (ou confondable) est refusée : elle bâtirait `paypal.com.nete`', () => {
    for (const e of ['com', 'net', 'org', 'info', 'biz', 'edu', 'c0m', 'corn', 'n3t'.replace('3', 'e'), '0rg'])
      expect(controlerEtiquetteTrompeuse(e, NOMS)?.refus, e).toBe('EXTENSION_IMITEE');
    // Hors liste : un mot qui contient « com » n'est pas refusé.
    expect(controlerEtiquetteTrompeuse('commerce-cotonou', NOMS)).toBeNull();
  });

  it('DNS-18 a : distance de Damerau-Levenshtein (insertion, suppression, substitution, transposition)', () => {
    expect(distanceDamerauLevenshtein('paypal', 'paypal')).toBe(0);
    expect(distanceDamerauLevenshtein('paypal', 'paypall')).toBe(1);
    expect(distanceDamerauLevenshtein('paypal', 'paypl')).toBe(1);
    expect(distanceDamerauLevenshtein('paypal', 'paypai')).toBe(1);
    expect(distanceDamerauLevenshtein('google', 'googel')).toBe(1);
    expect(distanceDamerauLevenshtein('google', 'gogle')).toBe(1);
    expect(distanceDamerauLevenshtein('google', 'gxxgle')).toBe(2);
  });

  it('DNS-18 a : corpus de refus — identiques, à une lettre, confusables (graine fixe : liste explicite)', () => {
    const corpus: [string, string][] = [
      ['google', 'NOTOIRE_IDENTIQUE'],
      ['pay-pal', 'NOTOIRE_IDENTIQUE'],
      ['western-union', 'NOTOIRE_IDENTIQUE'],
      ['gooogle', 'NOTOIRE_PROCHE'],
      ['googel', 'NOTOIRE_PROCHE'],
      ['gogle', 'NOTOIRE_PROCHE'],
      ['faceboook', 'NOTOIRE_PROCHE'],
      ['micr0soft', 'NOTOIRE_PROCHE'],
      ['amaz0n', 'NOTOIRE_PROCHE'],
      ['rnicrosoft', 'NOTOIRE_CONFUSABLE'],
      ['micr0s0ft', 'NOTOIRE_CONFUSABLE'],
      ['paypa1', 'NOTOIRE_PROCHE'],
      ['paypai', 'NOTOIRE_PROCHE'],
      ['netfllx', 'NOTOIRE_PROCHE'],
      ['vvikipedia', 'NOTOIRE_CONFUSABLE'],
      ['lnstagram', 'NOTOIRE_PROCHE'],
      ['1inkedin', 'NOTOIRE_PROCHE'],
      ['g00gle', 'NOTOIRE_CONFUSABLE'],
      ['impot', 'NOTOIRE_PROCHE'],
      ['gouvv', 'NOTOIRE_PROCHE'],
    ];
    for (const [e, attendu] of corpus) expect(controlerEtiquetteTrompeuse(e, NOMS)?.refus, e).toBe(attendu);
  });

  it('DNS-18 a : toute entrée de la liste notoire est refusée, ainsi que ses variantes à une lettre', () => {
    expect(NOMS_NOTOIRES.length).toBeGreaterThan(30);
    for (const { nom } of NOMS_NOTOIRES) {
      expect(controlerEtiquetteTrompeuse(nom, NOMS), nom).not.toBeNull();
      expect(controlerEtiquetteTrompeuse(`${nom}s`, NOMS), `${nom}s`).not.toBeNull();
      expect(controlerEtiquetteTrompeuse(`x${nom}`, NOMS), `x${nom}`).not.toBeNull();
    }
  });

  it('DNS-18 a : une étiquette sans rapport est admise (pas de faux refus sur un corpus honnête)', () => {
    for (const e of [
      'boulangerie-cotonou',
      'ecole-sainte-anne',
      'cooperative-mil',
      'atelier-bois',
      'radio-parakou',
      'orangerie-du-nord',
    ])
      expect(controlerEtiquetteTrompeuse(e, NOMS), e).toBeNull();
  });

  it('DNS-18 a : la liste est un paramètre (administrable) — un nom ajouté est refusé, un nom absent ne l’est pas', () => {
    expect(controlerEtiquetteTrompeuse('boulangerie', ['boulangerie'])?.refus).toBe('NOTOIRE_IDENTIQUE');
    expect(controlerEtiquetteTrompeuse('google', [])).toBeNull();
  });

  it('DNS-18 a : table de confusions ASCII (0/o, 1/l/i, rn/m, vv/w)', () => {
    expect(replierConfusions('g00gle')).toBe(replierConfusions('google'));
    expect(replierConfusions('paypa1')).toBe(replierConfusions('paypal'));
    expect(replierConfusions('paypai')).toBe(replierConfusions('paypal'));
    expect(replierConfusions('rnicrosoft')).toBe(replierConfusions('microsoft'));
    expect(replierConfusions('vvikipedia')).toBe(replierConfusions('wikipedia'));
  });
});

describe('DNS-18 — extensions alignées, certificats, voisins', () => {
  it('DNS-18 : `.nete` et `.orga` sont alignées ; `.bni`, `.afriq`, `.zeta`, `.souverain` ne le sont pas', () => {
    for (const e of ['nete', 'orga', 'come'])
      expect(estExtensionAlignee(controlerExtension(e, racine).voisines), e).toBe(true);
    for (const e of ['bni', 'afriq', 'zeta', 'souverain'])
      expect(estExtensionAlignee(controlerExtension(e, racine).voisines), e).toBe(false);
  });

  it('DNS-18 b : aucun certificat public pour un nom d’une extension alignée (E-03 §5) ; autres noms non concernés', () => {
    const alignees = new Set(['nete', 'orga']);
    for (const nom of ['boutique.nete', 'a.b.orga', 'BOUTIQUE.NETE.', 'orga'])
      expect(certificatPublicInterdit(nom, alignees), nom).toBe(true);
    for (const nom of ['boutique.bni', 'contenus.souverain-contenus.example', 'netee.example'])
      expect(certificatPublicInterdit(nom, alignees), nom).toBe(false);
  });

  it('DNS-18 d : noms déjà enregistrés proches ou confusables signalés (E-12 §3), identique exclu', () => {
    const existantes = ['boulangerie', 'boulangeria', 'boulangerle', 'garage-nord', 'boulangerie'];
    expect(etiquettesProches('boulangerie', existantes)).toEqual(['boulangeria', 'boulangerle']);
    expect(etiquettesProches('atelier', existantes)).toEqual([]);
  });
});

describe('DNS-18 — formes normalisées, noms notoires contenus', () => {
  it('DNS-18 a : une étiquette à une lettre d’un notoire APRÈS repli des confusions est refusée (rnicrosofl)', () => {
    for (const e of ['rnicrosofl', 'rnicrosoftt', 'paypa1l'])
      expect(controlerEtiquetteTrompeuse(e, NOMS), e).not.toBeNull();
  });

  it('DNS-18 d : les tirets et les confusions rn/vv ne cachent plus un voisin', () => {
    expect(etiquettesProches('a-t-elier', ['atelier'])).toEqual(['atelier']);
    expect(etiquettesProches('rnarnrna', ['mamma'])).toEqual(['mamma']);
    expect(etiquettesProches('vvave', ['wave'])).toEqual(['wave']);
    expect(etiquettesProches('banque', ['banque'], { inclureIdentique: true })).toEqual(['banque']);
    expect(etiquettesProches('banque', ['banque'])).toEqual([]);
  });

  it('DNS-18 c/d : un nom notoire CONTENU dans l’étiquette est signalé (paypal-connexion, apple-id, impots-gouv, orangemoney)', () => {
    const noms = NOMS_NOTOIRES.map((x) => x.nom);
    expect(nomsNotoiresContenus('paypal-connexion', noms)).toEqual(['paypal']);
    expect(nomsNotoiresContenus('apple-id', noms)).toEqual(['apple']);
    expect(nomsNotoiresContenus('impots-gouv', noms)).toEqual(['gouv', 'impots']);
    expect(nomsNotoiresContenus('orangemoney', noms)).toEqual(['orange']);
    expect(nomsNotoiresContenus('mtn-money', noms)).toEqual(['mtn']);
    expect(nomsNotoiresContenus('boulangerie-cotonou', noms)).toEqual([]);
    // Un nom court n'est pas cherché dans un mot (« visa » dans « divisable ») : segment seulement.
    expect(nomsNotoiresContenus('divisable', noms)).toEqual([]);
    expect(nomsNotoiresContenus('visa-voyage', noms)).toEqual(['visa']);
  });
});
