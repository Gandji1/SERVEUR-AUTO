/**
 * T5-02, SVC-02, SVC-03, E-31, E-32 — configuration versionnée du realm « visiteurs » : second facteur FACULTATIF, code
 * d'autorisation de 60 s, aucun flux implicite ni mot de passe direct, client de la console public + PKCE S256, aucune
 * adresse de retour à joker, aucun secret dans le fichier. Contrôle de CONFIGURATION : le comportement de Keycloak lui-même
 * n'est pas éprouvé ici (quay.io bloqué, non vérifié).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { representationClient } from '../../apps/api/src/domaine/identite-visiteurs.js';

interface Exec {
  authenticator?: string;
  flowAlias?: string;
  requirement: string;
  priority: number;
}
interface Realm {
  [k: string]: unknown;
  authenticationFlows: { alias: string; authenticationExecutions: Exec[] }[];
  clients: {
    clientId: string;
    enabled?: boolean;
    publicClient?: boolean;
    standardFlowEnabled?: boolean;
    implicitFlowEnabled?: boolean;
    directAccessGrantsEnabled?: boolean;
    redirectUris?: string[];
    webOrigins?: string[];
    attributes?: Record<string, string>;
  }[];
  requiredActions: { alias: string; enabled: boolean; defaultAction: boolean }[];
}
const brut = readFileSync(new URL('../../infra/identite/realms/visiteurs.json', import.meta.url), 'utf8');
const realm = JSON.parse(brut) as Realm;
const etapes = (alias: string): [string | undefined, string][] =>
  [...(realm.authenticationFlows.find((f) => f.alias === alias)?.authenticationExecutions ?? [])]
    .sort((a, b) => a.priority - b.priority)
    .map((e) => [e.authenticator ?? e.flowAlias, e.requirement]);

describe('SVC-03 — second facteur facultatif pour les visiteurs', () => {
  it('SVC-03 : mot de passe temporisé (E-32), puis un second facteur seulement si le visiteur en a configuré un', () => {
    expect(realm['browserFlow']).toBe('souverain-visiteurs-navigateur');
    expect(etapes('souverain-visiteurs-navigateur')).toEqual([
      ['souverain-formulaire-temporise', 'REQUIRED'],
      ['souverain-visiteurs-second-facteur', 'CONDITIONAL'],
    ]);
    // Flux À PLAT : un sous-flux imbriqué dans le sous-flux conditionnel fait échouer toute connexion d'un compte SANS facteur
    // sur Keycloak 26.8.2 (invalid_user_credentials ; éprouvé par tests/integration/visiteurs-second-facteur.test.ts).
    // Clé de sécurité, TOTP ou code de secours (ADM-03) : l'un des trois suffit, mais seulement si un facteur est configuré.
    expect(etapes('souverain-visiteurs-second-facteur')).toEqual([
      ['conditional-user-configured', 'REQUIRED'],
      ['webauthn-authenticator', 'ALTERNATIVE'],
      ['auth-otp-form', 'ALTERNATIVE'],
      ['auth-recovery-authn-code-form', 'ALTERNATIVE'],
    ]);
    for (const f of realm.authenticationFlows)
      for (const e of f.authenticationExecutions)
        if (e.flowAlias !== undefined && f.alias === 'souverain-visiteurs-second-facteur')
          throw new Error(`sous-flux imbriqué dans le flux conditionnel : ${e.flowAlias}`);
  });
  it('SVC-03 : le visiteur peut enrôler un facteur, jamais d’office (aucune action requise par défaut) ; récupération par lien de 30 min', () => {
    const a = (n: string) => realm.requiredActions.find((r) => r.alias === n);
    for (const n of ['CONFIGURE_TOTP', 'webauthn-register', 'CONFIGURE_RECOVERY_AUTHN_CODES'])
      expect(a(n), n).toMatchObject({ enabled: true, defaultAction: false });
    expect(realm['actionTokenGeneratedByUserLifespan']).toBe(1800);
    expect(realm['resetPasswordAllowed']).toBe(true);
  });
  it('SVC-03 : mot de passe Argon2id d’au moins 12 caractères, https partout, aucun mot de passe direct', () => {
    expect(realm['sslRequired']).toBe('all');
    expect(realm['passwordPolicy']).toMatch(/hashAlgorithm\(argon2\)/);
    expect(realm['passwordPolicy']).toMatch(/length\(1[2-9]\)/);
    expect(etapes(String(realm['directGrantFlow']))).toEqual([['deny-access-authenticator', 'REQUIRED']]);
  });
});

describe('SVC-02 — protocole : durées courtes, clients stricts', () => {
  it('SVC-02 : code d’autorisation de 60 s au plus, jeton d’accès de 5 min au plus (E-31), rotation des jetons de rafraîchissement', () => {
    expect(realm['accessCodeLifespan']).toBeLessThanOrEqual(60);
    expect(realm['accessTokenLifespan']).toBeLessThanOrEqual(300);
    expect(realm['revokeRefreshToken']).toBe(true);
    expect(realm['refreshTokenMaxReuse']).toBe(0);
  });
  it('SVC-02 : tout client actif est sans flux implicite ni accès direct par mot de passe ; aucune adresse de retour à joker', () => {
    const actifs = realm.clients.filter((c) => c.enabled !== false);
    expect(actifs.map((c) => c.clientId).sort()).toEqual(['souverain-admin-visiteurs', 'souverain-compte']);
    for (const c of actifs) {
      expect(c.implicitFlowEnabled, c.clientId).toBe(false);
      expect(c.directAccessGrantsEnabled, c.clientId).toBe(false);
      for (const u of c.redirectUris ?? []) expect(u, c.clientId).toMatch(/^https:\/\/[^*]*$/);
      expect(c.webOrigins ?? [], c.clientId).not.toContain('*');
    }
    for (const id of ['account', 'account-console', 'security-admin-console', 'admin-cli', 'broker'])
      expect(realm.clients.find((c) => c.clientId === id)?.enabled, id).toBe(false);
  });
  it('SVC-02 : le client de la console est public, code + PKCE S256, comme les clients générés pour les applications', () => {
    const c = realm.clients.find((x) => x.clientId === 'souverain-compte');
    expect(c).toMatchObject({ publicClient: true, standardFlowEnabled: true });
    expect(c?.attributes?.['pkce.code.challenge.method']).toBe('S256');
    expect(c?.redirectUris).toEqual(['https://compte.${DOMAINE_PLATEFORME}/api/v1/compte-souverain/retour']);
    const g = representationClient('visiteur-x-0a0a0a0a', ['https://a.b/cb']);
    expect(g.attributes['pkce.code.challenge.method']).toBe(c?.attributes?.['pkce.code.challenge.method']);
    expect(g.publicClient).toBe(c?.publicClient);
  });
  it('ENG-10 : aucun secret dans le fichier (le secret du client d’administration est créé par Keycloak)', () => {
    expect(brut).not.toMatch(/"secret"\s*:/i);
    expect(brut).not.toMatch(/"(?:credentials|value|password)"\s*:/i);
    expect(realm.clients.find((c) => c.clientId === 'souverain-admin-visiteurs')).toMatchObject({
      publicClient: false,
      serviceAccountsEnabled: true,
      standardFlowEnabled: false,
    });
  });
});
