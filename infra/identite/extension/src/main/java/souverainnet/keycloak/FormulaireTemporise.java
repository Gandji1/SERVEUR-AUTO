package souverainnet.keycloak;

import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.Response;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.models.KeycloakSession;
import java.util.Map;
import org.keycloak.models.SingleUseObjectProvider;

/**
 * Formulaire identifiant et mot de passe de Keycloak, précédé de la temporisation (ADM-04, E-32) : pendant une
 * attente, le mot de passe n'est même pas vérifié (aucun oracle) et le message est le même pour tout identifiant.
 */
public final class FormulaireTemporise extends UsernamePasswordForm {
  public static final String MESSAGE = "souverainTemporisation";

  public FormulaireTemporise(KeycloakSession session) {
    super(session);
  }

  private static long maintenant() {
    return System.currentTimeMillis() / 1000;
  }

  @Override
  protected boolean validateForm(AuthenticationFlowContext contexte, MultivaluedMap<String, String> formulaire) {
    String login = formulaire.getFirst("username");
    if (login == null || login.isBlank()) return super.validateForm(contexte, formulaire);
    String adresse = contexte.getConnection().getRemoteAddr();
    SingleUseObjectProvider p = contexte.getSession().getProvider(SingleUseObjectProvider.class);
    Temporisation t = new Temporisation(new Temporisation.Magasin() {
      @Override
      public Map<String, String> lire(String cle) {
        return p.get(cle);
      }

      @Override
      public void ecrire(String cle, long dureeS, Map<String, String> valeur) {
        p.put(cle, dureeS, valeur);
      }

      @Override
      public void effacer(String cle) {
        p.remove(cle);
      }
    }, contexte.getRealm().getId());
    if (t.attenteRestante(login, adresse, maintenant()) > 0) {
      contexte.getEvent().detail("username", login).error("souverain_temporisation");
      Response r = challenge(contexte, MESSAGE, null);
      contexte.failureChallenge(AuthenticationFlowError.INVALID_CREDENTIALS, r);
      return false;
    }
    boolean ok = super.validateForm(contexte, formulaire);
    if (ok) t.succes(login, adresse);
    else t.echec(login, adresse, maintenant());
    return ok;
  }
}
