/**
 * T2-02 — calculs purs du service de résolution : contenu des zones, enregistrements de passerelle,
 * configuration du frontal, suivi des numéros de série, topologie. Le comportement des serveurs réels est
 * essayé dans tests/integration/dns.test.ts ; ici, les bornes et les refus.
 */
import { describe, expect, it } from 'vitest';
import { configurationDnsdist, type Frontal } from '../../apps/api/src/domaine/dns-frontal.js';
import {
  absolu,
  controlerPointsResolution,
  DIVERGENCE_SERIES_MAX_S,
  ecartZone,
  enregistrementPasserelle,
  EXPIRATION_SECONDAIRE_S,
  soa,
  soaSansSerie,
  suivreSeries,
  TTL_PASSERELLE_S,
  zoneExtension,
  zoneSante,
  ZONE_SANTE,
  type NomRegistre,
  type RegionPasserelles,
} from '../../apps/api/src/domaine/zones-dns.js';

const REGION_A: RegionPasserelles = {
  nom: 'a',
  reseauxLocaux: ['10.70.8.0/22'],
  reseauxProches: [],
  adressesLocales: ['10.70.0.31'],
  adressesPubliques: ['192.0.2.1', '192.0.2.2', '2001:db8::1'],
};
const REGIONS: RegionPasserelles[] = [
  REGION_A,
  {
    nom: 'b',
    reseauxLocaux: [],
    reseauxProches: ['198.51.100.0/24'],
    adressesLocales: [],
    adressesPubliques: ['192.0.2.9'],
  },
];
const P = {
  serveursNoms: ['ns1.souverain.invalid', 'ns2.souverain.invalid'],
  responsable: 'hostmaster.souverain.invalid',
  regions: REGIONS,
};
const nom = (
  etat: string,
  enregistrements: NomRegistre['enregistrements'] = [],
  titulaire: string | null = 'org1',
): NomRegistre => ({ etiquette: 'site', etat, titulaire, enregistrements });
/** Noms résolus de chaque organisation (toutes extensions), tels que les calcule le réconciliateur. */
const TITULAIRES = new Map([
  ['site.bni.', 'org1'],
  ['vitrine.afriq.', 'org1'],
  ['autre.bni.', 'org2'],
]);
const enr = (e: Partial<NomRegistre['enregistrements'][number]>): NomRegistre['enregistrements'][number] => ({
  sousDomaine: 'h',
  type: 'A',
  valeur: '198.51.100.1',
  priorite: null,
  ttl: 300,
  ...e,
});
const FRONTAL: Frontal = {
  zonesSouveraines: ['bni', 'afriq'],
  zoneAmorcage: 'amorcage.example',
  reseauxLocaux: ['10.70.8.0/22'],
  secondaires: ['10.70.2.11:53', '10.70.2.12:53'],
  certificat: '/etc/dnsdist/cert.pem',
  cle: '/etc/dnsdist/cle.pem',
  debitParSource: 50,
};

