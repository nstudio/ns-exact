# Linux and Windows

On Linux x86_64 and Windows x64, Exact runs its painted hosts: `app.ts` on Hermes, pixels drawn by Exact itself.
A NativeScript module there reaches the platform's APIs (calls, laters, data, devices), not its views: the painted
hosts place no native views, and the library has no view entry points.

## Node-API on Exact's Hermes

NativeScript's Linux and Windows runtimes bind through Node-API, and Exact's Hermes carries none (no `napi_*` symbol
and no `js_native_api.h` in its pinned bundle). `hermes-napi/` gives it to them with no change to Hermes: Meta's
Node-API implementation for Hermes (facebook/hermes static_h `10a40b5f`), ported to the release Exact pins
(`d412d3bd`) and linked against the pinned bundle's own VM. It passes upstream's 1056 unit tests on macOS and x86_64
Linux, and 1053 on Windows, where the three that load an addon DLL are not built. `scripts/build-hermes-napi.mjs`
builds and tests it on each kind of machine, and checks that a `hermesc` built from the source writes the bundle
`hermesc`'s bytes.

## The nsx library and the shim

Native code reaches Exact's painted hosts through one door, the app's native slot: the one package among its direct
dependencies whose `exact.json` declares `native`, a Rust `NativeModule` beside a prebuilt library pinned by SHA-256.
An app has one, so `nsx.mjs build <app> --target linux|windows` (`scripts/nsx-desktop.mjs`) generates one package,
per app, that carries all of NativeScript:

- one bytecode of `bridge/runtime.ts`, the app's `modules/linux/native.ts` (Windows reads `modules/windows` first)
  and every NativeScript package's `linux/native.ts`;
- a Rust shim (`desktop/shim/lib.rs`) that routes `native.call` and `native.later` to them (a package by
  `"nsx:package": <name>`);
- the library (`desktop/nsx_desktop.h`), `libnsx.so` or `nsx.dll`, exporting only `nsx_*` and Node-API. Its VM runs
  on a JS thread of its own with a Node-API env over it, where a NativeScript runtime attaches (`nsx_napi_attach`).
  Every entry point may be called from any thread.

**Timers.** The JS thread's loop gives a module `setTimeout`, `setInterval` and their clears, with the semantics of
NativeScript's Android runtime timers: due order, then creation order; each callback a turn of its own under the
100 ms budget, microtasks drained after it; 4 ms from the fifth nested level; intervals anchored to their start
(`desktop/globals.d.ts`). Apple and Android modules have none, and take time from `session.after`.

**The checker.** `nsx.mjs check --target linux|windows` type-checks modules against the typings generated with the
runtime the library carries, in `contract build --json`'s shape (about 0.2 s on Linux, 0.4 s on Windows). On the Mac,
whose library carries no runtime, it is skipped.

## Linux

The runtime is triniwiz/linux-runtime's C interop (`desktop/linux/`), built with no engine of its own against the
library's Node-API, at `a7fe653` with no patch. That commit carries what this host needs:

- C names as globals through accessors, resolved on first read, for each identifier the bundle contains that the
  metadata declares, a struct or union's C tag included (`_GList` beside `GList`), since this Hermes refuses the
  Proxy the runtime otherwise puts in the global object's prototype chain (triniwiz/linux-runtime#47);
