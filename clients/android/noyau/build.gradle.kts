plugins { kotlin("jvm") version "2.1.21" }

repositories { mavenCentral() }

dependencies {
  // org.json est fourni par Android à l'exécution (compileOnly) ; les essais JVM l'apportent eux-mêmes.
  compileOnly("org.json:json:20240303")
  testImplementation("org.json:json:20240303")
  testImplementation(kotlin("test"))
}

kotlin {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    allWarningsAsErrors.set(true)
  }
}
java { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
tasks.withType<JavaCompile> { options.release.set(17) }
tasks.test { useJUnitPlatform(); testLogging { events("passed", "failed"); showStandardStreams = false } }
