package net.souverain.navigateur

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.RestrictionsManager
import android.os.Bundle
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import net.souverain.client.Activation
import net.souverain.client.ChaineRepli
import net.souverain.client.Configuration
import net.souverain.client.ConfigurationSignee
import net.souverain.client.DohHttps
import net.souverain.client.ErreurBloque
import net.souverain.client.Politique
import net.souverain.client.ProxyLocal
import net.souverain.client.ReseauReel
import net.souverain.client.Signatures

/**
 * Navigateur intégré (ADR-24). NON COMPILÉ NI ÉPROUVÉ dans cette session : le SDK Android n'était pas joignable. Toute la
 * logique (signature, repli, proxy, consentement) est dans le module `noyau`, éprouvé par `gradle :noyau:test` ; cette
 * classe ne fait que la brancher aux API Android. À éprouver sur appareils réels (TST-42).
 *
 * - Consentement visible avant toute activation (CLI-19) ; l'activation silencieuse n'existe que si les restrictions gérées
 *   portent une décision d'organisation signée valide (CLI-26).
 * - Le proxy local interne n'est appliqué qu'à CETTE WebView (ProxyController, par processus d'application) : aucun
 *   réglage de l'appareil n'est touché (CLI-14).
 */
class MainActivity : Activity() {
  private var proxy: ProxyLocal? = null
  private lateinit var vue: WebView

  override fun onCreate(etat: Bundle?) {
    super.onCreate(etat)
    vue = WebView(this).also { it.webViewClient = WebViewClient(); it.settings.javaScriptEnabled = true; it.settings.allowFileAccess = false }
    setContentView(vue)
    val cfg = try { chargerConfiguration() } catch (e: Exception) { return erreur("Configuration absente ou invalide : ${e.message}") }
    val admin = decisionAdministree(cfg)
    if (admin is Activation.Administree) activer(cfg, admin.decision.organisation) else demanderConsentement(cfg)
  }

  /** Configuration signée embarquée : `res/raw/configuration.json` + `.sig` + clés de confiance du paquet (fournies à la construction). */
  private fun chargerConfiguration(): Configuration {
    fun brut(nom: String) = resources.openRawResource(resources.getIdentifier(nom, "raw", packageName)).readBytes()
    val cles = String(brut("cles_confiance")).split("\n\n").filter { it.contains("BEGIN PUBLIC KEY") }.map { Signatures.lireCle(it) }
    return ConfigurationSignee.accepter(brut("configuration"), String(brut("configuration_sig")), cles, null).also { ConfigurationSignee.exigerRepli(it) }
  }

  private fun decisionAdministree(cfg: Configuration): Activation {
    val rm = getSystemService(Context.RESTRICTIONS_SERVICE) as RestrictionsManager
    val r = rm.applicationRestrictions
    return Politique.activation(r.getString("decision_organisation")?.toByteArray(), r.getString("decision_organisation_signature"), cfg.cles())
  }

  private fun demanderConsentement(cfg: Configuration) {
    AlertDialog.Builder(this).setTitle(R.string.consentement_titre).setMessage(R.string.consentement_corps).setCancelable(false)
      .setPositiveButton(R.string.accepter) { _, _ -> activer(cfg, null) }
      .setNegativeButton(R.string.refuser) { _, _ -> finish() }.show()
  }

  private fun activer(cfg: Configuration, organisation: String?) {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) return erreur("WebView trop ancienne : proxy interne non pris en charge")
    val p = ProxyLocal(cfg.extensions.toSet(), DohHttps.versPoints443(cfg)).demarrer().also { proxy = it }
    ProxyController.getInstance().setProxyOverride(ProxyConfig.Builder().addProxyRule("127.0.0.1:${p.port}").build(), { it.run() }, {})
    organisation?.let { title = getString(R.string.administre, it) }
    val nom = intent?.data?.path?.removePrefix("/ouvrir/")
    if (nom != null && ChaineRepli.nomValide(nom)) ouvrir(cfg, nom)
  }

  /** CLI-17, CLI-28 : si le nom ne se résout pas (blocage local), la chaîne de repli décide de l'adresse à ouvrir. */
  private fun ouvrir(cfg: Configuration, nom: String) {
    Thread {
      try {
        val res = ChaineRepli(ConfigurationSignee.exigerRepli(cfg), ReseauReel(cfg, horsLigne = { emptyList() })).atteindre(nom)
        runOnUiThread { vue.loadUrl(res.url ?: "https://$nom/") }
      } catch (e: ErreurBloque) {
        runOnUiThread { erreur(getString(R.string.bloque)) }
      }
    }.start()
  }

  private fun erreur(m: String) { AlertDialog.Builder(this).setMessage(m).setPositiveButton("OK") { _, _ -> finish() }.show() }

  override fun onDestroy() { proxy?.close(); ProxyController.getInstance().clearProxyOverride({ it.run() }, {}); super.onDestroy() }
}
