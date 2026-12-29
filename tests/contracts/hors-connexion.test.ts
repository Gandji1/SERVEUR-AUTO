/**
 * T4-07 — règles de décision du hors connexion (APP-17, CLI-22, CLI-23, CLI-24, CLI-30 ; E-16, E-23) et PARITÉ entre ces
 * règles (contracts/src/hors-connexion.ts) et le service worker généré, exécuté tel quel dans un contexte isolé.
 */
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  actionValide,
  copieValide,
  DUREE_CONSERVATION_JOURS,
  genererClientHorsConnexion,
  genererServiceWorker,
  MESSAGE_HORS_CONNEXION,
  peutChangerDeNiveau,
  politiqueHorsConnexion,
  quotaEffectif,
  refusMiseEnCache,
  routeCorrespond,
  routesExactes,
  validerManifeste,
  type ContexteCache,
  type RequeteCache,
  type ReponseCache,
} from '../../contracts/src/index.js';

const MO = 1024 * 1024;
const P = politiqueHorsConnexion({
  level: 'L',
  routes: ['/', '/catalogue', '/produit/*', '/gros/*', '/droit'],
  quotaMb: 2,
});
const q = (o: Partial<RequeteCache> = {}): RequeteCache => ({
  methode: 'GET',
  avecAutorisation: false,
  memeOrigine: true,
  recherche: '',
  chemin: '/catalogue',
  ...o,
});
const r = (o: Partial<ReponseCache> = {}): ReponseCache => ({
  statut: 200,
  type: 'basic',
  cacheControl: null,
  vary: null,
  taille: 100,
  ...o,
});
const c = (o: Partial<ContexteCache> = {}): ContexteCache => ({
  sessionOuverte: false,
  quotaOctets: P.quotaOctets,
  ...o,
});

describe('APP-17 CLI-22 CLI-30 : politique tirée du bloc offline', () => {
  it('APP-17 : l’absence de bloc, un niveau inconnu ou « aucun » donnent « aucun » : rien en cache, aucune écriture', () => {
    for (const offline of [
      undefined,
      { level: 'aucun' as const, routes: ['/'] },
      { level: 'X' as never, routes: ['/'] },
    ])
      expect(politiqueHorsConnexion(offline)).toMatchObject({ niveau: 'aucun', routes: [], ecritures: false });
  });

  it('CLI-22 : 100 Mo par défaut ; le manifeste règle de 1 à 1024 Mo', () => {
    expect(politiqueHorsConnexion({ level: 'L', routes: ['/'] }).quotaOctets).toBe(100 * MO);
    expect(politiqueHorsConnexion({ level: 'L', routes: ['/'], quotaMb: 7 }).quotaOctets).toBe(7 * MO);
    expect(politiqueHorsConnexion({ level: 'L', routes: ['/'], quotaMb: 5000 }).quotaOctets).toBe(1024 * MO);
    expect(politiqueHorsConnexion({ level: 'L', routes: ['/'], quotaMb: 0 }).quotaOctets).toBe(100 * MO);
  });

  it('CLI-22 : le réglage du client ne peut que restreindre le quota du manifeste ; un réglage invalide est ignoré', () => {
    expect(quotaEffectif(P, 1)).toBe(1 * MO);
    expect(quotaEffectif(P, 500)).toBe(2 * MO);
    for (const v of [undefined, -1, NaN, 'x']) expect(quotaEffectif(P, v)).toBe(2 * MO);
  });

  it('CLI-30 : les écritures différées exigent le niveau A ou N ET le SDK de synchronisation (E-23 §3)', () => {
    const sdk = 'souverain-sync/v1';
    expect(politiqueHorsConnexion({ level: 'L', routes: ['/'], syncSdk: sdk }).ecritures).toBe(false);
    expect(politiqueHorsConnexion({ level: 'A', routes: ['/'] }).ecritures).toBe(false);
    expect(politiqueHorsConnexion({ level: 'A', routes: ['/'], syncSdk: sdk }).ecritures).toBe(true);
    expect(politiqueHorsConnexion({ level: 'N', routes: ['/'], syncSdk: sdk })).toMatchObject({
      ecritures: true,
      reseauLocal: true,
    });
  });

  it('APP-17 : le manifeste accepte routes et quotaMb et les refuse hors de la grammaire (schéma du manifeste)', () => {
    const quotas = { memoireOctets: 2 ** 50, processeurMillicoeurs: 10 ** 9, disqueOctets: 2 ** 60 };
    const manifeste = (offline: unknown): unknown => ({
      apiVersion: 'souverain/v1',
      kind: 'Application',
      metadata: { name: 'demo', organization: 'org' },
      spec: {
        domain: 'demo.bni',
        template: 'statique',
        class: 'statique',
        region: 'mere',
        source: { archive: { sha256: 'c'.repeat(64) } },
        offline,
      },
    });
    const codes = (offline: unknown): string[] =>
      validerManifeste(manifeste(offline), { quotas, registreInterne: 'registre.internal' }).map((e) => e.code);
    expect(codes({ level: 'L', routes: ['/', '/produit/*'], quotaMb: 50 })).toEqual([]);
    expect(codes({ level: 'L', routes: ['produit'] })).toContain('SCHEMA_PATTERN');
    expect(codes({ level: 'L', quotaMb: 5000 })).toContain('SCHEMA_MAXIMUM');
    expect(codes({ level: 'L', routes: ['/a'], inconnu: 1 })).toContain('SCHEMA_ADDITIONALPROPERTIES');
  });
});

