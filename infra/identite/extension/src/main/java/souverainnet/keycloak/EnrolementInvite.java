package souverainnet.keycloak;

import java.util.List;
import org.keycloak.Config;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.models.AuthenticationExecutionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.credential.WebAuthnCredentialModel;
import org.keycloak.provider.ProviderConfigProperty;

/**
 * ADM-02, ADM-03, E-24 — alternative « enrôlement sur invitation » du second facteur (clé OU code de secours) :
 * offerte seulement à un compte SANS clé (configuredFor), elle ne réussit que si l'invitation est valide ; les
 * actions d'enrôlement (clé, codes) posées par {@link CleObligatoire} s'exécutent ensuite. Un compte qui a une
 * clé ne la voit jamais (ni dans « essayer autrement »).
 */
public final class EnrolementInvite implements Authenticator, AuthenticatorFactory {
  public static final String ID = "souverain-enrolement-invite";

  @Override
  public void authenticate(AuthenticationFlowContext contexte) {
    UserModel u = contexte.getUser();
    if (u != null
        && !u.credentialManager().isConfiguredFor(WebAuthnCredentialModel.TYPE_TWOFACTOR)
        && CleObligatoire.invitationValide(u.getFirstAttribute(CleObligatoire.INVITATION), System.currentTimeMillis() / 1000))
      contexte.success();
    else contexte.failure(AuthenticationFlowError.ACCESS_DENIED);
  }

  @Override
  public void action(AuthenticationFlowContext contexte) {
    authenticate(contexte);
  }

  @Override
  public boolean requiresUser() {
    return true;
  }

  @Override
  public boolean configuredFor(KeycloakSession session, RealmModel realm, UserModel user) {
    return !user.credentialManager().isConfiguredFor(WebAuthnCredentialModel.TYPE_TWOFACTOR)
        && user.getFirstAttribute(CleObligatoire.INVITATION) != null;
  }

  @Override
  public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) {}

  @Override
  public Authenticator create(KeycloakSession session) {
    return this;
  }

  @Override
  public String getId() {
    return ID;
  }

  @Override
  public String getDisplayType() {
    return "SouverainNet : enrôlement sur invitation (clé et codes de secours)";
  }

  @Override
  public String getHelpText() {
    return "Alternative offerte seulement à un compte sans clé portant une invitation valide.";
  }

  @Override
  public String getReferenceCategory() {
    return "webauthn";
  }

  @Override
  public boolean isConfigurable() {
    return false;
  }

  @Override
  public AuthenticationExecutionModel.Requirement[] getRequirementChoices() {
    return new AuthenticationExecutionModel.Requirement[] {AuthenticationExecutionModel.Requirement.ALTERNATIVE};
  }

  @Override
  public boolean isUserSetupAllowed() {
    return false;
  }

  @Override
  public List<ProviderConfigProperty> getConfigProperties() {
    return List.of();
  }

  @Override
  public void init(Config.Scope config) {}

  @Override
  public void postInit(KeycloakSessionFactory factory) {}

  @Override
  public void close() {}
}
