package net.souverain.client

import java.math.BigInteger
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.NoSuchAlgorithmException
import java.security.PublicKey
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

/**
 * Vérification des fichiers signés (CLI-11, CLI-12, SEC-11) : les MÊMES formats que l'agent de bureau (Go,
 * clients/agent/internal/signature) :
 *  - Ed25519 : signature détachée de 64 octets en base64 sur les octets exacts du fichier ;
 *  - ECDSA P-256 : signature DER en base64 sur SHA-256 du fichier (format `cosign sign-blob --key`).
 * Un fichier de signatures porte une ligne par clé (double signature pendant une rotation) ; huit lignes au plus.
 *
 * Ed25519 : le fournisseur de la plateforme est employé s'il existe ; sinon (Android avant 13, où Ed25519 n'est pas
 * disponible) la vérification de repli, écrite ici sur la bibliothèque standard (RFC 8032 §5.1.7), prend le relais. Les
 * deux chemins sont éprouvés contre les vecteurs de la RFC (SignatureTest). Aucune dépendance supplémentaire (ENG-01).
 */
class ErreurSignature(message: String) : Exception(message)

sealed interface Cle {
  val empreinte: String
  fun verifie(contenu: ByteArray, signature: ByteArray): Boolean
}

private val PREFIXE_ED25519 = byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00)

private fun sha256Hex(b: ByteArray): String = MessageDigest.getInstance("SHA-256").digest(b).joinToString("") { "%02x".format(it) }

class CleEd25519(val brute: ByteArray) : Cle {
  override val empreinte: String get() = sha256Hex(brute)
  override fun verifie(contenu: ByteArray, signature: ByteArray): Boolean {
    if (signature.size != 64) return false
    return try {
      val kf = KeyFactory.getInstance("Ed25519")
      val pub = kf.generatePublic(X509EncodedKeySpec(PREFIXE_ED25519 + brute))
      val s = java.security.Signature.getInstance("Ed25519")
      s.initVerify(pub)
      s.update(contenu)
      s.verify(signature)
    } catch (e: NoSuchAlgorithmException) {
      Ed25519Repli.verifie(brute, contenu, signature)
    } catch (e: java.security.GeneralSecurityException) {
      false
    }
  }
}

class CleEcdsa(private val pub: PublicKey, private val der: ByteArray) : Cle {
  override val empreinte: String get() = sha256Hex(der)
  override fun verifie(contenu: ByteArray, signature: ByteArray): Boolean = try {
    val s = java.security.Signature.getInstance("SHA256withECDSA")
    s.initVerify(pub)
    s.update(contenu)
    s.verify(signature)
  } catch (e: java.security.GeneralSecurityException) {
    false
  }
}

object Signatures {
  const val TAILLE_MAX = 1 shl 20
  const val SIGNATURES_MAX = 8

  /** Lit une clé publique PEM « PUBLIC KEY » (PKIX) : Ed25519 ou ECDSA P-256. */
  fun lireCle(pem: String): Cle {
    val corps = pem.lines().filter { !it.startsWith("-----") }.joinToString("").trim()
    val der = try { Base64.getDecoder().decode(corps) } catch (e: IllegalArgumentException) { throw ErreurSignature("clé illisible") }
    if (!pem.contains("BEGIN PUBLIC KEY")) throw ErreurSignature("clé publique PEM attendue")
    if (der.size == PREFIXE_ED25519.size + 32 && der.copyOfRange(0, PREFIXE_ED25519.size).contentEquals(PREFIXE_ED25519))
      return CleEd25519(der.copyOfRange(PREFIXE_ED25519.size, der.size))
    return try {
      val pub = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der))
      val params = (pub as java.security.interfaces.ECPublicKey).params.curve.field.fieldSize
      if (params != 256) throw ErreurSignature("seule la courbe P-256 est acceptée")
      CleEcdsa(pub, der)
    } catch (e: java.security.GeneralSecurityException) {
      throw ErreurSignature("clé non reconnue (Ed25519 ou ECDSA P-256 attendus)")
    }
  }

  /** Vrai si l'une des lignes de `signatures` est une signature valide de `contenu` par l'une des `cles`. */
  fun verifier(contenu: ByteArray, signatures: String, cles: List<Cle>): Boolean {
    if (contenu.size > TAILLE_MAX) return false
    val lignes = signatures.lines().map { it.trim() }.filter { it.isNotEmpty() }
    if (lignes.isEmpty() || lignes.size > SIGNATURES_MAX) return false
    for (l in lignes) {
      val sig = try { Base64.getDecoder().decode(l) } catch (e: IllegalArgumentException) { continue }
      for (k in cles) if (k.verifie(contenu, sig)) return true
    }
    return false
  }
}

