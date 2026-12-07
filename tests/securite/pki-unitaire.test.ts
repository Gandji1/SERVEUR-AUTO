/**
 * T2-04 — PKI-01 (contrainte relue dans de vrais certificats), PKI-05 (bornes des alertes), PKI-06 (ajout d'une
 * extension), PKI-10 (configuration régionale) et D38 (renouvellement au changement de génération).
 * Les certificats sont de vrais certificats X.509 signés par OpenSSL avec des clés éphémères.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  alerterEcheances,
  construireContrainte,
  controlerChaine,
  controlerConfigurationRegionale,
  evaluerEcheance,
  lireContrainte,
  manquementsContrainte,
  nomPermis,
  planRenouvellementGeneration,
  refusActivationExtension,
  roleDe,
  versOpenssl,
} from '../../apps/api/src/domaine/pki.js';
import { EXTENSIONS_ESSAI, ouvrirAtelier, type Atelier } from './pki-outils.js';

let a: Atelier;
let sans: Atelier;
const JOUR = 86_400_000;

beforeAll(() => {
  a = ouvrirAtelier();
  a.lancer('racine', ['racine']);
  a.lancer('intermediaire', ['racine', 'inter-mere']);
  a.lancer('feuille', ['inter-mere', 'boutique.bni', 'DNS:boutique.bni', '30']);
  // Témoin : intermédiaire émis SANS contrainte sous une racine qui en porte une.
  sans = ouvrirAtelier();
  sans.lancer('racine', ['racine']);
  sans.lancer('intermediaire', ['racine', 'inter-libre'], { SANS_CONTRAINTE: '1' });
}, 60_000);
afterAll(() => {
  a.nettoyer();
  sans.nettoyer();
});

describe('PKI-01 — la contrainte voulue et la contrainte réellement signée', () => {
  it('PKI-01 : construireContrainte ferme IP, courriels et URI et reste critique (E-18 §1)', () => {
    const c = construireContrainte({ extensions: EXTENSIONS_ESSAI });
    expect(c.critique).toBe(true);
    expect(c.ipExclues).toEqual(['0.0.0.0/0', '::/0']);
    expect(manquementsContrainte(c)).toEqual([]);
    expect(versOpenssl(c)).toContain('excluded;IP:0.0.0.0/0.0.0.0');
  });

  it('PKI-01 : la racine et l’intermédiaire signés portent exactement la contrainte voulue, critique', () => {
    const voulue = construireContrainte({ extensions: EXTENSIONS_ESSAI });
    for (const c of [a.cert('racine'), a.cert('inter-mere')]) {
      const lue = lireContrainte(c);
      expect(lue?.critique).toBe(true);
      expect(lue?.dnsPermis).toEqual([...voulue.dnsPermis]);
      expect(lue?.ipExclues).toEqual(['0.0.0.0/0', '::/0']);
      expect(lue?.courrielPermis).toEqual(['invalid']);
      expect(lue?.uriPermis).toEqual(['invalid']);
    }
    expect(roleDe(a.cert('racine'))).toBe('racine');
    expect(roleDe(a.cert('inter-mere'))).toBe('intermediaire');
    expect(roleDe(a.cert('boutique.bni'))).toBe('site');
    expect(controlerChaine([a.cert('racine'), a.cert('inter-mere'), a.cert('boutique.bni')])).toEqual([]);
  });

  it('PKI-01 : un intermédiaire sans contrainte est détecté, la racine seule ne suffit pas', () => {
    const m = controlerChaine([sans.cert('racine'), sans.cert('inter-libre')]);
    expect(m).toHaveLength(1);
    expect(m[0]?.role).toBe('intermediaire');
    expect(m[0]?.raisons).toContain('aucune contrainte de noms');
  });

  it('PKI-01 : une contrainte incomplète (DNS seul, non critique, IP ouvertes) est refusée motif par motif', () => {
    const base = construireContrainte({ extensions: ['bni'] });
    expect(manquementsContrainte({ ...base, critique: false })).toContain('contrainte non critique');
    expect(manquementsContrainte({ ...base, ipExclues: [] })[0]).toMatch(/adresses IP non fermées/);
    expect(manquementsContrainte({ ...base, ipExclues: ['0.0.0.0/0'] })[0]).toMatch(/adresses IP non fermées/);
    expect(manquementsContrainte({ ...base, courrielPermis: [] })).toContain('adresses électroniques non fermées');
    expect(manquementsContrainte({ ...base, uriPermis: ['exemple.test'] })).toContain('URI non fermés');
    expect(manquementsContrainte({ ...base, dnsPermis: [] })[0]).toMatch(/aucun nom DNS permis/);
    expect(manquementsContrainte({ ...base, dnsPermis: ['.'] })).toContain('sous-arbre DNS vide : tout est permis');
  });

  it('PKI-01 : plages internes (intermédiaire de grappe) permises à la place de l’exclusion totale ; entrées invalides refusées', () => {
    const g = construireContrainte({ extensions: ['bni'], internes: ['internal'], plagesInternes: ['10.0.0.0/8'] });
    expect(g.dnsPermis).toEqual(['bni', 'internal']);
    expect(g.ipExclues).toEqual([]);
    expect(manquementsContrainte(g)).toEqual([]);
    expect(versOpenssl(g)).toContain('permitted;IP:10.0.0.0/255.0.0.0');
    expect(() => construireContrainte({ extensions: [] })).toThrow(/aucune extension/);
    expect(() => construireContrainte({ extensions: ['B ni'] })).toThrow(/extension invalide/);
    expect(() => construireContrainte({ extensions: ['bni'], plagesInternes: ['10.0.0.0/33'] })).toThrow(/plage/);
    expect(() => construireContrainte({ extensions: ['bni'], plagesInternes: ['300.0.0.0/8'] })).toThrow(/plage/);
  });

  it('PKI-01 : nomPermis suit RFC 5280 (suffixe par étiquettes entières ; l’extension seule est permise)', () => {
    const c = construireContrainte({ extensions: ['bni'] });
    expect(nomPermis(c, 'boutique.bni')).toBe(true);
    expect(nomPermis(c, 'BNI')).toBe(true);
    expect(nomPermis(c, 'boutique.xbni')).toBe(false);
    expect(nomPermis(c, 'google.com')).toBe(false);
    expect(nomPermis({ ...c, dnsExclus: ['interdit.bni'] }, 'a.interdit.bni')).toBe(false);
  });
});

describe('PKI-06 — ajouter une extension impose de vérifier la contrainte', () => {
  const chaine = (): ReturnType<Atelier['cert']>[] => [a.cert('racine'), a.cert('inter-mere')];

  it('PKI-06 : une extension couverte par la chaîne publiée est admise', () => {
    expect(refusActivationExtension('afriq', chaine())).toEqual([]);
    expect(refusActivationExtension('ORGA', chaine())).toEqual([]);
  });

  it('PKI-06 : une extension hors contrainte est refusée par la racine ET l’intermédiaire : nouvelle chaîne à publier', () => {
    const r = refusActivationExtension('nouvelle', chaine());
    expect(r.map((x) => x.role).sort()).toEqual(['intermediaire', 'racine']);
    expect(r[0]?.raison).toMatch(/hors de la contrainte de noms/);
  });

  it('PKI-06 : une chaîne dont l’intermédiaire n’est pas contraint refuse toute extension (rien n’est prouvé)', () => {
    const r = refusActivationExtension('bni', [sans.cert('racine'), sans.cert('inter-libre')]);
    expect(r).toHaveLength(1);
    expect(r[0]?.raison).toBe('aucune contrainte de noms');
  });

  it('PKI-06 : une chaîne sans racine refuse', () => {
    expect(refusActivationExtension('bni', [a.cert('inter-mere')])[0]?.raison).toBe('chaîne sans racine');
  });

  it('PKI-06 : nouvel intermédiaire sous la même racine, étendu à la nouvelle extension : seule la racine bloque encore', () => {
    // E-18 §4 : la liste est figée avant la racine. Une extension hors de la racine exige donc une décision du MOA,
    // pas un nouvel intermédiaire : la racine refuse même si l'intermédiaire la permet.
    const racine = ouvrirAtelier({ extensions: EXTENSIONS_ESSAI });
    try {
      racine.lancer('racine', ['racine']);
      // intermédiaire avec contrainte étendue, signé par la racine d'origine
      racine.lancer('intermediaire', ['racine', 'inter-2'], {
        CONTRAINTE: versOpenssl(construireContrainte({ extensions: [...EXTENSIONS_ESSAI, 'nouvelle'] })),
      });
      const r = refusActivationExtension('nouvelle', [racine.cert('racine'), racine.cert('inter-2')]);
      expect(r.map((x) => x.role)).toEqual(['racine']);
    } finally {
      racine.nettoyer();
    }
  });
});

describe('PKI-05 — alertes d’expiration, bornes', () => {
  const fin = (c: ReturnType<Atelier['cert']>): number => new Date(c.validTo).getTime();

  it('PKI-05 : site — pas d’alerte à 10 jours pile (« sous 10 jours » est strict) ni au-dessus, alerte à 1 s de moins', () => {
    const site = a.cert('boutique.bni');
    expect(evaluerEcheance(site, new Date(fin(site) - 10 * JOUR - 1000)).etat).toBe('ok');
    expect(evaluerEcheance(site, new Date(fin(site) - 10 * JOUR)).etat).toBe('ok');
    expect(evaluerEcheance(site, new Date(fin(site) - 10 * JOUR + 1000)).etat).toBe('alerte');
    expect(evaluerEcheance(site, new Date(fin(site) - 1000)).etat).toBe('alerte');
    expect(evaluerEcheance(site, new Date(fin(site))).etat).toBe('expire');
    expect(evaluerEcheance(site, new Date(fin(site) + JOUR)).etat).toBe('expire');
  });

  it('PKI-05 : intermédiaire — seuil de 180 jours, mêmes bornes ; la racine aussi (E-18 §4)', () => {
    const inter = a.cert('inter-mere');
    expect(evaluerEcheance(inter, new Date(fin(inter) - 180 * JOUR)).etat).toBe('ok');
    expect(evaluerEcheance(inter, new Date(fin(inter) - 180 * JOUR + 1000)).etat).toBe('alerte');
    const racine = a.cert('racine');
    expect(evaluerEcheance(racine, new Date(fin(racine) - 181 * JOUR)).etat).toBe('ok');
    expect(evaluerEcheance(racine, new Date(fin(racine) - 179 * JOUR)).etat).toBe('alerte');
  });

  it('PKI-05 : un site de 30 jours fraîchement émis n’alerte pas ; un intermédiaire de 2 ans non plus', () => {
    const t = new Date(new Date(a.cert('boutique.bni').validFrom).getTime() + 1000);
    expect(evaluerEcheance(a.cert('boutique.bni'), t).etat).toBe('ok');
    expect(evaluerEcheance(a.cert('inter-mere'), t).etat).toBe('ok');
  });

  it('PKI-05 : alerterEcheances émet une alerte par certificat sous son seuil, une erreur pour un expiré, rien sinon', () => {
    const site = a.cert('boutique.bni');
    const inter = a.cert('inter-mere');
    const recu: [string, string, Record<string, unknown>][] = [];
    const emettre = (n: 'alerte' | 'erreur', m: string, c: Record<string, unknown>): void => void recu.push([n, m, c]);
    // à J+25 : le site (30 j) a 5 jours restants ; l'intermédiaire (2 ans) en a ~705
    const t = new Date(fin(site) - 5 * JOUR);
    const etats = alerterEcheances([site, inter], t, emettre);
    expect(etats.map((e) => e.etat)).toEqual(['alerte', 'ok']);
    expect(recu).toHaveLength(1);
    expect(recu[0]?.[0]).toBe('alerte');
    expect(recu[0]?.[2]).toMatchObject({ role: 'site', seuilJours: 10 });
    recu.length = 0;
    alerterEcheances([site], new Date(fin(site) + 1000), emettre);
    expect(recu[0]?.[0]).toBe('erreur');
    recu.length = 0;
    alerterEcheances([site, inter], new Date(fin(site) - 11 * JOUR), emettre);
    expect(recu).toEqual([]);
  });
});

describe('PKI-10 — configuration d’une région isolée', () => {
  const region = ['ca.region-b.interne'];
  const ok = {
    crt: '/i/crt.pem',
    key: '/i/cle.pem',
    dnsNames: region,
    authority: { provisioners: [{ type: 'ACME', name: 'acme', challenges: ['http-01', 'tls-alpn-01'] }] },
  };

  it('PKI-10 : une configuration locale (intermédiaire propre, http-01 et tls-alpn-01) est admise', () => {
    expect(controlerConfigurationRegionale(ok, region)).toEqual([]);
  });

  it('PKI-10 : dns-01, validations non bornées, autorité hors région ou absence d’ACME sont refusés', () => {
    const avec = (p: unknown): string[] =>
      controlerConfigurationRegionale({ ...ok, authority: { provisioners: p } }, region);
    expect(avec([{ type: 'ACME', challenges: ['dns-01'] }])[0]).toMatch(/non locale : dns-01/);
    expect(avec([{ type: 'ACME', challenges: ['http-01', 'dns-01'] }])[0]).toMatch(/non locale/);
    expect(avec([{ type: 'ACME' }])[0]).toMatch(/challenges absent/);
    expect(avec([{ type: 'ACME', challenges: [] }])[0]).toMatch(/non locale/);
    expect(avec([{ type: 'JWK' }])).toContain('aucun provisionneur ACME');
    expect(avec(undefined)).toContain('aucun provisionneur ACME');
    expect(controlerConfigurationRegionale({ ...ok, dnsNames: ['ca.region-mere.interne'] }, region)[0]).toMatch(
      /hors de la région/,
    );
    expect(controlerConfigurationRegionale({ ...ok, dnsNames: [] }, region)[0]).toMatch(/hors de la région/);
    expect(controlerConfigurationRegionale({ ...ok, key: undefined }, region)[0]).toMatch(/intermédiaire/);
  });
});

describe('DNS-07 / D38 — renouvellement au changement de génération', () => {
  const emis = [
    { numeroSerie: 'A1', nom: 'boutique.bni', generation: 1 },
    { numeroSerie: 'A2', nom: 'boutique.bni', generation: 2 },
    { numeroSerie: 'B1', nom: 'blog.bni', generation: 0 },
  ];

  it('DNS-07 : un certificat d’une génération antérieure est à remplacer ; la génération courante et inconnue, non', () => {
    const p = planRenouvellementGeneration(
      emis,
      new Map([
        ['boutique.bni', 2],
        ['blog.bni', 0],
      ]),
    );
    expect(p).toEqual({ aRenouveler: ['A1'], noms: ['boutique.bni'] });
    expect(planRenouvellementGeneration(emis, new Map())).toEqual({ aRenouveler: [], noms: [] });
  });

  it('DNS-07 : plusieurs générations d’avance remplacent tout ce qui est périmé, un nom une seule fois', () => {
    const p = planRenouvellementGeneration(emis, new Map([['boutique.bni', 5]]));
    expect(p.aRenouveler).toEqual(['A1', 'A2']);
    expect(p.noms).toEqual(['boutique.bni']);
  });
});
