package net.souverain.client

import org.json.JSONException
import org.json.JSONObject
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.security.MessageDigest
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

/**
 * Chaîne de repli sous blocage local des noms (CLI-28, CLI-21, AUT-16, INV-02) : MÊME ordre et mêmes règles que l'agent de
 * bureau (clients/agent/internal/repli). Lorsqu'un résolveur local refuse les noms hors de la racine de l'ICANN :
 *  (1) le relais de la passerelle sous le domaine public d'amorçage (N0) ;
 *  (2) le DNS chiffré vers nos résolveurs, sur le port 443 ;
 *  (3) le second domaine d'amorçage ;
 *  (4) la distribution hors ligne (N4) : un fichier signé transmis localement.
 * Aucune technique de dissimulation du trafic (JUR-11) : connexions TLS ordinaires, adresses de passerelle littérales.
 * Un blocage déterminé ne peut pas être garanti contourné (CLI-21).
 */
enum class Etape { RELAIS_PASSERELLE, DNS_CHIFFRE_443, SECOND_DOMAINE, DISTRIBUTION_HORS_LIGNE }

/** L'ordre EXACT de CLI-28. */
val ORDRE_CLI_28: List<Etape> = listOf(Etape.RELAIS_PASSERELLE, Etape.DNS_CHIFFRE_443, Etape.SECOND_DOMAINE, Etape.DISTRIBUTION_HORS_LIGNE)

data class Essai(val etape: Etape, val cible: String, val succes: Boolean, val detail: String = "")

data class ResultatRepli(val etape: Etape, val url: String?, val adresses: List<InetAddress>, val essais: List<Essai>)

class ErreurBloque(val essais: List<Essai>) :
  Exception("toutes les étapes de repli ont échoué : blocage déterminé, distribution hors ligne requise (CLI-21)")

class AucunFichier : Exception("aucun fichier d'amorçage signé remis à cet appareil")

/** Ce que la chaîne demande au réseau ; les essais en fournissent une version qui observe l'ordre. */
interface ReseauRepli {
  /** Atteint, par l'adresse littérale `passerelle`, l'hôte d'amorçage ET la sonde de contenus du domaine ; lève sinon. */
  fun sonder(d: DomaineRepli, passerelle: String)
  fun resoudreChiffre(nom: String): List<InetAddress>
  /** Domaines du fichier signé remis hors ligne ; lève [AucunFichier] s'il n'y en a pas. */
  fun domainesHorsLigne(): List<DomaineRepli>
}

class ChaineRepli(private val plan: Repli, private val reseau: ReseauRepli) {
  fun atteindre(nom: String): ResultatRepli {
    require(nomValide(nom)) { "nom refusé : $nom" }
    val essais = ArrayList<Essai>()
    fun fin(e: Etape, url: String?, ad: List<InetAddress>) = ResultatRepli(e, url, ad, essais)

    relais(Etape.RELAIS_PASSERELLE, plan.domaines[0], nom, essais)?.let { return fin(Etape.RELAIS_PASSERELLE, it, emptyList()) }
    try {
      val ad = reseau.resoudreChiffre(nom)
      essais += Essai(Etape.DNS_CHIFFRE_443, "points de résolution :443", ad.isNotEmpty())
      if (ad.isNotEmpty()) return fin(Etape.DNS_CHIFFRE_443, null, ad)
    } catch (e: Exception) {
      essais += Essai(Etape.DNS_CHIFFRE_443, "points de résolution :443", false, e.message ?: e.javaClass.simpleName)
    }
    for (d in plan.domaines.drop(1)) relais(Etape.SECOND_DOMAINE, d, nom, essais)?.let { return fin(Etape.SECOND_DOMAINE, it, emptyList()) }
    try {
      val connus = plan.domaines.map { it.amorcage }.toSet()
      val nouveaux = reseau.domainesHorsLigne().filter { it.amorcage !in connus }
      if (nouveaux.isEmpty()) essais += Essai(Etape.DISTRIBUTION_HORS_LIGNE, "fichier d'amorçage signé", false, "aucun domaine nouveau")
      for (d in nouveaux) relais(Etape.DISTRIBUTION_HORS_LIGNE, d, nom, essais)?.let { return fin(Etape.DISTRIBUTION_HORS_LIGNE, it, emptyList()) }
    } catch (e: Exception) {
      essais += Essai(Etape.DISTRIBUTION_HORS_LIGNE, "fichier d'amorçage signé", false, e.message ?: e.javaClass.simpleName)
    }
    throw ErreurBloque(essais)
  }

  private fun relais(e: Etape, d: DomaineRepli, nom: String, essais: MutableList<Essai>): String? {
    for (p in plan.passerelles) {
      try {
        reseau.sonder(d, p)
        essais += Essai(e, "${d.amorcage} via $p", true)
        return "https://acces.${d.amorcage}/ouvrir/$nom"
      } catch (x: Exception) {
        essais += Essai(e, "${d.amorcage} via $p", false, x.message ?: x.javaClass.simpleName)
      }
    }
    return null
  }

