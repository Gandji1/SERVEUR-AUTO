package souverainnet.keycloak;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Map;

/**
 * ADM-04 et erratum E-32 §5 — temporisation par couple (identifiant, adresse) et verrouillage du compte.
 *
 * <ul>
 *   <li>Clé du compte : l'identifiant du compte résolu par Keycloak quand il existe (aucune variante d'écriture
 *       ne donne d'essais supplémentaires) ; sinon l'identifiant normalisé comme Keycloak (trim, minuscules).
 *       Une adresse IPv6 est ramenée à son /64.
 *   <li>Une seule tentative à la fois par couple (réservation atomique) : des requêtes parallèles ne vérifient
 *       pas davantage de mots de passe. Les compteurs du compte sont des emplacements réservés atomiquement.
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
  /** Durée maximale d'une tentative en vol (réservation libérée à la fin, ou expirée en cas de panne). */
  public static final long RESERVATION_S = 30;
  /** Emplacements de comptage par compte (au-delà, le plafond est atteint de toute façon). */
  static final int EMPLACEMENTS = 32;

  /** Magasin partagé à expiration (Keycloak : SingleUseObjectProvider ; essais : en mémoire). */
  public interface Magasin {
    Map<String, String> lire(String cle);

    void ecrire(String cle, long dureeS, Map<String, String> valeur);

    /** Écrit seulement si la clé est absente, atomiquement ; vrai si l'écriture a eu lieu. */
    boolean ajouterSiAbsent(String cle, long dureeS, Map<String, String> valeur);

    void effacer(String cle);
  }

  private final Magasin magasin;
  private final String realm;

  public Temporisation(Magasin magasin, String realm) {
    this.magasin = magasin;
    this.realm = realm;
  }

  /** Normalisation de Keycloak (AbstractUsernameFormAuthenticator) : trim() puis comparaison sans casse. */
  public static String identifiant(String brut) {
    return brut == null ? "" : brut.trim().toLowerCase(Locale.ROOT);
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

  /** `compte` : « id:<identifiant Keycloak> » si le compte existe, sinon « nom:<identifiant normalisé> ». */
  public static String cleCompteExistant(String idKeycloak) {
    return "id:" + idKeycloak;
  }

  public static String cleCompteSaisi(String saisi) {
    return "nom:" + identifiant(saisi);
  }

  private String base(String compte) {
    return realm + ":" + empreinte(compte);
  }

  private String clePaire(String compte, String adr) {
    return "souv-t:" + base(compte) + ":" + empreinte(adresse(adr));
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

  /** Emplacements occupés (fenêtre glissante : chacun expire 15 min après sa réservation). */
  private int occupes(String prefixe) {
    int n = 0;
    for (int k = 1; k <= EMPLACEMENTS; k++) if (magasin.lire(prefixe + k) != null) n++;
    return n;
  }

  /** Réserve atomiquement un emplacement libre ; aucune mise à jour concurrente ne se perd. */
  private void compter(String prefixe) {
    for (int k = 1; k <= EMPLACEMENTS; k++) if (magasin.ajouterSiAbsent(prefixe + k, FENETRE_S, Map.of())) return;
  }

  /**
   * Réserve la tentative du couple (une seule en vol) ; faux si une autre est en cours : l'appelant répond
   * comme pour une attente, sans vérifier le mot de passe. Toujours suivi de {@link #liberer}.
   */
  public boolean reserver(String compte, String adr) {
    return magasin.ajouterSiAbsent("souv-v:" + clePaire(compte, adr), RESERVATION_S, Map.of());
  }

  public void liberer(String compte, String adr) {
    magasin.effacer("souv-v:" + clePaire(compte, adr));
  }

  /** Fin de l'attaque en cours (secondes) ; 0 si aucune. */
  private long finAttaque(String compte) {
    return longue(magasin.lire("souv-af:" + base(compte)), "fin");
  }

  /**
   * Vrai si le compte est sous attaque : un échec est survenu alors que des échecs venaient d'au moins 3 adresses
   * dans les 15 dernières minutes, et ce depuis moins de 15 min (chaque tel échec repousse la fin).
   */
  public boolean sousAttaque(String compte, long maintenantS) {
    return maintenantS < finAttaque(compte);
  }

  /** Secondes à attendre avant une nouvelle tentative de ce couple ; 0 si elle est permise. */
  public long attenteRestante(String compte, String adr, long maintenantS) {
    Map<String, String> paire = magasin.lire(clePaire(compte, adr));
    int echecs = entier(paire, "n");
    long attente = Math.max(0, longue(paire, "t") + delaiApres(echecs) - maintenantS);
    if (sousAttaque(compte, maintenantS)) {
      long finAttaque = finAttaque(compte);
      boolean adresseFautive = echecs >= ECHECS_ADRESSE_SOUS_ATTAQUE;
      boolean plafondAtteint = occupes("souv-ae:" + base(compte) + ":") >= ECHECS_COMPTE_SOUS_ATTAQUE && echecs > 0;
      if (adresseFautive || plafondAtteint) attente = Math.max(attente, finAttaque - maintenantS);
    }
    return attente;
  }

  /** Échec enregistré ; appelé sous réservation du couple (le compteur du couple n'a pas de concurrent). */
  public void echec(String compte, String adr, long maintenantS) {
    String cp = clePaire(compte, adr);
    int echecs = entier(magasin.lire(cp), "n") + 1;
    Map<String, String> n = new HashMap<>();
    n.put("n", Integer.toString(echecs));
    n.put("t", Long.toString(maintenantS));
    magasin.ecrire(cp, FENETRE_S + delaiApres(echecs), n);
    String b = base(compte);
    compter("souv-ae:" + b + ":");
    if (magasin.ajouterSiAbsent("souv-a1:" + b + ":" + empreinte(adresse(adr)), FENETRE_S, Map.of()))
      compter("souv-aa:" + b + ":");
    if (occupes("souv-aa:" + b + ":") >= ADRESSES_POUR_ATTAQUE) {
      Map<String, String> f = new HashMap<>();
      f.put("fin", Long.toString(maintenantS + FENETRE_S));
      magasin.ecrire("souv-af:" + b, FENETRE_S, f);
    }
  }

  /** Une connexion réussie efface les échecs de CE couple seulement. */
  public void succes(String compte, String adr) {
    magasin.effacer(clePaire(compte, adr));
  }
}
