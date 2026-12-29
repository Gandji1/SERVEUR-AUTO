package net.souverain.client

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** CLI-28 étape 2 : messages DNS (RFC 1035) du DNS chiffré. */
class DnsTest {
  @Test
  fun `la requete A est bien formee`() {
    val q = Dns.requeteA("boutique.bni")
    assertEquals(0, q[0].toInt()); assertEquals(0, q[1].toInt()) // identifiant 0 (RFC 8484)
    assertEquals(8, q[12].toInt())
    assertEquals(String(q, 13, 8), "boutique")
    assertFailsWith<IllegalArgumentException> { Dns.requeteA("a..bni") }
  }

  @Test
  fun `la reponse est lue et une erreur est refusee`() {
    val q = Dns.requeteA("a.bni")
    val rep = q.copyOf().also { it[2] = 0x81.toByte(); it[3] = 0x80.toByte(); it[7] = 1 } +
      byteArrayOf(0xC0.toByte(), 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 203.toByte(), 0, 113, 9)
    assertEquals("203.0.113.9", Dns.adressesA(rep).single().hostAddress)
    val refus = q.copyOf().also { it[2] = 0x81.toByte(); it[3] = 0x85.toByte() }
    assertFailsWith<IllegalArgumentException> { Dns.adressesA(refus) }
    assertTrue(Dns.adressesA(q.copyOf().also { it[2] = 0x81.toByte(); it[3] = 0x80.toByte() }).isEmpty())
  }
}
