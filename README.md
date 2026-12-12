# NativeScript in Exact

**Write an [Exact](https://github.com/expo/exact) app's native code in TypeScript, calling UIKit, MapKit and
every other Objective-C API directly, with no Swift and no native rebuild per edit.**

Exact's ~60 packages cover the common platform APIs. This reaches the rest: an app's own native module, or a
package, is a TypeScript file run by [NativeScript](https://nativescript.org) on a Hermes of its own: the build Exact
pins, so one `hermesc` serves both (`docs/shared-hermes.md`).

> Experimental. Runs on the iOS Simulator, an iPhone 16 Pro and macOS; Android is in progress; on x86_64 Linux a
> module calls libc, GLib and GIO through NativeScript's Linux runtime; Windows has a development-only build (below).
> Not an official Exact or NativeScript release.

## The boundaries

What this does not change, so Exact's guarantees hold:

- **No JavaScript runs before first pixel.** The VM starts when Exact loads native modules, after first pixel.
- **`app.ts` is untouched.** Its VM stays hardened and deterministic. NativeScript has a VM of its own, because
  Exact's hardening breaks NativeScript (`spike/build.sh` shows both).
- **The same trust as Swift.** A TypeScript module sits where a Swift module sits and has the same reach. It
  enforces its own grants, as a Swift module does.
- **No code over the air.** Exact's signed updates carry plans and assets, not modules, and a production build
  takes no development code: a development module linked into an Exact build stamped `release` or `archive` runs
  only the bytecode built into it (no reloads, no `NSX_DEV_PATH`, no `nsx_eval`), and `nsx.mjs build` refuses a
  development module under `EXACT_UPDATE_TRUST=production`. Android, Linux and Windows hold to the same
  (below, "Development bytecode").
- **No patches to Exact.** It links through Exact's existing `modules/apple/*.xcframework` support. NativeScript
  takes two small patches (`patches/`).

## What it looks like

An app's whole native module, `modules/apple/native.ts`:

```ts
import { defineModule } from 'nativescript-exact';

defineModule({
  call(request) {                        // app.ts: native.call({ op: 'device' })
    return { name: UIDevice.currentDevice.name };
  },
  views: {
    'ns-slider': (props, events) => {    // Contract: ns-slider level=level message=moved
      const slider = UISlider.new();
      // …target-action into events.message(String(slider.value))
      return { view: slider };
    },
  },
});
```

Or a package Contract calls directly, beside a Swift module (`apps/mixed`):

```contract
use searchNearby, PlaceResult from "@ns-exact/local-search"
```

## Every platform Exact targets

NativeScript's model is the same on every platform: generated metadata describes the platform's own APIs, the
runtime binds JavaScript to them directly, and generated typings let a checker refuse a wrong name before anything
runs. What differs is the API family and how the runtime attaches to a JavaScript engine. For Exact the question on
each platform is the one iOS answered: can NativeScript run on the Hermes Exact pins, and can Exact load it where
it loads a native module?

| Platform | NativeScript runtime | What TypeScript reaches | How it binds | What Exact needs | Status |
|---|---|---|---|---|---|
| iOS, macOS | [`NativeScript/runtimes`](https://github.com/NativeScript/runtimes) (`ffi/objc`) | Every Objective-C API: UIKit, AppKit, MapKit, CoreHaptics, a vendor's SDK | JSI, on the module's own copy of Exact's pinned Hermes (`docs/shared-hermes.md`) | Nothing: it links through `modules/apple/*.xcframework` | Done: `apps/atlas`, `apps/nslab`, `apps/nsmac` |
| Android | [`NativeScript/runtimes`](https://github.com/NativeScript/runtimes) (`runtime/android/jsi`, `ffi/jni/jsi`), the backend `@nativescript/react-native` runs on Android | Every Java and Kotlin API, through JNI, from metadata built per app from its release classpath, carried in its Kotlin with the classes it names, which the runtime AAR's R8 rules keep by name | JSI, as on Apple: `tns::Runtime::Attach` takes a `jsi::Runtime` the module's own Hermes makes | Nothing: the module's native library, with its Hermes, comes from Maven (a localhost repository `scripts/nsx-android.mjs` serves until it is on Maven Central) | In progress: `apps/nsdroid` |
| Windows | [`@nativescript/windows-napi`](https://www.npmjs.com/package/@nativescript/windows-napi) ([`NativeScript/windows`](https://github.com/NativeScript/windows)) | The Windows Runtime, .NET, and any DLL's exports (`NSWinRT.win32.bind('kernel32.dll')`) | Node-API: a native addon for any Node-API host (Node, Bun, Deno, and the `hermes.dll` React Native for Windows loads, in NativeScript/runtimes#112) | Node-API on the Hermes that runs it (below), and a package library on Windows, which Exact links only for Apple and Linux targets today | Development only: on Windows 11 x64 a module calls Win32 and the Windows Runtime through it (`desktop/windows`); a release waits for Exact (below) |
| Linux | [`@nativescript/linux`](https://www.npmjs.com/package/@nativescript/linux) and `@nativescript/linux-napi` ([`triniwiz/linux-runtime`](https://github.com/triniwiz/linux-runtime)) | C libraries, from their headers: GTK 3 and 4, GLib, D-Bus, cairo, Pango, EGL, X11, libc | A V8 runtime, and the same runtime over Node-API (its `napi/`), on QuickJS, V8, JavaScriptCore or Hermes | Nothing: the app's one native slot (`exact.json` `native`), the one way native code reaches Exact's Linux host, holds a generated package with NativeScript's library (below) | In progress: on x86_64 Linux a module calls libc, GLib and GIO by name, synchronously and async, through the runtime's C interop inside `libnsx.so` (`desktop/test/run.mjs`); the seam alone runs in the Linux host built for the Mac. No GTK: Exact's host places no native views |

Windows and Linux meet at one requirement. Both runtimes bind through Node-API, and Exact's Hermes carries none
(no `napi_*` symbol and no `js_native_api.h` in its pinned bundle). `hermes-napi/` gives it to them with no change
to Hermes: Meta's Node-API implementation for Hermes, ported to the release Exact pins and linked against the
pinned bundle's own VM, which passes upstream's 1056 unit tests on macOS and x86_64 Linux, and 1053 on Windows, where
the three that load an addon DLL are not built (`scripts/build-hermes-napi.mjs`).

On those hosts native code reaches Exact through one door, the app's native slot: the one package among its direct
dependencies whose `exact.json` declares `native`, a Rust `NativeModule` beside a prebuilt library pinned by
SHA-256. An app has one, so `nsx.mjs build <app> --target linux` (`scripts/nsx-desktop.mjs`) generates one package
that carries all of NativeScript: the app's `modules/linux/native.ts` and every NativeScript package's
`linux/native.ts` in one bytecode, a shim that routes `native.call` and `native.later` to them (a package by
`"nsx:package": <name>`), and the library (`desktop/nsx_desktop.h`), whose VM runs on a thread of its own with a
Node-API env over it, where a NativeScript runtime attaches (`nsx_napi_attach`). That thread's loop also gives a
module `setTimeout`, `setInterval` and their clears, with the ordering, nesting clamp and interval anchoring of
NativeScript's Android runtime timers: each callback a turn of its own under the 100 ms budget, microtasks drained
after it (`desktop/globals.d.ts` declares them). Apple and Android modules have none, and take time from
`session.after`.

On Linux that runtime is triniwiz/linux-runtime's C interop (`desktop/linux/`), built with no engine of its own
against the library's Node-API, with metadata for libc and GLib (GLib, GObject, GIO: 11,882 declarations, 0.78 MB)
built into `libnsx.so`, so only a new native build replaces it, as with the module's bytecode; Exact's over-the-air
updates carry Contract, assets and `app.ts`. A release build keeps only the metadata the bundle names, as on Apple
(3.6 KB for the seam test's module), and `nsx.mjs check --target linux` type-checks a module against the typings
generated with it. `scripts/build-linux-runtime.mjs` builds it on Linux, with the runtime's
own metadata generator against the distribution's LLVM 17. Two patches to the runtime (`patches/linux-runtime-*`,
applied by `scripts/setup.sh` to the pinned clone): this Hermes refuses the Proxy the runtime puts in the global
object's prototype chain (the global's prototype is immutable), so a C name becomes a global through an accessor,
resolved on first read, for each identifier the bundle contains that the metadata declares; and an entry point for a
host that embeds the engine. GLib's callbacks (GIO's async results, C calling back from its own threads) are
dispatched on the JS thread whenever a thread of the library, polling the JS thread's GMainContext, sees it wake.

Windows is development only. Exact links a package's `native.library` only for Apple and Linux targets, so
`--target windows` declares none: the shim loads `nsx.dll` on its first request, from beside the executable, else
from where the build wrote it, and the build runs the app's `bun exact.mjs windows` and puts `nsx.dll` beside the
executable in `dist-windows/`. Nothing carries it into a release, so `--release` is refused, and the shim does not
compile for `EXACT_UPDATE_TRUST=production`. A release waits for Exact to link a package's library on Windows.

On Windows that runtime is NativeScript/windows's own (`desktop/windows`): its Node-API engine, the code behind
`@nativescript/windows-napi`, built as a static library that `nsx.dll` links (`scripts/build-ns-windows.mjs`, from a
pinned clone with three patches, `patches/ns-windows-*`) and attached to the library's env, not to Microsoft's
`hermes.dll`. A module gets the globals NativeScript's Windows hosts give an app: `Windows`, the whole Windows Runtime
from the system's own metadata (nothing generated or shipped), and `NSWinRT`, with `toPromise` and `win32`, which
calls any DLL export typed at the call. The runtime makes the JS thread a single-threaded COM apartment with a
DispatcherQueue, so on Windows the library's loop dispatches that thread's window messages, each batch a turn; that
is how WinRT's completions and delegates invoked on other threads reach JavaScript. The runtime's own JavaScript is
compiled to bytecode at build time with the pinned `hermesc`, so attaching costs about 2 ms, and its crash filter
hands every exception to the one a host installed before it. It adds 1.6 MB to `nsx.dll` (3.6 to 5.2 MB).

On Android, Windows and Linux, Exact paints its own pixels, so a module there reaches the platform's APIs (calls,
laters, data, devices) rather than placing the platform's views in Exact's layout, as `modules/apple` views do. Exact
admits a native library per target for that package (`exact.json` `native.library`), which is where a NativeScript
runtime for those hosts ships. One TypeScript module per platform
(`native.android.ts`, `native.windows.ts`, `native.linux.ts`, beside `native.ios.ts` and `native.macos.ts`) then
gives an app the same reach on every target Exact builds, with the checker, the live loop and the session's clock
as `docs/native-in-typescript.md` describes them for Apple.

## Why

- **Reach:** any Objective-C API, including ones no Exact package wraps, such as MapKit's local search in
  `packages/local-search`.
- **The loop:** a saved edit runs on the device 0.26 s later on the Mac, 0.24 to 0.39 s on the iOS Simulator and
  0.43 to 0.47 s on an iPhone over Wi-Fi, with the app's state kept. The same edit in a Swift module took 12.6 to
  13.4 s to reach the simulator's screen, relaunched (`docs/the-case.md`).
- **Mistakes are refused:** `nsx.mjs check` type-checks against the whole SDK in under a second, reports in
  `contract build --json`'s shape, and names the SDK's nearest member for a misremembered one, so a hallucinated
  selector is a refusal with its fix, not `undefined` at run time.
- **The cost:** first pixel unchanged on an iPhone, the module ready about 45 ms later than a Swift one. A release
  build keeps only the SDK metadata its bundle names (Atlas: 432 KB of iOS's 4.5 MB), and on the Mac NativeScript
  then starts in 3.5 to 4.6 ms and adds 2.4 to 2.6 MB; its modules library is 3.9 MB stripped, 1.0 MB compressed.
  A call costs more than Swift's: about 1.3 µs for an Objective-C property where Swift takes 0.27 µs
  (`docs/the-case.md`).
- **Tokens:** in a small A/B, agents writing TypeScript used 13% fewer tokens and 24% less time than agents
  writing Swift (`docs/ab-results.md`). Two runs each, so treat it as a direction.

## Run it

You need macOS, Xcode, Rust, CMake and Bun 1.4.2. `scripts/setup.sh` fetches the pinned Exact and NativeScript
sources and builds NativeScript's metadata generators and symbol analyzer from them into `.gen/metadata-tools`
(about a minute; `NSX_METADATA_TOOLS` names another build of them).

```sh
scripts/setup.sh                          # pinned Exact and NativeScript, patched; the metadata tools
cd apps/nslab
bun ../../scripts/nsx.mjs build .         # the bridge, the module's bytecode, NSExact.xcframework
bun exact.mjs ios --run                   # Exact's own build, on a simulator
bun ../../scripts/nsx.mjs js .            # after an edit to native.ts: checked and reloaded
```

`docs/native-in-typescript.md` is the recipe an agent reads. `docs/next-steps.md` is what is left.

## On a Mac, Linux or Windows without this checkout

ns-edge's Exact host is a prebuilt development app whose `app.contract`, `app.ts` and `native.ts` are edited
elsewhere: a sidecar compiles them on the machine the app runs on and the app reloads what it writes.

- **The kit.** `bun scripts/kit.mjs`, run on the kind of machine the kit is for (an Apple Silicon Mac, Linux x64 or
  Windows x64), packs what the sidecar compiles with: Exact's `exact-js-bake` and what it reads at run time (Exact's
  bake scripts, TypeScript 7 and Rolldown for that platform, Exact's filesystem helper), Hermes's compiler, Bun, and
  the nsx scripts' `js` step, with their licences. On the Mac that is `nsx.mjs` (macOS, iOS Simulator) and
  `nsx-android.mjs`; on Linux and Windows, `nsx.mjs` handing `--target linux|windows` to `nsx-desktop.mjs`, for
  `js --no-check --out <file>` and `js --eval <file.js> --out <file>`. `kit.json` names its platform, files and the
  environment to run them with. Before it finishes, `kit.mjs` unpacks the kit elsewhere, links the fixed path to it,
  bakes an app with it and runs each `js` step for that machine's targets.
- **The fixed path.** `exact-js-bake` reads its scripts, `node_modules` and `hermesc` at the absolute paths it was
  compiled with. So, with no patch to Exact, `kit.mjs` compiles it from a copy of Exact at a fixed path, and whoever
  unpacks the kit makes that path a link to it: a symlink at `/private/tmp/ns-edge-exact-kit-<id>` on the Mac and
  `/tmp/ns-edge-exact-kit-<id>` on Linux, a directory junction (no privilege needed) at
  `C:\ProgramData\ns-edge\exact-kit-<id>` on Windows, whose archive holds no symlinks. `<id>` is a digest of the
  machine kind, the Exact commit, the Hermes bundle, Bun's version and the shipped scripts, so two kits never share
  it.

  | Kit | Packed | Unpacked | Cold build |
  |---|---|---|---|
  | darwin-arm64 | 57 MB | 145 MB | about 2 min |
  | linux-x64 | 86 MB | 214 MB | about 50 min on a busy laptop |
  | win32-x64 | 81 MB | 190 MB | about 30 min on a busy laptop, from a Visual Studio x64 developer prompt; it carries the Visual C++ runtime DLLs (Microsoft's redistributable files) beside its executables |

- **The app's side.** A development build takes `NSX_DEV_PATH=<file>` in place of the path built into it, and
  `nsx.mjs js <app> --out <file>` writes the bytecode there, as a new file renamed over the old.
  `nsx_eval` (`bridge/nsx.h`) runs Hermes bytecode in the module's VM, for an agent's `runOnDevice`. Both work in
  development builds only.

## Development bytecode

A development build runs new bytecode of its NativeScript modules in the same VM while the app runs, with Exact's
state and the module's clients kept, so a prebuilt development app takes edits a compiler elsewhere makes. Each
reload logs `reloaded native.ts` and announces `nsx:reload`.

| Platform | Where the bytecode comes from | Written by | Refused |
|---|---|---|---|
| macOS, iOS Simulator | the build's own `native.hbc`, or `NSX_DEV_PATH=<file>`, polled | `nsx.mjs js <app> [--out <file>]`, `--watch` | builds stamped `release` or `archive` |
| iPhone | `nsx.mjs js --serve`, long-polled, signed with the build's key | `nsx.mjs js <app> --target ios --serve` | the same |
| Linux, Windows | `NSX_DEV_PATH=<file>`, read when NativeScript starts and polled; without it, `nsx/native.hbc` beside an http `EXACT_DEV_PLAN` URL, long-polled | `nsx.mjs js <app> --target linux\|windows --out <file>`, or served there | `nsx.mjs build --release` (none of it in the library or shim), and a shim Exact compiles with production trust |
| Android | `nsx/native.hbc` beside Exact's development plan URL (`EXACT_DEV_PLAN`, which only an adb launch of a development APK selects), long-polled | `nsx.mjs js <app> --target android --out <file>`, served there | a production APK (`dev.exact.development` false), or a bundle built with production trust or `--release` |

A file is replaced by renaming a new one over it. Bytecode that does not run is reported and the bundle before it
stays. The long poll, the same on Android, Linux and Windows, is `GET <url>?after=<SHA-256 of the bytecode last
received>`: 200 with other bytecode, or 204 (or 304) when there is none after a hold. Android sends http over a
socket of its own, which its cleartext policy does not govern, as Exact's own transport does; the desktop library
fetches http only. Trust is the transport's: on Android only an adb launch selects a development plan, as for Exact
itself. A production APK carrying a development bundle cannot be exercised from adb, since Exact sets no
`EXACT_DEV_PLAN` there; the bundle's own refusal is checked with a development APK.

A development Android build describes all of android.jar, the app's locked libraries and Exact's host classes, and
keeps every class whole and by name, so reloaded code reaches classes the built bundle never named; release builds
keep the filtered metadata and keep rules. That costs nsdroid's development APK 5.9 MB (50.2 to 56.1 MB) and its
first attach after install 14 ms (22 to 36 ms; later launches 9 to 12 ms).

`nsx_eval`, an agent's `runOnDevice`, runs Hermes bytecode in the module's VM and answers JSON (`{"value"}`,
`{"error"}`, or `{"pending":<n>}` for `nsx_eval_poll`), only while development bytecode is followed; release builds
compile it out or refuse it. The VM compiles no source: compile the snippet with the pinned hermesc and
`-emit-async-break-check` (`nsx.mjs js <app> --target linux|windows --eval <file.js> --out <file>` does, naming
its identifiers to the Linux runtime first). Apple: `nsx_eval` in bridge/nsx.h; Linux and Windows: the same pair in
desktop/nsx_desktop.h, which an embedder's companion reaches as the shim's `eval_bytecode` (`nsx.mjs build --target
linux|windows --companion <file.rs>` adds a Rust module to a development build's shim and starts it with the module); Android: `org.nativescript.exact.Host.eval(byte[])` and `evalPoll(long)` on the main thread
(`android/eval-probe` calls them in the app's process). `desktop/test/run.mjs` and `android/dev-bytecode-test.mjs`
check the reload by file and URL, eval, and each refusal.

## Layout

| Path | What |
|---|---|
| `bridge/` | The C seam (`nsx.mm`), the JavaScript runtime (`runtime.ts`), and the Swift adapters for an app module and a package |
| `scripts/nsx.mjs` | `check`, `js`, `build`, `package` |
| `scripts/nsx-desktop.mjs` | `build --target linux\|windows`: the generated package that carries NativeScript onto Exact's Linux host, and Windows for development |
| `scripts/build-ns-windows.mjs` | NativeScript's Windows runtime (`desktop/windows`) as the static library `nsx.dll` links, from the NativeScript/windows commit `desktop/windows/pin.json` names |
| `desktop/` | The painted hosts' seam (`nsx_desktop.h`, `nsx_desktop.cc`), the shim template, and the seam test (`test/run.mjs`) |
| `desktop/linux/` | NativeScript's Linux runtime on the library's Node-API env; `scripts/build-linux-runtime.mjs` builds it and its metadata |
| `hermes-napi/` | Node-API on the Hermes Exact pins, from Meta's; `scripts/build-hermes-napi.mjs` builds and tests it |
| `scripts/kit.mjs` | The compiler kit for a Mac, Linux or Windows without this checkout; `scripts/kit-licenses/` holds the licence texts no shipped file carries |
| `scripts/sessions-ios.mjs` | Two sessions of `apps/nslab` in Exact's sample host: apart, then one destroyed under the other |
| `packages/local-search` | A package implemented in TypeScript |
| `packages/haptic-pattern` | A custom CoreHaptics pattern, which no Exact package plays; `apps/nslab` uses it |
| `apps/atlas` | The demo, on iPhone and Mac: a 3D MapKit flyover, NaturalLanguage, haptics; shared and platform files (`docs/demo.md`) |
| `apps/nsmac` | A macOS module in TypeScript: a call, a later, an `NSSlider` view |
| `apps/nslab` | An app module in TypeScript: a call, a later, a native view, a hatch, diagnostics |
| `apps/mixed` | A Swift app module beside the TypeScript package |
| `apps/ab-*` | The A/B's four apps, as the agents left them except the `declare` lines the checker now refuses; `ab-ns-1` and `ab-swift-1` are the device comparison |
| `spike/` | The bridge on macOS outside any app, in its own VM and under Exact's hardening |
| `patches/` | NativeScript patches |

## License

[MIT](LICENSE), except `hermes-napi/`, Meta's and Node.js's code under their own MIT notices, and `patches/`, which
modify Apache-2.0 [NativeScript runtimes](https://github.com/NativeScript/runtimes) sources and are
[Apache-2.0](LICENSE-APACHE); `patches/ns-windows-*` modify MIT
[NativeScript/windows](https://github.com/NativeScript/windows) sources and are MIT.
