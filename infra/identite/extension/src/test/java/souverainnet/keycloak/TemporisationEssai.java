package souverainnet.keycloak;

import java.util.HashMap;
import java.util.Map;

/**
 * ADM-04 et E-32 — essais de la politique avec une horloge qui AVANCE et un magasin en mémoire qui expire sur
 * cette horloge (exécutés par construire.sh --essais, appelé par tests/depot/identite.test.ts). Chaque seuil et
 * chaque durée est vérifié des deux côtés de sa frontière. Sortie « ESSAIS OK n » ou un échec.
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

    public boolean ajouterSiAbsent(String c, long d, Map<String, String> v) {
      if (lire(c) != null) return false;
      ecrire(c, d, v);
      return true;
    }

    public void effacer(String c) {
      valeurs.remove(c);
      fins.remove(c);
    }
  }

  private static String nom(String s) {
    return Temporisation.cleCompteSaisi(s);
  }

  public static void main(String[] args) {
    // Délai croissant : 0 jusqu'à 4 échecs, puis 2, 4, 8, 16… s, plafonné à 900 s (15 min).
    long[] attendus = {0, 0, 0, 0, 0, 2, 4, 8, 16, 32, 64, 128, 256, 512, 900, 900};
    for (int i = 0; i < attendus.length; i++) verifier(Temporisation.delaiApres(i) == attendus[i], "délai après " + i);
    verifier(Temporisation.delaiApres(1000) == 900, "plafond");

    // Normalisation comme Keycloak (trim : tout caractère ≤ U+0020, puis minuscules).
    String[] variantes = {"alice", " alice", "alice ", "\tALICE", "  Alice  ", "\u0001alice", "\u000ealice\u001f"};
    for (String v : variantes) verifier(nom(v).equals("nom:alice"), "normalisation de " + v.codePointAt(0));
    verifier(!nom(" alice").equals("nom:alice"), "U+2003 n'est pas retiré par Keycloak : autre identifiant");
    verifier(!Temporisation.cleCompteExistant("x").equals(nom("x")), "compte existant et saisi distincts");

    // L'attente décroît avec le temps : permise à t + délai, refusée à t + délai − 1.
    Memoire m = new Memoire();
    Temporisation t = new Temporisation(m, "r");
    String a = nom("alice");
    for (int i = 0; i < 5; i++) t.echec(a, "198.51.100.1", m.maintenant);
    verifier(t.attenteRestante(a, "198.51.100.1", m.maintenant) == 2, "attente 2 s après 5 échecs");
    m.maintenant += 1;
    verifier(t.attenteRestante(a, "198.51.100.1", m.maintenant) == 1, "attente décroissante");
    m.maintenant += 1;
    verifier(t.attenteRestante(a, "198.51.100.1", m.maintenant) == 0, "permise à t + délai");
    // Le compteur du couple est conservé : un échec 899 s après le 5e est le 6e (attente 4 s).
    m.maintenant += 897;
    t.echec(a, "198.51.100.1", m.maintenant);
    verifier(t.attenteRestante(a, "198.51.100.1", m.maintenant) == 4, "compteur du couple conservé 15 min");
    // … puis oublié après 15 min + délai sans échec.
    m.maintenant += 900 + 4;
    t.echec(a, "198.51.100.1", m.maintenant);
    verifier(t.attenteRestante(a, "198.51.100.1", m.maintenant) == 0, "compteur oublié après la fenêtre");

    // IPv6 : tout le /64 compte pour une adresse.
    Memoire m6 = new Memoire();
    Temporisation t6 = new Temporisation(m6, "r");
    for (int i = 1; i <= 5; i++) t6.echec(nom("bob"), "2001:db8:1:2::" + i, m6.maintenant);
    verifier(t6.attenteRestante(nom("bob"), "2001:db8:1:2::ff", m6.maintenant) == 2, "IPv6 regroupée par /64");
    verifier(t6.attenteRestante(nom("bob"), "2001:db8:1:3::1", m6.maintenant) == 0, "autre /64 distinct");

    // Attaque : 2 adresses → non ; 3 adresses, même espacées de 5 min → oui ; levée 15 min après le dernier échec.
    Memoire ma = new Memoire();
    Temporisation ta = new Temporisation(ma, "r");
    String c = nom("carole");
    ta.echec(c, "192.0.2.1", ma.maintenant);
    ma.maintenant += 300;
    ta.echec(c, "192.0.2.2", ma.maintenant);
    verifier(!ta.sousAttaque(c, ma.maintenant), "2 adresses : pas d'attaque");
    ma.maintenant += 300;
    ta.echec(c, "192.0.2.3", ma.maintenant);
    verifier(ta.sousAttaque(c, ma.maintenant), "3 adresses espacées de 5 min : attaque");
    // D31 : sous attaque 15 min après le dernier échec qui a constaté les 3 adresses (ici à T + 600).
    ma.maintenant += 899;
    verifier(ta.sousAttaque(c, ma.maintenant), "attaque encore active à 899 s");
    ma.maintenant += 1;
    verifier(!ta.sousAttaque(c, ma.maintenant), "attaque levée 900 s après le dernier échec");
    // Un échec isolé ensuite (une seule adresse encore dans la fenêtre) ne la relance pas.
    ta.echec(c, "192.0.2.3", ma.maintenant);
    verifier(!ta.sousAttaque(c, ma.maintenant), "une adresse dans la fenêtre : pas d'attaque");

    // Une seule adresse qui échoue à T, T+300 et T+600 n'est jamais « 3 adresses » (pas d'attaque).
    Memoire mu = new Memoire();
    Temporisation tu = new Temporisation(mu, "r");
    for (int i = 0; i < 3; i++) {
      tu.echec(nom("unique"), "192.0.2.50", mu.maintenant);
      mu.maintenant += 300;
    }
    verifier(!tu.sousAttaque(nom("unique"), mu.maintenant - 300), "une adresse répétée n'est pas une attaque");

    // La fin d'attaque suit le DERNIER échec : 3 adresses à T, nouvel échec à T+600 → bloquée jusqu'à T+1500.
    Memoire mf = new Memoire();
    Temporisation tf = new Temporisation(mf, "r");
    String f = nom("frank");
    for (String x : new String[] {"192.0.2.61", "192.0.2.62", "192.0.2.63"})
      for (int i = 0; i < 3; i++) tf.echec(f, x, mf.maintenant);
    mf.maintenant += 600;
    tf.echec(f, "192.0.2.62", mf.maintenant);
    mf.maintenant += 899;
    verifier(tf.attenteRestante(f, "192.0.2.62", mf.maintenant) == 1, "attaque prolongée par le dernier échec");
    // Une adresse sans échec depuis 15 min sort de la fenêtre : ses échecs ne comptent plus.
    verifier(tf.attenteRestante(f, "192.0.2.61", mf.maintenant) == 0, "échecs de plus de 15 min oubliés");
    mf.maintenant += 1;
    verifier(tf.attenteRestante(f, "192.0.2.62", mf.maintenant) == 0, "levée 900 s après le dernier échec");

    // E-32 : sous attaque, une adresse avec 2 échecs est admise, avec 3 elle est bloquée jusqu'à la fin (900 s).
    Memoire mv = new Memoire();
    Temporisation tv = new Temporisation(mv, "r");
    String v = nom("victime");
    tv.echec(v, "203.0.113.9", mv.maintenant);
    for (String x : new String[] {"192.0.2.77", "192.0.2.78", "192.0.2.79"}) tv.echec(v, x, mv.maintenant);
    tv.echec(v, "192.0.2.77", mv.maintenant);
    verifier(tv.sousAttaque(v, mv.maintenant), "attaque en cours");
    verifier(tv.attenteRestante(v, "203.0.113.9", mv.maintenant) == 0, "titulaire (1 faute) non bloqué");
    verifier(tv.attenteRestante(v, "192.0.2.77", mv.maintenant) == 0, "2 échecs sous attaque : admise");
    tv.echec(v, "192.0.2.77", mv.maintenant);
    verifier(tv.attenteRestante(v, "192.0.2.77", mv.maintenant) == 900, "3 échecs sous attaque : bloquée 900 s");
    mv.maintenant += 899;
    verifier(tv.attenteRestante(v, "192.0.2.77", mv.maintenant) == 1, "encore bloquée à 899 s");
    mv.maintenant += 1;
    verifier(tv.attenteRestante(v, "192.0.2.77", mv.maintenant) == 0, "blocage levé à 900 s");

    // Plafond du compte sous attaque : 9 échecs → une adresse à 1 échec admise ; 10 → bloquée ; saine admise.
    Memoire mp = new Memoire();
    Temporisation tp = new Temporisation(mp, "r");
    String d = nom("dan");
    for (int i = 1; i <= 9; i++) tp.echec(d, "198.18.0." + i, mp.maintenant);
    verifier(tp.attenteRestante(d, "198.18.0.9", mp.maintenant) == 0, "9 échecs du compte : admise");
    tp.echec(d, "198.18.0.10", mp.maintenant);
    verifier(tp.attenteRestante(d, "198.18.0.10", mp.maintenant) == 900, "10 échecs du compte : bloquée");
    verifier(tp.attenteRestante(d, "198.18.0.1", mp.maintenant) == 900, "plafond : toute adresse fautive");
    verifier(tp.attenteRestante(d, "198.18.1.1", mp.maintenant) == 0, "adresse saine admise");
    // Un succès efface les échecs de ce couple seulement.
    tp.succes(d, "198.18.0.10");
    verifier(tp.attenteRestante(d, "198.18.0.10", mp.maintenant) == 0, "succès efface le couple");
    verifier(tp.attenteRestante(d, "198.18.0.9", mp.maintenant) == 900, "les autres couples restent");

    // Le plafond compte des ÉCHECS, pas des adresses : 3 adresses × 3 échecs = 9 échecs ; une 4e adresse à
    // 1 échec porte le compte à 10 → bloquée. (Compté en adresses, il ne serait atteint qu'à 10 adresses.)
    Memoire mq = new Memoire();
    Temporisation tq = new Temporisation(mq, "r");
    String g = nom("gina");
    for (String x : new String[] {"198.19.0.1", "198.19.0.2", "198.19.0.3"})
      for (int i = 0; i < 3; i++) tq.echec(g, x, mq.maintenant);
    tq.echec(g, "198.19.0.4", mq.maintenant);
    verifier(tq.attenteRestante(g, "198.19.0.4", mq.maintenant) == 900, "plafond en échecs (4 adresses, 10 échecs)");
    Memoire mq2 = new Memoire();
    Temporisation tq2 = new Temporisation(mq2, "r");
    for (String x : new String[] {"198.19.0.1", "198.19.0.2", "198.19.0.3"})
      for (int i = 0; i < 3; i++) tq2.echec(g, x, mq2.maintenant);
    verifier(tq2.attenteRestante(g, "198.19.0.4", mq2.maintenant) == 0, "9 échecs : adresse sans échec admise");
    tq2.echec(g, "198.19.0.5", mq2.maintenant - 0);
    verifier(tq2.attenteRestante(g, "198.19.0.5", mq2.maintenant) == 900, "10e échec : bloquée");

    // Concurrence : une seule tentative en vol par couple ; libérée à la fin, ou expirée après 30 s.
    Memoire mr = new Memoire();
    Temporisation tr = new Temporisation(mr, "r");
    verifier(tr.reserver(nom("eve"), "192.0.2.9"), "première réservation");
    verifier(!tr.reserver(nom("eve"), "192.0.2.9"), "tentative parallèle refusée");
    verifier(tr.reserver(nom("eve"), "192.0.2.10"), "autre adresse indépendante");
    tr.liberer(nom("eve"), "192.0.2.9");
    verifier(tr.reserver(nom("eve"), "192.0.2.9"), "réservation après libération");
    mr.maintenant += 29;
    verifier(!tr.reserver(nom("eve"), "192.0.2.9"), "réservation tenue 29 s");
    mr.maintenant += 1;
    verifier(tr.reserver(nom("eve"), "192.0.2.9"), "réservation abandonnée expirée à 30 s");

    // ADM-02 et E-24 : invitation d'enrôlement — échéance future, 72 h au plus, forme stricte.
    long t0 = 1_000_000;
    verifier(CleObligatoire.invitationValide(Long.toString(t0 + 3600), t0), "invitation valide");
    verifier(!CleObligatoire.invitationValide(Long.toString(t0), t0), "invitation échue à l'échéance");
    verifier(!CleObligatoire.invitationValide(Long.toString(t0 - 1), t0), "invitation échue");
    verifier(CleObligatoire.invitationValide(Long.toString(t0 + 72 * 3600), t0), "72 h admises");
    verifier(!CleObligatoire.invitationValide(Long.toString(t0 + 72 * 3600 + 1), t0), "plus de 72 h refusées");
    verifier(!CleObligatoire.invitationValide(null, t0), "absente");
    verifier(!CleObligatoire.invitationValide("-5", t0), "forme invalide");
    verifier(!CleObligatoire.invitationValide("1e9", t0), "forme invalide (notation)");

    // E-24 §1 : code d'invitation comparé à son empreinte (espaces de bord ignorés), forme stricte.
    String h = "8998d7e8d3a5b5c57fca50fe2c349bd7f5d32398d8a308c134cba76da43b8a0c";
    verifier(CleObligatoire.codeConforme("code-essai-42", h), "code conforme");
    verifier(CleObligatoire.codeConforme("  code-essai-42 ", h), "espaces de bord ignorés");
    verifier(!CleObligatoire.codeConforme("code-essai-43", h), "autre code refusé");
    verifier(!CleObligatoire.codeConforme(null, h), "code absent refusé");
    verifier(!CleObligatoire.codeConforme("code-essai-42", "abc"), "empreinte mal formée refusée");
    verifier(!CleObligatoire.codeConforme("code-essai-42", null), "empreinte absente refusée");

    System.out.println("ESSAIS OK " + n);
  }
}