describe('T2-02 — zones calculées depuis le registre', () => {
  it('DNS-15 (E-23) : SOA — expiration d’au moins 60 jours sur les secondaires', () => {
    expect(EXPIRATION_SECONDAIRE_S).toBeGreaterThanOrEqual(60 * 86_400);
    expect(soa(P).split(' ')[5]).toBe(String(EXPIRATION_SECONDAIRE_S));
    expect(soaSansSerie('a. b. 7 1 2 3 4')).toBe(soaSansSerie('a. b. 2026120412 1 2 3 4'));
  });

  it('DNS-11 : aucun nom hors de la zone ni valeur non validée n’entre dans un enregistrement', () => {
    for (const mauvais of ["a';os.execute('x')--", 'a..b', '-a.b', 'a b', `${'a'.repeat(64)}.b`, ''])
      expect(() => absolu(mauvais), mauvais).toThrow();
    expect(absolu('Site.BNI')).toBe('site.bni.');
    expect(() =>
      enregistrementPasserelle([{ ...REGION_A, adressesPubliques: ["1.2.3.4'}) os.exit() --"] }], 4),
    ).toThrow(/adresse/);
    expect(() => enregistrementPasserelle([{ ...REGION_A, reseauxLocaux: ["10.0.0.0/8'})"] }], 4)).toThrow(/réseau/);
    expect(() => enregistrementPasserelle([{ ...REGION_A, reseauxLocaux: ['10.0.0.0/33'] }], 4)).toThrow(/réseau/);
    expect(() => enregistrementPasserelle([], 4)).toThrow();
  });

  it('DNS-13, DNS-14 : passerelles — vue locale, région proche, puis ordre déclaré ; contrôle de santé', () => {
    const lua = enregistrementPasserelle(REGIONS, 4);
    expect(lua.startsWith(';')).toBe(true);
    const lignes = lua.split(' if ');
    // Réseau local de la région A : adresses locales d'abord, puis publiques de A, puis de B.
    expect(lua).toContain(
      "if netmask({'10.70.8.0/22'}) then return ifportup(443,{{'10.70.0.31'},{'192.0.2.1','192.0.2.2'},{'192.0.2.9'}},o) end",
    );
    // Client rattaché à B : B d'abord, puis A.
    expect(lua).toContain(
      "if netmask({'198.51.100.0/24'}) then return ifportup(443,{{'192.0.2.9'},{'192.0.2.1','192.0.2.2'}},o) end",
    );
    expect(lua.endsWith("return ifportup(443,{{'192.0.2.1','192.0.2.2'},{'192.0.2.9'}},o)")).toBe(true);
    expect(lignes.length).toBe(3);
    // IPv6 : seules les adresses de cette famille.
    expect(enregistrementPasserelle(REGIONS, 6)).toContain("{{'2001:db8::1'}}");
    expect(TTL_PASSERELLE_S).toBe(60);
  });

  it('INV-05 : états du nom — résolus, page d’information, ou rien (§9.3)', () => {
    const avec = [enr({}), enr({ sousDomaine: 'www', type: 'CNAME', valeur: 'h.site.bni' })];
    for (const etat of ['ACTIF', 'EXPIRATION_PROCHE', 'GRACE', 'TRANSFERT_EN_ATTENTE']) {
      const z = zoneExtension('bni', [nom(etat, avec)], new Set(), P, TITULAIRES);
      expect(
        z.rrsets.map((r) => `${r.name} ${r.type}`),
        etat,
      ).toEqual(['bni. NS', 'bni. SOA', 'h.site.bni. A', 'site.bni. LUA', 'www.site.bni. CNAME']);
      expect(z.ecartes, etat).toEqual([]);
    }
    for (const etat of ['SUSPENDU', 'GRACE_SUSPENDUE']) {
      const z = zoneExtension('bni', [nom(etat, avec)], new Set(), P, TITULAIRES);
      // Un seul ensemble LUA porte les deux familles (A et AAAA), comme PowerDNS les range.
      const lua = z.rrsets.filter((r) => r.name === 'site.bni.');
      expect(
        lua.map((r) => r.type),
        etat,
      ).toEqual(['LUA']);
      expect(
        lua[0]?.records.map((r) => r.content.split(' ')[0]),
        etat,
      ).toEqual(['A', 'AAAA']);
      expect(
        z.rrsets.filter((r) => r.name !== 'bni.').map((r) => r.name),
        etat,
      ).toEqual(['site.bni.']);
    }
    for (const etat of ['RESERVE', 'RETENTION', 'QUARANTAINE', 'BLOQUE', 'REVUE', 'DISPONIBLE'])
      expect(
        zoneExtension('bni', [nom(etat, avec)], new Set(), P, TITULAIRES).rrsets.map((r) => r.type),
        etat,
      ).toEqual(['NS', 'SOA']);
  });

  it('DNS-08, DNS-09 : contenus canoniques ; une valeur non représentable est écartée, jamais bloquante', () => {
    const z = zoneExtension(
      'bni',
      [
        nom('ACTIF', [
          enr({ ttl: 600 }),
          enr({ valeur: '198.51.100.2', ttl: 120 }),
          enr({ type: 'AAAA', valeur: '2001:0DB8:0000:0000::0001'.toLowerCase() }),
          enr({ sousDomaine: '', type: 'MX', valeur: 'mx.site.bni', priorite: 10 }),
          enr({ sousDomaine: '', type: 'TXT', valeur: 'été\t;' }),
          enr({ sousDomaine: 'long', type: 'TXT', valeur: 'x'.repeat(300) }),
          enr({ sousDomaine: 'q', type: 'TXT', valeur: 'a"b' }),
          enr({ sousDomaine: 'r', type: 'TXT', valeur: 'a\\b' }),
          enr({ sousDomaine: 'c', type: 'CNAME', valeur: 'pas un nom' }),
        ]),
      ],
      new Set(),
      P,
    );
    const de = (n: string, t: string): string[] =>
      z.rrsets.find((r) => r.name === n && r.type === t)?.records.map((r) => r.content) ?? [];
    expect(de('h.site.bni.', 'A')).toEqual(['198.51.100.1', '198.51.100.2']);
    // Un ensemble porte la durée de vie la plus courte de ses membres.
    expect(z.rrsets.find((r) => r.name === 'h.site.bni.' && r.type === 'A')?.ttl).toBe(120);
    expect(de('h.site.bni.', 'AAAA')).toEqual(['2001:db8::1']);
    expect(de('site.bni.', 'MX')).toEqual(['10 mx.site.bni.']);
    expect(de('site.bni.', 'TXT')).toEqual(['"\\195\\169t\\195\\169\\009;"']);
    expect(de('long.site.bni.', 'TXT')).toEqual([`"${'x'.repeat(255)}" "${'x'.repeat(45)}"`]);
    expect(z.ecartes).toEqual([
      'q.site.bni. TXT a"b : guillemet ou barre oblique inverse non représentable dans un TXT',
      'r.site.bni. TXT a\\b : guillemet ou barre oblique inverse non représentable dans un TXT',
      'c.site.bni. CNAME pas un nom : nom de domaine invalide : "pas un nom"',
    ]);
  });

  it('INV-05 (E-14) : apex et noms hébergés aux passerelles ; les A/AAAA de titulaire y sont écartés', () => {
    const z = zoneExtension(
      'bni',
      [
        nom('ACTIF', [
          enr({ sousDomaine: '' }),
          enr({ sousDomaine: '', type: 'AAAA', valeur: '2001:db8::5' }),
          enr({ sousDomaine: '', type: 'TXT', valeur: 'v' }),
          enr({ sousDomaine: 'app' }),
          enr({ sousDomaine: 'api' }),
        ]),
      ],
      new Set(['app.site.bni.']),
      P,
      TITULAIRES,
    );
    // Apex non hébergé : géré par la plateforme lui aussi (E-14), TXT du titulaire conservé.
    expect(z.rrsets.filter((r) => r.name === 'site.bni.').map((r) => `${r.type} ${String(r.ttl)}`)).toEqual([
      'LUA 60',
      'TXT 300',
    ]);
    expect(z.rrsets.filter((r) => r.name === 'app.site.bni.').map((r) => r.type)).toEqual(['LUA']);
    expect(z.rrsets.find((r) => r.name === 'api.site.bni.')?.records).toEqual([{ content: '198.51.100.1' }]);
    expect(z.ecartes).toEqual([
      'site.bni. A 198.51.100.1 : adresse gérée par la plateforme (E-14)',
      'site.bni. AAAA 2001:db8::5 : adresse gérée par la plateforme (E-14)',
      'app.site.bni. A 198.51.100.1 : adresse gérée par la plateforme (E-14)',
    ]);
  });

  it('E-15 : un CNAME ne vise qu’un nom résolu de la même organisation, sinon il est désactivé', () => {
    const cname = (sousDomaine: string, valeur: string): NomRegistre['enregistrements'][number] =>
      enr({ sousDomaine, type: 'CNAME', valeur });
    const cibles = [
      cname('a', 'vitrine.afriq'), // même organisation, autre extension : admis
      cname('b', 'www.vitrine.afriq.'), // sous-domaine d'un nom de l'organisation : admis
      cname('c', 'autre.bni'), // autre organisation
      cname('d', 'inconnu.bni'), // nom non résolu (suspendu, expiré, absent)
      cname('e', 'exemple.com'), // hors écosystème
      cname('f', 'afriq'), // extension elle-même
    ];
    const z = zoneExtension('bni', [nom('ACTIF', cibles)], new Set(), P, TITULAIRES);
    expect(z.rrsets.filter((r) => r.type === 'CNAME').map((r) => `${r.name} ${r.records[0]?.content ?? ''}`)).toEqual([
      'a.site.bni. vitrine.afriq.',
      'b.site.bni. www.vitrine.afriq.',
    ]);
    const motif = 'CNAME désactivé : cible hors des noms publiés de l’organisation (E-15)';
    expect(z.ecartes).toEqual([
      `c.site.bni. CNAME autre.bni : ${motif}`,
      `d.site.bni. CNAME inconnu.bni : ${motif}`,
      `e.site.bni. CNAME exemple.com : ${motif}`,
      `f.site.bni. CNAME afriq : ${motif}`,
    ]);
    // Sans titulaire connu, aucun CNAME n'est publié ; sans carte des titulaires non plus (refus par défaut).
    expect(
      zoneExtension('bni', [nom('ACTIF', cibles, null)], new Set(), P, TITULAIRES).rrsets.some(
        (r) => r.type === 'CNAME',
      ),
    ).toBe(false);
    expect(zoneExtension('bni', [nom('ACTIF', cibles)], new Set(), P).rrsets.some((r) => r.type === 'CNAME')).toBe(
      false,
    );
  });

  it('DNS-13, DNS-14 : zone de santé — mêmes contrôles que les passerelles, pour TOUTES leurs adresses', () => {
    const z = zoneSante(P);
    expect(ZONE_SANTE).toBe('sante-passerelles.invalid.');
    expect(z.map((r) => `${r.name} ${r.type}`).sort()).toEqual([
      'sante-passerelles.invalid. LUA',
      'sante-passerelles.invalid. NS',
      'sante-passerelles.invalid. SOA',
    ]);
    const corps = z.find((r) => r.type === 'LUA')?.records[0]?.content ?? '';
    // Adresses locales et publiques de toutes les régions, par famille ; réponse constante (rien n'est révélé).
    expect(corps).toBe(
      `A ";local o={selector='all',backupSelector='all'} ifportup(443,{{'10.70.0.31','192.0.2.1','192.0.2.2','192.0.2.9'}},o) ifportup(443,{{'2001:db8::1'}},o) return '127.0.0.1'"`,
    );
    // Les options sont EXACTEMENT celles des enregistrements de passerelle (PowerDNS : un contrôle par
    // adresse, port et options) — sinon la zone de santé lancerait d'autres contrôles que ceux servis.
    const options = (t: string): string => /local o=\{[^}]*\}/.exec(t)?.[0] ?? 'absentes';
    expect(options(corps)).toBe(options(enregistrementPasserelle(REGIONS, 4)));
    expect(() => zoneSante({ ...P, regions: [{ ...REGION_A, adressesLocales: ["1.2.3.4'"] }] })).toThrow(/adresse/);
  });

  it('INV-07 : écart de zone — rien si seul le numéro de série diffère ; remplacements et suppressions sinon', () => {
    const voulue = zoneExtension('bni', [nom('ACTIF', [enr({})])], new Set(), P).rrsets;
    const servie = voulue.map((r) => (r.type === 'SOA' ? { ...r, records: [{ content: soa(P, 2026120405) }] } : r));
    expect(ecartZone(voulue, servie)).toEqual({ remplacer: [], supprimer: [] });
    const plus = [...servie, { name: 'vieux.bni.', type: 'A', ttl: 60, records: [{ content: '192.0.2.7' }] }];
    expect(ecartZone(voulue, plus).supprimer).toEqual([{ name: 'vieux.bni.', type: 'A' }]);
    const autreTtl = servie.map((r) => (r.type === 'A' ? { ...r, ttl: 61 } : r));
    expect(ecartZone(voulue, autreTtl).remplacer.map((r) => r.type)).toEqual(['A']);
  });
});

