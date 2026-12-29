package net.souverain.client

import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.interfaces.EdECPublicKey
import java.util.Base64

/** Clés d'ESSAI engendrées à chaque exécution : aucune clé réelle (ENG-10). */
class Signataire {
  val paire: KeyPair = KeyPairGenerator.getInstance("Ed25519").generateKeyPair()
  private val brute: ByteArray = (paire.public as EdECPublicKey).let { k ->
    val y = k.point.y.toByteArray().reversedArray().copyOf(32)
    if (k.point.isXOdd) y[31] = (y[31].toInt() or 0x80).toByte()
    y
  }
  val pem: String = "-----BEGIN PUBLIC KEY-----\n" +
    Base64.getEncoder().encodeToString(byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00) + brute) +
    "\n-----END PUBLIC KEY-----\n"
  val cle: Cle get() = Signatures.lireCle(pem)
  fun signer(m: ByteArray): String = Base64.getEncoder().encodeToString(
    java.security.Signature.getInstance("Ed25519").also { it.initSign(paire.private); it.update(m) }.sign(),
  )
}

fun jsonConfiguration(
  pem: String,
  serie: Long = 5,
  repli: String? = """{"passerelles":["192.0.2.10:443","198.51.100.7:443"],"domaines":[
    {"amorcage":"amorcage-un.example","contenus":"contenus-un.example","bureau":"B1"},
    {"amorcage":"amorcage-deux.test","contenus":"contenus-deux.test","bureau":"B2"}]}""",
  extra: String = "",
): String = """{"version":1,"serie":$serie,"emis":"2026-01-01T00:00:00Z","extensions":["bni","nete"],
  "resolveurs":[{"id":"r1","url":"https://192.0.2.53/dns-query","portee":"mondial"}],
  "cles_configuration":[${org.json.JSONObject.quote(pem)}]${if (repli != null) ",\"repli\":$repli" else ""}$extra}"""
