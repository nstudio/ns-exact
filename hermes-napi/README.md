# Node-API on the Hermes Exact pins

Meta's Node-API implementation for Hermes, ported to the Hermes release Exact pins, with no change to Hermes.
NativeScript's desktop runtimes (`@nativescript/windows-napi`, linux-runtime's `linux-napi`) bind through
Node-API, and the module's copy of Exact's Hermes carries none, so the module's library links this beside it
(`desktop/`, `scripts/nsx-desktop.mjs`).

| | |
|---|---|
| Upstream | [facebook/hermes](https://github.com/facebook/hermes) `static_h` at `10a40b5f1de81d007cba6afe567c4ba7a0b45f5d` (2026-07-01): `API/napi` → `napi/`, `unittests/napi` → `unittests/`, `include/hermes/napi` → `include/hermes/napi/` |
| Hermes it builds against | facebook/hermes `d412d3bd851278712c20cca25d094e32641a0465` (`hermes-v260318099.0.4`, bytecode 99), the source of Exact's `hermes-vanilla-d412d3bd8512-v7` bundles |
| License | MIT. Meta's sources keep their headers; the licence is `LICENSE`. The Node-API headers are Node.js's, MIT, `include/hermes/napi/LICENSE` |

It lives here, not in NativeScript/runtimes, because it is tied to one Hermes revision: the runtimes get Node-API
from their own Static Hermes builds.

## Build and test

```sh
bun scripts/build-hermes-napi.mjs                      # this machine's target
bun scripts/build-hermes-napi.mjs --target x86_64-unknown-linux-gnu   # on Linux x86_64
bun scripts/build-hermes-napi.mjs                      # on Windows, from a Visual Studio x64 developer prompt
```

It fetches facebook/hermes at the bundle receipt's `sourceCommit` (shallow, into `~/.cache/ns-exact/hermes-src`),
configures this directory with the bundle receipt's own CMake flags, builds `libhermesNapi`, `napi-smoke`,
`NapiTests` and Hermes's `hermesc`, and checks:

- `hermesc` built from the source compiles `bridge/runtime.ts`'s bundle, `smoke/smoke.js` and five of Hermes's own
  tests to the same bytes as the bundle's `hermesc`, so the VM headers `libhermesNapi` was compiled against are the
  ones the bundle's VM was built from;
- `napi-smoke` runs on the bundle's VM the way NativeScript embeds Hermes: JSI's `HermesRuntime`, an env over its
  VM runtime through the C entry points, bytecode from the pinned `hermesc`, microtasks drained through JSI, then
  the embedder's teardown;
- upstream's unit tests (all 1056, in under a second; 1053 on Windows, which builds no addon DLL for
  `NapiModuleLoadTest`) pass, linked against the bundle's `libhermesvm_a`.

`libhermesNapi` holds no VM: whatever links it links the bundle's. What a library links goes to
`~/.cache/ns-exact/hermes-napi/<triple>/out`, with a receipt naming the bundle and these sources' digest, and `link`:
the archives and system libraries that link the bundle's VM into a shared library, from the receipt's
`linkDirectives`. On Linux that is a copy of `libicuuc.a` whose `putil` is compiled `-fPIC` from the receipt's ICU
commit, and the system's `libtinfo.so.6` for the bundle's terminfo: both of the bundle's are `-fPIE`, and read
libc's data PC-relative, which a shared object cannot.

## What differs from upstream, and why

- **Built outside the Hermes tree** (`CMakeLists.txt`). It takes the Hermes directory's compile definitions and
  flags, since several (`HERMESVM_*`, `HERMES_ENABLE_DEBUGGER`) change VM object layout, and links the bundle's
  `libhermesvm_a`, never a VM built from the source.
- **The embedder owns the env.** This Hermes has no drain-jobs or shutdown callbacks for the env to hook, so:
  `hermes_napi_shutdown_env` before the Runtime is destroyed, `hermes_napi_delete_env` after, and
  `hermes_napi_drain_finalizers` after any JavaScript run outside Node-API (draining microtasks through JSI). The
  tests tear down through `destroyRuntimeAndEnv` (`unittests/NapiTestFixture.h`).
- **Per-object data in `NamedPropForUnitTestOnly`.** This Hermes has no `InternalPropertyNapiData`; that is the one
  named internal property the VM never reads or writes (`napi/hermes_napi_pin_compat.h`). Never run Hermes's own
  `InternalPropertiesTest` in a Runtime that has a Node-API env.
- **Weak references to primitives.** This Hermes's `WeakRefSlot` holds only objects and symbols: a weak reference
  to a string or BigInt sits in a `WeakRoot` the env marks from a custom weak-roots function, and one to any other
  primitive holds it while the reference lives (`napi/hermes_napi_impl.h`, `napi/hermes_napi_reference.cpp`).
- **`CallbackBuffer` and `StdStringBuffer`** are defined in `napi/hermes_napi_pin_compat.h`; this Hermes's
  `Buffer.h` predates them.
- **C entry points** (`c/hermes_napi_c.h`): `napi/hermes_napi.h` declares `hermes_napi_*` and `hermes_run_*` as C++,
  with default arguments, so Rust and C cannot link them. `hermes_napi_c_*` forward to them; `smoke/c_api.c`
  compiles the header as C.
- **One test's array** (`NapiObjectTest`, `DefineProperties_NotObject`) has one element, of which it passes none:
  MSVC rejects a zero-length array.
- **Left out:** upstream's lit tests, the vendored Node.js tests and node-api-cts, `ConsoleHost` and `napi-runner`.
  `hermes_napi_compile.cpp` is kept and builds only on request (`hermesNapiCompile`).

## Moving to a new Hermes pin

When Exact moves its pin, `build-hermes-napi.mjs` fetches the new source and its `hermesc` identity check holds the
port to it. Re-check each difference above against the new Hermes (an `InternalPropertyNapiData`, or drain and
shutdown callbacks, retire their workarounds) and run the whole build on every target.
