# The public API and the natives the library's JNI binds by name.
-keep class org.nativescript.exact.** { *; }

# The app's bundle, which ns-exact's Kotlin adapters find by name (scripts/nsx-android.mjs writes it).
-keep class exact.app.NSExactBytecode { *; }
