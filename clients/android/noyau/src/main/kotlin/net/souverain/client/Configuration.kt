package net.souverain.client

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.net.URI

/**
 * Configuration signée du client (CLI-06, CLI-12, INV-02) : le MÊME document que celui de l'agent de bureau
 * (clients/agent/internal/config). Elle est la SEULE source de ce que l'application résout ; aucune extension n'est
 * codée en dur. Document strict : un champ inconnu est refusé.
 */
class ErreurConfiguration(message: String) : Exception(message)

data class Point(val id: String, val url: String, val portee: String) {
  /** CLI-28 (2) : point de résolution chiffré joint sur le port 443. */
  val port443: Boolean get() = URI(url).let { it.port == -1 || it.port == 443 }
}

data class DomaineRepli(val amorcage: String, val contenus: String, val bureau: String)

data class Repli(val passerelles: List<String>, val domaines: List<DomaineRepli>, val ech: String?)

data class Configuration(
  val serie: Long,
  val extensions: List<String>,
  val resolveurs: List<Point>,
  val clesConfiguration: List<String>,
  val repli: Repli?,
  val octets: ByteArray,
) {
  fun cles(): List<Cle> = clesConfiguration.map { Signatures.lireCle(it) }
}

object ConfigurationSignee {
  private val CHAMPS = setOf(
    "version", "serie", "emis", "extensions", "resolveurs", "racines", "cles_configuration", "cles_mise_a_jour",
    "revocations", "sonde", "repli",
  )
  private val ETIQUETTE = Regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$")
  private val DOMAINE = Regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
  private val ADRESSE = Regex("^(\\d{1,3}(\\.\\d{1,3}){3}|\\[[0-9a-fA-F:]{2,39}]):\\d{1,5}$")

  /** Décode et valide. Elle ne vérifie PAS la signature : voir [accepter]. */
  fun lire(octets: ByteArray): Configuration {
    val j = try { JSONObject(String(octets, Charsets.UTF_8)) } catch (e: JSONException) { throw ErreurConfiguration("configuration illisible") }
    for (k in j.keys()) if (k !in CHAMPS) throw ErreurConfiguration("champ inconnu : $k")
    if (j.optInt("version") != 1) throw ErreurConfiguration("version 1 attendue")
    val serie = j.optLong("serie")
    if (serie < 1) throw ErreurConfiguration("série ≥ 1 attendue")
    val extensions = chaines(j, "extensions")
    if (extensions.size !in 1..1000) throw ErreurConfiguration("1 à 1000 extensions attendues")
    for (e in extensions) if (!ETIQUETTE.matches(e) || "--" in e) throw ErreurConfiguration("extension invalide : $e")
    if (extensions.toSet().size != extensions.size) throw ErreurConfiguration("extension en double")
    val pts = (j.optJSONArray("resolveurs") ?: JSONArray()).let { a ->
      List(a.length()) { i ->
        val o = a.getJSONObject(i)
        Point(o.getString("id"), o.getString("url"), o.getString("portee"))
      }
    }
    if (pts.size !in 1..32) throw ErreurConfiguration("1 à 32 points de résolution attendus")
    for (p in pts) {
      if (p.portee != "mondial" && p.portee != "local") throw ErreurConfiguration("point ${p.id} : portée invalide")
      val u = try { URI(p.url) } catch (e: Exception) { throw ErreurConfiguration("point ${p.id} : URL invalide") }
      if (u.scheme != "https" || u.host.isNullOrEmpty() || u.userInfo != null || u.rawQuery != null || u.rawFragment != null)
        throw ErreurConfiguration("point ${p.id} : URL https sans identifiants, requête ni fragment attendue")
    }
    val cles = chaines(j, "cles_configuration")
    if (cles.size !in 1..8) throw ErreurConfiguration("1 à 8 clés de configuration attendues")
    cles.forEach { Signatures.lireCle(it) }
    val repli = j.optJSONObject("repli")?.let { lireRepli(it, extensions, pts) }
    return Configuration(serie, extensions, pts, cles, repli, octets)
  }

