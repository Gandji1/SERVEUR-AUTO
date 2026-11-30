package souverainnet.keycloak;

import jakarta.ws.rs.core.Response;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import org.keycloak.authentication.AuthenticationFlowContext;
import org.keycloak.authentication.AuthenticationFlowError;
import org.keycloak.authentication.Authenticator;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.RealmModel;
import org.keycloak.models.SingleUseObjectProvider;
import java.util.Map;
import org.keycloak.models.UserModel;
import org.keycloak.models.credential.WebAuthnCredentialModel;

/**
 * ADM-02, E-31 §2, E-24 §1 — aucune clé de sécurité ne s'enregistre avec le seul mot de passe. Placé avant
 * l'authentificateur WebAuthn : un compte qui a déjà une clé passe (la clé sera exigée) ; un compte sans clé
 * n'est admis à en enregistrer une que s'il porte une invitation d'enrôlement en cours de validité, posée par
 * un administrateur (échéance {@value #INVITATION}, 72 h au plus) ET présente le code d'invitation à usage unique
 * remis hors bande (E-24 §1), comparé à son empreinte {@value #EMPREINTE} ; l'invitation est alors consommée.
 * Placé après le mot de passe à CHAQUE niveau : aucun client ni niveau demandé n'atteint un enrôlement sans clé
 * ni code. Sinon : refus.
 */
public final class CleObligatoire implements Authenticator {
  public static final String INVITATION = "souverain_enrolement_jusqua";
  /** Empreinte SHA-256 (hex) du code d'invitation à usage unique remis hors bande ; le code n'est jamais stocké. */
  public static final String EMPREINTE = "souverain_enrolement_empreinte";
  /** Note de la session d'authentification : invitation vérifiée et consommée dans CETTE connexion. */
  public static final String NOTE = "souverain.invitation.verifiee";
  public static final String FORMULAIRE = "souverain-invitation.ftl";
  /** Au-delà de ce nombre de codes faux, l'invitation est consommée (aucun essai illimité). */
  public static final int ESSAIS_CODE_MAX = 5;
  public static final long VALIDITE_MAX_S = 72 * 3600;
  public static final String MESSAGE = "souverainCleRequise";

  static boolean codeConforme(String code, String empreinteHex) {
    if (code == null || empreinteHex == null || !empreinteHex.matches("[0-9a-f]{64}")) return false;
    try {
      byte[] h = MessageDigest.getInstance("SHA-256").digest(code.trim().getBytes(StandardCharsets.UTF_8));
      return MessageDigest.isEqual(h, HexFormat.of().parseHex(empreinteHex));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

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
      u.removeAttribute(EMPREINTE);
      contexte.success();
      return;
    }
    if ("oui".equals(contexte.getAuthenticationSession().getAuthNote(NOTE))) {
      contexte.success();
      return;
    }
    if (invitationValide(u.getFirstAttribute(INVITATION), System.currentTimeMillis() / 1000)
        && u.getFirstAttribute(EMPREINTE) != null) {
      contexte.challenge(contexte.form().createForm(FORMULAIRE));
      return;
    }
    refuser(contexte);
  }

  private static void refuser(AuthenticationFlowContext contexte) {
    contexte.getEvent().error("souverain_cle_requise");
    Response r = contexte.form().setError(MESSAGE).createErrorPage(Response.Status.FORBIDDEN);
    contexte.failureChallenge(AuthenticationFlowError.CREDENTIAL_SETUP_REQUIRED, r);
  }

  @Override
  public void action(AuthenticationFlowContext contexte) {
    UserModel u = contexte.getUser();
    String code = contexte.getHttpRequest().getDecodedFormParameters().getFirst("codeInvitation");
    if (u != null
        && invitationValide(u.getFirstAttribute(INVITATION), System.currentTimeMillis() / 1000)
        && codeConforme(code, u.getFirstAttribute(EMPREINTE))) {
      // Usage unique : l'invitation est consommée ; E-24 §1-2 : la clé puis les codes de secours.
      u.removeAttribute(INVITATION);
      u.removeAttribute(EMPREINTE);
      u.addRequiredAction("webauthn-register");
      u.addRequiredAction("CONFIGURE_RECOVERY_AUTHN_CODES");
      contexte.getAuthenticationSession().setAuthNote(NOTE, "oui");
      contexte.success();
      return;
    }
    contexte.getEvent().error("souverain_invitation_refusee");
    if (u != null) {
      SingleUseObjectProvider magasin = contexte.getSession().getProvider(SingleUseObjectProvider.class);
      String cle = "souv-inv:" + contexte.getRealm().getId() + ":" + u.getId();
      Map<String, String> v = magasin.get(cle);
      int echecs = (v == null ? 0 : Integer.parseInt(v.getOrDefault("n", "0"))) + 1;
      magasin.put(cle, VALIDITE_MAX_S, Map.of("n", Integer.toString(echecs)));
      if (echecs >= ESSAIS_CODE_MAX) {
        // Trop de codes faux : l'invitation est consommée ; un administrateur doit en émettre une nouvelle.
        u.removeAttribute(INVITATION);
        u.removeAttribute(EMPREINTE);
        magasin.remove(cle);
        refuser(contexte);
        return;
      }
    }
    Response r = contexte.form().setError("souverainInvitationRefusee").createForm(FORMULAIRE);
    contexte.failureChallenge(AuthenticationFlowError.INVALID_CREDENTIALS, r);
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