describe('CLI-23 : seul le contenu déclaré est concerné', () => {
  it('CLI-23 : motif exact, préfixe terminé par *, jamais de correspondance partielle ni de traversée', () => {
    const m = ['/', '/catalogue', '/produit/*'];
    const oui = ['/', '/catalogue', '/produit/1', '/produit/', '/produit/a/b'];
    const non = [
      '/catalogue/',
      '/catalogues',
      '/produit',
      '/produits/1',
      '/autre',
      '/produit/%2e%2e/admin',
      '/produit/../admin',
      '/produit//x',
      '/produit\\x',
      '',
    ];
    for (const x of oui) expect(routeCorrespond(m, x), x).toBe(true);
    for (const x of non) expect(routeCorrespond(m, x), x).toBe(false);
    expect(routeCorrespond([], '/')).toBe(false);
  });

  it('CLI-23 : la bibliothèque de la plateforme est la seule route implicite ; le reste doit être déclaré', () => {
    expect(refusMiseEnCache(P, q({ chemin: '/_souverain/hors-connexion.js' }), r(), c())).toBeNull();
    expect(refusMiseEnCache(P, q({ chemin: '/_souverain/sw.js' }), r(), c())).toBe('NON_DECLAREE');
    expect(refusMiseEnCache(P, q({ chemin: '/admin' }), r(), c())).toBe('NON_DECLAREE');
    expect(routesExactes(P)).toEqual(['/', '/catalogue', '/droit', '/_souverain/hors-connexion.js']);
  });

  it('CLI-23 E-23 §2 : jamais de réponse privée, authentifiée, partielle, d’une autre origine, avec requête ou propre à la session', () => {
    const cas: [string, RequeteCache, ReponseCache, Partial<ContexteCache>, string | null][] = [
      ['réponse ordinaire', q(), r(), {}, null],
      ['public explicite', q(), r({ cacheControl: 'public, max-age=60' }), { sessionOuverte: true }, null],
      ['private', q(), r({ cacheControl: 'private, max-age=0' }), {}, 'PRIVE'],
      ['no-store', q(), r({ cacheControl: 'No-Store' }), {}, 'PRIVE'],
      ['no-cache seul : conservable', q(), r({ cacheControl: 'no-cache' }), {}, null],
      ['Authorization', q({ avecAutorisation: true }), r(), {}, 'AUTORISATION'],
      ['autre origine', q({ memeOrigine: false }), r(), {}, 'AUTRE_ORIGINE'],
      ['méthode POST', q({ methode: 'POST' }), r(), {}, 'METHODE'],
      ['chaîne de requête', q({ recherche: '?x=1' }), r(), {}, 'RECHERCHE'],
      ['404', q(), r({ statut: 404 }), {}, 'STATUT'],
      ['206 partielle', q(), r({ statut: 206 }), {}, 'STATUT'],
      ['redirection opaque', q(), r({ statut: 0, type: 'opaqueredirect' }), {}, 'STATUT'],
      ['réponse opaque', q(), r({ type: 'opaque' }), {}, 'TYPE_REPONSE'],
      ['Vary: Cookie', q(), r({ vary: 'Accept-Encoding, Cookie' }), {}, 'VARY'],
      ['Vary: *', q(), r({ vary: '*' }), {}, 'VARY'],
      ['Vary: Accept-Encoding : conservable', q(), r({ vary: 'Accept-Encoding' }), {}, null],
      ['session ouverte sans « public »', q(), r(), { sessionOuverte: true }, 'SESSION'],
      ['plus grosse que le quota', q(), r({ taille: 3 * MO }), {}, 'TROP_GROSSE'],
      ['non déclarée', q({ chemin: '/secret' }), r(), {}, 'NON_DECLAREE'],
    ];
    for (const [nom, rq, rp, cx, attendu] of cas) expect(refusMiseEnCache(P, rq, rp, c(cx)), nom).toBe(attendu);
    expect(refusMiseEnCache(politiqueHorsConnexion(undefined), q({ chemin: '/' }), r(), c())).toBe('NON_DECLAREE');
  });

  it('CLI-23 : une copie n’est servie que pendant la durée de conservation (35 jours) et jamais « du futur »', () => {
    const j = 86_400_000;
    expect(DUREE_CONSERVATION_JOURS).toBe(35);
    expect(copieValide(1000, 1000 + 34 * j)).toBe(true);
    expect(copieValide(1000, 1000 + 35 * j)).toBe(false);
    expect(copieValide(5000, 1000)).toBe(false);
  });
});

