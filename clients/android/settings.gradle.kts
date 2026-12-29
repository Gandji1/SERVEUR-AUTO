// Client Android SouverainNet (T4-05). Deux modules :
//  - :noyau  Kotlin/JVM pur (aucune API Android) : signature, configuration signée, chaîne de repli, proxy local interne,
//            politique de consentement. Construit et testé ici (gradle test).
//  - :app    application Android (ADR-16 Kotlin, ADR-24 navigateur intégré). Exige le SDK Android (dl.google.com) : il
//            n'est inclus que si ANDROID_HOME ou local.properties le fournit ; NON CONSTRUIT dans cette session.
rootProject.name = "souverain-android"
include(":noyau")
if (System.getenv("ANDROID_HOME") != null || file("local.properties").exists()) include(":app")
