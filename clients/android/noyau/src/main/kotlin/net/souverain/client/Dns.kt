package net.souverain.client

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext

/** Messages DNS minimaux (RFC 1035) et transport DNS sur HTTPS (RFC 8484) : l'étape 2 de CLI-28 et le proxy local. */
object Dns {
  /** Requête de type A, identifiant 0 (RFC 8484 §4.1). */
  fun requeteA(nom: String): ByteArray {
    val o = ByteArrayOutputStream()
    o.write(byteArrayOf(0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0))
    for (et in nom.split('.')) {
      require(et.isNotEmpty() && et.length <= 63) { "nom invalide" }
      o.write(et.length); o.write(et.toByteArray(Charsets.US_ASCII))
    }
    o.write(byteArrayOf(0, 0, 1, 0, 1))
    return o.toByteArray()
  }

  /** Adresses A d'une réponse NOERROR ; liste vide si la réponse n'en porte pas ; lève si c'est une erreur (REFUSED, ...). */
  fun adressesA(reponse: ByteArray): List<InetAddress> {
    require(reponse.size >= 12 && (reponse[2].toInt() and 0x80) != 0 && (reponse[3].toInt() and 0x0F) == 0) { "réponse DNS en erreur" }
    var i = 12
    while (i < reponse.size && reponse[i].toInt() != 0) i += (reponse[i].toInt() and 0xFF) + 1
    i += 5
    val n = ((reponse[6].toInt() and 0xFF) shl 8) or (reponse[7].toInt() and 0xFF)
    val r = ArrayList<InetAddress>()
    var k = 0
    while (k < n && i < reponse.size) {
      while (i < reponse.size && reponse[i].toInt() != 0 && (reponse[i].toInt() and 0xC0) != 0xC0) i += (reponse[i].toInt() and 0xFF) + 1
      i += if (i < reponse.size && (reponse[i].toInt() and 0xC0) == 0xC0) 2 else 1
      if (i + 10 > reponse.size) break
      val typ = ((reponse[i].toInt() and 0xFF) shl 8) or (reponse[i + 1].toInt() and 0xFF)
      val l = ((reponse[i + 8].toInt() and 0xFF) shl 8) or (reponse[i + 9].toInt() and 0xFF)
      i += 10
      if (i + l > reponse.size) break
      if (typ == 1 && l == 4) r += InetAddress.getByAddress(reponse.copyOfRange(i, i + 4))
      i += l; k++
    }
    return r
  }
}

/** Résolution chiffrée vers un point de résolution de la configuration signée (jamais vers le résolveur du système). */
fun interface ResolveurChiffre {
  fun resoudre(nom: String): List<InetAddress>
}

/** DNS sur HTTPS (RFC 8484, POST). La confiance TLS est celle du `contexte` (système, ou autorité embarquée en essai). */
class DohHttps(private val url: String, private val contexte: SSLContext? = null, private val delaiMs: Int = 3000) {
  fun echanger(requete: ByteArray): ByteArray {
    val c = java.net.URI(url).toURL().openConnection() as HttpsURLConnection
    try {
      if (contexte != null) c.sslSocketFactory = contexte.socketFactory
      c.requestMethod = "POST"
      c.doOutput = true
      c.connectTimeout = delaiMs; c.readTimeout = delaiMs
      c.instanceFollowRedirects = false
      c.setRequestProperty("Content-Type", "application/dns-message")
      c.setRequestProperty("Accept", "application/dns-message")
      c.setRequestProperty("User-Agent", "souverain-android") // ni version ni identifiant (CLI-13)
      c.outputStream.use { it.write(requete) }
      if (c.responseCode != HttpURLConnection.HTTP_OK || c.contentType?.startsWith("application/dns-message") != true)
        throw java.io.IOException("point de résolution : réponse ${c.responseCode}")
      return c.inputStream.use { it.readNBytes(65535) }
    } finally {
      c.disconnect()
    }
  }

  companion object {
    /** Résolution par les points « mondial » sur le port 443, dans l'ordre de la configuration (CLI-28 étape 2). */
    fun versPoints443(cfg: Configuration, contexte: SSLContext? = null): ResolveurChiffre {
      val points = cfg.resolveurs.filter { it.portee == "mondial" && it.port443 }.map { DohHttps(it.url, contexte) }
      return ResolveurChiffre { nom ->
        val req = Dns.requeteA(nom)
        var derniere: Exception = java.io.IOException("aucun point de résolution sur le port 443")
        for (p in points) {
          try {
            val a = Dns.adressesA(p.echanger(req))
            if (a.isNotEmpty()) return@ResolveurChiffre a
            derniere = java.io.IOException("réponse sans adresse")
          } catch (e: Exception) {
            derniere = e
          }
        }
        throw derniere
      }
    }
  }
}
