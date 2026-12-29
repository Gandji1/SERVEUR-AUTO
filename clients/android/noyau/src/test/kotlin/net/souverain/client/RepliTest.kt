package net.souverain.client

import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * CLI-28 (ordre exact), CLI-21 (≥ 2 domaines, plusieurs passerelles), CLI-03 (hors ligne), CLI-05 (nom).
 * Réseau SIMULÉ ici : l'ordre et les décisions sont éprouvés ; le réseau réel de l'appareil est NON VÉRIFIÉ (TST-42).
 */
class RepliTest {
  private val d1 = DomaineRepli("amorcage-un.example", "contenus-un.example", "B1")
  private val d2 = DomaineRepli("amorcage-deux.test", "contenus-deux.test", "B2")
  private val plan = Repli(listOf("192.0.2.10:443", "198.51.100.7:443"), listOf(d1, d2), null)
  private val IP = InetAddress.getByAddress(byteArrayOf(203.toByte(), 0, 113, 9))

  /** Réseau scénarisé : chaque appel est consigné dans l'ordre. */
  private class Faux(
    val ouvre: Set<Pair<String, String>> = emptySet(), // (domaine d'amorçage, passerelle) joignables
    val dohOk: Boolean = false,
    val horsLigne: List<DomaineRepli>? = null,
  ) : ReseauRepli {
    val appels = ArrayList<String>()
    override fun sonder(d: DomaineRepli, passerelle: String) {
      appels += "relais:${d.amorcage}@$passerelle"
      if ((d.amorcage to passerelle) !in ouvre) throw java.io.IOException("bloqué")
    }
    override fun resoudreChiffre(nom: String): List<InetAddress> {
      appels += "doh"
      if (!dohOk) throw java.io.IOException("bloqué")
      return listOf(InetAddress.getByAddress(byteArrayOf(203.toByte(), 0, 113, 9)))
    }
    override fun domainesHorsLigne(): List<DomaineRepli> {
      appels += "hors-ligne"
      return horsLigne ?: throw AucunFichier()
    }
  }

  @Test
  fun `CLI-28 l'ordre exact est relais, DNS chiffre 443, second domaine, hors ligne`() {
    assertEquals(
      listOf(Etape.RELAIS_PASSERELLE, Etape.DNS_CHIFFRE_443, Etape.SECOND_DOMAINE, Etape.DISTRIBUTION_HORS_LIGNE),
      ORDRE_CLI_28,
    )
  }

  @Test
  fun `CLI-28 etape 1 - le relais du premier domaine suffit, rien d'autre n'est tente`() {
    val r = Faux(ouvre = setOf(d1.amorcage to "192.0.2.10:443"))
    val res = ChaineRepli(plan, r).atteindre("boutique.bni")
    assertEquals(Etape.RELAIS_PASSERELLE, res.etape)
    assertEquals("https://acces.amorcage-un.example/ouvrir/boutique.bni", res.url)
    assertEquals(listOf("relais:amorcage-un.example@192.0.2.10:443"), r.appels)
  }

  @Test
  fun `CLI-21 une passerelle en defaut n'arrete pas - la suivante est essayee avant toute autre etape`() {
    val r = Faux(ouvre = setOf(d1.amorcage to "198.51.100.7:443"))
    val res = ChaineRepli(plan, r).atteindre("boutique.bni")
    assertEquals(Etape.RELAIS_PASSERELLE, res.etape)
    assertEquals(listOf("relais:amorcage-un.example@192.0.2.10:443", "relais:amorcage-un.example@198.51.100.7:443"), r.appels)
  }

  @Test
  fun `CLI-28 etape 2 - relais bloque, le DNS chiffre prend le relais, puis rien d'autre`() {
    val r = Faux(dohOk = true)
    val res = ChaineRepli(plan, r).atteindre("boutique.bni")
    assertEquals(Etape.DNS_CHIFFRE_443, res.etape)
    assertEquals(listOf(IP), res.adresses)
    assertNull(res.url)
    assertEquals(listOf("relais:amorcage-un.example@192.0.2.10:443", "relais:amorcage-un.example@198.51.100.7:443", "doh"), r.appels)
  }

  @Test
  fun `CLI-28 etape 3 - le second domaine d'amorcage n'est essaye qu'apres le DNS chiffre`() {
    val r = Faux(ouvre = setOf(d2.amorcage to "192.0.2.10:443"))
    val res = ChaineRepli(plan, r).atteindre("boutique.bni")
    assertEquals(Etape.SECOND_DOMAINE, res.etape)
    assertEquals("https://acces.amorcage-deux.test/ouvrir/boutique.bni", res.url)
    assertEquals("doh", r.appels[2])
    assertTrue(r.appels.last().startsWith("relais:amorcage-deux.test"))
  }

  @Test
  fun `CLI-28 etape 4 - un domaine nouveau du fichier hors ligne est essaye en dernier`() {
    val d3 = DomaineRepli("amorcage-trois.org", "contenus-trois.org", "B3")
    val r = Faux(ouvre = setOf(d3.amorcage to "198.51.100.7:443"), horsLigne = listOf(d1, d3))
    val res = ChaineRepli(plan, r).atteindre("boutique.bni")
    assertEquals(Etape.DISTRIBUTION_HORS_LIGNE, res.etape)
    assertEquals("https://acces.amorcage-trois.org/ouvrir/boutique.bni", res.url)
    assertEquals("hors-ligne", r.appels.first { it.startsWith("hors") })
    assertTrue(r.appels.indexOf("hors-ligne") > r.appels.indexOf("doh"))
  }

  @Test
  fun `CLI-21 tout bloque - echec explicite, jamais un succes presume, essais consignes dans l'ordre`() {
    val r = Faux()
    val e = assertFailsWith<ErreurBloque> { ChaineRepli(plan, r).atteindre("boutique.bni") }
    assertEquals(listOf(Etape.RELAIS_PASSERELLE, Etape.RELAIS_PASSERELLE, Etape.DNS_CHIFFRE_443), e.essais.take(3).map { it.etape })
    assertEquals(Etape.DISTRIBUTION_HORS_LIGNE, e.essais.last().etape)
    assertFalse(e.essais.any { it.succes })
  }

  @Test
  fun `CLI-05 un nom douteux est refuse avant tout reseau`() {
    val r = Faux(ouvre = setOf(d1.amorcage to "192.0.2.10:443"))
    for (n in listOf("", "bni", "a/b.bni", "a..bni", ".bni", "a b.bni", "A.bni", "a.bni/../x", "a.bni?x=1")) {
      assertFailsWith<IllegalArgumentException>(n) { ChaineRepli(plan, r).atteindre(n) }
    }
    assertTrue(r.appels.isEmpty())
  }
}