  /** CLI-21, CLI-28, AUT-16 : mêmes règles que `config.Repli` (Go). */
  private fun lireRepli(o: JSONObject, extensions: List<String>, pts: List<Point>): Repli {
    for (k in o.keys()) if (k !in setOf("passerelles", "domaines", "ech")) throw ErreurConfiguration("repli : champ inconnu : $k")
    val passerelles = chaines(o, "passerelles")
    if (passerelles.size !in 2..16) throw ErreurConfiguration("repli : au moins deux adresses de passerelle (CLI-21), seize au plus")
    for (p in passerelles) if (!ADRESSE.matches(p) || p.substringAfterLast(':').toInt() !in 1..65535)
      throw ErreurConfiguration("repli : passerelle « $p » : adresse IP littérale et port attendus")
    if (passerelles.toSet().size != passerelles.size) throw ErreurConfiguration("repli : passerelle en double")
    val da = o.optJSONArray("domaines") ?: JSONArray()
    if (da.length() !in 2..8) throw ErreurConfiguration("repli : au moins deux domaines d'amorçage indépendants (CLI-21, AUT-16), huit au plus")
    val domaines = List(da.length()) { i ->
      val d = da.getJSONObject(i)
      DomaineRepli(d.getString("amorcage"), d.getString("contenus"), d.getString("bureau"))
    }
    val noms = ArrayList<String>()
    for (d in domaines) {
      for (n in listOf(d.amorcage, d.contenus)) {
        if (n.length !in 4..253 || !DOMAINE.matches(n)) throw ErreurConfiguration("repli : domaine invalide : $n")
        if (n.substringAfterLast('.') in extensions) throw ErreurConfiguration("repli : $n est sous une extension de l'écosystème")
        noms += n
      }
      if (d.bureau.isEmpty() || d.bureau.length > 80) throw ErreurConfiguration("repli : bureau d'enregistrement requis")
    }
    for (i in noms.indices) for (k in i + 1 until noms.size)
      if (noms[i] == noms[k] || noms[i].endsWith("." + noms[k]) || noms[k].endsWith("." + noms[i]))
        throw ErreurConfiguration("repli : domaines en double ou imbriqués : ${noms[i]} et ${noms[k]}")
    if (domaines.map { it.bureau }.toSet().size < 2) throw ErreurConfiguration("repli : deux bureaux d'enregistrement distincts exigés (AUT-16)")
    if (domaines.map { it.amorcage.substringAfterLast('.') }.toSet().size < 2) throw ErreurConfiguration("repli : deux extensions publiques distinctes exigées (AUT-16)")
    if (pts.none { it.portee == "mondial" && it.port443 }) throw ErreurConfiguration("repli : au moins un point de résolution « mondial » sur le port 443 exigé (CLI-28)")
    return Repli(passerelles, domaines, if (o.has("ech")) o.getString("ech") else null)
  }

  private fun chaines(j: JSONObject, cle: String): List<String> = (j.optJSONArray(cle) ?: JSONArray()).let { a -> List(a.length()) { a.getString(it) } }

  /**
   * Accepte une configuration reçue (CLI-12) : signée par une clé de confiance, document valide en entier, série
   * STRICTEMENT supérieure à la courante (aucun retour en arrière). Rend la configuration, ou lève [ErreurConfiguration].
   */
  fun accepter(contenu: ByteArray, signatures: String, confiance: List<Cle>, serieCourante: Long?): Configuration {
    if (!Signatures.verifier(contenu, signatures, confiance)) throw ErreurConfiguration("signature absente ou invalide")
    val c = lire(contenu)
    if (serieCourante != null && c.serie <= serieCourante) throw ErreurConfiguration("retour en arrière refusé (reçue ${c.serie}, courante $serieCourante)")
    return c
  }

  /** Le repli est exigé du paquet livré (comme `souverain-signer valider-configuration -exiger-repli`). */
  fun exigerRepli(c: Configuration): Repli = c.repli ?: throw ErreurConfiguration("section « repli » absente (CLI-21)")
}
