/** ADM-02, ADM-04, ADM-05, E-31, E-32 — configuration de production du realm « plateforme » (versionnée). */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const realm = JSON.parse(
  readFileSync(new URL('../../infra/identite/realms/plateforme.json', import.meta.url), 'utf8'),
) as Record<string, unknown> & {
  authenticationFlows: {
    alias: string;
    authenticationExecutions: { authenticator?: string; flowAlias?: string; requirement: string; priority: number }[];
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
    // Niveau 1 : formulaire temporisé ; niveau 2 : clé obligatoire (enrôlement sur invitation) puis WebAuthn.
    const etapes = (alias: string): [string | undefined, string][] =>
      [...(realm.authenticationFlows.find((f) => f.alias === alias)?.authenticationExecutions ?? [])]
        .sort((a, b) => a.priority - b.priority)
        .map((e) => [e.authenticator ?? e.flowAlias, e.requirement]);
    expect(etapes(String(realm['browserFlow']))).toEqual([
      ['souverain-niveau-1', 'CONDITIONAL'],
      ['souverain-niveau-2', 'CONDITIONAL'],
    ]);
    // Le contrôle « clé ou code d'invitation » suit le mot de passe dès le niveau 1 : aucun client ni niveau
    // demandé n'atteint un enrôlement par le seul mot de passe.
    expect(etapes('souverain-niveau-1')).toEqual([
      ['conditional-level-of-authentication', 'REQUIRED'],
      ['souverain-formulaire-temporise', 'REQUIRED'],
      ['souverain-cle-obligatoire', 'REQUIRED'],
    ]);
    expect(etapes('souverain-niveau-2')).toEqual([
      ['conditional-level-of-authentication', 'REQUIRED'],
      ['souverain-cle-obligatoire', 'REQUIRED'],
      ['souverain-second-facteur', 'REQUIRED'],
    ]);
    // ADM-03 et E-24 : clé, OU code de secours à usage unique, OU enrôlement sur invitation — rien d'autre.
    expect(etapes('souverain-second-facteur')).toEqual([
      ['webauthn-authenticator', 'ALTERNATIVE'],
      ['auth-recovery-authn-code-form', 'ALTERNATIVE'],
      ['souverain-enrolement-invite', 'ALTERNATIVE'],
    ]);
    expect(realm['webAuthnPolicyUserVerificationRequirement']).toBe('required');
  });

  it('ADM-02 et E-24 : aucun contournement du second facteur par configuration', () => {
    const r = realm as unknown as Record<string, unknown> & {
      clients: (Record<string, unknown> & { clientId: string })[];
      requiredActions: { alias: string; defaultAction: boolean }[];
      attributes: Record<string, string>;
      authenticatorConfig: { alias: string; config: Record<string, string> }[];
    };
    // Aucun client ne remplace le flux navigateur ; les consoles « compte » (gestion des clés) sont fermées.
    for (const c of r.clients) expect(c['authenticationFlowBindingOverrides'], c.clientId).toBeUndefined();
    for (const id of ['account', 'account-console', 'security-admin-console', 'admin-cli', 'broker'])
      expect(r.clients.find((c) => c.clientId === id)?.['enabled'], id).toBe(false);
    // Pas d'enrôlement proposé d'office, pas de réinitialisation qui connecterait sans clé.
    expect(r.requiredActions.find((a) => a.alias === 'webauthn-register')?.defaultAction).toBe(false);
    expect(r['resetPasswordAllowed']).toBe(false);
    expect(r['resetCredentialsFlow']).toBe(r['directGrantFlow']);
    // Le panneau exige le niveau « cle-securite » ; chaque connexion redemande les deux facteurs.
    expect(JSON.parse(r.attributes['acr.loa.map'] ?? '{}')).toEqual({ 'mot-de-passe': '1', 'cle-securite': '2' });
    const panneau = r.clients.find((c) => c.clientId === 'souverain-panneau') as unknown as {
      attributes: Record<string, string>;
    };
    expect(panneau.attributes['minimum.acr.value']).toBe('cle-securite');
    for (const c of r.authenticatorConfig) expect(c.config['loa-max-age'], c.alias).toBe('0');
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

  it('E-31 : un seul client actif, public avec PKCE S256, sans mot de passe direct ni flux implicite', () => {
    // Les clients par défaut de Keycloak sont déclarés pour être désactivés (« enabled: false ») ; aucun autre.
    const actifs = realm.clients.filter((c) => (c as { enabled?: boolean }).enabled !== false);
    expect(actifs.map((c) => c.clientId).sort()).toEqual(['souverain-collecteur-audit', 'souverain-panneau']);
    expect(realm.clients.map((c) => c.clientId).sort()).toEqual([
      'account',
      'account-console',
      'admin-cli',
      'broker',
      'security-admin-console',
      'souverain-collecteur-audit',
      'souverain-panneau',
    ]);
    // ADM-06 : le collecteur n'est qu'un compte de service (aucun flux de connexion), lecteur des événements.
    const collecteur = actifs.find((c) => c.clientId === 'souverain-collecteur-audit') as unknown as Record<
      string,
      unknown
    >;
    expect([
      collecteur['serviceAccountsEnabled'],
      collecteur['standardFlowEnabled'],
      collecteur['directAccessGrantsEnabled'],
      collecteur['implicitFlowEnabled'],
      collecteur['publicClient'],
    ]).toEqual([true, false, false, false, false]);
    expect((realm as unknown as { users: { clientRoles: Record<string, string[]> }[] }).users[0]?.clientRoles).toEqual({
      'realm-management': ['view-events'],
    });
    for (const c of actifs.filter((x) => x.clientId === 'souverain-panneau')) {
      expect(c.directAccessGrantsEnabled).toBe(false);
      expect(c.implicitFlowEnabled).toBe(false);
      expect(c.attributes['pkce.code.challenge.method']).toBe('S256');
      for (const u of c.redirectUris) expect(u).toMatch(/^https:\/\//);
    }
    expect(realm['registrationAllowed']).toBe(false);
  });

  it('ADM-04 et E-31 : le mot de passe direct est refusé sur tout le realm (flux qui refuse tout accès)', () => {
    const flux = realm.authenticationFlows.find((f) => f.alias === realm['directGrantFlow']);
    expect(flux?.authenticationExecutions.map((e) => [e.authenticator, e.requirement])).toEqual([
      ['deny-access-authenticator', 'REQUIRED'],
    ]);
  });

  it('E-32 : en production, X-Forwarded-For n’est lu que depuis les mandataires de confiance, https seul', () => {
    const conf = readFileSync(new URL('../../infra/identite/keycloak.conf', import.meta.url), 'utf8');
    const lignes = new Map(
      conf
        .split('\n')
        .filter((l) => /^[a-z-]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    expect(lignes.get('proxy-headers')).toBe('xforwarded');
    expect(lignes.get('proxy-trusted-addresses')).toMatch(/^\$\{[A-Z_]+\}$/);
    expect(lignes.get('http-enabled')).toBe('false');
    expect(lignes.get('hostname-strict')).toBe('true');
  });

  it('ADM-04 et E-32 : essais de la politique de temporisation (horloge et magasin maîtrisés, Java)', () => {
    const sortie = execFileSync('infra/identite/extension/construire.sh', ['--essais'], {
      cwd: new URL('../..', import.meta.url),
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect(sortie).toMatch(/^ESSAIS OK (\d+)$/m);
    expect(Number(/^ESSAIS OK (\d+)$/m.exec(sortie)?.[1])).toBeGreaterThanOrEqual(30);
  }, 300_000);
});
