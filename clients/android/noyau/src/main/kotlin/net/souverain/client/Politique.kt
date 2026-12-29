package net.souverain.client

import org.json.JSONException
import org.json.JSONObject
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException

/**
 * Consentement et gestion de parc (CLI-19, CLI-26, INV-03) : même règle que l'agent de bureau.
 *
 * Aucune activation sans consentement VISIBLE de la personne, sauf sur un appareil administré par une organisation qui
 * porte la DÉCISION SIGNÉE du MOA (`administre.json` + signature, vérifiée par les clés de confiance du paquet). Sur
 * Android, cette décision arrive par les restrictions gérées de l'application (gestion d'appareils de l'organisation) ;
 * un visiteur n'en a pas et se voit toujours demander son accord. Le mode N3 n'est jamais proposé à un visiteur.
 */
class Decision(val organisation: String)

sealed interface Activation {
  /** La personne doit voir et accepter (écran de consentement) : le cas ordinaire. */
  data object ConsentementVisible : Activation
  /** Appareil administré, décision valide : l'activation peut se faire sans question. */
  class Administree(val decision: Decision) : Activation
}

object Politique {
  private val ORGANISATION = Regex("^[\\p{L}\\p{N} ._'’()-]{2,80}$")

  /** Décision signée valide, ou `null`. Jamais d'exception : une décision douteuse est refusée, pas crue. */
  fun decisionValide(octets: ByteArray?, signature: String?, cles: List<Cle>): Decision? {
    if (octets == null || signature == null) return null
    if (!Signatures.verifier(octets, signature, cles)) return null
    val j = try { JSONObject(String(octets, Charsets.UTF_8)) } catch (e: JSONException) { return null }
    if (j.keys().asSequence().any { it !in setOf("version", "organisation", "emis", "consentement_organisation") }) return null
    if (j.optInt("version") != 1) return null
    if (!j.optBoolean("consentement_organisation", false)) return null
    val org = j.optString("organisation")
    if (!ORGANISATION.matches(org)) return null
    try { OffsetDateTime.parse(j.optString("emis")) } catch (e: DateTimeParseException) { return null }
    return Decision(org)
  }

  fun activation(octets: ByteArray?, signature: String?, cles: List<Cle>): Activation =
    decisionValide(octets, signature, cles)?.let { Activation.Administree(it) } ?: Activation.ConsentementVisible

  /** Événements du journal local (CLI-26) : liste fermée ; ni nom résolu ni adresse (CLI-13). */
  val EVENEMENTS = setOf("installation", "activation", "activation_refusee", "desactivation", "desinstallation")

  fun ligneJournal(heureIso: String, evenement: String, organisation: String, resultat: String): String {
    require(evenement in EVENEMENTS) { "événement de journal inconnu : $evenement" }
    return JSONObject(mapOf("t" to heureIso, "evenement" to evenement, "organisation" to organisation, "resultat" to resultat)).toString()
  }
}
