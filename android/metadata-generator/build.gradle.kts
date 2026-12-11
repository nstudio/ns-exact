// NativeScript's Android metadata generator, built from the pinned runtimes checkout so the .dat files it writes
// are the format that checkout's runtime reads. A JVM tool; nothing here ships in the AAR.
plugins {
    id("org.jetbrains.kotlin.jvm")
    application
}

val generator = rootDir.resolve(
    "../vendor/ns-runtimes/platforms/android/test-app/build-tools/android-metadata-generator/src")

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}
kotlin { jvmToolchain(17) }

sourceSets {
    main {
        java.srcDir(generator.resolve("src"))
        kotlin.srcDir(generator.resolve("src"))
    }
}

dependencies {
    // The versions platforms/android/test-app/gradle.properties pins at the same commit, except kotlin-metadata-jvm:
    // it reads Kotlin metadata only up to one version past its own, and Exact's host classes are Kotlin 2.4's.
    implementation("org.apache.bcel:bcel:6.8.2")
    implementation("com.google.code.gson:gson:2.10.1")
    implementation("org.jetbrains.kotlin:kotlin-metadata-jvm:2.4.10")
    implementation(files(generator.resolve("libs/dx.jar")))
}

application { mainClass = "com.telerik.metadata.Generator" }
