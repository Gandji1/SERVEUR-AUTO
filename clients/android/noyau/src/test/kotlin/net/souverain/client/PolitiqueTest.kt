package net.souverain.client

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** CLI-19, CLI-26, INV-03 : pas d'activation sans consentement visible, sauf décision d'organisation signée. */
class PolitiqueTest {
  private val moa = Signataire()
  private val bon = """{"version":1,"organisation":"Mairie de Test","emis":"2026-02-03T10:00:00Z","consentement_organisation":true}"""

  private fun act(json: String?, sig: String?, cles: List<Cle> = listOf(moa.cle)) = Politique.activation(json?.toByteArray(), sig, cles)

  @Test
  fun `CLI-19 sans decision, la personne voit toujours l'ecran de consentement`() {
    assertIs<Activation.ConsentementVisible>(act(null, null))
  }

  @Test
  fun `CLI-26 une decision signee par le MOA autorise l'activation administree`() {
    val a = assertIs<Activation.Administree>(act(bon, moa.signer(bon.toByteArray())))
    assertEquals("Mairie de Test", a.decision.organisation)
  }

  @Test
  fun `CLI-19 une decision signee par une autre cle est ignoree`() {
    assertIs<Activation.ConsentementVisible>(act(bon, Signataire().signer(bon.toByteArray())))
  }

  @Test
  fun `CLI-19 une decision alteree, sans consentement ou de forme douteuse est ignoree`() {
    val sig = moa.signer(bon.toByteArray())
    assertIs<Activation.ConsentementVisible>(act(bon.replace("Mairie", "Autre"), sig))
    for (m in listOf(
      bon.replace("true", "false"),
      bon.replace("\"version\":1", "\"version\":2"),
      bon.replace("Mairie de Test", "x"),
      bon.replace("2026-02-03T10:00:00Z", "demain"),
      bon.dropLast(1) + ",\"plus\":1}",
      "pas du json",
    )) assertIs<Activation.ConsentementVisible>(act(m, moa.signer(m.toByteArray())), m)
  }

  @Test
  fun `CLI-26 le journal local a une liste fermee d'evenements et ne porte aucun nom resolu`() {
    val l = Politique.ligneJournal("2026-02-03T10:00:00Z", "activation", "Mairie de Test", "ok")
    assertTrue("evenement" in l)
    assertFailsWith<IllegalArgumentException> { Politique.ligneJournal("t", "navigation:boutique.bni", "o", "ok") }
    assertNull(Politique.decisionValide(null, null, listOf(moa.cle)))
  }
}
