package net.souverain.client

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull

/** CLI-06, CLI-12, CLI-21, AUT-16, INV-02 : la configuration signée est la seule source ; mêmes refus que l'agent Go. */
class ConfigurationTest {
  private val s = Signataire()
  private fun accepter(json: String, serie: Long? = null, sig: Signataire = s) =
    ConfigurationSignee.accepter(json.toByteArray(), sig.signer(json.toByteArray()), listOf(s.cle), serie)

  @Test
  fun `CLI-12 une configuration signee valide est acceptee et expose ses extensions et son repli`() {
    val c = accepter(jsonConfiguration(s.pem))
    assertEquals(listOf("bni", "nete"), c.extensions)
    assertNotNull(ConfigurationSignee.exigerRepli(c))
  }

  @Test
  fun `CLI-12 une signature d'une autre cle est refusee`() {
    val json = jsonConfiguration(s.pem)
    assertFailsWith<ErreurConfiguration> { accepter(json, sig = Signataire()) }
    assertFailsWith<ErreurConfiguration> { ConfigurationSignee.accepter(json.toByteArray(), "", listOf(s.cle), null) }
  }

  @Test
  fun `CLI-12 un contenu altere apres signature est refuse`() {
    val json = jsonConfiguration(s.pem)
    assertFailsWith<ErreurConfiguration> {
      ConfigurationSignee.accepter(json.replace("\"serie\":5", "\"serie\":6").toByteArray(), s.signer(json.toByteArray()), listOf(s.cle), null)
    }
  }

  @Test
  fun `CLI-12 le retour en arriere est refuse, la meme serie aussi`() {
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, serie = 5), serie = 5) }
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, serie = 4), serie = 5) }
    accepter(jsonConfiguration(s.pem, serie = 6), serie = 5)
  }

  @Test
  fun `CLI-06 un champ inconnu est refuse`() {
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, extra = ",\"surprise\":1")) }
  }

  @Test
  fun `CLI-21 sans section repli le paquet livre est refuse`() {
    val c = accepter(jsonConfiguration(s.pem, repli = null))
    assertFailsWith<ErreurConfiguration> { ConfigurationSignee.exigerRepli(c) }
  }

  @Test
  fun `CLI-21 un seul domaine d'amorcage ou une seule passerelle est refuse`() {
    val unDomaine = """{"passerelles":["192.0.2.10:443","198.51.100.7:443"],"domaines":[{"amorcage":"amorcage-un.example","contenus":"contenus-un.example","bureau":"B1"}]}"""
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, repli = unDomaine)) }
    val unePasserelle = """{"passerelles":["192.0.2.10:443"],"domaines":[
      {"amorcage":"amorcage-un.example","contenus":"contenus-un.example","bureau":"B1"},
      {"amorcage":"amorcage-deux.test","contenus":"contenus-deux.test","bureau":"B2"}]}"""
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, repli = unePasserelle)) }
  }

  @Test
  fun `AUT-16 deux domaines du meme bureau ou de la meme extension ou imbriques sont refuses`() {
    fun repli(a2: String, c2: String, b2: String) = """{"passerelles":["192.0.2.10:443","198.51.100.7:443"],"domaines":[
      {"amorcage":"amorcage-un.example","contenus":"contenus-un.example","bureau":"B1"},
      {"amorcage":"$a2","contenus":"$c2","bureau":"$b2"}]}"""
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, repli = repli("amorcage-deux.test", "contenus-deux.test", "B1"))) }
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, repli = repli("amorcage-deux.example", "contenus-deux.example", "B2"))) }
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, repli = repli("x.amorcage-un.example", "contenus-deux.test", "B2"))) }
  }

  @Test
  fun `INV-02 un domaine de repli sous une extension de l'ecosysteme est refuse`() {
    val r = """{"passerelles":["192.0.2.10:443","198.51.100.7:443"],"domaines":[
      {"amorcage":"amorcage-un.example","contenus":"contenus-un.example","bureau":"B1"},
      {"amorcage":"amorcage-deux.bni","contenus":"contenus-deux.nete","bureau":"B2"}]}"""
    assertFailsWith<ErreurConfiguration> { accepter(jsonConfiguration(s.pem, repli = r)) }
  }

  @Test
  fun `CLI-28 un point de resolution chiffre sur le port 443 est exige et la passerelle doit etre une adresse litterale`() {
    val sans443 = jsonConfiguration(s.pem).replace("https://192.0.2.53/dns-query", "https://192.0.2.53:8443/dns-query")
    assertFailsWith<ErreurConfiguration> { accepter(sans443) }
    val nom = jsonConfiguration(s.pem).replace("192.0.2.10:443", "passerelle.example:443")
    assertFailsWith<ErreurConfiguration> { accepter(nom) }
  }

  @Test
  fun `CLI-21 la liste ECH facultative est conservee telle quelle`() {
    val r = """{"passerelles":["192.0.2.10:443","198.51.100.7:443"],"ech":"AAA=","domaines":[
      {"amorcage":"amorcage-un.example","contenus":"contenus-un.example","bureau":"B1"},
      {"amorcage":"amorcage-deux.test","contenus":"contenus-deux.test","bureau":"B2"}]}"""
    assertEquals("AAA=", accepter(jsonConfiguration(s.pem, repli = r)).repli?.ech)
  }
}
