# The public API and the natives the library's JNI binds by name.
-keep class org.nativescript.exact.** { *; }

# The app's bundle and metadata, which ns-exact's Kotlin adapters find by name (scripts/nsx-android.mjs writes them).
-keep class exact.app.NSExactBytecode { *; }
-keep class exact.app.NSExactMetadata { *; }

# The classes the app's bundle can name, kept whole with their names and the types their members' descriptors name.
# scripts/nsx-android.mjs writes exact.app.NSExactNames with one int field per class, named for the class with each
# '.' as 'ǀ' (U+01C0): a name, unlike a type, needs nothing on the app's compile classpath. One pair per package
# depth, 1 to 12; the generator refuses deeper or package-less classes.
-keep class exact.app.NSExactNames { *; }
-if class exact.app.NSExactNames { int *ǀ*; }
-keep,includedescriptorclasses class <1>.<2> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6>.<7> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6>.<7>.<8> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6>.<7>.<8>.<9> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6>.<7>.<8>.<9>.<10> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6>.<7>.<8>.<9>.<10>.<11> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6>.<7>.<8>.<9>.<10>.<11>.<12> { *; }
-if class exact.app.NSExactNames { int *ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*ǀ*; }
-keep,includedescriptorclasses class <1>.<2>.<3>.<4>.<5>.<6>.<7>.<8>.<9>.<10>.<11>.<12>.<13> { *; }

# A development build, whose bundle may be replaced while the app runs (DevBytecode), describes its whole classpath,
# and scripts/nsx-android.mjs then writes NSExactNames with this one field: every class stays, whole and by name.
-if class exact.app.NSExactNames { int development; }
-keep class ** { *; }