  companion object {
    /** CLI-05 : un nom d'extension, sans caractère qui puisse sortir du chemin. */
    fun nomValide(nom: String): Boolean =
      nom.length in 3..253 && '.' in nom && nom.all { it in 'a'..'z' || it in '0'..'9' || it == '-' || it == '.' } &&
        !nom.startsWith('.') && !nom.endsWith('.') && ".." !in nom
  }
}

/** Réseau réel : TLS ordinaire vers l'adresse LITTÉRALE de la passerelle, nom de serveur et vérification d'hôte = l'hôte demandé. */
class ReseauReel(
  private val cfg: Configuration,
  private val contexte: SSLContext = SSLContext.getDefault(),
  private val horsLigne: () -> List<DomaineRepli>,
  private val delaiMs: Int = 4000,
) : ReseauRepli {
  override fun sonder(d: DomaineRepli, passerelle: String) {
    requete("acces.${d.amorcage}", "/amorcage.json.sha256", passerelle, 200)
    requete("sonde.c.${d.contenus}", "/", passerelle, 204)
  }

  override fun resoudreChiffre(nom: String): List<InetAddress> = DohHttps.versPoints443(cfg, contexte).resoudre(nom)

  override fun domainesHorsLigne(): List<DomaineRepli> = horsLigne()

  private fun requete(hote: String, chemin: String, passerelle: String, attendu: Int) {
    val h = passerelle.substringBeforeLast(':').trim('[', ']')
    val port = passerelle.substringAfterLast(':').toInt()
    val brut = Socket()
    try {
      brut.connect(InetSocketAddress(InetAddress.getByName(h), port), delaiMs)
      brut.soTimeout = delaiMs
      val s = contexte.socketFactory.createSocket(brut, hote, port, true) as SSLSocket
      val p = s.sslParameters
      p.endpointIdentificationAlgorithm = "HTTPS" // le certificat doit valoir pour l'hôte demandé
      p.serverNames = listOf(javax.net.ssl.SNIHostName(hote))
      s.sslParameters = p
      s.startHandshake()
      s.outputStream.write("GET $chemin HTTP/1.1\r\nHost: $hote\r\nUser-Agent: souverain-android\r\nConnection: close\r\n\r\n".toByteArray())
      s.outputStream.flush()
      val ligne = StringBuilder()
      while (true) {
        val b = s.inputStream.read()
        if (b < 0 || b == '\n'.code) break
        ligne.append(b.toChar())
        if (ligne.length > 200) break
      }
      val statut = ligne.toString().trim().split(' ').getOrNull(1)?.toIntOrNull()
      if (statut != attendu) throw java.io.IOException("$hote : réponse $statut (attendu $attendu)")
    } finally {
      brut.close()
    }
  }
}

/** Fichier d'amorçage signé remis hors ligne (CLI-03, N4) : mêmes règles que `repli.LireFichierSigne` (Go). */
object FichierAmorcage {
  class Resultat(val domaines: List<DomaineRepli>, val serie: Long)

  fun lire(
    contenu: ByteArray,
    signatures: String,
    sha256: String?,
    cles: List<Cle>,
    extensions: Set<String>,
    serieVue: Long,
  ): Resultat {
    if (!Signatures.verifier(contenu, signatures, cles)) throw ErreurConfiguration("signature du fichier d'amorçage invalide")
    if (sha256 != null) {
      val somme = MessageDigest.getInstance("SHA-256").digest(contenu).joinToString("") { "%02x".format(it) }
      if (!somme.equals(sha256.trim().split(Regex("\\s+")).firstOrNull() ?: "", ignoreCase = true))
        throw ErreurConfiguration("empreinte du fichier d'amorçage inattendue")
    }
    val j = try { JSONObject(String(contenu, Charsets.UTF_8)) } catch (e: JSONException) { throw ErreurConfiguration("fichier d'amorçage illisible") }
    val serie = j.optLong("serie")
    if (j.optInt("version") != 1 || serie < 1) throw ErreurConfiguration("fichier d'amorçage illisible")
    if (serie < serieVue) throw ErreurConfiguration("fichier d'amorçage plus ancien que le dernier vu (série $serie < $serieVue)")
    val amorcage = ArrayList<Pair<String, String>>()
    val contenus = ArrayList<String>()
    val a = j.optJSONArray("domaines") ?: throw ErreurConfiguration("fichier d'amorçage illisible")
    for (i in 0 until a.length()) {
      val d = a.getJSONObject(i)
      if (d.optString("etat") == "perdu") continue
      val dom = d.getString("domaine")
      if (dom.length !in 4..253 || !Regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$").matches(dom))
        throw ErreurConfiguration("domaine invalide dans le fichier : $dom")
      if (dom.substringAfterLast('.') in extensions) throw ErreurConfiguration("domaine sous une extension de l'écosystème : $dom")
      when (d.getString("role")) {
        "amorcage" -> amorcage += dom to d.optString("bureau")
        "contenus" -> contenus.add(0, dom)
        "contenus_secours" -> contenus.add(dom)
      }
    }
    if (amorcage.isEmpty()) throw ErreurConfiguration("le fichier d'amorçage ne nomme aucun domaine d'amorçage actif")
    return Resultat(amorcage.mapIndexed { i, (dom, bureau) -> DomaineRepli(dom, contenus.getOrNull(i) ?: contenus.lastOrNull() ?: dom, bureau) }, serie)
  }
}
