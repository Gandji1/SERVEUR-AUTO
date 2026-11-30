package souverainnet.keycloak;

import jakarta.ws.rs.core.MultivaluedMap;
import jakarta.ws.rs.core.Response;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.authenticators.browser.UsernamePasswordForm;
import org.keycloak.models.KeycloakSession;
import java.util.Map;
import org.keycloak.models.SingleUseObjectProvider;
import org.keycloak.models.UserModel;
import org.keycloak.models.utils.KeycloakModelUtils;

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
      public boolean ajouterSiAbsent(String cle, long dureeS, Map<String, String> valeur) {
        return p.putIfAbsent(cle, dureeS);
      }

      @Override
      public void effacer(String cle) {
        p.remove(cle);
      }
    }, contexte.getRealm().getId());
    // Clé du compte : l'identifiant Keycloak du compte résolu exactement comme le fera la vérification ; un
    // identifiant inexistant garde sa forme normalisée (même traitement, aucune divulgation, ADM-03).
    UserModel u = KeycloakModelUtils.findUserByNameOrEmail(contexte.getSession(), contexte.getRealm(), login.trim());
    String compte = u != null ? Temporisation.cleCompteExistant(u.getId()) : Temporisation.cleCompteSaisi(login);
    if (!t.reserver(compte, adresse)) return temporiser(contexte, login);
    try {
      if (t.attenteRestante(compte, adresse, maintenant()) > 0) return temporiser(contexte, login);
      boolean ok = super.validateForm(contexte, formulaire);
      if (ok) t.succes(compte, adresse);
      else t.echec(compte, adresse, maintenant());
      return ok;
    } finally {
      t.liberer(compte, adresse);
    }
  }

  private boolean temporiser(AuthenticationFlowContext contexte, String login) {
    contexte.getEvent().detail("username", login).error("souverain_temporisation");
    Response r = challenge(contexte, MESSAGE, null);
    contexte.failureChallenge(AuthenticationFlowError.INVALID_CREDENTIALS, r);
    return false;
  }
}
