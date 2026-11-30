/**
 * E-31 — vérification des jetons d'identité avec de vraies clés générées (RSA, EC) et des JWKS hostiles :
 * clés faibles ou ambiguës écartées, émetteur injoignable (503, un seul rechargement), configuration incohérente.
 */
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { lireJwks, refusProdOidc, VerificateurOidc } from '../../apps/api/src/http/oidc.js';

const ISS = 'https://id.essai/realms/plateforme';
const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = (k: KeyObject, kid: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...k.export({ format: 'jwk' }),
  kid,
  use: 'sig',
  ...extra,
});

function signer(cle: KeyObject, alg: 'RS256' | 'ES256', kid: string, charge: Record<string, unknown>): string {
  const t = `${enc({ alg, kid, typ: 'JWT' })}.${enc(charge)}`;
  const s = createSign('SHA256')
    .update(t)
    .sign(alg === 'ES256' ? { key: cle, dsaEncoding: 'ieee-p1363' } : cle);
  return `${t}.${s.toString('base64url')}`;
}
const maintenant = Math.floor(Date.now() / 1000);
const charge = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: ISS,
  sub: 'sujet-1',
  aud: 'souverain-api',
  iat: maintenant,
  exp: maintenant + 300,
  ...o,
});
const verif = (keys: unknown[], horloge = Date.now): VerificateurOidc =>
  new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }], horloge, () =>
    Promise.resolve({ keys }),
  );

describe('E-31 — vérification des jetons (clés réelles)', () => {
  it('E-31 : RS256 et ES256 valides acceptés ; un nbf non numérique, un iat absent, un typ autre que Bearer refusés', async () => {
    const v = verif([jwk(rsa.publicKey, 'r1'), jwk(ec.publicKey, 'e1')]);
    await expect(v.verifier(signer(rsa.privateKey, 'RS256', 'r1', charge()))).resolves.toMatchObject({
      sujet: 'sujet-1',
    });
    await expect(v.verifier(signer(ec.privateKey, 'ES256', 'e1', charge()))).resolves.toMatchObject({
      sujet: 'sujet-1',
    });
    await expect(v.verifier(signer(rsa.privateKey, 'RS256', 'r1', charge({ nbf: 'demain' })))).rejects.toMatchObject({
      motif: 'nbf absent ou invalide',
    });
    await expect(v.verifier(signer(rsa.privateKey, 'RS256', 'r1', charge({ iat: undefined })))).rejects.toMatchObject({
      motif: 'iat absent ou invalide',
    });
    await expect(v.verifier(signer(rsa.privateKey, 'RS256', 'r1', charge({ typ: 'Refresh' })))).rejects.toMatchObject({
      motif: 'type de jeton',
    });
    // ES256 présenté avec une clé RSA : refusé (type de clé).
    await expect(v.verifier(signer(ec.privateKey, 'ES256', 'r1', charge()))).rejects.toMatchObject({
      motif: 'clé inconnue',
    });
  });

  it('E-31 : le client ne reçoit qu’un motif générique (pas d’oracle)', async () => {
    const v = verif([jwk(rsa.publicKey, 'r1')]);
    await expect(v.verifier(signer(rsa.privateKey, 'RS256', 'r1', charge({ aud: 'autre' })))).rejects.toMatchObject({
      message: 'jeton d’identité refusé',
      motif: 'audience',
    });
  });

  it('E-31 : clés faibles, de mauvaise courbe ou à identifiant dupliqué écartées', () => {
    const faible = generateKeyPairSync('rsa', { modulusLength: 1024 });
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const cles = lireJwks({
      keys: [
        jwk(faible.publicKey, 'faible'),
        jwk(p384.publicKey, 'p384'),
        jwk(rsa.publicKey, 'double'),
        jwk(ec.publicKey, 'double'),
        jwk(rsa.publicKey, 'bon'),
        { kty: 'oct', kid: 'hmac', k: 'AAAA' },
        jwk(rsa.publicKey, ''),
      ],
    });
    expect([...cles.keys()]).toEqual(['bon']);
    expect(lireJwks(null).size).toBe(0);
    expect(lireJwks({ keys: 'pas une liste' }).size).toBe(0);
  });

  it('E-31 : émetteur injoignable — 503, un seul rechargement en vol et au plus un par 30 s ; clés connues gardées 1 h', async () => {
    let t = Date.now();
    let appels = 0;
    let panne = false;
    const v = new VerificateurOidc(
      [{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }],
      () => t,
      async () => {
        appels++;
        if (panne) throw new Error('injoignable');
        return { keys: [jwk(rsa.publicKey, 'r1')] };
      },
    );
    const jeton = (): string =>
      signer(rsa.privateKey, 'RS256', 'r1', charge({ iat: Math.floor(t / 1000), exp: Math.floor(t / 1000) + 300 }));
    await v.verifier(jeton());
    expect(appels).toBe(1);
    panne = true;
    t += 6 * 60_000; // cache expiré, émetteur en panne : les clés connues servent encore
    await Promise.all(Array.from({ length: 20 }, () => v.verifier(jeton())));
    expect(appels).toBe(2);
    t += 10_000;
    await v.verifier(jeton());
    expect(appels).toBe(2); // pas de nouvel essai avant 30 s
    t += 2 * 3_600_000; // au-delà d'une heure, plus de clé de secours : refus en 503
    await expect(v.verifier(jeton())).rejects.toMatchObject({ code: 'IDP_UNAVAILABLE', statut: 503 });
    const sansCle = new VerificateurOidc(
      [{ issuer: ISS, realm: 'plateforme', audience: 'souverain-api' }],
      Date.now,
      () => Promise.reject(new Error('x')),
    );
    await expect(sansCle.verifier(signer(rsa.privateKey, 'RS256', 'r1', charge()))).rejects.toMatchObject({
      code: 'IDP_UNAVAILABLE',
    });
  });

  it('E-31 : configuration incohérente refusée ; profil prod exige https, clients et niveau d’authentification', () => {
    expect(
      () =>
        new VerificateurOidc([{ issuer: 'https://id.essai/realms/locataires', realm: 'plateforme', audience: 'a' }]),
    ).toThrow('doit commencer par');
    expect(
      () =>
        new VerificateurOidc([
          { issuer: ISS, realm: 'plateforme', audience: 'a' },
          { issuer: ISS, realm: 'plateforme', audience: 'a' },
        ]),
    ).toThrow('en double');
    expect(() => new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: '' }])).toThrow(
      'audience requise',
    );
    expect(
      refusProdOidc(
        new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'a', clients: ['p'], acr: ['2'] }]),
      ),
    ).toEqual([]);
    expect(
      refusProdOidc(
        new VerificateurOidc([{ issuer: 'http://id.essai/realms/plateforme', realm: 'plateforme', audience: 'a' }]),
      ),
    ).toHaveLength(3);
    // ADM-02 : un niveau atteint par le seul mot de passe n'est jamais admis en production.
    for (const acr of [['1'], ['0'], ['mot-de-passe'], ['cle-securite', '1']])
      expect(
        refusProdOidc(new VerificateurOidc([{ issuer: ISS, realm: 'plateforme', audience: 'a', clients: ['p'], acr }])),
        acr.join(','),
      ).toEqual([expect.stringContaining('acr sans second facteur')]);
    expect(
      refusProdOidc(
        new VerificateurOidc([
          { issuer: ISS, realm: 'plateforme', audience: 'a', clients: ['p'], acr: ['cle-securite'] },
        ]),
      ),
    ).toEqual([]);
  });
});