describe('T2-02 — numéros de série (DNS-15)', () => {
  const t0 = new Date('2026-12-04T10:00:00Z');
  const a = (ms: number): Date => new Date(t0.getTime() + ms);
  it('DNS-15 : alerte quand la divergence dure PLUS de 5 minutes ; un serveur muet compte comme divergent', () => {
    expect(DIVERGENCE_SERIES_MAX_S).toBe(300);
    const egal = new Map([
      ['p', 5],
      ['s1', 5],
    ]);
    expect(suivreSeries({ divergeDepuis: null }, egal, t0)).toEqual({
      suivi: { divergeDepuis: null },
      alerte: false,
      enRetard: [],
    });
    const diverge = new Map<string, number | null>([
      ['p', 6],
      ['s1', 5],
      ['s2', null],
    ]);
    const d0 = suivreSeries({ divergeDepuis: null }, diverge, t0);
    expect(d0).toEqual({ suivi: { divergeDepuis: t0 }, alerte: false, enRetard: ['s1', 's2'] });
    expect(suivreSeries(d0.suivi, diverge, a(300_000)).alerte).toBe(false);
    expect(suivreSeries(d0.suivi, diverge, a(300_001)).alerte).toBe(true);
    // Convergence : le suivi repart de zéro, la divergence suivante a de nouveau 5 minutes.
    const ok = suivreSeries(d0.suivi, egal, a(400_000));
    expect(ok.suivi.divergeDepuis).toBeNull();
    expect(suivreSeries(ok.suivi, diverge, a(500_000)).alerte).toBe(false);
  });
});

