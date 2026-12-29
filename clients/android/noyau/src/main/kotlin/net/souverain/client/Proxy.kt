package net.souverain.client

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Proxy local interne du navigateur intégré (ADR-24, CLI-01, INV-02) : un proxy HTTP CONNECT écoutant sur 127.0.0.1
 * UNIQUEMENT, qui fait une seule chose : pour un nom sous une extension de la configuration signée, il résout par le DNS
 * chiffré de l'écosystème (jamais par le résolveur du système, qui refuserait) ; pour tout autre nom, il laisse le
 * résolveur du système faire (INV-02 : la résolution hors écosystème reste intacte). Le trafic des pages reste du TLS de
 * bout en bout : le proxy ne le lit pas (CONNECT = tunnel d'octets). Il ne sert que l'application : aucune autre
 * application de l'appareil ne passe par lui, rien n'est écrit dans les réglages de l'appareil (CLI-14).
 */
class ProxyLocal(
  private val extensions: Set<String>,
  private val resolveur: ResolveurChiffre,
  /** Résolution des autres noms : le système. Remplaçable en essai. */
  private val systeme: (String) -> InetAddress = { InetAddress.getByName(it) },
  /** Ouverture de la connexion sortante : par défaut un socket ordinaire. Remplaçable en essai. */
  private val ouvrir: (InetAddress, Int) -> Socket = { a, p -> Socket().also { it.connect(InetSocketAddress(a, p), 8000) } },
  private val portsAutorises: Set<Int> = setOf(443),
) : AutoCloseable {
  private val serveur = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
  private val pool = Executors.newCachedThreadPool { r -> Thread(r, "proxy-local").also { it.isDaemon = true } }
  private val ouverts = ConcurrentHashMap.newKeySet<Socket>()

  /** Journal en mémoire des SEULS motifs de refus (jamais des noms) : CLI-13. */
  val refus = java.util.concurrent.atomic.AtomicInteger()

  val port: Int get() = serveur.localPort

  fun demarrer(): ProxyLocal {
    pool.execute {
      while (!serveur.isClosed) {
        val s = try { serveur.accept() } catch (e: IOException) { break }
        ouverts += s
        pool.execute { try { servir(s) } catch (_: Exception) { } finally { ouverts -= s; s.close() } }
      }
    }
    return this
  }

  private fun servir(client: Socket) {
    if (!client.inetAddress.isLoopbackAddress) { refus.incrementAndGet(); return }
    client.soTimeout = 15000
    val entree = client.getInputStream()
    val ligne = lireLigne(entree) ?: return
    while (true) { val l = lireLigne(entree) ?: return; if (l.isEmpty()) break }
    val p = ligne.split(' ')
    if (p.size != 3 || p[0] != "CONNECT") return repondre(client.getOutputStream(), "405 Method Not Allowed")
    val cible = p[1]
    val hote = cible.substringBeforeLast(':', "").lowercase()
    val port = cible.substringAfterLast(':', "").toIntOrNull()
    if (hote.isEmpty() || port == null || port !in portsAutorises || !nomUtilisable(hote)) {
      refus.incrementAndGet()
      return repondre(client.getOutputStream(), "403 Forbidden")
    }
    val adresse = try {
      if (hote.substringAfterLast('.') in extensions) resolveur.resoudre(hote).first() else systeme(hote)
    } catch (e: Exception) {
      return repondre(client.getOutputStream(), "502 Bad Gateway")
    }
    // Jamais vers l'appareil lui-même ni vers son réseau local : l'écosystème n'a pas à y mener (anti-rebinding).
    if (adresse.isLoopbackAddress || adresse.isAnyLocalAddress || adresse.isLinkLocalAddress || adresse.isSiteLocalAddress) {
      refus.incrementAndGet()
      return repondre(client.getOutputStream(), "403 Forbidden")
    }
    val amont = try { ouvrir(adresse, port) } catch (e: IOException) { return repondre(client.getOutputStream(), "502 Bad Gateway") }
    ouverts += amont
    try {
      client.soTimeout = 0
      client.getOutputStream().write("HTTP/1.1 200 Connection established\r\n\r\n".toByteArray()); client.getOutputStream().flush()
      val t = Thread { copier(amont.getInputStream(), client.getOutputStream(), client) }.also { it.isDaemon = true; it.start() }
      copier(client.getInputStream(), amont.getOutputStream(), amont)
      t.join(2000)
    } finally {
      ouverts -= amont; amont.close()
    }
  }

  private fun copier(de: InputStream, vers: OutputStream, fin: Socket) {
    val b = ByteArray(16384)
    try {
      while (true) { val n = de.read(b); if (n < 0) break; vers.write(b, 0, n); vers.flush() }
    } catch (_: IOException) {
    } finally {
      try { fin.shutdownOutput() } catch (_: IOException) { }
    }
  }

  private fun repondre(o: OutputStream, statut: String) { o.write("HTTP/1.1 $statut\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray()); o.flush() }

  private fun lireLigne(i: InputStream): String? {
    val sb = StringBuilder()
    while (true) {
      val c = i.read()
      if (c < 0) return null
      if (c == '\n'.code) return sb.toString().trimEnd('\r')
      sb.append(c.toChar())
      if (sb.length > 2048) return null
    }
  }

  override fun close() {
    serveur.close()
    for (s in ouverts) try { s.close() } catch (_: IOException) { }
    pool.shutdownNow()
  }

  companion object {
    /** Un nom d'hôte DNS ordinaire ou une adresse littérale : pas de caractères de contrôle ni de séparateurs. */
    fun nomUtilisable(h: String): Boolean = h.length <= 253 && h.all { it in 'a'..'z' || it in '0'..'9' || it == '-' || it == '.' || it == ':' || it == '[' || it == ']' }
  }
}
