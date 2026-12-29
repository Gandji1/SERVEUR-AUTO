package net.souverain.client

import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.EdECPublicKey
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/** CLI-11, CLI-12, SEC-11 : mêmes formats de signature que l'agent de bureau ; Ed25519 de repli éprouvé (RFC 8032). */
class SignatureTest {
  private fun hex(s: String): ByteArray = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

  // Vecteurs de la RFC 8032 §7.1 (TEST 1, TEST 2, TEST 3).
  private val vecteurs = listOf(
    Triple(
      "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      "",
      "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    ),
    Triple(
      "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
      "72",
      "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    ),
  )

  @Test
  fun `CLI-12 le chemin de repli verifie les vecteurs de la RFC 8032 et refuse toute alteration`() {
    for ((cle, msg, sig) in vecteurs) {
      assertTrue(Ed25519Repli.verifie(hex(cle), hex(msg), hex(sig)), "vecteur RFC")
      val m = hex(msg) + byteArrayOf(0)
      assertFalse(Ed25519Repli.verifie(hex(cle), m, hex(sig)), "message altere")
      val s = hex(sig).also { it[10] = (it[10].toInt() xor 1).toByte() }
      assertFalse(Ed25519Repli.verifie(hex(cle), hex(msg), s), "signature alteree")
      val k = hex(cle).also { it[0] = (it[0].toInt() xor 1).toByte() }
      assertFalse(Ed25519Repli.verifie(k, hex(msg), hex(sig)), "cle autre")
    }
  }

  @Test
  fun `CLI-12 le chemin de repli et le fournisseur de la plateforme s'accordent sur des signatures fraiches`() {
    val kpg = KeyPairGenerator.getInstance("Ed25519")
    repeat(5) {
      val kp = kpg.generateKeyPair()
      val brute = (kp.public as EdECPublicKey).let { k ->
        val y = k.point.y.toByteArray().reversedArray().copyOf(32)
        if (k.point.isXOdd) y[31] = (y[31].toInt() or 0x80).toByte()
        y
      }
      val msg = ByteArray(1 + SecureRandom().nextInt(300)).also { SecureRandom().nextBytes(it) }
      val s = java.security.Signature.getInstance("Ed25519").also { it.initSign(kp.private); it.update(msg) }.sign()
      assertTrue(Ed25519Repli.verifie(brute, msg, s))
      assertTrue(CleEd25519(brute).verifie(msg, s))
      msg[0] = (msg[0].toInt() xor 1).toByte()
      assertFalse(Ed25519Repli.verifie(brute, msg, s))
      assertFalse(CleEd25519(brute).verifie(msg, s))
    }
  }

  private fun pemEd(brute: ByteArray): String =
    "-----BEGIN PUBLIC KEY-----\n" +
      Base64.getEncoder().encodeToString(byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00) + brute) +
      "\n-----END PUBLIC KEY-----\n"

  @Test
  fun `CLI-12 fichier de signatures a plusieurs lignes - l'ancienne ou la nouvelle cle suffit, une cle etrangere non`() {
    val kpg = KeyPairGenerator.getInstance("Ed25519")
    val a = kpg.generateKeyPair()
    val b = kpg.generateKeyPair()
    val etranger = kpg.generateKeyPair()
    fun brute(kp: java.security.KeyPair) = (kp.public as EdECPublicKey).let { k ->
      val y = k.point.y.toByteArray().reversedArray().copyOf(32)
      if (k.point.isXOdd) y[31] = (y[31].toInt() or 0x80).toByte()
      y
    }
    fun signe(kp: java.security.KeyPair, m: ByteArray) = Base64.getEncoder().encodeToString(
      java.security.Signature.getInstance("Ed25519").also { it.initSign(kp.private); it.update(m) }.sign(),
    )
    val doc = "{\"serie\":2}".toByteArray()
    val lignes = signe(a, doc) + "\n" + signe(b, doc) + "\n"
    assertTrue(Signatures.verifier(doc, lignes, listOf(Signatures.lireCle(pemEd(brute(a))))))
    assertTrue(Signatures.verifier(doc, lignes, listOf(Signatures.lireCle(pemEd(brute(b))))))
    assertFalse(Signatures.verifier(doc, lignes, listOf(Signatures.lireCle(pemEd(brute(etranger))))))
    assertFalse(Signatures.verifier(doc + 0, lignes, listOf(Signatures.lireCle(pemEd(brute(a))))))
    assertFalse(Signatures.verifier(doc, "", listOf(Signatures.lireCle(pemEd(brute(a))))))
    assertFalse(Signatures.verifier(doc, "pas du base64 !!\n", listOf(Signatures.lireCle(pemEd(brute(a))))))
    assertFalse(Signatures.verifier(doc, List(9) { signe(a, doc) }.joinToString("\n"), listOf(Signatures.lireCle(pemEd(brute(a))))))
  }

  @Test
  fun `SEC-11 la signature ECDSA P-256 au format cosign sign-blob est verifiee`() {
    val kpg = KeyPairGenerator.getInstance("EC").also { it.initialize(java.security.spec.ECGenParameterSpec("secp256r1")) }
    val kp = kpg.generateKeyPair()
    val pem = "-----BEGIN PUBLIC KEY-----\n" + Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(kp.public.encoded) + "\n-----END PUBLIC KEY-----\n"
    val doc = "configuration".toByteArray()
    val sig = Base64.getEncoder().encodeToString(java.security.Signature.getInstance("SHA256withECDSA").also { it.initSign(kp.private); it.update(doc) }.sign())
    assertTrue(Signatures.verifier(doc, sig, listOf(Signatures.lireCle(pem))))
    assertFalse(Signatures.verifier("autre".toByteArray(), sig, listOf(Signatures.lireCle(pem))))
  }

  @Test
  fun `CLI-12 une cle illisible ou d'un autre type est refusee`() {
    assertFailsWith<ErreurSignature> { Signatures.lireCle("rien") }
    assertFailsWith<ErreurSignature> { Signatures.lireCle("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n") }
    assertEquals(64, CleEd25519(ByteArray(32)).empreinte.length)
  }
}
