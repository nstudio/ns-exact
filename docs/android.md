# Android

An Exact app's native module, or a package's Android implementation, in TypeScript: NativeScript's Android runtime
calls every Java and Kotlin API through JNI, on a Hermes of its own, inside an Exact APK. Exact needs no patches.

## The parts

- **The runtime AAR, `org.nativescript.exact:runtime`** (`android/runtime`). NativeScript's Android JSI runtime and
  JNI backend, built from the pinned NativeScript/runtimes sources, with the arm64 Hermes Exact pins
  (`hermes-vanilla-d412d3bd8512-v7` from expo/ibex2, checked against Exact's sha256 by `scripts/setup.sh`) linked in.
  It depends on nothing and carries no metadata. arm64-v8a only; `minSdk` 29, Exact's oldest Android. Current
  version `0.1.0-dev.8`. Its own Hermes, not Exact's: `libexactcanvas.so` keeps Hermes local, and C++ exceptions and
  RTTI don't cross two libraries that each link `c++_static` (`docs/shared-hermes.md`).
- **Maven.** A package names the AAR by coordinates in its `android/exact.json` (`maven`, `mavenRepositories`), the
  only way Exact admits a library. Exact accepts only https repositories without credentials, and the AAR is not on
  Maven Central yet, so `scripts/maven-dev.mjs` serves `android/runtime/build/repo` at `https://localhost:8743` with
  a CA of its own that only Gradle trusts. `nsx-android.mjs build --exact` starts and stops it around Exact's build.
- **The Kotlin adapters** (`android/exact`). `NSExactModule.kt` becomes the app's `exact.app.Module` (an
  `ExactModule`) and `exact.app.Modules`, with the view tags `app.json` `modules` lists; `NSExactExtension.kt` becomes
  a package's `ExactExtension` (`nsx-android.mjs package <dir>`). Exact makes them with the session, before first
  pixel, so NativeScript starts lazily, at the first call, later or view. The VM runs on the main thread.
- **Three patches** to NativeScript's Android runtime (`patches/ns-android-host-*`) let a guest runtime leave crash
  signal handlers to the app, drain its own microtasks and never exit the host's process.

## What JavaScript can name

The metadata is built per app at build time, from the classes the bundle reaches on the app's release classpath:
android.jar, the libraries in its `gradle.lockfile`, and Exact's own host classes. `scripts/nsx-android.mjs` writes
two generated, gitignored files into the app's `modules/android`:

- `NSExactMetadata.kt`: the generator's three streams, deflated, as base64 constants the adapters hand the runtime.
  It is Kotlin, not an APK asset, because assets ship on every platform and a signed update may replace them.
- `NSExactNames.kt`: one `int` field per library class described, named for the class with each `.` as `ǀ`
  (U+01C0). A name needs nothing on the app's compile classpath, which holds none of the libraries Exact brings.

The AAR's consumer rules (`android/runtime/consumer-rules.pro`) carry one `-if class exact.app.NSExactNames` /
`-keep,includedescriptorclasses` pair per package depth, 1 to 12, so R8 keeps each named class whole, by name, with
the types its members' descriptors name. No per-app AAR. Checked on the emulator in a development (shrink-only) and
a production (full R8) build. A build fails when the bundle names a class missing from the classpath, or one the
metadata does not describe.

A development build describes the whole classpath instead (11,623 classes, 2.95 MB, 0.98 MB deflated), and its
`NSExactNames` has one field, `development`, for which the rules keep every class, so reloaded code reaches classes
the built bundle never named. That costs nsdroid's development APK 5.9 MB (50.2 to 56.1 MB) and the first attach
after install 14 ms (22 to 36 ms; later launches 9 to 12 ms). Release builds keep the filtered metadata.

## Development

- **Bytecode by URL.** A development APK that follows a development plan long-polls `nsx/native.hbc` beside its
  `EXACT_DEV_PLAN` URL and runs new bytecode in the same VM (`docs/dev-loop.md`). Exact sets `EXACT_DEV_PLAN` only
  from an adb launch of its DevLoop alias, so trust is adb's. `nsx.mjs js <app> --target android --out <file>` writes
  what a development server serves there.
- **`Host.eval`.** `org.nativescript.exact.Host.eval(byte[])` and `evalPoll(long)`, on the main thread, as Apple's
  `nsx_eval`: Hermes bytecode only, refused unless development bytecode is followed. `android/eval-probe` calls them
  in the app's process.
- **Refused in production:** a production APK (`dev.exact.development` false), or a bundle built with
  `EXACT_UPDATE_TRUST=production`, `--release` or Exact's `--bundle`.

## `call` and the main thread

Exact asks `call` on the session's thread, which waits while the main thread runs it. The main thread in turn waits
for the session's thread after the first frame, on Back and on an accessibility action, so a call made then can't
run. The module refuses it once the main thread has been parked for 50 ms (longer than any of Exact's timed waits
there), never runs it later, and raises `nsx:reload` once the main thread is free, so an answer that watches it is
asked again (up to three refusals in a row). An answer that calls native code watches `nsx:reload` or awaits
`native.later`, which never makes Exact's thread wait (`docs/native-in-typescript.md`).

## Not yet

- arm64-v8a only: an x86_64 emulator or device needs the AAR and its Hermes built for it.
- Hatches (element actions) and development diagnostics are Apple-only.
- No timers: a module takes time from `session.after`.
- The AAR on Maven Central, which retires `scripts/maven-dev.mjs` and lets an APK build without this checkout.

## Build and check

On a Mac with the Android SDK (platform `android-37.2`, NDK `30.0.16248370`) and JDK 21:

```sh
scripts/setup.sh                                                    # also fetches the Android sources and Hermes
(cd android && ./gradlew :runtime:publish -PruntimeVersion=0.1.0-dev.8)   # the AAR, into android/runtime/build/repo
cd apps/nsdroid
bun ../../scripts/nsx.mjs build . --target android --exact          # bundle, metadata, adapters, then `bun exact.mjs android`
```

Arguments after `--exact` go to `bun exact.mjs android`. Gradle caches a release version for good, so a changed AAR
needs a new `-PruntimeVersion`, and the packages that name it (`packages/device-probe/android/exact.json`) move with it.

- `android/runtime-test`: an app that drives the AAR on a device with its own metadata.
- `apps/nsdroid` with `packages/device-probe`: a call, a later and native views (`ns-swatch`, the package's `ns-level`
  slider), in development and production APKs.
- `android/dev-bytecode-test.mjs reload|refused|production`, on the device adb reaches: the reload in the same
  process with Exact's state kept, reloaded code naming SDK and androidx classes the bundle never named, `Host.eval`,
  and each refusal.
