/**
 * D32 (décision de l'utilisateur, à signer), E-31, E-32, ADM-04 — configuration versionnée du realm « locataires » (clients du
 * portail, INSCRIPTION OUVERTE SANS VALIDATION) : auto-inscription, mot de passe long, second facteur FACULTATIF, un seul client
 * public (code + PKCE S256, adresse de retour exacte), aucune portée d'administration, aucun secret. Le comportement de Keycloak
 * lui-même (inscription, connexion, second facteur) est éprouvé sur un Keycloak réel par tests/integration/portail-clients.test.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Exec {
  authenticator?: string;
  flowAlias?: string;
  requirement: string;
  priority: number;
}
interface Realm {
  [k: string]: unknown;
  authenticationFlows: { alias: string; description?: string; authenticationExecutions: Exec[] }[];
  clients: {
    clientId: string;
    enabled?: boolean;
    publicClient?: boolean;
    standardFlowEnabled?: boolean;
    implicitFlowEnabled?: boolean;
    directAccessGrantsEnabled?: boolean;
    serviceAccountsEnabled?: boolean;
    fullScopeAllowed?: boolean;
    redirectUris?: string[];
    webOrigins?: string[];
    defaultClientScopes?: string[];
    optionalClientScopes?: string[];
    attributes?: Record<string, string>;
    protocolMappers?: { protocolMapper: string; config: Record<string, string> }[];
  }[];
  requiredActions: { alias: string; enabled: boolean; defaultAction: boolean }[];
}
const brut = readFileSync(new URL('../../infra/identite/realms/locataires.json', import.meta.url), 'utf8');
const realm = JSON.parse(brut) as Realm;
const etapes = (alias: string): [string | undefined, string][] =>
  [...(realm.authenticationFlows.find((f) => f.alias === alias)?.authenticationExecutions ?? [])]
    .sort((a, b) => a.priority - b.priority)
    .map((e) => [e.authenticator ?? e.flowAlias, e.requirement]);

describe('D32 — inscription ouverte, mot de passe long, second facteur facultatif', () => {
  it('D32 : l’auto-inscription est ouverte ; la vérification du courriel est ABSENTE (pont courriel non signé, E-36) et le risque est écrit dans le fichier', () => {
    expect(realm['registrationAllowed']).toBe(true);
    expect(realm['verifyEmail']).toBe(false);
    expect(realm['registrationEmailAsUsername']).toBe(false);
    expect(realm['duplicateEmailsAllowed']).toBe(false);
    expect(String(realm['_commentaire'])).toMatch(/E-36/);
    expect(String(realm['_commentaire'])).toMatch(/portail-clients\.md/);
    // Sans courrier : pas de récupération par lien (le compte perdu se règle par le propriétaire, documenté).
    expect(realm['resetPasswordAllowed']).toBe(false);
    for (const n of ['VERIFY_EMAIL']) expect(realm.requiredActions.find((r) => r.alias === n)?.enabled, n).toBe(false);
  });
  it('D32 : mot de passe Argon2id d’au moins 12 caractères, différent de l’identifiant et du courriel ; https partout ; aucun mot de passe direct', () => {
    expect(realm['sslRequired']).toBe('all');
    expect(realm['passwordPolicy']).toMatch(/hashAlgorithm\(argon2\)/);
    expect(realm['passwordPolicy']).toMatch(/length\(1[2-9]\)/);
    expect(realm['passwordPolicy']).toMatch(/notUsername/);
    expect(realm['passwordPolicy']).toMatch(/notEmail/);
    expect(realm['directGrantFlow']).toBe('souverain-refus-direct');
    expect(etapes('souverain-refus-direct')).toEqual([['deny-access-authenticator', 'REQUIRED']]);
  });
  it('ADM-04, E-32 : la connexion passe par le formulaire temporisé (limite de débit et verrouillage progressif), puis un second facteur seulement si le client en a configuré un', () => {
    expect(realm['browserFlow']).toBe('souverain-locataires-navigateur');
    expect(etapes('souverain-locataires-navigateur')).toEqual([
      ['souverain-formulaire-temporise', 'REQUIRED'],
      ['souverain-locataires-second-facteur', 'CONDITIONAL'],
    ]);
    // Flux À PLAT : un sous-flux imbriqué dans le sous-flux conditionnel fait échouer toute connexion sur Keycloak 26.8.2
    // (constat réel de h55 : invalid_user_credentials pour un compte sans facteur). Les alternatives restent dans le même flux.
    expect(etapes('souverain-locataires-second-facteur')).toEqual([
      ['conditional-user-configured', 'REQUIRED'],
      ['webauthn-authenticator', 'ALTERNATIVE'],
      ['auth-otp-form', 'ALTERNATIVE'],
      ['auth-recovery-authn-code-form', 'ALTERNATIVE'],
    ]);
    for (const f of realm.authenticationFlows)
      for (const e of f.authenticationExecutions)
        if (e.flowAlias !== undefined && f.alias === 'souverain-locataires-second-facteur')
          throw new Error(`sous-flux imbriqué dans le flux conditionnel : ${e.flowAlias}`);
    // Le seul rôle de ces actions est de PERMETTRE l'enrôlement, jamais de l'imposer à l'inscription.
    for (const n of ['CONFIGURE_TOTP', 'webauthn-register', 'CONFIGURE_RECOVERY_AUTHN_CODES'])
      expect(
        realm.requiredActions.find((r) => r.alias === n),
        n,
      ).toMatchObject({ enabled: true, defaultAction: false });
  });
  it('ADM-04 : toute description de flux tient dans la colonne de Keycloak (255 caractères), sinon l’import échoue', () => {
    for (const f of realm.authenticationFlows) expect((f.description ?? '').length, f.alias).toBeLessThanOrEqual(255);
  });
});

describe('D32 — un seul client, public, strict', () => {
  it('D32 : durées courtes, rotation des jetons de rafraîchissement', () => {
    expect(realm['accessCodeLifespan']).toBeLessThanOrEqual(60);
    expect(realm['accessTokenLifespan']).toBeLessThanOrEqual(300);
    expect(realm['revokeRefreshToken']).toBe(true);
    expect(realm['refreshTokenMaxReuse']).toBe(0);
  });
  it('D32 : seul souverain-portail est actif : public, code + PKCE S256, ni implicite ni mot de passe direct, retour exact (jamais de joker)', () => {
    const actifs = realm.clients.filter((c) => c.enabled !== false);
    expect(actifs.map((c) => c.clientId)).toEqual(['souverain-portail']);
    const c = actifs[0];
    expect(c).toMatchObject({
      publicClient: true,
      standardFlowEnabled: true,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false,
    });
    expect(c?.attributes?.['pkce.code.challenge.method']).toBe('S256');
    expect(c?.redirectUris).toEqual(['https://portail.${DOMAINE_PLATEFORME}/api/v1/connexion/retour']);
    expect(c?.attributes?.['post.logout.redirect.uris']).toBe('https://portail.${DOMAINE_PLATEFORME}/');
    for (const u of c?.redirectUris ?? []) expect(u).toMatch(/^https:\/\/[^*]*$/);
    expect(c?.webOrigins ?? []).not.toContain('*');
    for (const id of ['account', 'account-console', 'security-admin-console', 'admin-cli', 'broker'])
      expect(realm.clients.find((x) => x.clientId === id)?.enabled, id).toBe(false);
  });
  it('D32 : aucune portée d’administration ; le jeton porte l’audience de l’API, rien d’autre n’est ajouté', () => {
    const c = realm.clients.find((x) => x.clientId === 'souverain-portail');
    expect(c?.fullScopeAllowed).toBe(false);
    expect(c?.defaultClientScopes).toEqual(['basic']);
    expect(c?.optionalClientScopes).toEqual([]);
    expect(c?.protocolMappers?.map((m) => [m.protocolMapper, m.config['included.custom.audience']])).toEqual([
      ['oidc-audience-mapper', 'souverain-api'],
    ]);
    expect(brut).not.toMatch(/"(?:realmRoles|clientRoles|users)"/);
    expect(brut).not.toMatch(/realm-management/);
  });
  it('ENG-10 : aucun secret dans le fichier', () => {
    expect(brut).not.toMatch(/"secret"\s*:/i);
    expect(brut).not.toMatch(/"(?:credentials|value|password)"\s*:/i);
  });
});
