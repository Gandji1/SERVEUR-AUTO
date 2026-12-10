/**
 * T2-08 — dépôt, service, chiffrement applicatif et URL présignées (DAT-10, DAT-11, DAT-12, DAT-14), sans
 * Garage : le dépôt est un faux qui COMPTE ses écritures, pour prouver qu'un envoi refusé ne l'atteint jamais.
 * La preuve sur Garage réel est dans tests/grappe/objets.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { analyseurAbsent, analyserOuRefuser, type AnalyseurAntivirus } from '../../apps/api/src/domaine/antivirus.js';
import { chiffrerObjet, dechiffrerObjet, estChiffre } from '../../apps/api/src/domaine/chiffrement-objets.js';
import {
  configurationCycleDeVie,
  joursDeLaRegle,
  PREFIXE_TEMPORAIRE,
} from '../../apps/api/src/domaine/cycle-de-vie.js';
import { deposerMedia, lireMedia, type DepotObjets } from '../../apps/api/src/domaine/depot-medias.js';
import type { Limites } from '../../apps/api/src/domaine/medias.js';
import { entetesDeService, nomSur } from '../../apps/api/src/domaine/service-medias.js';
import {
  EXPIRATION_PRESIGNEE_MAX_S,
  urlPresignee,
  type DemandePresignee,
} from '../../apps/api/src/domaine/urls-presignees.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const limites: Limites = {
  fichierOctets: 1024,
  applicationUtiliseOctets: 0,
  applicationOctets: 10_240,
  locataireUtiliseOctets: 0,
  locataireOctets: 102_400,
};
const faux = (): DepotObjets & { ecritures: Map<string, Uint8Array> } => {
  const ecritures = new Map<string, Uint8Array>();
  return {
    ecritures,
    deposer: (c, o) => {
      ecritures.set(c, o);
      return Promise.resolve();
    },
    lire: (c) => Promise.resolve(ecritures.get(c) ?? null),
  };
};
const sain: AnalyseurAntivirus = { analyser: () => Promise.resolve({ etat: 'sain' }) };
const EICAR_SIM: AnalyseurAntivirus = {
  analyser: () => Promise.resolve({ etat: 'infecte', signature: 'Eicar-Test-Signature' }),
};

describe('DAT-11 — les contrôles s’appliquent AU DÉPÔT : un envoi refusé n’atteint jamais l’écriture', () => {
  const cas: [string, Uint8Array, string, Partial<Limites>][] = [
    ['exécutable déclaré image', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2]), 'image/png', {}],
    ['type déclaré faux', JPEG, 'image/png', {}],
    ['fichier trop grand', JPEG, 'image/jpeg', { fichierOctets: 3 }],
    ['quota application', JPEG, 'image/jpeg', { applicationUtiliseOctets: 10_240 }],
    ['quota locataire', JPEG, 'image/jpeg', { locataireUtiliseOctets: 102_400 }],
  ];
  for (const [nom, octets, type, l] of cas)
    it(`DAT-11 : ${nom} — refusé, aucune écriture`, async () => {
      const depot = faux();
      const r = await deposerMedia({
        depot,
        analyseur: sain,
        cle: 'a/b',
        octets,
        typeDeclare: type,
        limites: { ...limites, ...l },
      });
      expect(r).toHaveProperty('refus');
      expect(depot.ecritures.size).toBe(0);
    });

  it('DAT-11 : un fichier conforme et sain est écrit', async () => {
    const depot = faux();
    const r = await deposerMedia({
      depot,
      analyseur: sain,
      cle: 'a/b',
      octets: JPEG,
      typeDeclare: 'image/jpeg',
      limites,
    });
    expect(r).toEqual({ type: 'image/jpeg', chiffre: false });
    expect(depot.ecritures.get('a/b')).toEqual(JPEG);
  });

  it('DAT-11 : un fichier infecté est refusé, aucune écriture', async () => {
    const depot = faux();
    const r = await deposerMedia({
      depot,
      analyseur: EICAR_SIM,
      cle: 'a/b',
      octets: JPEG,
      typeDeclare: 'image/jpeg',
      limites,
    });
    expect(r).toEqual({ refus: { code: 'VIRUS', signature: 'Eicar-Test-Signature' } });
    expect(depot.ecritures.size).toBe(0);
  });

  it('DAT-11 : analyseur absent, en panne ou hors contrat — REFUS par défaut, jamais « sain »', async () => {
    const en_panne: AnalyseurAntivirus = { analyser: () => Promise.reject(new Error('clamd mort')) };
    const hors_contrat = { analyser: () => Promise.resolve({ etat: 'peut-etre' }) } as unknown as AnalyseurAntivirus;
    for (const analyseur of [undefined, analyseurAbsent, en_panne, hors_contrat]) {
      const depot = faux();
      const r = await deposerMedia({ depot, analyseur, cle: 'a/b', octets: JPEG, typeDeclare: 'image/jpeg', limites });
      expect(r).toMatchObject({ refus: { code: 'ANALYSE_INDISPONIBLE' } });
      expect(depot.ecritures.size).toBe(0);
    }
    expect((await analyserOuRefuser(en_panne, JPEG)).etat).toBe('indisponible');
  });
});

describe('DAT-11 — les fichiers reçus ne sont jamais exécutés : le service impose type sûr, attachment, nosniff', () => {
  it('DAT-11 : en-têtes de service d’un fichier ordinaire', () => {
    const h = entetesDeService(JPEG, 'image/jpeg', 'photo.jpg');
    expect(h['Content-Type']).toBe('image/jpeg');
    expect(h['Content-Disposition']).toMatch(/^attachment; filename="photo\.jpg"/);
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['Content-Security-Policy']).toContain('sandbox');
  });

  it('DAT-11 : un type stocké falsifié (HTML, SVG, JS) ou démenti par les octets est servi en octet-stream', () => {
    const html = new TextEncoder().encode('<script>alert(1)</script>');
    for (const t of ['text/html', 'image/svg+xml', 'application/javascript', 'application/xhtml+xml'])
      expect(entetesDeService(html, t)['Content-Type'], t).toBe('application/octet-stream');
    // Type admis mais octets d'un autre type : servi en octet-stream, jamais sous le type annoncé.
    expect(entetesDeService(html, 'image/png')['Content-Type']).toBe('application/octet-stream');
    // Dans tous les cas : attachment et nosniff.
    const h = entetesDeService(html, 'text/html');
    expect(h['Content-Disposition']).toMatch(/^attachment/);
    expect(h['X-Content-Type-Options']).toBe('nosniff');
  });

  it('DAT-11 : le nom proposé ne peut ni sortir du dossier ni injecter d’en-tête', () => {
    expect(nomSur('../../etc/passwd')).not.toMatch(/[/\\]/);
    expect(nomSur('a"\r\nSet-Cookie: x=1')).not.toMatch(/["\r\n]/);
    expect(nomSur(undefined)).toBe('fichier');
    const h = entetesDeService(JPEG, 'image/jpeg', 'a"\r\nX: y');
    expect(h['Content-Disposition']).not.toMatch(/[\r\n]/);
  });
});

describe('DAT-14 — chiffrement applicatif des données sensibles', () => {
  it('DAT-14 : aller-retour ; le stocké ne contient pas le clair et porte l’identité de l’objet', async () => {
    const cle = randomBytes(32);
    const depot = faux();
    const clair = new TextEncoder().encode('numéro de dossier confidentiel 4242');
    const r = await deposerMedia({
      depot,
      analyseur: sain,
      cle: 'c/doc.txt',
      octets: clair,
      typeDeclare: 'text/plain',
      limites,
      cleChiffrement: cle,
    });
    expect(r).toEqual({ type: 'text/plain', chiffre: true });
    const stocke = depot.ecritures.get('c/doc.txt') ?? new Uint8Array();
    expect(estChiffre(stocke)).toBe(true);
    expect(Buffer.from(stocke).includes(Buffer.from('confidentiel'))).toBe(false);
    expect(await lireMedia(depot, 'c/doc.txt', cle)).toEqual(clair);
  });

  it('DAT-14 : mauvaise clé, octet altéré, objet déplacé sous un autre nom : refusés', () => {
    const cle = randomBytes(32);
    const c = chiffrerObjet(new Uint8Array([1, 2, 3, 4]), cle, 'c/a');
    expect(() => dechiffrerObjet(c, randomBytes(32), 'c/a')).toThrow();
    expect(() => dechiffrerObjet(c, cle, 'c/autre')).toThrow();
    const alt = Uint8Array.from(c);
    alt[alt.length - 20] = (alt[alt.length - 20] ?? 0) ^ 1;
    expect(() => dechiffrerObjet(alt, cle, 'c/a')).toThrow();
    expect(() => chiffrerObjet(new Uint8Array(1), new Uint8Array(16), 'x')).toThrow(RangeError);
    // Deux chiffrements du même clair ne donnent pas les mêmes octets (nonce aléatoire).
    expect(
      Buffer.from(chiffrerObjet(new Uint8Array([9]), cle, 'x')).equals(
        Buffer.from(chiffrerObjet(new Uint8Array([9]), cle, 'x')),
      ),
    ).toBe(false);
  });
});

describe('DAT-10 — URL présignées : durée plafonnée par le code', () => {
  const base: DemandePresignee = {
    methode: 'PUT',
    base: 'http://10.0.0.1:3900',
    compartiment: 'c-app',
    cle: 'dossier/photo été.jpg',
    region: 'souverain',
    acces: { id: 'GKexemple', secret: 'secret-d-essai' },
    maintenant: new Date('2026-12-07T10:00:00Z'),
  };
  it('DAT-10 : structure SigV4, déterministe, durée par défaut courte', () => {
    const u = new URL(urlPresignee(base));
    expect(u.pathname).toBe('/c-app/dossier/photo%20%C3%A9t%C3%A9.jpg');
    expect(u.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(u.searchParams.get('X-Amz-Credential')).toBe('GKexemple/20261207/souverain/s3/aws4_request');
    expect(u.searchParams.get('X-Amz-Date')).toBe('20261207T100000Z');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(urlPresignee(base)).toBe(urlPresignee(base));
    // La méthode, la clé d'objet et le secret changent la signature.
    const sig = (d: DemandePresignee): string => new URL(urlPresignee(d)).searchParams.get('X-Amz-Signature') ?? '';
    expect(sig({ ...base, methode: 'GET' })).not.toBe(sig(base));
    expect(sig({ ...base, cle: 'autre' })).not.toBe(sig(base));
    expect(sig({ ...base, acces: { id: 'GKexemple', secret: 'autre' } })).not.toBe(sig(base));
  });

  it('DAT-10 : le plafond est appliqué par le code — au-delà, ou invalide, refus', () => {
    expect(
      new URL(urlPresignee({ ...base, expireS: EXPIRATION_PRESIGNEE_MAX_S })).searchParams.get('X-Amz-Expires'),
    ).toBe(String(EXPIRATION_PRESIGNEE_MAX_S));
    for (const e of [EXPIRATION_PRESIGNEE_MAX_S + 1, 0, -5, 1.5, Number.NaN, 604_800])
      expect(() => urlPresignee({ ...base, expireS: e }), String(e)).toThrow(RangeError);
    expect(() => urlPresignee({ ...base, compartiment: '' })).toThrow(RangeError);
    // Cle vide : opération sur le compartiment.
    expect(new URL(urlPresignee({ ...base, cle: '', parametres: { lifecycle: '' } })).pathname).toBe('/c-app');
  });
});

describe('DAT-12 — règle de cycle de vie', () => {
  it('DAT-12 : abandon des envois inachevés et expiration du préfixe temporaire, au jour près', () => {
    expect(joursDeLaRegle(24)).toBe(1);
    expect(joursDeLaRegle(25)).toBe(2);
    expect(joursDeLaRegle(1)).toBe(1);
    const x = configurationCycleDeVie();
    expect(x).toContain('<DaysAfterInitiation>1</DaysAfterInitiation>');
    expect(x).toContain(`<Prefix>${PREFIXE_TEMPORAIRE}</Prefix>`);
    expect(x).toContain('<Expiration><Days>1</Days></Expiration>');
  });
});
