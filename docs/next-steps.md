# Next steps

Where to pick up the NativeScript-in-Exact work. The pitch to keep in mind: this is not a Swift replacement. It is the
fastest way to reach the long tail of platform APIs that Exact's roughly 60 packages do not cover.

## Where it stands

Pinned to Exact `9f23fa53` and its Hermes (`hermes-vanilla-d412d3bd8512-v7`, bytecode 99). On every platform the
module brings its own copy of that Hermes, and Exact takes no patches.

| Platform | State | Details |
|---|---|---|
| iOS, macOS | Done: development and release on the iOS Simulator and macOS; an iPhone 16 Pro on the earlier pin (`94b8671`) | `docs/shared-hermes.md`, `docs/the-case.md` |
| Android | Working, arm64-v8a: development and full-R8 production APKs on the emulator, the dev loop, `Host.eval`; the AAR served locally | `docs/android.md` |
| Linux x86_64 | Working: libc, GLib and GIO; development and release, on WSL2 Ubuntu 24.04 | `docs/desktop.md` |
| Windows x64 | Development only: Win32 and WinRT on Windows 11 x64; releases wait for Exact | `docs/desktop.md` |

- An app's module (`modules/<platform>/native.ts`, or `native.ios.ts` and `native.macos.ts` with shared files) and
  any number of NativeScript packages run on one VM per process, attached as clients.
- A saved edit runs on the device in 0.24 to 0.47 s with no native build (Apple, measured); every platform's
  development build reloads bytecode in the same VM (`docs/dev-loop.md`). A new view tag, hatch word or framework
  still needs a native build.
- Agents spent fewer tokens in TypeScript than in Swift or Rust (`docs/ab-results.md`), in runs too few to give an
  effect size.

## Picking it back up

- `scripts/setup.sh` fetches the pinned Exact, NativeScript/runtimes and linux-runtime sources into `vendor/`, applies
  the patches, downloads the Android Hermes bundle Exact pins, and builds NativeScript's metadata tools into
  `.gen/metadata-tools`. It is written for the Mac; Linux and Windows builds need the same `vendor/` checkouts.
- Trim with the `build-v1` generator (NativeScript/runtimes at `3549e19`, with
  `patches/ns-runtimes-metadata-filter.patch`). The newer generator's whitelist drops categories such as
  `UIColorSystemColors`. Whitelists also need the analyzer's default `Foundation:*` and `Runtime:*`, or the generator
  crashes.
- Each app's `target/` is 4 to 5 GB per platform. Build copies one at a time and watch the disk (`df -h`).
- The generator's typings need two fixes before TypeScript parses them, which `nsx.mjs` applies: parameters named
  with reserved words (`in`), and nameless struct fields.
- Linux and Windows are built and tested on Windows 11 x64 and, for Linux, WSL2 Ubuntu 24.04 on it.

## Done

- **1. The checker:** `nsx.mjs check` type-checks every NativeScript module an app uses against typings for the
  whole SDK, in about 0.2 s, and `js` and `build` run it first. It reports in `contract build --json`'s shape and
  refuses a `declare` that would hide an SDK type. What it cannot see: values the SDK leaves untyped (`NSArray`
  elements, `id` returns), until they are cast. NativeScript's `.extend()` typing is patched to keep the added
  methods (`patches/ns-objc-extend-types.patch`). Android, Linux and Windows have the same checker against their own
  generated typings.
- **5. Packages:** one VM per process serves the app's own module and any number of NativeScript packages, each
  attached as a client. `packages/local-search` is a package implemented in TypeScript, and `apps/mixed` uses it
  beside a Swift app module; both ran on the iOS Simulator.