/** Vérification Ed25519 sur la bibliothèque standard (RFC 8032 §5.1.7). Arithmétique affine, sans optimisation. */
object Ed25519Repli {
  private val P = BigInteger.TWO.pow(255) - BigInteger.valueOf(19)
  private val L = BigInteger.TWO.pow(252) + BigInteger("27742317777372353535851937790883648493")
  private val D = (BigInteger.valueOf(-121665) * BigInteger.valueOf(121666).modInverse(P)).mod(P)
  private val I = BigInteger.TWO.modPow((P - BigInteger.ONE).shiftRight(2), P)
  private val B = Point(
    BigInteger("15112221349535400772501151409588531511454012693041857206046113283949847762202"),
    BigInteger("46316835694926478169428394003475163141307993866256225615783033603165251855960"),
  )

  private class Point(val x: BigInteger, val y: BigInteger)

  private val NEUTRE = Point(BigInteger.ZERO, BigInteger.ONE)

  private fun ajouter(a: Point, b: Point): Point {
    val dxy = D * a.x * b.x % P * a.y % P * b.y % P
    val x = (a.x * b.y + b.x * a.y) % P * (BigInteger.ONE + dxy).modInverse(P) % P
    val y = (a.y * b.y + a.x * b.x) % P * (BigInteger.ONE - dxy).mod(P).modInverse(P) % P
    return Point(x, y)
  }

  private fun multiplier(k: BigInteger, p: Point): Point {
    var r = NEUTRE
    var q = p
    for (i in 0 until k.bitLength()) {
      if (k.testBit(i)) r = ajouter(r, q)
      q = ajouter(q, q)
    }
    return r
  }

  private fun lireLE(b: ByteArray): BigInteger = BigInteger(1, b.reversedArray())

  private fun encoder(p: Point): ByteArray {
    val src = p.y.toByteArray() // grand-boutiste, éventuellement précédé d'un zéro
    val brut = ByteArray(32) { i -> src.getOrElse(src.size - 1 - i) { 0 } }
    if (p.x.testBit(0)) brut[31] = (brut[31].toInt() or 0x80).toByte()
    return brut
  }

  private fun decoder(e: ByteArray): Point? {
    if (e.size != 32) return null
    val signe = (e[31].toInt() ushr 7) and 1
    val copie = e.copyOf()
    copie[31] = (copie[31].toInt() and 0x7f).toByte()
    val y = lireLE(copie)
    if (y >= P) return null
    val u = (y * y - BigInteger.ONE).mod(P)
    val v = (D * y % P * y + BigInteger.ONE).mod(P)
    val x2 = u * v.modInverse(P) % P
    var x = x2.modPow((P + BigInteger.valueOf(3)).shiftRight(3), P)
    if ((x * x - x2).mod(P).signum() != 0) x = x * I % P
    if ((x * x - x2).mod(P).signum() != 0) return null
    if (x.signum() == 0 && signe == 1) return null
    if ((if (x.testBit(0)) 1 else 0) != signe) x = P - x
    return Point(x, y)
  }

  fun verifie(cle: ByteArray, message: ByteArray, signature: ByteArray): Boolean {
    if (cle.size != 32 || signature.size != 64) return false
    val a = decoder(cle) ?: return false
    val r = signature.copyOfRange(0, 32)
    val s = lireLE(signature.copyOfRange(32, 64))
    if (s >= L) return false
    val md = MessageDigest.getInstance("SHA-512")
    md.update(r); md.update(cle); md.update(message)
    val h = lireLE(md.digest()).mod(L)
    val moinsA = Point((P - a.x).mod(P), a.y)
    val calcule = ajouter(multiplier(s, B), multiplier(h, moinsA))
    return encoder(calcule).contentEquals(r)
  }
}