describe('CLI-24 E-16 : file d’écritures', () => {
  it('CLI-24 : libellé exact de l’état et file vide exigée pour changer de niveau (E-16 §2)', () => {
    expect(MESSAGE_HORS_CONNEXION).toBe('Hors connexion, données non synchronisées');
    expect(genererClientHorsConnexion()).toContain(MESSAGE_HORS_CONNEXION);
    expect(peutChangerDeNiveau(0)).toBe(true);
    expect(peutChangerDeNiveau(1)).toBe(false);
  });

  it('CLI-24 : forme d’une action (champ inconnu, cible traversante, base invalide, date invalide : refus)', () => {
    const ok = { type: 'document.ecrire', cible: 'a/b', base: null, charge: 1, creeLe: '2026-12-01T00:00:00Z' };
    expect(actionValide(ok)).toBe(true);
    expect(actionValide({ ...ok, base: 3 })).toBe(true);
    for (const mauvais of [
      { ...ok, x: 1 },
      { ...ok, cible: '../x' },
      { ...ok, cible: '/abs' },
      { ...ok, base: 0 },
      { ...ok, creeLe: 'hier' },
      { ...ok, type: 'sql' },
      { ...ok, charge: undefined },
    ])
      expect(actionValide(mauvais), JSON.stringify(mauvais)).toBe(false);
  });
});

describe('CLI-23 CLI-22 : parité entre les règles TypeScript et le service worker généré (exécuté tel quel)', () => {
  const sw = genererServiceWorker(P);
  const ctx = createContext({
    self: { addEventListener: () => undefined, location: { origin: 'https://site.exemple' } },
  });
  runInContext(sw, ctx);
  const correspond = runInContext('correspond', ctx) as (m: readonly string[], c: string) => boolean;
  const refus = runInContext('refus', ctx) as (q: RequeteCache, r: ReponseCache, c: ContexteCache) => string | null;
  const copie = runInContext('copieValide', ctx) as (a: number, m: number) => boolean;

  it('CLI-23 : même décision sur un corpus de chemins hostiles', () => {
    const chemins = [
      '/',
      '/catalogue',
      '/catalogue/',
      '/produit/1',
      '/produit',
      '/produit/%2E%2e/x',
      '/produit/%2f',
      '/produit/..',
      '/produit/./x',
      '/a//b',
      '/x\\y',
      '/produit/%5C',
      '/produit/%00',
      '//evil',
      'catalogue',
      '',
      '/droit',
      '/gros/1.400000',
    ];
    const motifs = [P.routes, ['/*'], ['/a/*', '/a'], ['/produit/*'], []];
    for (const m of motifs)
      for (const x of chemins) expect(correspond(m, x), `${JSON.stringify(m)} ${x}`).toBe(routeCorrespond(m, x));
  });

  it('CLI-23 : mêmes refus que refusMiseEnCache (matrice complète)', () => {
    const chemins = ['/catalogue', '/secret', '/_souverain/hors-connexion.js'];
    const requetes = [
      q(),
      q({ methode: 'POST' }),
      q({ avecAutorisation: true }),
      q({ memeOrigine: false }),
      q({ recherche: '?a=b' }),
    ];
    const reponses = [
      r(),
      r({ statut: 404 }),
      r({ type: 'opaque' }),
      r({ cacheControl: 'private' }),
      r({ cacheControl: 'public' }),
      r({ cacheControl: 'no-store, max-age=1' }),
      r({ vary: 'Cookie' }),
      r({ vary: '*' }),
      r({ taille: null }),
      r({ taille: 5 * MO }),
    ];
    for (const ch of chemins)
      for (const rq of requetes)
        for (const rp of reponses)
          for (const cx of [c(), c({ sessionOuverte: true })])
            expect(refus({ ...rq, chemin: ch }, rp, cx), `${ch} ${JSON.stringify([rq, rp, cx])}`).toBe(
              refusMiseEnCache(P, { ...rq, chemin: ch }, rp, cx),
            );
  });

  it('CLI-23 : même durée de conservation', () => {
    const j = 86_400_000;
    for (const [a, m] of [
      [1000, 1000],
      [1000, 1000 + 35 * j - 1],
      [1000, 1000 + 35 * j],
      [5000, 1000],
    ] as const)
      expect(copie(a, m)).toBe(copieValide(a, m));
  });

  it('CLI-23 : le service worker ne contient aucune valeur de requête et sa politique est celle du manifeste', () => {
    expect(sw).toContain(JSON.stringify(P));
    expect(genererServiceWorker(politiqueHorsConnexion({ level: 'L', routes: ['/x'] }))).not.toContain('/catalogue');
  });
});
