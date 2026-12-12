// An instrumentation APK that calls org.nativescript.exact.Host.eval and evalPoll in apps/nsdroid's process, on its
// main thread, as a development tool's companion does: android/dev-bytecode-test.mjs installs and drives it. It
// signs with the same debug key Exact's APKs do, which an instrumentation of another package needs.
plugins {
    id("com.android.application")
}

android {
    namespace = "org.nativescript.exact.evalprobe"
    compileSdk { version = release(37) { minorApiLevel = 2 } }

    defaultConfig {
        applicationId = "org.nativescript.exact.evalprobe"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

// Its classes load ahead of the app's in the app's process, so it carries none but its own: a Kotlin standard library
// here would shadow the app's.
configurations.configureEach { exclude(group = "org.jetbrains.kotlin") }