- an entry point for a host that embeds the engine (#48);
- typings TypeScript parses and that match what the runtime marshals: fixed-size C arrays as arrays, a struct or
  union pointer parameter that also takes the struct, reserved words renamed (#49).

Metadata for libc and GLib (GLib, GObject, GIO: 11,882 declarations, 0.78 MB) is built into each app's `libnsx.so`
(`nsx_linux_metadata`), so only a new native build replaces it. A release keeps only what the bundle names, as on
Apple (`ns-metadata-symbols`, then the runtime's `ns-metadata-filter`, refused when dynamic global access defeats it):
the seam test's 783,429 bytes become 3,623, and `libnsx.so` 9.4 to 8.6 MB stripped (3.9 to 3.65 MB zipped).

GLib callbacks (GIO's async results, C calling back from its own threads) reach the JS thread: a poll thread watches
the JS thread's GMainContext and has the JS thread dispatch it as a Node-API turn. Nothing initializes GTK.
`libnsx.so` needs `libglib-2.0.so.0` and `libgobject-2.0.so.0` (GLib 2.72 or later) and the system's `libtinfo.so.6`.

`scripts/build-linux-runtime.mjs` builds the runtime, its metadata and typings on Linux, with the runtime's own
metadata generator against the distribution's LLVM 17. It has been built and run on Ubuntu 24.04 (WSL2), whose glibc
is 2.39: what is built there, the library and ns-edge's Linux kit and player, needs glibc 2.39 or later where it runs.

## Windows

The runtime is NativeScript/windows's own (`desktop/windows`): its Node-API engine, the code behind
`@nativescript/windows-napi`, built as a static library that `nsx.dll` links (`scripts/build-ns-windows.mjs`, from
the commit `desktop/windows/pin.json` names, `e7c234e`). That commit compiles the runtime's JavaScript helpers with
`napi_run_script` when eval is off, as it is in this VM (NativeScript/windows#89), and its unhandled-exception filter
calls the one it replaced first, whose verdict stands (#90). One patch remains:

- `ns-windows-precompiled-functions`: the runtime's own JavaScript runs from bytecode the pinned `hermesc` compiles at
  build time, so attaching costs about 2 ms instead of 28. Not offered upstream yet, so it stays.

A module gets the globals NativeScript's Windows hosts give an app: `Windows`, the whole Windows Runtime from the
system's own metadata (nothing generated or shipped), and `NSWinRT`, with `toPromise` and `win32`, which calls any
DLL export typed at the call. The runtime makes the JS thread a single-threaded COM apartment with a DispatcherQueue,
so the library's loop dispatches that thread's window messages, each batch a turn: that is how WinRT's completions
and delegates reach JavaScript. Not included: the runtime's WebSocket and module loader, which its own event loop
drives. The runtime adds 1.6 MB to `nsx.dll` (3.6 to 5.2 MB).

**Development only.** Exact links a package's `native.library` only for Apple and Linux targets (its `libraryFor`
refuses the rest), so `--target windows` declares none. As a development workaround the shim loads `nsx.dll` on its
first request, from beside the executable or else from where the build wrote it, and the build runs the app's
`bun exact.mjs windows` and puts `nsx.dll` beside the executable in `dist-windows/`. Nothing carries it into a
release: `--release` is refused, and the shim does not compile under `EXACT_UPDATE_TRUST=production`. A release
waits for Exact to link a package's library on Windows.

Exact's Windows host follows a development plan in place, as the Linux host does (since Exact `c8ae884`,
expo/exact#4372): a Contract or `app.ts` change applies with Exact's state kept, and `native.ts` reloads in place.

## Build and check

On x86_64 Linux, with the `vendor/` checkouts `scripts/setup.sh` makes (Exact, linux-runtime, and
NativeScript/runtimes for the symbol analyzer) and LLVM 17 (`llvm-17-dev libclang-17-dev lld libzstd-dev
libncurses-dev`):

```sh
bun scripts/build-hermes-napi.mjs        # Node-API on the pinned Hermes, and its unit tests
bun scripts/build-linux-runtime.mjs      # NativeScript's Linux runtime, metadata and typings
bun desktop/test/run.mjs                 # the seam test through Exact's Linux host; --release for a release build
```

On Windows x64, from a Visual Studio x64 developer prompt:

```sh
bun scripts/build-hermes-napi.mjs
bun scripts/build-ns-windows.mjs
bun desktop/test/run.mjs --target windows
```

Run it in the signed-in desktop session. From an ssh session the host's waits round up to Windows' 15.6 ms tick, so
the nested-timers check fails there.

On a Mac, `bun desktop/test/run.mjs` builds Exact's Linux host for the Mac and drives the seam alone, with no
NativeScript runtime attached.

The seam test (`desktop/test/run.mjs`) drives the host headless through the generated package: no runtime before the
first call; a sync call in budget and one past it refused; a later settled from a worker thread; bytecode, not
source; a package through the same shim; timers; the reload by file and by URL; `nsx_eval`; on Linux libc, GLib and
GIO calls, a GIO async read and a GLib thread's callback; on Windows Win32 and WinRT calls, an awaited WinRT
operation, the runtime's JavaScript from bytecode and the chained crash filter. Last run (Exact `c8ae884`): 22 checks on
x86_64 Linux (WSL2 Ubuntu 24.04), 18 with `--release`; 24 on Windows 11 x64.

## Not yet

- aarch64 Linux and Windows arm64: untested. `build-hermes-napi.mjs` takes `aarch64-unknown-linux-gnu`.
- Linux modules beyond libc and GLib (D-Bus is in GIO; libnotify, libsecret).
- A package reached from Contract by name, as on Apple, needs a Rust adapter per package forwarding to the library.
- Windows releases wait on Exact (above).
- Linking the VM into a shared object needs ICU's `putil` recompiled `-fPIC` and the system's `libtinfo.so.6`, since
  the bundle's Linux archives are built `-fPIE`; Exact's Hermes bundles built `-fPIC` would remove both.
