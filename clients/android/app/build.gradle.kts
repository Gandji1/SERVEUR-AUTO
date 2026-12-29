// Module application Android (ADR-16 Kotlin, ADR-24 navigateur intégré). NON CONSTRUIT dans cette session : le SDK Android
// (dl.google.com) n'est pas joignable ici. Versions indicatives, NON figées par versions.lock : décision du MOA.
plugins {
  id("com.android.application") version "8.7.3"
  kotlin("android") version "2.1.21"
}

android {
  namespace = "net.souverain.navigateur"
  compileSdk = 35
  defaultConfig {
    applicationId = "net.souverain.navigateur" // = androidLiens.paquet de la passerelle (CLI-27)
    minSdk = 26
    targetSdk = 35 // CLI-20 : suivre l'exigence du magasin ; vérification des développeurs à partir de 2026
    versionCode = 1
    versionName = "0.1.0"
  }
  buildTypes {
    release {
      isMinifyEnabled = true
      // La signature de version utilise la clé du MOA, fournie hors dépôt (ENG-10) ; aucune clé dans ce dépôt.
    }
  }
  compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
  kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }
  sourceSets["main"].kotlin.srcDir("../noyau/src/main/kotlin")
}

dependencies {
  implementation("androidx.webkit:webkit:1.12.1") // ProxyController : proxy propre à l'application (ADR-24)
  implementation("androidx.core:core-ktx:1.15.0")
}
