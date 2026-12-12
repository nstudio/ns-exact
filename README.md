# NativeScript in Exact

**Write an [Exact](https://github.com/expo/exact) app's native code in TypeScript, calling the platform's own APIs
directly (UIKit and AppKit, Java and Kotlin, libc and GLib, Win32 and the Windows Runtime), with no Swift, Kotlin or
Rust and no native rebuild per edit.**

Exact's ~60 packages cover the common platform APIs. This reaches the rest: an app's own native module, or a
package, is a TypeScript file run by [NativeScript](https://nativescript.org) on a Hermes of its own, the build
Exact pins, so one `hermesc` serves both (`docs/shared-hermes.md`).

> Experimental. Not an official Exact or NativeScript release. Pinned to Exact
> [`9f23fa53`](https://github.com/expo/exact/commit/9f23fa5326898560f79152b344b2b4a7319a9878) and its Hermes,
> `hermes-vanilla-d412d3bd8512-v7` from [expo/ibex2](https://github.com/expo/ibex2) (bytecode version 99).

## Platforms

| Platform | NativeScript runtime | TypeScript reaches | Verified | Not yet |
|---|---|---|---|---|
| iOS, macOS | [NativeScript/runtimes](https://github.com/NativeScript/runtimes) `ffi/objc`, over JSI | Every Objective-C API: UIKit, AppKit, MapKit, CoreHaptics, a vendor's SDK; native views and hatches | iOS Simulator, macOS, development and release; an iPhone 16 Pro on an earlier Exact pin | iOS 26.4 and macOS 26.0 minimum (the bundled libffi); the iPhone not yet re-run on this pin |
| Android | NativeScript/runtimes `runtime/android/jsi` and `ffi/jni/jsi`, an AAR with its own Hermes | Every Java and Kotlin API on the app's classpath, through JNI; native views | arm64 emulator: development and full-R8 production APKs, the dev loop, eval | arm64-v8a only; the AAR on Maven Central; hatches |
| Linux x86_64 | [triniwiz/linux-runtime](https://github.com/triniwiz/linux-runtime), over Node-API | C libraries from their headers: libc, GLib, GObject, GIO | WSL2 Ubuntu 24.04, development and release | aarch64; GTK and other libraries; no native views on Exact's painted host |
| Windows x64 | [NativeScript/windows](https://github.com/NativeScript/windows), over Node-API | Win32 (any DLL export) and the Windows Runtime | Windows 11 x64, development builds | Releases, which wait for Exact to link a package library on Windows; arm64; no native views |

Every platform: no patches to Exact, no JavaScript before first pixel, a type checker against the platform's
generated typings, development bytecode reloaded in the same VM, and `nsx_eval` for an agent's `runOnDevice`.

## Quick start

You need macOS, Xcode, Rust, CMake and Bun 1.4.2. `scripts/setup.sh` fetches the pinned Exact and NativeScript
sources, applies the patches, downloads the Android Hermes bundle Exact pins, and builds NativeScript's metadata
generators and symbol analyzer into `.gen/metadata-tools` (about a minute; `NSX_METADATA_TOOLS` names another build).

```sh
scripts/setup.sh
cd apps/nslab
bun ../../scripts/nsx.mjs build .         # the bridge, the module's bytecode, NSExact.xcframework
bun exact.mjs ios --run                   # Exact's own build, on a simulator
bun ../../scripts/nsx.mjs js .            # after an edit to native.ts: checked and reloaded
```

`--target macos` builds for the Mac, `--target ios` for an iPhone (`js --target ios --serve` feeds it edits).
Android, Linux and Windows have their own prerequisites and steps: `docs/android.md` and `docs/desktop.md`.
`docs/native-in-typescript.md` is the recipe an agent reads.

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

The same module on other platforms is `modules/android/native.ts`, `modules/linux/native.ts` or
`modules/windows/native.ts`; a package's are `apple/native.ts`, `android/native.ts`, `linux/native.ts` or
`windows/native.ts`. Contract calls a package directly, beside a Swift module (`apps/mixed`):

```contract
use searchNearby, PlaceResult from "@ns-exact/local-search"
```

## The boundaries

What this does not change, so Exact's guarantees hold:

- **No JavaScript runs before first pixel.** NativeScript starts after it: on Apple when Exact loads native
  modules, elsewhere at the module's first call, later or view.
- **`app.ts` is untouched.** Its VM stays hardened and deterministic. NativeScript has a VM of its own, because
  Exact's hardening breaks NativeScript (`spike/build.sh` shows both), and because a production Exact executable
  exports no Hermes to share.
- **The same trust as Swift.** A TypeScript module sits where a Swift or Kotlin module sits and has the same reach.
  It enforces its own grants, as a Swift module does.
- **No code over the air.** Exact's signed updates carry plans and assets, not modules. A release build runs only
  the bytecode built into it: no reloads, no `NSX_DEV_PATH`, no `nsx_eval`, on every platform, and a build under
  `EXACT_UPDATE_TRUST=production` refuses development code (`docs/dev-loop.md`).
- **No patches to Exact.** Each platform uses a door Exact already has: `modules/apple/*.xcframework`, a Maven
  dependency and a Kotlin `ExactModule` or `ExactExtension`, or the app's Rust native slot. NativeScript takes
  small patches (below).

## How it works

**Apple** (`docs/shared-hermes.md`). `nsx.mjs build` links the module's own Hermes (the full VM in a development
build, the lean bytecode-only VM in a release), JSI, the NativeScript bridge and the seam (`bridge/nsx.mm`) into
one object exporting only `nsx_*`, inside the `NSExact.xcframework` Exact links. The modules library is linked with
`-Xlinker -dead_strip`, without which unused Hermes code fails Exact's iOS privacy-manifest check. A release keeps
only the SDK metadata its bundle names. A development build reloads bytecode from its `native.hbc`, from
`NSX_DEV_PATH=<file>`, or on an iPhone from `nsx.mjs js --serve`.

**Android** (`docs/android.md`). The runtime and its Hermes ship as an AAR, `org.nativescript.exact:runtime`, which
packages name by Maven coordinates; until it is on Maven Central, `scripts/maven-dev.mjs` serves it from a localhost
HTTPS repository. Kotlin adapters (an `ExactModule` for the app, an `ExactExtension` per package) start it lazily.
What JavaScript can name is metadata generated at build time from the app's release classpath, carried in generated
Kotlin with `NSExactNames`, whose fields the AAR's `-if` keep rules turn into R8 keeps. A development build describes
the whole classpath. Development bytecode comes by URL beside `EXACT_DEV_PLAN`, which only an adb launch of Exact's
DevLoop selects; `Host.eval` is `nsx_eval`. A `call` the main thread can't run (Exact holds it) is refused at once and
asked again through `nsx:reload`.

**Linux and Windows** (`docs/desktop.md`). The `nsx` library (`libnsx.so`, `nsx.dll`) runs the module's Hermes on a
JS thread of its own with Node-API over it, from Meta's Node-API for Hermes ported to the pinned release with no
change to Hermes (`hermes-napi/`). NativeScript's Linux or Windows runtime attaches to that env. A per-app generated
package fills the app's one native slot with a Rust shim that routes calls to every NativeScript module. The library
gives modules timers; development bytecode comes by file or URL; `nsx_eval` runs snippets; `nsx check` types modules
against typings generated with the runtime. A Linux release keeps only the metadata the bundle names. Linux builds
come from Ubuntu 24.04 and need glibc 2.39 or later. Windows is development only: Exact links a package's
`native.library` only for Apple and Linux targets, so the shim loads `nsx.dll` itself until Exact does.

**Development** (`docs/dev-loop.md`). Each platform's development build reloads new bytecode in the same VM with
Exact's state kept, and answers `nsx_eval`. `scripts/kit.mjs` packs the compiler kit ns-edge's prebuilt players use,
one per kind of machine: darwin-arm64, linux-x64 and win32-x64.

## Patches

Applied to pinned checkouts by `scripts/setup.sh` (Windows: `scripts/build-ns-windows.mjs`). Exact and Hermes take
none.

| Patch | For | What | Upstream |
|---|---|---|---|
| `ns-lean-globals` | NativeScript/runtimes, Apple | The SDK globals' installer runs from bytecode, since the lean VM takes no source | Not offered |
| `ns-objc-extend-types` | NativeScript/runtimes, Apple | `.extend()` typings keep the added methods | Not offered |
| `ns-runtimes-metadata-filter` | NativeScript/runtimes `3549e19` metadata generator | Filters a release's metadata to what the bundle names, keeping the categories of the classes it keeps | Not offered |
| `ns-android-host-signals`, `-microtasks`, `-exits` | NativeScript/runtimes, Android | A guest runtime leaves crash signals to the app, drains its own microtasks, never exits the process | Not offered |
| `linux-runtime-lazy-globals` | triniwiz/linux-runtime `85cb623` | C names as lazy accessor globals, since this Hermes refuses a Proxy in the global's prototype chain | Merged, triniwiz/linux-runtime#47 |
| `linux-runtime-embed` | triniwiz/linux-runtime | An entry point for a host that embeds the engine | Merged, triniwiz/linux-runtime#48 |
| `ns-windows-compile-without-eval` | NativeScript/windows `921f0f6` | Helpers compiled with `napi_run_script`, since eval is off | Merged, NativeScript/windows#89 |
| `ns-windows-chain-crash-filter` | NativeScript/windows | The crash filter calls the one it replaced first | Merged, NativeScript/windows#90 |
| `ns-windows-precompiled-functions` | NativeScript/windows | The runtime's JavaScript from build-time bytecode | Not offered |

The linux-runtime and windows pins predate the merges; moving them retires those four patches.

## Why

- **Reach:** any platform API, including ones no Exact package wraps, such as MapKit's local search in
  `packages/local-search`.
- **The loop:** a saved edit runs on the device 0.26 s later on the Mac, 0.24 to 0.39 s on the iOS Simulator and
  0.43 to 0.47 s on an iPhone over Wi-Fi, with the app's state kept. The same edit in a Swift module took 12.6 to
  13.4 s to reach the simulator's screen, relaunched (`docs/the-case.md`).
- **Mistakes are refused:** `nsx.mjs check` type-checks against the whole SDK in under a second, reports in
  `contract build --json`'s shape, and names the SDK's nearest member for a misremembered one, so a hallucinated
  selector is a refusal with its fix, not `undefined` at run time.
- **The cost:** first pixel unchanged on an iPhone, the module ready about 45 ms later than a Swift one. A release
  build keeps only the SDK metadata its bundle names (Atlas: 432 KB of iOS's 4.5 MB). The module's own Hermes adds
  about 1.5 MB to an Apple release. A call costs more than Swift's: about 1.3 µs for an Objective-C property where
  Swift takes 0.27 µs (`docs/the-case.md`, measured on an earlier Exact pin).
- **Tokens:** in a small A/B, agents writing TypeScript used 13% fewer tokens and 24% less time than agents
  writing Swift (`docs/ab-results.md`). Two runs each, so treat it as a direction.

## How it is verified

| What | Where |
|---|---|
| Apple apps on the iOS Simulator and macOS, development and release | `apps/nslab`, `apps/atlas`, `apps/nsmac`, `apps/mixed` |
| Two sessions on one VM, one destroyed under the other | `scripts/sessions-ios.mjs` |
| The Android AAR on a device, on its own | `android/runtime-test` |
| An Exact Android app in development and full-R8 production APKs | `apps/nsdroid` with `packages/device-probe` |
| Android development bytecode, `Host.eval`, and the refusals | `android/dev-bytecode-test.mjs` with `android/eval-probe` |
| Node-API on the pinned Hermes: upstream's 1056 unit tests (1053 on Windows) | `scripts/build-hermes-napi.mjs` |
| The painted hosts' seam, runtimes, timers, reloads, eval, release refusals | `desktop/test/run.mjs` (Linux, Windows, and the seam alone on a Mac) |
| Each compiler kit bakes an app and runs its `js` steps before it is packed | `scripts/kit.mjs` |

What is open: `docs/next-steps.md`.

## Layout

| Path | What |
|---|---|
| `bridge/` | The Apple seam (`nsx.mm`), the JavaScript runtime every platform shares (`runtime.ts`), and the Swift adapters for an app module and a package |
| `android/` | The runtime AAR (`runtime/`), its metadata generator, the Kotlin adapters (`exact/`), `runtime-test/`, `eval-probe/` and `dev-bytecode-test.mjs` |
| `desktop/` | The painted hosts' library (`nsx_desktop.h`, `nsx_desktop.cc`), the shim template, the Linux (`linux/`) and Windows (`windows/`) runtime glue, and the seam test (`test/run.mjs`) |
| `hermes-napi/` | Node-API on the Hermes Exact pins, from Meta's |
| `scripts/nsx.mjs` | `check`, `js`, `build`, `package`; hands `--target android` to `nsx-android.mjs` and `--target linux\|windows` to `nsx-desktop.mjs` |
| `scripts/setup.sh` | The pinned sources, patched, the Android Hermes and the metadata tools |
| `scripts/maven-dev.mjs` | The runtime AAR's localhost HTTPS Maven repository |
| `scripts/build-*.mjs` | `hermes-napi/`, the Linux runtime and the Windows runtime, each on its own kind of machine |
| `scripts/kit.mjs` | The compiler kit for a machine without this checkout; `scripts/kit-licenses/` holds the licence texts no shipped file carries |
| `scripts/sessions-ios.mjs` | Two sessions of `apps/nslab` in Exact's sample host |
| `packages/local-search` | A package implemented in TypeScript (MapKit) |
| `packages/haptic-pattern` | A custom CoreHaptics pattern, which no Exact package plays |
| `packages/device-probe` | A package's Android implementation in TypeScript: device facts and a level view |
| `apps/atlas` | The demo, on iPhone and Mac: a 3D MapKit flyover, NaturalLanguage, haptics (`docs/demo.md`) |
| `apps/nslab`, `apps/nsmac` | App modules in TypeScript on iOS and macOS: a call, a later, a native view, a hatch, diagnostics |
| `apps/nsdroid` | An app module in TypeScript on Android |
| `apps/mixed` | A Swift app module beside the TypeScript package |
| `apps/ab-*` | The A/B's four apps; `ab-ns-1` and `ab-swift-1` are the device comparison |
| `spike/` | The bridge on macOS outside any app, in its own VM and under Exact's hardening |
| `patches/` | NativeScript patches (above) |

## License

[MIT](LICENSE), except `hermes-napi/`, Meta's and Node.js's code under their own MIT notices, and `patches/`, which
modify Apache-2.0 [NativeScript runtimes](https://github.com/NativeScript/runtimes) sources and are
[Apache-2.0](LICENSE-APACHE); `patches/linux-runtime-*` and `patches/ns-windows-*` modify MIT
[triniwiz/linux-runtime](https://github.com/triniwiz/linux-runtime) and
[NativeScript/windows](https://github.com/NativeScript/windows) sources and are MIT.
