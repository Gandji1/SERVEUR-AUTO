package souverainnet.keycloak;

import java.util.HashMap;
import java.util.Map;

/**
 * ADM-04 et E-32 — essais de la politique avec une horloge et un magasin maîtrisés (exécutés par
 * construire.sh --essais, appelé par tests/depot/identite.test.ts). Sortie « ESSAIS OK n » ou un échec.
 */
public final class TemporisationEssai {
  private static int n = 0;

  private static void verifier(boolean condition, String message) {
    n++;
    if (!condition) throw new AssertionError(message);
  }

  /** Magasin en mémoire, avec expiration sur l'horloge d'essai. */
  static final class Memoire implements Temporisation.Magasin {
    long maintenant = 1_000_000;
    final Map<String, Map<String, String>> valeurs = new HashMap<>();
    final Map<String, Long> fins = new HashMap<>();

    public Map<String, String> lire(String c) {
      Long f = fins.get(c);
      return f == null || f <= maintenant ? null : valeurs.get(c);
    }

    public void ecrire(String c, long d, Map<String, String> v) {
      valeurs.put(c, v);
      fins.put(c, maintenant + d);
    }

    public void effacer(String c) {
      valeurs.remove(c);
      fins.remove(c);
    }
  }

  public static void main(String[] args) {
    // Délai croissant : 0 jusqu'à 4 échecs, puis 2, 4, 8, 16… s, plafonné à 900 s (15 min).
    long[] attendus = {0, 0, 0, 0, 0, 2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900};
    for (int i = 0; i < attendus.length; i++) verifier(Temporisation.delaiApres(i) == attendus[i], "délai après " + i);
    verifier(Temporisation.delaiApres(1000) == 900, "plafond");

    // Normalisation de l'identifiant comme Keycloak : espaces et casse ne donnent aucun essai de plus.
    Memoire m = new Memoire();
    Temporisation t = new Temporisation(m, "r");
    for (String variante : new String[] {"alice", " alice", "alice ", "\tALICE", "  Alice  "}) t.echec(variante, "198.51.100.1", m.maintenant);
    verifier(t.attenteRestante("alice", "198.51.100.1", m.maintenant) == 2, "variantes d'écriture cumulées");

    // IPv6 : tout le /64 compte pour une adresse.
    Memoire m6 = new Memoire();
    Temporisation t6 = new Temporisation(m6, "r");
    for (int i = 1; i <= 5; i++) t6.echec("bob", "2001:db8:1:2::" + i, m6.maintenant);
    verifier(t6.attenteRestante("bob", "2001:db8:1:2::ff", m6.maintenant) == 2, "IPv6 regroupée par /64");
    verifier(t6.attenteRestante("bob", "2001:db8:1:3::1", m6.maintenant) == 0, "autre /64 distinct");

    // Attaque : échecs depuis 2 adresses → pas d'attaque ; depuis 3 → attaque, 15 min après le dernier échec.
    Memoire ma = new Memoire();
    Temporisation ta = new Temporisation(ma, "r");
    ta.echec("carole", "192.0.2.1", ma.maintenant);
    ta.echec("carole", "192.0.2.2", ma.maintenant);
    verifier(!ta.sousAttaque("carole", ma.maintenant), "2 adresses : pas d'attaque");
    ta.echec("carole", "192.0.2.3", ma.maintenant);
    verifier(ta.sousAttaque("carole", ma.maintenant), "3 adresses : attaque");
    verifier(ta.sousAttaque("carole", ma.maintenant + 899), "attaque encore à 899 s");
    verifier(!ta.sousAttaque("carole", ma.maintenant + 900), "attaque levée à 900 s");

    // E-32 : le titulaire qui a fait UNE faute de frappe depuis son adresse n'est pas bloqué par l'attaque.
    Memoire mv = new Memoire();
    Temporisation tv = new Temporisation(mv, "r");
    tv.echec("victime", "203.0.113.9", mv.maintenant);
    for (String a : new String[] {"192.0.2.77", "192.0.2.78", "192.0.2.79"}) tv.echec("victime", a, mv.maintenant);
    verifier(tv.sousAttaque("victime", mv.maintenant), "attaque en cours");
    verifier(tv.attenteRestante("victime", "203.0.113.9", mv.maintenant) == 0, "titulaire non bloqué");
    // Une adresse d'attaque qui a échoué 3 fois est bloquée jusqu'à la fin de l'attaque (15 min).
    for (int i = 0; i < 2; i++) tv.echec("victime", "192.0.2.77", mv.maintenant);
    verifier(tv.attenteRestante("victime", "192.0.2.77", mv.maintenant) == 900, "adresse fautive bloquée 15 min");

    // Plafond par compte sous attaque : après 10 échecs, toute adresse ayant échoué est bloquée ; une adresse
    // sans échec reste admise (le titulaire depuis une adresse saine).
    Memoire mp = new Memoire();
    Temporisation tp = new Temporisation(mp, "r");
    for (int i = 1; i <= 10; i++) tp.echec("dan", "198.18.0." + i, mp.maintenant);
    verifier(tp.attenteRestante("dan", "198.18.0.10", mp.maintenant) == 900, "plafond du compte atteint");
    verifier(tp.attenteRestante("dan", "198.18.1.1", mp.maintenant) == 0, "adresse saine admise");

    // Un succès efface les échecs de ce couple seulement.
    tp.succes("dan", "198.18.0.10");
    verifier(tp.attenteRestante("dan", "198.18.0.10", mp.maintenant) == 0, "succès efface le couple");

    System.out.println("ESSAIS OK " + n);
  }
}