describe('T2-02 — topologie (DNS-12)', () => {
  it('DNS-12 : deux passerelles distinctes par région, cohérentes avec l’inventaire', () => {
    const a1 = { region: 'a', passerelle: 'gw-a1' };
    const bons = [a1, { region: 'a', passerelle: 'gw-a2' }];
    expect(controlerPointsResolution(['a'], bons)).toEqual([]);
    expect(controlerPointsResolution(['a'], [a1])).toEqual([
      'région a : 1 passerelle(s) distincte(s) de résolution, 2 exigées',
    ]);
    expect(
      controlerPointsResolution(['a'], [a1, { region: 'a', passerelle: 'gw-a1', adresse: '192.0.2.5' }]),
    ).toHaveLength(1);
    expect(controlerPointsResolution(['a', 'b'], bons)).toEqual([
      'région b : 0 passerelle(s) distincte(s) de résolution, 2 exigées',
    ]);
    expect(controlerPointsResolution(['a'], bons, new Map([['gw-a1', 'a']]))).toEqual([
      "point gw-a2 : passerelle absente de l'inventaire",
    ]);
    expect(
      controlerPointsResolution(
        ['a'],
        bons,
        new Map([
          ['gw-a1', 'a'],
          ['gw-a2', 'b'],
        ]),
      ),
    ).toEqual(['point gw-a2 : passerelle en région b, pas a']);
    const doublon = bons.map((p) => ({ ...p, adresse: '192.0.2.5' }));
    expect(controlerPointsResolution(['a'], doublon)).toEqual(['adresse 192.0.2.5 déclarée deux fois']);
  });
});

