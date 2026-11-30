package souverainnet.keycloak;

import java.util.List;
import org.keycloak.Config;
import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.AuthenticatorFactory;
import org.keycloak.models.AuthenticationExecutionModel;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.provider.ProviderConfigProperty;

/** Fabrique du contrôle « clé obligatoire ou invitation d'enrôlement » (ADM-02, E-24). */
public final class CleObligatoireFabrique implements AuthenticatorFactory {
  public static final String ID = "souverain-cle-obligatoire";
  private static final CleObligatoire INSTANCE = new CleObligatoire();

  @Override
  public Authenticator create(KeycloakSession session) {
    return INSTANCE;
  }

  @Override
  public String getId() {
    return ID;
  }

  @Override
  public String getDisplayType() {
    return "SouverainNet : clé de sécurité obligatoire (enrôlement sur invitation seulement)";
  }

  @Override
  public String getHelpText() {
    return "Refuse un compte sans clé, sauf invitation d'enrôlement valide posée par un administrateur.";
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
    return new AuthenticationExecutionModel.Requirement[] {AuthenticationExecutionModel.Requirement.REQUIRED};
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
