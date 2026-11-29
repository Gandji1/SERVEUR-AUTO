package souverainnet.keycloak;

import org.keycloak.authentication.Authenticator;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordFormFactory;
import org.keycloak.models.KeycloakSession;

/** Fabrique du formulaire temporisé, à placer dans le flux « navigateur » des realms de SouverainNet. */
public final class FormulaireTemporiseFabrique extends UsernamePasswordFormFactory {
  public static final String ID = "souverain-formulaire-temporise";

  @Override
  public Authenticator create(KeycloakSession session) {
    return new FormulaireTemporise(session);
  }

  @Override
  public String getId() {
    return ID;
  }

  @Override
  public String getDisplayType() {
    return "SouverainNet : identifiant et mot de passe temporisés (ADM-04, E-32)";
  }

  @Override
  public String getHelpText() {
    return "Temporisation par couple (identifiant, adresse) ; verrouillage seulement depuis 3 adresses fautives.";
  }
}
