// org.nativescript.exact:runtime: NativeScript's Android runtime and its own Hermes in one AAR that depends on nothing.
// It carries no metadata: what JS can name is the app's whole classpath, so the app's build describes it
// (scripts/nsx-android.mjs, and :runtime-test's own task for that app).
//
//   -PhermesDir=<dir>        the unpacked hermes-vanilla bundle for arm64 (default: the pinned one under ~/.cache/ns-exact)
//   -PruntimeVersion=<v>     the version to publish; Exact takes release versions only (no -SNAPSHOT), and Gradle caches
//                            a release for good, so a changed AAR needs a new one
plugins {
    id("com.android.library")
    `maven-publish`
}

group = "org.nativescript.exact"
version = providers.gradleProperty("runtimeVersion").getOrElse("0.1.0")

val runtimes = rootDir.resolve("../vendor/ns-runtimes").canonicalFile
val testApp = runtimes.resolve("platforms/android/test-app")
// The release hermes-lean-sys pins in Exact (vendor/ibex/crates/hermes-lean-sys/build_support.rs), so this VM and
// Exact's read the same bytecode and one hermesc serves both.
val hermesDir = providers.gradleProperty("hermesDir").map { file(it) }.getOrElse(
    file("${System.getProperty("user.home")}/.cache/ns-exact/hermes/hermes-vanilla-d412d3bd8512-v7/aarch64-linux-android"))

android {
    namespace = "org.nativescript.exact"
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    ndkVersion = "30.0.16248370"

    defaultConfig {
        // Exact's oldest Android (host.android.minimumOS "10").
        minSdk = 29
        ndk { abiFilters += "arm64-v8a" }
        externalNativeBuild {
            cmake {
                arguments += listOf(
                    "-DANDROID_STL=c++_static",
                    "-DNS_ROOT=${runtimes.resolve("NativeScript")}",
                    "-DHERMES_DIR=$hermesDir",
                )
            }
        }
        consumerProguardFiles(testApp.resolve("runtime/consumer-rules.pro"), "consumer-rules.pro")
    }

    externalNativeBuild {
        cmake {
            path = file("CMakeLists.txt")
            version = "3.31.6"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets {
        getByName("main") {
            // com.tns.* (the runtime's Java half) and com.tns.bindings.* (the proxy generator), compiled in as the
            // standalone runtime and @nativescript/react-native compile them.
            java.directories += testApp.resolve("runtime/src/main/java").path
            java.directories += testApp.resolve("runtime-binding-generator/src/main/java").path
            // nativescript/internal/ts_helpers.js.
            assets.directories += runtimes.resolve("packages/react-native/android/src/main/assets").path
        }
    }

    publishing {
        singleVariant("release")
    }
}

afterEvaluate {
    publishing {
        publications {
            create<MavenPublication>("release") {
                from(components["release"])
                artifactId = "runtime"
            }
        }
        repositories {
            maven {
                name = "local"
                url = uri(layout.buildDirectory.dir("repo"))
            }
        }
    }
}
