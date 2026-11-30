package souverainnet.keycloak;

import jakarta.ws.rs.core.Response;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.Authenticator;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.UserModel;
import org.keycloak.models.credential.WebAuthnCredentialModel;

/**
 * ADM-02, E-31 §2, E-24 §1 — aucune clé de sécurité ne s'enregistre avec le seul mot de passe. Placé avant
 * l'authentificateur WebAuthn : un compte qui a déjà une clé passe (la clé sera exigée) ; un compte sans clé
 * n'est admis à en enregistrer une que s'il porte une invitation d'enrôlement en cours de validité, posée par
 * un administrateur (attribut {@value #INVITATION}, échéance en secondes epoch, 72 h au plus). Sinon : refus.
 * L'invitation est retirée dès que le compte possède une clé.
 */
public final class CleObligatoire implements Authenticator {
  public static final String INVITATION = "souverain_enrolement_jusqua";
  public static final long VALIDITE_MAX_S = 72 * 3600;
  public static final String MESSAGE = "souverainCleRequise";

  static boolean invitationValide(String valeur, long maintenantS) {
    if (valeur == null || !valeur.matches("\\d{1,12}")) return false;
    long jusqua = Long.parseLong(valeur);
    return maintenantS < jusqua && jusqua <= maintenantS + VALIDITE_MAX_S;
  }

  @Override
  public void authenticate(AuthenticationFlowContext contexte) {
    UserModel u = contexte.getUser();
    if (u == null) {
      contexte.failure(AuthenticationFlowError.UNKNOWN_USER);
      return;
    }
    if (u.credentialManager().isConfiguredFor(WebAuthnCredentialModel.TYPE_TWOFACTOR)) {
      u.removeAttribute(INVITATION);
      contexte.success();
      return;
    }
    if (invitationValide(u.getFirstAttribute(INVITATION), System.currentTimeMillis() / 1000)) {
      // E-24 §1-2 : à l'enrôlement, la clé puis les 10 codes de secours à usage unique.
      u.addRequiredAction("webauthn-register");
      u.addRequiredAction("CONFIGURE_RECOVERY_AUTHN_CODES");
      contexte.success();
      return;
    }
    contexte.getEvent().error("souverain_cle_requise");
    Response r = contexte.form().setError(MESSAGE).createErrorPage(Response.Status.FORBIDDEN);
    contexte.failureChallenge(AuthenticationFlowError.CREDENTIAL_SETUP_REQUIRED, r);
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
    return true;
  }

  @Override
  public void setRequiredActions(KeycloakSession session, RealmModel realm, UserModel user) {}

  @Override
  public void close() {}
}
