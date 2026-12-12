/**
 * T2-05 — générateur de configuration des passerelles (PKI-03, PKI-07, PKI-08, SEC-10) : fonctions pures.
 * Le comportement réel (Caddy, Coraza, step-ca, keepalived) est jugé par passerelles-banc.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  controlerRoute,
  derogationValide,
  genererConfiguration,
  niveauxWaf,
  type DerogationWaf,
  type RoutePasserelle,
} from '../../apps/api/src/domaine/passerelles.js';

const J = 86_400_000;
const T0 = new Date('2026-12-01T00:00:00Z');
const apres = (jours: number): Date => new Date(T0.getTime() + jours * J);
const route = (o: Partial<RoutePasserelle> = {}): RoutePasserelle => ({
  nom: 'boutique.bni',
  amont: '10.42.0.7:8080',
  enLigneLe: T0,
  niveauCrs: 2,
  websocket: false,
  corpsMaxOctets: 1_048_576,
  debitParMinute: 120,
  actif: true,
  ...o,
});
const derog = (o: Partial<DerogationWaf> = {}): DerogationWaf => ({
  nom: 'boutique.bni',
  niveauBloquantMax: 1,
  motif: 'faux positifs du formulaire de commande',
  approuveePar: 'responsable sécurité (essai)',
  approuveeLe: apres(10),
  valableJusqu: apres(40),
  ...o,
});
const options = (maintenant: Date) => ({
  maintenant,
  socketAdmin: '/run/passerelle/admin.sock',
  dossierJournal: '/var/log/passerelle',
  dossierDonnees: '/data',
  acme: {
    repertoire: 'https://ca.region-b.bni:9000/acme/acme/directory',
    racine: '/etc/passerelle/racine.pem',
    eab: false,
  },
});

describe('SEC-10 / E-10 §5 — niveaux CRS par site', () => {
  it('SEC-10 : à la mise en ligne, le niveau 1 bloque et les niveaux supérieurs sont seulement évalués (détection)', () => {
    const n = niveauxWaf(route({ niveauCrs: 3 }), [], apres(0));
    expect(n).toMatchObject({ blocage: 1, detection: 3, raison: 'mise_en_ligne' });
    expect(niveauxWaf(route({ niveauCrs: 3 }), [], new Date(apres(14).getTime() - 1)).blocage).toBe(1);
  });

  it('SEC-10 : à J+14 pile, les niveaux supérieurs bloquent d’eux-mêmes, et la prochaine bascule est annoncée avant', () => {
    expect(niveauxWaf(route(), [], apres(0)).prochaineBascule).toEqual(apres(14));
    expect(niveauxWaf(route(), [], apres(14))).toMatchObject({ blocage: 2, detection: 2, raison: 'cible_atteinte' });
    expect(niveauxWaf(route(), [], apres(14)).prochaineBascule).toBeNull();
  });

  it('SEC-10 : une dérogation approuvée et datée retient le blocage au niveau indiqué, jusqu’à sa date de fin', () => {
    const d = derog();
    expect(niveauxWaf(route(), [d], apres(20))).toMatchObject({ blocage: 1, raison: 'derogation' });
    expect(niveauxWaf(route(), [d], apres(20)).prochaineBascule).toEqual(apres(40));
    expect(niveauxWaf(route(), [d], apres(40)).blocage).toBe(2);
  });

  it('SEC-10 : une dérogation non approuvée, sans date de fin utile, révoquée, d’un autre site ou pas encore en vigueur est ignorée', () => {
    const cas: DerogationWaf[] = [
      derog({ approuveePar: '  ' }),
      derog({ motif: 'court' }),
      derog({ valableJusqu: apres(14) }),
      derog({ revoqueeLe: apres(15) }),
      derog({ nom: 'autre.bni' }),
      derog({ approuveeLe: apres(30) }),
      derog({ valableJusqu: new Date('invalide') }),
    ];
    for (const d of cas) expect(niveauxWaf(route(), [d], apres(20)).blocage, JSON.stringify(d)).toBe(2);
    expect(derogationValide(derog(), apres(20))).toBe(true);
    expect(derogationValide(derog({ niveauBloquantMax: 4 }), apres(20))).toBe(false);
  });

  it('SEC-10 : la dérogation ne peut que retenir le blocage, jamais le relever au-dessus du niveau visé', () => {
    expect(niveauxWaf(route({ niveauCrs: 2 }), [derog({ niveauBloquantMax: 3 })], apres(20)).blocage).toBe(2);
  });

  it('SEC-10 : les niveaux sortent dans la configuration (SecAction CRS), et la régénération est annoncée à J+14', () => {
    const avant = genererConfiguration([route({ niveauCrs: 3 })], [], options(apres(1)));
    expect(avant.caddyfile).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(avant.caddyfile).toContain('setvar:tx.detection_paranoia_level=3"');
    expect(avant.prochaineGeneration).toEqual(apres(14));
    const plus = genererConfiguration([route({ niveauCrs: 3 })], [], options(apres(15)));
    expect(plus.caddyfile).toContain('setvar:tx.blocking_paranoia_level=3"');
    expect(plus.prochaineGeneration).toBeNull();
    const d = genererConfiguration([route()], [derog({ valableJusqu: apres(30) })], options(apres(20)));
    expect(d.caddyfile).toContain('setvar:tx.blocking_paranoia_level=1"');
    expect(d.prochaineGeneration).toEqual(apres(30));
  });

  it('SEC-10 : une dérogation écartée est signalée, pas ignorée en silence', () => {
    const c = genererConfiguration([route()], [derog({ approuveePar: '' })], options(apres(20)));
    expect(c.anomalies.join()).toContain('dérogation ignorée');
  });
});

describe('PKI-07 — configuration générée depuis le registre, valeurs validées', () => {
  it('PKI-07 / E-14 §1 : l’amont doit être une adresse IP littérale ; un nom, une boucle locale ou une injection sont refusés', () => {
    expect(controlerRoute(route())).toEqual([]);
    expect(controlerRoute(route({ amont: '[fd00::7]:8080' }))).toEqual([]);
    for (const amont of [
      'locataire.example:80',
      '127.0.0.1:80',
      '169.254.169.254:80',
      '10.0.0.1',
      '10.0.0.1:99999',
      '10.0.0.1:80\n}',
      '[::1]:80',
    ])
      expect(controlerRoute(route({ amont })).length, amont).toBeGreaterThan(0);
  });

  it('PKI-07 : un nom qui ouvrirait une directive (retour à la ligne, accolade, espace) n’entre jamais dans le fichier', () => {
    const mauvais = route({ nom: 'x.bni {\n\tadmin :2019\n}\ny.bni' });
    const c = genererConfiguration([mauvais, route()], [], options(apres(20)));
    expect(c.caddyfile).not.toContain('admin :2019');
    expect(c.caddyfile).toContain('boutique.bni {');
    expect(c.anomalies.join()).toContain('route écartée');
  });

  it('PKI-07 : sortie déterministe et triée ; routes inactives et doublons exclus', () => {
    const a = route({ nom: 'a.bni' });
    const b = route({ nom: 'b.bni' });
    const x = genererConfiguration([b, a, route({ nom: 'c.bni', actif: false }), a], [], options(apres(20)));
    expect(x.caddyfile).toBe(genererConfiguration([a, b], [], options(apres(20))).caddyfile);
    expect(x.caddyfile.indexOf('a.bni {')).toBeLessThan(x.caddyfile.indexOf('b.bni {'));
    expect(x.caddyfile).not.toContain('c.bni');
    expect(x.anomalies.join()).toContain('route en double');
  });

  it('PKI-07 : l’API d’administration n’écoute que sur une socket unix de mode 0700, jamais sur le réseau', () => {
    const c = genererConfiguration([route()], [], options(apres(20))).caddyfile;
    expect(c).toContain('admin unix//run/passerelle/admin.sock|0700');
    expect(c).not.toMatch(/admin\s+(:|localhost|\d)/);
    expect(() => genererConfiguration([route()], [], { ...options(apres(20)), socketAdmin: '/run/x y' })).toThrow();
    expect(() =>
      genererConfiguration([route()], [], { ...options(apres(20)), socketAdmin: '/run/../etc/x' }),
    ).toThrow();
  });

  it('PKI-07 : sans autorité de certificats configurée, aucune configuration n’est produite', () => {
    const { maintenant, socketAdmin, dossierJournal, dossierDonnees } = options(apres(20));
    const sans = { maintenant, socketAdmin, dossierJournal, dossierDonnees };
    expect(() => genererConfiguration([route()], [], sans)).toThrow('aucune autorité');
  });
});

describe('PKI-03 / PKI-08 — contenu de la configuration', () => {
  const c = genererConfiguration([route({ websocket: true })], [], options(apres(20))).caddyfile;

  it('PKI-03 : TLS 1.2 au minimum (1.3 admis), certificats par ACME vers l’autorité de la région, sans DNS-01 (E-18 §3)', () => {
    expect(c).toContain('protocols tls1.2 tls1.3');
    expect(c).toContain('dir https://ca.region-b.bni:9000/acme/acme/directory');
    expect(c).toContain('trusted_roots /etc/passerelle/racine.pem');
    expect(c).not.toMatch(/\bdns\b|disable_http_challenge/);
    expect(c).not.toContain('auto_https off');
  });

  it('PKI-03 : le compte lié (EAB) vient de l’environnement, jamais de la configuration', () => {
    const e = genererConfiguration([route()], [], {
      ...options(apres(20)),
      acme: { ...options(apres(20)).acme, eab: true },
    });
    expect(e.caddyfile).toContain('eab {env.PASSERELLE_EAB_ID} {env.PASSERELLE_EAB_MAC}');
  });

  it('PKI-08 : limite de débit, bornes de taille et de durée, en-têtes de sécurité, journal à conservation limitée', () => {
    expect(c).toContain('events 120');
    expect(c).toContain('max_size 1048576');
    expect(c).toContain('read_header 10s');
    expect(c).toContain('response_header_timeout 60s');
    expect(c).toContain('Strict-Transport-Security');
    expect(c).toContain('X-Content-Type-Options nosniff');
    expect(c).toContain('roll_keep_for 720h');
    expect(c).toContain('request>headers>Authorization delete');
    expect(c).toContain('request>headers>Cookie delete');
  });

  it('PKI-08 : les WebSockets ne passent que pour un site qui les déclare', () => {
    expect(c).not.toContain('@upgrade');
    const sans = genererConfiguration([route({ websocket: false })], [], options(apres(20))).caddyfile;
    expect(sans).toContain('@upgrade header Upgrade *websocket*');
  });

  it('PKI-08 : la conservation du journal est paramétrable', () => {
    const j = genererConfiguration([route()], [], { ...options(apres(20)), conservationJournalHeures: 48 }).caddyfile;
    expect(j).toContain('roll_keep_for 48h');
  });
});
