package souverainnet.keycloak;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.keycloak.models.SingleUseObjectProvider;

/**
 * ADM-04 et erratum E-32 §5 — temporisation par couple (identifiant saisi, adresse), verrouillage du compte
 * seulement si les échecs viennent d'au moins trois adresses distinctes, et jamais pour une adresse qui n'a pas
 * échoué : une attaque depuis une adresse ne bloque pas le titulaire légitime.
 *
 * <p>L'identifiant saisi est pris tel quel (minuscules), qu'un compte existe ou non : la réponse ne révèle pas
 * l'existence d'un compte (ADM-03). L'état vit dans le magasin partagé de Keycloak (Infinispan, commun aux
 * instances de la grappe, CLU-18) et expire de lui-même.
 */
public final class Temporisation {
  public static final int ECHECS_AVANT_DELAI = 5;
  public static final long DELAI_MAX_S = 900;
  public static final int ADRESSES_POUR_VERROU = 3;
  public static final long FENETRE_S = 900;

  private final SingleUseObjectProvider magasin;
  private final String realm;

  public Temporisation(SingleUseObjectProvider magasin, String realm) {
    this.magasin = magasin;
    this.realm = realm;
  }

  static String empreinte(String texte) {
    try {
      byte[] h = MessageDigest.getInstance("SHA-256").digest(texte.getBytes(StandardCharsets.UTF_8));
      return HexFormat.of().formatHex(h, 0, 16);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private String clePaire(String login, String adresse) {
    return "souv-t:" + realm + ":" + empreinte(login.toLowerCase(Locale.ROOT)) + ":" + empreinte(adresse);
  }

  private String cleCompte(String login) {
    return "souv-a:" + realm + ":" + empreinte(login.toLowerCase(Locale.ROOT));
  }

  /** Délai d'attente du couple après n échecs : 0 jusqu'à 5, puis 1, 2, 4… secondes, plafonné à 15 min. */
  public static long delaiApres(int echecs) {
    if (echecs < ECHECS_AVANT_DELAI) return 0;
    int puissance = Math.min(echecs - ECHECS_AVANT_DELAI, 10);
    return Math.min(1L << puissance, DELAI_MAX_S);
  }

  /** Secondes à attendre avant une nouvelle tentative de ce couple ; 0 si elle est permise. */
  public long attenteRestante(String login, String adresse, long maintenantS) {
    Map<String, String> paire = magasin.get(clePaire(login, adresse));
    int echecs = paire == null ? 0 : Integer.parseInt(paire.getOrDefault("n", "0"));
    long dernier = paire == null ? 0 : Long.parseLong(paire.getOrDefault("t", "0"));
    long attente = Math.max(0, dernier + delaiApres(echecs) - maintenantS);
    Map<String, String> compte = magasin.get(cleCompte(login));
    if (compte != null && echecs > 0) {
      Set<String> adresses = adresses(compte);
      long depuis = Long.parseLong(compte.getOrDefault("t", "0"));
      if (adresses.size() >= ADRESSES_POUR_VERROU) attente = Math.max(attente, Math.max(0, depuis + FENETRE_S - maintenantS));
    }
    return attente;
  }

  private static Set<String> adresses(Map<String, String> compte) {
    Set<String> s = new LinkedHashSet<>();
    for (String a : compte.getOrDefault("a", "").split(",")) if (!a.isEmpty()) s.add(a);
    return s;
  }

  public void echec(String login, String adresse, long maintenantS) {
    String cp = clePaire(login, adresse);
    Map<String, String> paire = magasin.get(cp);
    int echecs = paire == null ? 0 : Integer.parseInt(paire.getOrDefault("n", "0"));
    Map<String, String> n = new HashMap<>();
    n.put("n", Integer.toString(echecs + 1));
    n.put("t", Long.toString(maintenantS));
    magasin.put(cp, FENETRE_S + delaiApres(echecs + 1), n);
    String cc = cleCompte(login);
    Map<String, String> compte = magasin.get(cc);
    Set<String> adresses = compte == null ? new LinkedHashSet<>() : adresses(compte);
    adresses.add(empreinte(adresse));
    Map<String, String> c = new HashMap<>();
    c.put("a", String.join(",", adresses));
    c.put("t", Long.toString(maintenantS));
    magasin.put(cc, FENETRE_S, c);
  }

  /** Une connexion réussie efface les échecs de CE couple seulement. */
  public void succes(String login, String adresse) {
    magasin.remove(clePaire(login, adresse));
  }
}
