# The module's Hermes

The NativeScript module brings its own Hermes on every platform: the build Exact pins, so one `hermesc` compiles
`app.ts` and `native.ts` alike and both run bytecode of one version. It is the module's own because nothing can be
shared:

- A production Apple executable exports one symbol (`_exact_advance`); Hermes and JSI are internal to it, and
  `makeHermesRootAPI` is dead-stripped.
- On Android, Exact's `libexactcanvas.so` keeps Hermes local, and C++ exceptions and RTTI do not cross two libraries
  that each link `c++_static`.

Exact's hardened `app.ts` runtime is never touched: the module's runtime runs on the thread that attaches it (the
main thread), under its own 100 ms watchdog.

## Apple

- `nsx.mjs build` links the VM, JSI, the NativeScript bridge and the seam (`bridge/nsx.mm`) into one relocatable
  object (`clang++ -r` with an exported-symbols list) whose only globals are the seam's `nsx_*` functions. Every Hermes
  and JSI symbol is hidden, so `libexact_modules.dylib` exports none, and in a development build, whose executable
  exports its own Hermes and JSI, neither copy binds to the other.
- A development build links the full VM (`libhermesvm_a.a`, which compiles source); a release links the lean one
  (`libhermesvmlean_a.a`, bytecode only), which is all a release runs. On macOS, against the module without Hermes
  (3.18 MB stripped and dead-stripped), the lean VM adds 1.65 MB (0.69 MB gzipped) and the full one 3.03 MB (1.24 MB).
- The modules library must be dead-stripped, or the parts of Hermes the module never calls stay, `statfs` among
  them, which Exact's iOS privacy-manifest check refuses. Exact does not strip it, so `nsx.mjs build` adds
  `-Xlinker -dead_strip` to `host.<os>.link`. Hermes's boost context switching is assembly whose objects lack
  `MH_SUBSECTIONS_VIA_SYMBOLS`, which would stop that inside the module's object, so it is a second object in
  `libNSExact.a`, its symbols private externs.
- `nsx.mm` makes the runtime with `facebook::hermes::makeHermesRuntime`: a 64 MB heap, microtasks on, `eval` off.
- Release builds: `apps/nsmac`'s `libexact_modules.dylib` is 5.65 MB, 1.50 MB more than without Hermes, and its
  zipped app 13.0 MB (+0.64 MB). On the iOS Simulator, nslab's `ExactModules` is 5.84 MB and Atlas's 5.62 MB.
  NativeScript's whole start takes 9 to 44 ms.
- Exact links each package's Swift against its package seam alone, so `NSExactPackage.swift` finds the `nsx_*`
  functions at run time in the already-loaded modules library (`dlopen` with `RTLD_NOLOAD`, then `dlsym`).

## One Hermes version, by construction

`nsx.mjs` reads `RELEASE_TAG` and the pin table from hermes-lean-sys' `build_support.rs` in `vendor/exact`, honours
the same `HERMES_LEAN_SYS_DIR[_<triple>]` and `CARGO_HOME`, and takes the headers, libraries and `hermesc` from that
bundle. It refuses a missing bundle by tag, triple and path, and a compiler and target bundle whose receipts differ
in Hermes commit or bytecode version.

## Windows and Linux

Exact's Hermes bundles carry no Node-API (no `napi_*` or `jsr_*` symbol in `libhermesvm*.a`, no `js_native_api.h`),
which NativeScript's Windows and Linux backends bind through. The module's library there links `hermes-napi/`
beside the bundle's VM: Meta's Node-API for Hermes, ported to this release with no change to Hermes, compiled
against the source the bundle was built from (`scripts/build-hermes-napi.mjs` checks that a `hermesc` built from it
writes the bundle's `hermesc`'s bytes).
