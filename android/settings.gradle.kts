pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
}

dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
        // Where :runtime publishes. :runtime-test resolves the AAR from here by its coordinates, as an Exact app
        // would from Maven, so run `:runtime:publish` before building it.
        maven { url = uri(file("runtime/build/repo")) }
    }
}

rootProject.name = "ns-exact-android"

include(":metadata-generator", ":runtime", ":runtime-test", ":eval-probe")
