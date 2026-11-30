/** ADM-02, ADM-04, ADM-05, E-31, E-32 — configuration de production du realm « plateforme » (versionnée). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const realm = JSON.parse(
  readFileSync(new URL('../../infra/identite/realms/plateforme.json', import.meta.url), 'utf8'),
) as Record<string, unknown> & {
  authenticationFlows: {
    alias: string;
    authenticationExecutions: { authenticator: string; requirement: string; priority: number }[];
  }[];
  clients: {
    clientId: string;
    directAccessGrantsEnabled: boolean;
    implicitFlowEnabled: boolean;
    publicClient: boolean;
    attributes: Record<string, string>;
    redirectUris: string[];
  }[];
};

describe('E-31 et ADM-02 à ADM-05 — realm plateforme de production', () => {
  it('ADM-02 et E-31 : WebAuthn obligatoire après le formulaire temporisé ; Argon2id ; https partout', () => {
    expect(realm['sslRequired']).toBe('all');
    expect(realm['passwordPolicy']).toMatch(/hashAlgorithm\(argon2\)/);
    expect(realm['passwordPolicy']).toMatch(/length\(1[2-9]\)/);
    const flux = realm.authenticationFlows.find((f) => f.alias === realm['browserFlow']);
    const etapes = [...(flux?.authenticationExecutions ?? [])].sort((a, b) => a.priority - b.priority);
    expect(etapes.map((e) => [e.authenticator, e.requirement])).toEqual([
      ['souverain-formulaire-temporise', 'REQUIRED'],
      ['webauthn-authenticator', 'REQUIRED'],
    ]);
    expect(realm['webAuthnPolicyUserVerificationRequirement']).toBe('required');
  });

  it('ADM-04 et E-32 : la protection native par compte est désactivée au profit de la temporisation par couple', () => {
    expect(realm['bruteForceProtected']).toBe(false);
  });

  it('E-31 : jetons d’accès de 5 min, jetons de rafraîchissement tournants à usage unique', () => {
    expect(realm['accessTokenLifespan']).toBeLessThanOrEqual(300);
    expect(realm['revokeRefreshToken']).toBe(true);
    expect(realm['refreshTokenMaxReuse']).toBe(0);
  });

  it('ADM-05 : 15 min d’inactivité, 12 h au plus', () => {
    expect(realm['ssoSessionIdleTimeout']).toBe(900);
    expect(realm['ssoSessionMaxLifespan']).toBe(43_200);
  });

  it('E-31 : un seul client, public avec PKCE S256, sans mot de passe direct ni flux implicite', () => {
    expect(realm.clients.map((c) => c.clientId)).toEqual(['souverain-panneau']);
    for (const c of realm.clients) {
      expect(c.directAccessGrantsEnabled).toBe(false);
      expect(c.implicitFlowEnabled).toBe(false);
      expect(c.attributes['pkce.code.challenge.method']).toBe('S256');
      for (const u of c.redirectUris) expect(u).toMatch(/^https:\/\//);
    }
    expect(realm['registrationAllowed']).toBe(false);
  });
});