- **10. The README** leads with the boundaries.
- **6. A real iPhone:** the A/B's feature runs on an iPhone 16 Pro (iOS 26.6.2) through TypeScript, every part of
  it, measured on Exact `94b8671`. Against the same feature in Swift, development builds, medians of five interleaved
  cold launches:

  | | Swift | TypeScript |
  |---|---:|---:|
  | First pixel (Exact's `present` mark) | 232 ms | 192 ms |
  | Native module ready, after first pixel | 17.6 ms | 61.8 ms |
  | `libexact_modules.dylib`, stripped | 0.41 MB | 6.0 MB |
  | The same, compressed | 0.14 MB | 1.8 MB |
  | Memory 8 s after launch (iOS Simulator, `footprint`) | 20 MB | 39 MB |

  First pixel is unchanged within its noise, as designed. Release builds define a global only for each name the
  bundle reads, keep only the metadata it names (415 KB, from 919 KB), and collect garbage between startup steps:
  together 53 MB to 39 MB, and the module ready 11 ms sooner on the phone. The bridge logs what each startup step
  cost (`NativeScript start: vm … bridge … modules …`).
- **7. Partly:** every entry into JavaScript is stopped after 100 ms, verified on an infinite loop: the call failed
  with a `TimeoutError` and the app went on answering. Native views take the driver's agent input
  (`agentInput`), but Exact's iOS driver sends `type` only to its own fields, so it is untested there. The
  xcframework keeps a slice per target, so phone and simulator builds alternate without rebuilding.
  `exact.diagnostics` (`count`, `measure`, `begin`/`end`, `publish`) reaches the module's
  `context.diagnostics` through one host callback, `diag`; in `apps/nslab` a dragged slider's counter and snapshot
  showed in `agent ios state` and the geocode's span and measure in `perf hatches`. Packages get none, as Exact
  gives them none.
- **7. Several sessions:** Exact's sample host builds for an app outside its repo
  (`EXACT_APP_DIR=../../apps/nslab bun host/apple/build.mjs --ios --host nslab-apple`, about 10 s), and
  `scripts/sessions-ios.mjs` drives its two sessions of `apps/nslab` on one VM: each keeps its own slider and
  counters, and after one is destroyed the other still answers, with no late callback. `defineModule` and
  `definePackage` take a function of the session, made once per session as a Swift module is, and the global `exact`
  throws when two sessions make it ambiguous.
- **2. The demo, ready to record:** `packages/haptic-pattern` plays a custom CoreHaptics pattern, which no Exact
  package does. On the iPhone it answered "4 taps over 270 ms", and on the simulator, which has no haptic engine,
  `NotSupportedError` by name. Live tuning reaches the phone: `nsx.mjs js . --target ios --serve` serves the
  bytecode the phone's development build long-polls, signed with an HMAC key the build embedded; an edit played on
  the phone 435 ms after the save. A 64 s video plan is in `docs/video-plan.md`.
- **Platform files, the demo and the case:** `native.ios.ts` and `native.macos.ts` with shared imports, each checked
  against its own SDK; `js --watch` for the simulator and the Mac; `apps/atlas` on iPhone and Mac; the checker names
  the SDK's nearest member; a release build refuses a metadata filter turned off by dynamic global access.
- **Exact `9f23fa53` and the module's own Hermes on Apple:** a production Exact executable exports no Hermes, so the
  module links its own copy of the pinned build (lean in a release, full in development), hidden behind `nsx_*`, with
  `-Xlinker -dead_strip`. About 1.5 MB in a release (`docs/shared-hermes.md`).
- **Android** (`docs/android.md`): `org.nativescript.exact:runtime` (`0.1.0-dev.8`), NativeScript's JSI runtime and
  JNI backend with its own Hermes in one AAR, served from a localhost HTTPS Maven repository; Kotlin adapters that
  start it lazily; per-app metadata and `NSExactNames` keep rules, no per-app AAR; whole-classpath development
  metadata; development bytecode by URL and `Host.eval`; a `call` the main thread can't run refused within 50 ms and
  re-asked through `nsx:reload`. `apps/nsdroid` in development and full-R8 production APKs on the emulator.
- **Node-API on the pinned Hermes** (`hermes-napi/`): upstream's 1056 unit tests on macOS and x86_64 Linux, 1053 on
  Windows x64, with no Hermes patch.
- **Linux** (`docs/desktop.md`): `libnsx.so` with triniwiz/linux-runtime attached; libc, GLib and GIO by name, GIO
  async and GLib-thread callbacks on the JS thread; release metadata filtered to the bundle; timers; the checker;
  reload by file and URL; `nsx_eval`. The seam test passes 22 checks on WSL2 Ubuntu 24.04, 18 with `--release`. Both
  linux-runtime patches are merged upstream (#47, #48).
- **Windows** (`docs/desktop.md`): `nsx.dll` with NativeScript/windows attached; Win32 through `NSWinRT.win32`,
  the Windows Runtime, awaited WinRT operations; the runtime's JavaScript from bytecode (attach 28 to 1.9 ms); the
  crash filter chained; timers; the checker; reload; `nsx_eval`. The seam test passes 24 checks on Windows 11 x64.
  Two of the three patches are merged upstream (NativeScript/windows#89, #90).
- **Development players for ns-edge:** development bytecode and eval on every platform, the shim's `--companion`,
  and one compiler kit per kind of machine (darwin-arm64, linux-x64, win32-x64, `docs/dev-loop.md`).

## Open

- **Re-run a physical iPhone on this pin.** The iPhone numbers above predate Exact `9f23fa53` and the module's own
  Hermes. Needs a paired iPhone with a development team.
- **The Android AAR on Maven Central** (`org.nativescript.exact:runtime`, published by the owner), which retires
  `scripts/maven-dev.mjs` and lets an APK build without this checkout. Then x86_64 Android (the AAR and its Hermes
  built for it) and hatches and development diagnostics on Android.
- **Windows releases** wait for Exact to link a package's `native.library` on Windows (its `libraryFor` refuses
  it); an upstream issue for the owner to file. Exact's Windows host also reads a development plan URL only at
  launch, so Contract and `app.ts` changes relaunch there; following the plan in place needs that host to poll, as
  the Linux host does.
- **aarch64 Linux and Windows arm64:** untested. `scripts/build-hermes-napi.mjs` already takes
  `aarch64-unknown-linux-gnu`.
- **Move the runtime pins:** linux-runtime and NativeScript/windows now carry four of the patches upstream; moving the
  pins retires them. Offer `ns-windows-precompiled-functions` and the NativeScript/runtimes patches (Apple's lean
  globals and `.extend()` typings, the metadata filter, Android's three host patches) upstream.
- **Linux reach:** more SDK modules (D-Bus is in GIO; libnotify, libsecret) behind a flag; a package reached from
  Contract by name, which needs a Rust adapter per package forwarding to the library. Exact's Hermes bundles built
  `-fPIC` would retire the recompiled ICU `putil` and the system `libtinfo`.
- **Windows runtime gaps:** its WebSocket and module loader, which run from its own event loop, are left out;
  `nswinrt-helpers.d.ts` declares some names this host does not install (`NSWinRT.dotnet`).
- **Record the demo:** one prompt to an agent with `docs/native-in-typescript.md`, the haptic package played on the
  phone, then a live edit to the pattern.
- **Where the memory goes:** with release modules on the iOS Simulator, NativeScript's whole start adds about
  5.6 MB, so most of the 19 MB gap appears as the module runs. Rebuild `apps/ab-swift-1` and `apps/ab-ns-1` for the
  simulator and diff `footprint <pid>`'s categories 8 s after launch. Done when each MB of the gap has a category.
- **A smaller bridge:** `NativeApiJsi.mm` compiles to 2.95 MB at `-Os`. Try `-Oz`, `-ffunction-sections` with
  dead stripping, and `NS_GSD_BACKEND_HERMES` on or off, measuring the stripped dylib and a call's speed each time.
- **Lower deployment targets:** the bundled libffi is built for iOS 26.4 and macOS 26.0; build it for the oldest
  targets Exact supports (iOS 17).
- **A stronger A/B:** five runs per condition of a tuning task with no new view tag (Atlas's haptic signature to a
  description, a wrong sentiment threshold), with equal-length recipes, in TypeScript, Swift and Rust. About 1 to
  1.5M tokens of agent work.
- **Agent tooling and lifecycle:** exercise `agentInput` on the Mac, whose driver sends `type` to native views;
  bridge a hatch's `owns` and `parts` and the remaining hatches (app, window, route, navigation, tabs); clean
  teardown (`nsx_destroy` leaves the VM alive).
- **Callback errors:** an error thrown in a native callback outside any call (a target-action, a completion handler)
  is rethrown as an `NSException` and aborts the app (`nativeApiEngineCallbackTrampoline` in
  `ffi/objc/shared/bridge/Callbacks.mm`). Propose a reporting policy upstream, as `uncaughtErrorPolicy: 'report'`
  does in `@nativescript/core` 9.1, with the abort in `apps/nslab` as the case.
- **NativeScript-side fixes:** `class X extends NSObject` with `NativeClass` fails while `.extend` works; the
  metadata generator's dropped categories, whitelist crashes, reserved-word parameters and nameless fields; type
  `NSArray` element classes so completion handlers are checked.
- **Swift-only APIs:** a generated Swift shim per API that exposes it to Objective-C, so a module reaches StoreKit 2
  or FoundationModels too.

Ask Exact for nothing: its rules resist added apparatus and speculative specs. Stay zero-patch, and arrive with a
working package and numbers.
