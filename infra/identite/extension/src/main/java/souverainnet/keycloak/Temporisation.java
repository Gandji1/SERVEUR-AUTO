package souverainnet.keycloak;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * ADM-04 et erratum E-32 §5 — temporisation par couple (identifiant, adresse) et verrouillage du compte.
 *
 * <ul>
 *   <li>Identifiant normalisé exactement comme Keycloak l'authentifie (espaces retirés, minuscules) : aucune
 *       variante d'écriture ne donne d'essais supplémentaires. Une adresse IPv6 est ramenée à son /64.
 *   <li>Couple (identifiant, adresse) : 5 échecs, puis attente de 2, 4, 8… secondes, plafonnée à 15 min.
 *   <li>Compte : si des échecs viennent d'au moins 3 adresses en 15 min, le compte est « sous attaque » pendant
 *       15 min. Une adresse n'est alors bloquée que si elle a elle-même échoué au moins 3 fois : le titulaire qui
 *       a fait une faute de frappe n'est jamais bloqué par les échecs des autres (E-32). Pendant l'attaque, le
 *       compte n'admet en outre que 10 échecs nouveaux au total (plafond par compte, contre le changement
 *       d'adresse à chaque essai).
 * </ul>
 *
 * <p>L'identifiant saisi est pris qu'un compte existe ou non : la réponse ne révèle pas l'existence d'un
 * compte (ADM-03). L'état vit dans le magasin partagé de Keycloak et expire de lui-même.
 */
public final class Temporisation {
  public static final int ECHECS_AVANT_DELAI = 5;
  public static final long DELAI_INITIAL_S = 2;
  public static final long DELAI_MAX_S = 900;
  public static final int ADRESSES_POUR_ATTAQUE = 3;
  public static final int ECHECS_ADRESSE_SOUS_ATTAQUE = 3;
  public static final int ECHECS_COMPTE_SOUS_ATTAQUE = 10;
  public static final long FENETRE_S = 900;

  /** Magasin partagé à expiration (Keycloak : SingleUseObjectProvider ; essais : en mémoire). */
  public interface Magasin {
    Map<String, String> lire(String cle);

    void ecrire(String cle, long dureeS, Map<String, String> valeur);

    void effacer(String cle);
  }

  private final Magasin magasin;
  private final String realm;

  public Temporisation(Magasin magasin, String realm) {
    this.magasin = magasin;
    this.realm = realm;
  }

  /** Normalisation de Keycloak : espaces de bord retirés, comparaison sans casse. */
  public static String identifiant(String brut) {
    return brut == null ? "" : brut.strip().toLowerCase(Locale.ROOT);
  }

  /** Adresse de limitation : IPv4 entière, IPv6 ramenée à son /64 (un client en détient un entier). */
  public static String adresse(String brute) {
    try {
      byte[] o = InetAddress.getByName(brute).getAddress();
      if (o.length == 16) {
        byte[] p = new byte[8];
        System.arraycopy(o, 0, p, 0, 8);
        return HexFormat.of().formatHex(p) + "::/64";
      }
      return InetAddress.getByAddress(o).getHostAddress();
    } catch (UnknownHostException e) {
      return "invalide:" + brute;
    }
  }

  static String empreinte(String texte) {
    try {
      byte[] h = MessageDigest.getInstance("SHA-256").digest(texte.getBytes(StandardCharsets.UTF_8));
      return HexFormat.of().formatHex(h, 0, 16);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private String clePaire(String login, String adr) {
    return "souv-t:" + realm + ":" + empreinte(identifiant(login)) + ":" + empreinte(adresse(adr));
  }

  private String cleCompte(String login) {
    return "souv-a:" + realm + ":" + empreinte(identifiant(login));
  }

  /** Attente du couple après n échecs : 0 jusqu'à 4, puis 2, 4, 8… secondes, plafonnée à 15 min. */
  public static long delaiApres(int echecs) {
    if (echecs < ECHECS_AVANT_DELAI) return 0;
    int puissance = Math.min(echecs - ECHECS_AVANT_DELAI, 20);
    return Math.min(DELAI_INITIAL_S << puissance, DELAI_MAX_S);
  }

  private static int entier(Map<String, String> m, String k) {
    return m == null ? 0 : Integer.parseInt(m.getOrDefault(k, "0"));
  }

  private static long longue(Map<String, String> m, String k) {
    return m == null ? 0 : Long.parseLong(m.getOrDefault(k, "0"));
  }

  private static Set<String> adresses(Map<String, String> compte) {
    Set<String> s = new LinkedHashSet<>();
    if (compte != null) for (String a : compte.getOrDefault("a", "").split(",")) if (!a.isEmpty()) s.add(a);
    return s;
  }

  /** Vrai si le compte est sous attaque (échecs depuis au moins 3 adresses dans la fenêtre). */
  public boolean sousAttaque(String login, long maintenantS) {
    Map<String, String> compte = magasin.lire(cleCompte(login));
    return compte != null && adresses(compte).size() >= ADRESSES_POUR_ATTAQUE
        && maintenantS < longue(compte, "t") + FENETRE_S;
  }

  /** Secondes à attendre avant une nouvelle tentative de ce couple ; 0 si elle est permise. */
  public long attenteRestante(String login, String adr, long maintenantS) {
    Map<String, String> paire = magasin.lire(clePaire(login, adr));
    int echecs = entier(paire, "n");
    long attente = Math.max(0, longue(paire, "t") + delaiApres(echecs) - maintenantS);
    Map<String, String> compte = magasin.lire(cleCompte(login));
    if (sousAttaque(login, maintenantS)) {
      long finAttaque = longue(compte, "t") + FENETRE_S;
      boolean adresseFautive = echecs >= ECHECS_ADRESSE_SOUS_ATTAQUE;
      boolean plafondAtteint = entier(compte, "e") >= ECHECS_COMPTE_SOUS_ATTAQUE && echecs > 0;
      if (adresseFautive || plafondAtteint) attente = Math.max(attente, finAttaque - maintenantS);
    }
    return attente;
  }

  public void echec(String login, String adr, long maintenantS) {
    String cp = clePaire(login, adr);
    int echecs = entier(magasin.lire(cp), "n") + 1;
    Map<String, String> n = new HashMap<>();
    n.put("n", Integer.toString(echecs));
    n.put("t", Long.toString(maintenantS));
    magasin.ecrire(cp, FENETRE_S + delaiApres(echecs), n);
    String cc = cleCompte(login);
    Map<String, String> compte = magasin.lire(cc);
    Set<String> adr2 = adresses(compte);
    adr2.add(empreinte(adresse(adr)));
    Map<String, String> c = new HashMap<>();
    c.put("a", String.join(",", adr2));
    c.put("t", Long.toString(maintenantS));
    c.put("e", Integer.toString(entier(compte, "e") + 1));
    magasin.ecrire(cc, FENETRE_S, c);
  }

  /** Une connexion réussie efface les échecs de CE couple seulement. */
  public void succes(String login, String adr) {
    magasin.effacer(clePaire(login, adr));
  }
}
