/**
 * ADM-12, ENG-10 — le paquet de diagnostic n'embarque jamais de secret : un secret est injecté dans CHAQUE source (clé,
 * valeur, texte libre, URL, en-tête, PEM, jetons de la plateforme) et ne doit apparaître nulle part dans le contenu rendu.
 * Les valeurs d'essai sont assemblées à l'exécution : aucun secret, même factice, n'est écrit en clair dans le dépôt.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  adressePrivee,
  assemblerDiagnostic,
  empreintePaquet,
  purgerTexte,
  type SourceDiagnostic,
} from '../../apps/api/src/domaine/diagnostic.js';
import { canonique } from '../../apps/api/src/donnees/json.js';

const PEM = [
  ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' '),
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
  ['-----END', 'PRIVATE', 'KEY-----'].join(' '),
].join('\n');
const JWT = ['eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiJ4eXoifQ', 'c2lnbmF0dXJlc2lnbmF0dXJl'].join('.');
const SECRETS: Readonly<Record<string, string>> = {
  motDePasse: 'hunter2-tres-secret',
  bearer: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789',
  snk: `snk_${'a1'.repeat(32)}${'0'.repeat(8)}`,
  pst: `pst_${'b2'.repeat(36)}`,
  sec: `sec_${'c3'.repeat(32)}`,
  url: 'postgres://admin:s3cr3tpass@db.interne:5432/x',
  jwt: JWT,
  pem: PEM,
};
const FRAGMENTS = [
  'hunter2-tres-secret',
  'abcdefghijklmnopqrstuvwxyz0123456789',
  'a1a1a1a1a1a1a1a1',
  'b2b2b2b2b2b2b2b2',
  'c3c3c3c3c3c3c3c3',
  's3cr3tpass',
  'c2lnbmF0dXJlc2lnbmF0dXJl',
  'MIIEvQIBADANBgkq',
  'PRIVATE KEY',
];
const MAINTENANT = new Date('2026-12-29T10:00:00Z');
const O = { masquerAdressesPrivees: true } as const;

/** Un secret dans chaque forme de source : clé de secret, valeur à forme de secret, texte libre, URL, imbriqué, tableau. */
const sourcesPiegees = (): SourceDiagnostic[] => [
  {
    nom: 'cle_secrete',
    lire: () => Promise.resolve({ password: SECRETS['motDePasse'], api_key: SECRETS['sec'], token: SECRETS['pst'] }),
  },
  {
    nom: 'valeur_forme_secret',
    lire: () => Promise.resolve([{ note: SECRETS['snk'] }, { note: SECRETS['jwt'] }, { note: SECRETS['pem'] }]),
  },
  {
    nom: 'texte_libre',
    lire: () =>
      Promise.resolve({
        message: `échec password=${SECRETS['motDePasse']} puis ${SECRETS['bearer']} ${SECRETS['url']}`,
      }),
  },
  {
    nom: 'imbrique',
    lire: () =>
      Promise.resolve({ a: { b: { c: [{ authorization: SECRETS['bearer'], texte: `x ${SECRETS['pst']} y` }] } } }),
  },
  {
    nom: 'en_tete',
    lire: () =>
      Promise.resolve({ ligne: `Authorization: ${SECRETS['bearer']}`, cookie: 'Cookie: session=abc123def456ghi789' }),
  },
  { nom: 'cle_hors_jeu', lire: () => Promise.resolve({ [`clé avec ${SECRETS['motDePasse']}`]: 'valeur', ok: 1 }) },
  {
    nom: 'adresses',
    lire: () =>
      Promise.resolve({ m: 'vers 10.0.0.5, 192.168.1.9, 172.20.1.1, 127.0.0.1, fd12::1, fe80::1 et 8.8.8.8' }),
  },
  {
    nom: 'date_et_nombre',
    lire: () => Promise.resolve({ d: new Date('2026-12-28T00:00:00Z'), n: 3, b: true, v: null }),
  },
];