describe('T2-02 — frontal dnsdist (DNS-11, DNS-14, E-35)', () => {
  it('DNS-11 : règles dans l’ordre — débit, amorçage, souveraines (local ou chiffré), refus de tout le reste', () => {
    const c = configurationDnsdist(FRONTAL);
    const regles = c.split('\n').filter((l) => l.startsWith('addAction('));
    expect(regles).toEqual([
      'addAction(AndRule({ NotRule(NetmaskGroupRule(locaux)), MaxQPSIPRule(50, 24, 56) }), DropAction())',
      "addAction(SuffixMatchNodeRule(amorcage), PoolAction('autorite'))",
      "addAction(AndRule({ SuffixMatchNodeRule(souveraines), OrRule({ NetmaskGroupRule(locaux), DSTPortRule(853), DSTPortRule(443) }) }), PoolAction('autorite'))",
      'addAction(AllRule(), RCodeAction(DNSRCode.REFUSED, { ra = false, aa = false }))',
    ]);
    expect(c).toContain("souveraines:add('afriq.')");
    expect(c).toContain("souveraines:add('bni.')");
    expect(c).toContain("amorcage:add('amorcage.example.')");
    expect(c).toContain("setSecurityPollSuffix('')");
    // DNS-14 : le sous-réseau client fourni par le client est REMPLACÉ par son adresse réelle.
    expect(c).toContain('setECSOverride(true)');
    expect(c.match(/useClientSubnet = true/g)).toHaveLength(2);
    expect(c).toContain("addLocal('[::]:53')");
    expect(configurationDnsdist({ ...FRONTAL, ipv6: false })).not.toContain('[::]');
    // Chaque secondaire est contrôlé sur la zone de santé, qui garde actifs les contrôles des passerelles.
    expect(c.match(/checkName = 'sante-passerelles\.invalid\.', checkType = 'A', mustResolve = true/g)).toHaveLength(2);
    // Zone de santé jamais servie aux clients : ni souveraine ni d'amorçage.
    expect(c).not.toMatch(/:add\('sante\./);
  });

  it('DNS-11 : aucune valeur non validée n’entre dans la configuration', () => {
    expect(() => configurationDnsdist({ ...FRONTAL, zonesSouveraines: ["bni') os.execute('x"] })).toThrow();
    expect(() => configurationDnsdist({ ...FRONTAL, reseauxLocaux: ["10.0.0.0/8')"] })).toThrow(/réseau/);
    expect(() => configurationDnsdist({ ...FRONTAL, secondaires: ['10.0.0.1'] })).toThrow(/secondaire/);
    expect(() => configurationDnsdist({ ...FRONTAL, secondaires: ["10.0.0.1:53'"] })).toThrow(/secondaire/);
    expect(() => configurationDnsdist({ ...FRONTAL, secondaires: [] })).toThrow();
    expect(() => configurationDnsdist({ ...FRONTAL, certificat: "/a'b" })).toThrow(/chemin/);
    expect(() => configurationDnsdist({ ...FRONTAL, cle: '/etc/../x' })).toThrow(/chemin/);
    expect(() => configurationDnsdist({ ...FRONTAL, debitParSource: 0 })).toThrow();
    expect(configurationDnsdist({ ...FRONTAL, secondaires: ['[2001:db8::1]:53'] })).toContain(
      "address = '[2001:db8::1]:53'",
    );
  });
});
