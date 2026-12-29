package net.souverain.client

import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** ADR-24, CLI-01, CLI-14, INV-02 : le proxy local n'agit que sur l'écosystème et n'ouvre rien d'autre. */
class ProxyTest {
  private val pub = InetAddress.getByAddress(byteArrayOf(203.toByte(), 0, 113, 9))

  /** Amont d'essai : un écho local, atteint à la place de l'adresse publique demandée. */
  private fun avecEcho(corps: (ServerSocket) -> Unit) {
    ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { e ->
      thread(isDaemon = true) { while (!e.isClosed) { try { val s = e.accept(); thread { s.use { x -> val b = ByteArray(64); val n = x.getInputStream().read(b); x.getOutputStream().write(b, 0, n) } } } catch (_: Exception) { } } }
      corps(e)
    }
  }

  private fun connect(p: ProxyLocal, cible: String, envoyer: String? = "salut"): Pair<String, String> {
    Socket("127.0.0.1", p.port).use { s ->
      s.soTimeout = 5000
      s.getOutputStream().write("CONNECT $cible HTTP/1.1\r\nHost: $cible\r\n\r\n".toByteArray())
      val ent = s.getInputStream()
      val sb = StringBuilder()
      while (!sb.endsWith("\r\n\r\n")) { val c = ent.read(); if (c < 0) break; sb.append(c.toChar()) }
      val statut = sb.lines().first()
      var echo = ""
      if (statut.contains(" 200") && envoyer != null) {
        s.getOutputStream().write(envoyer.toByteArray())
        val b = ByteArray(64); val n = ent.read(b); echo = String(b, 0, n)
      }
      return statut to echo
    }
  }

  @Test
  fun `INV-02 un nom de l'ecosysteme est resolu par le DNS chiffre, jamais par le systeme`() = avecEcho { e ->
    val vus = ArrayList<String>()
    val sysVus = ArrayList<String>()
    ProxyLocal(
      extensions = setOf("bni"),
      resolveur = ResolveurChiffre { vus += it; listOf(pub) },
      systeme = { sysVus += it; pub },
      ouvrir = { a, p -> assertEquals(pub, a); assertEquals(443, p); Socket().also { it.connect(InetSocketAddress("127.0.0.1", e.localPort)) } },
    ).demarrer().use { p ->
      val (statut, echo) = connect(p, "boutique.bni:443")
      assertTrue(statut.contains("200"), statut)
      assertEquals("salut", echo)
      assertEquals(listOf("boutique.bni"), vus)
      assertTrue(sysVus.isEmpty())
    }
  }

  @Test
  fun `INV-02 un nom hors ecosysteme passe par le resolveur du systeme, intact`() = avecEcho { e ->
    val vus = ArrayList<String>(); val sysVus = ArrayList<String>()
    ProxyLocal(setOf("bni"), { vus += it; listOf(pub) }, { sysVus += it; pub }, { _, _ -> Socket().also { it.connect(InetSocketAddress("127.0.0.1", e.localPort)) } }).demarrer().use { p ->
      assertTrue(connect(p, "exemple.org:443").first.contains("200"))
      assertEquals(listOf("exemple.org"), sysVus)
      assertTrue(vus.isEmpty())
    }
  }

  @Test
  fun `CLI-14 le proxy n'ecoute que sur l'adresse de bouclage et refuse tout sauf CONNECT vers le port 443`() {
    ProxyLocal(setOf("bni"), { listOf(pub) }, { pub }, { _, _ -> throw java.io.IOException("jamais") }).demarrer().use { p ->
      assertTrue(connect(p, "boutique.bni:80", null).first.contains("403"))
      assertTrue(connect(p, "boutique.bni:22", null).first.contains("403"))
      assertTrue(connect(p, "bou_tique.bni:443", null).first.contains("403"))
      Socket("127.0.0.1", p.port).use { s ->
        s.getOutputStream().write("GET http://boutique.bni/ HTTP/1.1\r\nHost: boutique.bni\r\n\r\n".toByteArray())
        s.soTimeout = 5000
        assertTrue(String(s.getInputStream().readNBytes(40)).contains("405"))
      }
      assertTrue(p.refus.get() >= 3)
    }
  }

  @Test
  fun `CLI-01 une resolution qui mene a l'appareil ou a son reseau local est refusee (anti-rebinding)`() {
    for (ip in listOf(byteArrayOf(127, 0, 0, 1), byteArrayOf(10, 0, 0, 5), byteArrayOf(192.toByte(), 168.toByte(), 1, 1), byteArrayOf(169.toByte(), 254.toByte(), 169.toByte(), 254.toByte()))) {
      ProxyLocal(setOf("bni"), { listOf(InetAddress.getByAddress(ip)) }, { pub }, { _, _ -> throw java.io.IOException("jamais") }).demarrer().use { p ->
        assertTrue(connect(p, "boutique.bni:443", null).first.contains("403"), ip.joinToString("."))
      }
    }
  }

  @Test
  fun `INV-02 un echec du DNS chiffre ne bascule jamais sur le systeme`() {
    val sysVus = ArrayList<String>()
    ProxyLocal(setOf("bni"), { throw java.io.IOException("bloqué") }, { sysVus += it; pub }, { _, _ -> throw java.io.IOException("jamais") }).demarrer().use { p ->
      assertTrue(connect(p, "boutique.bni:443", null).first.contains("502"))
      assertTrue(sysVus.isEmpty())
    }
  }
}