describe('ADM-12, ENG-10 — aucun secret dans le paquet de diagnostic', () => {
  it('ADM-12 : un secret injecté dans chaque source n’apparaît nulle part dans le contenu rendu', async () => {
    const r = await assemblerDiagnostic(sourcesPiegees(), O, MAINTENANT);
    for (const f of FRAGMENTS) expect(r.contenu, f).not.toContain(f);
    for (const [nom, s] of Object.entries(SECRETS)) expect(r.contenu, nom).not.toContain(s.slice(0, 24));
    expect(r.contenu).not.toMatch(/session=abc123/);
    expect(r.paquet.masque).toBeGreaterThan(10);
    expect(r.contenu).toContain('[masqué]');
  });

  it('ADM-12 : une clé qui désigne un secret garde son nom et perd sa valeur, structure comprise', async () => {
    const r = await assemblerDiagnostic(
      [
        {
          nom: 's',
          lire: () =>
            Promise.resolve({ password: { profond: SECRETS['motDePasse'] }, client_secret: ['x'], ok: 'visible' }),
        },
      ],
      O,
      MAINTENANT,
    );
    expect(r.paquet.sources['s']).toEqual({ password: '[masqué]', client_secret: '[masqué]', ok: 'visible' });
  });

  it('ADM-12 : les valeurs sans secret restent lisibles (le paquet reste utile)', async () => {
    const r = await assemblerDiagnostic(
      [
        {
          nom: 'etat',
          lire: () => Promise.resolve({ noeud: 'noeud-a', etat: 'SAIN', depuis: '2026-12-28T00:00:00Z', n: 4 }),
        },
      ],
      O,
      MAINTENANT,
    );
    expect(r.paquet.sources['etat']).toEqual({ noeud: 'noeud-a', etat: 'SAIN', depuis: '2026-12-28T00:00:00Z', n: 4 });
    expect(r.paquet.masque).toBe(0);
  });

  it('ENG-10 : masquage des adresses privées — actif : RFC 1918, boucle, lien local, ULA remplacées ; publique conservée ; inactif : conservées', async () => {
    const avec = await assemblerDiagnostic(sourcesPiegees(), O, MAINTENANT);
    for (const ip of ['10.0.0.5', '192.168.1.9', '172.20.1.1', '127.0.0.1', 'fd12::1', 'fe80::1'])
      expect(avec.contenu, ip).not.toContain(ip);
    expect(avec.contenu).toContain('8.8.8.8');
    expect(avec.contenu).toContain('[adresse privée]');
    const sans = await assemblerDiagnostic(sourcesPiegees(), { masquerAdressesPrivees: false }, MAINTENANT);
    expect(sans.contenu).toContain('10.0.0.5');
    for (const f of FRAGMENTS) expect(sans.contenu, f).not.toContain(f); // les secrets restent masqués dans tous les cas
    expect(adressePrivee('172.32.0.1')).toBe(false);
    expect(adressePrivee('172.31.255.255')).toBe(true);
    expect(adressePrivee('::ffff:10.1.1.1')).toBe(true);
    expect(adressePrivee('2001:db8::1')).toBe(false);
  });

  it('ADM-12 : horodaté, avec empreinte SHA-256 du contenu canonique ; l’altération d’un octet change l’empreinte', async () => {
    const r = await assemblerDiagnostic(sourcesPiegees(), O, MAINTENANT);
    expect(r.paquet.genereLe).toBe('2026-12-29T10:00:00.000Z');
    expect(r.paquet.format).toBe('souverainnet-diagnostic/1');
    expect(r.empreinte).toBe(`sha256:${createHash('sha256').update(canonique(r.paquet), 'utf8').digest('hex')}`);
    expect(r.empreinte).toBe(empreintePaquet(JSON.parse(r.contenu)));
    expect(r.octets).toBe(Buffer.byteLength(r.contenu, 'utf8'));
    const autre = await assemblerDiagnostic(sourcesPiegees(), O, new Date(MAINTENANT.getTime() + 1000));
    expect(autre.empreinte).not.toBe(r.empreinte);
  });

  it('ADM-12 : une source illisible est listée par son nom seul, sans le détail de l’erreur (qui pourrait citer un secret)', async () => {
    const r = await assemblerDiagnostic(
      [
        { nom: 'casse', lire: () => Promise.reject(new Error(`connexion ${SECRETS['url']} refusée`)) },
        { nom: 'bon', lire: () => Promise.resolve({ ok: 1 }) },
      ],
      O,
      MAINTENANT,
    );
    expect(r.paquet.erreurs).toEqual(['casse']);
    expect(r.paquet.sources['bon']).toEqual({ ok: 1 });
    expect(r.contenu).not.toContain('s3cr3tpass');
  });

  it('ADM-12 : purgerTexte masque chaque forme de secret de la plateforme', () => {
    const n = { masque: 0 };
    for (const s of [SECRETS['snk'], SECRETS['pst'], SECRETS['sec'], SECRETS['pem'], SECRETS['jwt']] as string[]) {
      expect(purgerTexte(`avant ${s} après`, O, n), s.slice(0, 8)).not.toContain(s.slice(0, 16));
    }
    expect(n.masque).toBeGreaterThanOrEqual(5);
  });
});
