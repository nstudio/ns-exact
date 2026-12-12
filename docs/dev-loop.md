# Development bytecode, eval and the compiler kit

A development build runs new bytecode of its NativeScript modules in the same VM while the app runs, with Exact's
state and the module's clients kept, so a prebuilt development app (ns-edge's Exact players) takes edits a compiler
elsewhere makes. Each reload logs `reloaded native.ts` and announces `nsx:reload`. Bytecode that does not run is
reported and the bundle before it stays.

| Platform | Where the bytecode comes from | Written by | Refused |
|---|---|---|---|
| macOS, iOS Simulator | the build's own `native.hbc`, or `NSX_DEV_PATH=<file>`, polled | `nsx.mjs js <app> [--out <file>]`, `--watch` | builds stamped `release` or `archive` |
| iPhone | `nsx.mjs js --serve`, long-polled, signed with the build's key | `nsx.mjs js <app> --target ios --serve` | the same |
| Linux, Windows | `NSX_DEV_PATH=<file>`, read when NativeScript starts and polled; without it, `nsx/native.hbc` beside an http `EXACT_DEV_PLAN` URL, long-polled | `nsx.mjs js <app> --target linux\|windows --out <file>`, or served there | `nsx.mjs build --release` (none of it in the library or shim), and a shim Exact compiles with production trust |
| Android | `nsx/native.hbc` beside Exact's development plan URL (`EXACT_DEV_PLAN`, which only an adb launch of a development APK selects), long-polled | `nsx.mjs js <app> --target android --out <file>`, served there | a production APK (`dev.exact.development` false), or a bundle built with production trust or `--release` |

A file is replaced by renaming a new one over it. The long poll, the same on Android, Linux and Windows, is
`GET <url>?after=<SHA-256 of the bytecode last received>`: 200 with other bytecode, or 204 (or 304) when there is
none after a hold. Android sends http over a socket of its own, which its cleartext policy does not govern, as
Exact's own transport does; the desktop library fetches http only. Trust is the transport's: on Android only an adb
launch selects a development plan, as for Exact itself. A production APK carrying a development bundle cannot be
exercised from adb, since Exact sets no `EXACT_DEV_PLAN` there; the bundle's own refusal is checked with a
development APK.

## Eval

`nsx_eval`, an agent's `runOnDevice`, runs Hermes bytecode in the module's VM and answers JSON (`{"value"}`,
`{"error"}` with the stack, or `{"pending":<n>}` for `nsx_eval_poll`), only while development bytecode is followed;
release builds compile it out or refuse it. The VM compiles no source: compile the snippet with the pinned `hermesc`
and `-emit-async-break-check` (`nsx.mjs js <app> --target linux|windows --eval <file.js> --out <file>` does, naming
its identifiers to the Linux runtime first).

- Apple: `nsx_eval` in `bridge/nsx.h`. An optional `@objc(NSXCompanion)` class in `modules/apple` gets
  `moduleStarted:` once per session.
- Linux and Windows: the same pair in `desktop/nsx_desktop.h`, which an embedder's companion reaches as the shim's
  `eval_bytecode`. `nsx.mjs build --target linux|windows --companion <file.rs>` adds a Rust module to a development
  build's shim and starts it with the module.
- Android: `org.nativescript.exact.Host.eval(byte[])` and `evalPoll(long)` on the main thread (`android/eval-probe`
  calls them in the app's process).

`desktop/test/run.mjs` and `android/dev-bytecode-test.mjs` check the reload by file and URL, eval, and each refusal.

## The compiler kit

ns-edge's Exact players are prebuilt development apps whose `app.contract`, `app.ts` and `native.ts` are edited
elsewhere: a sidecar compiles them on the machine the app runs on and the app reloads what it writes.

`bun scripts/kit.mjs`, run on the kind of machine the kit is for, packs what the sidecar compiles with: Exact's
`exact-js-bake` and what it reads at run time (Exact's bake scripts, TypeScript 7 and Rolldown for that platform,
Exact's filesystem helper), Hermes's compiler, Bun, and the nsx scripts' `js` step, with their licences. On the Mac
that is `nsx.mjs` (macOS, iOS Simulator) and `nsx-android.mjs`; on Linux and Windows, `nsx.mjs` handing
`--target linux|windows` to `nsx-desktop.mjs`, for `js --no-check --out <file>` and `js --eval <file.js> --out
<file>`. `kit.json` names its platform, files and the environment to run them with. Before it finishes, `kit.mjs`
unpacks the kit elsewhere, links the fixed path to it, bakes an app with it and runs each `js` step for that
machine's targets.

`exact-js-bake` reads its scripts, `node_modules` and `hermesc` at the absolute paths it was compiled with. So, with
no patch to Exact, `kit.mjs` compiles it from a copy of Exact at a fixed path, and whoever unpacks the kit makes that
path a link to it: a symlink at `/private/tmp/ns-edge-exact-kit-<id>` on the Mac and `/tmp/ns-edge-exact-kit-<id>`
on Linux, a directory junction (no privilege needed) at `C:\ProgramData\ns-edge\exact-kit-<id>` on Windows, whose
archive holds no symlinks. `<id>` is a digest of the machine kind, the Exact commit, the Hermes bundle, Bun's
version and the shipped scripts, so two kits never share it.

| Kit | Packed | Unpacked | Cold build |
|---|---|---|---|
| darwin-arm64 | 57 MB | 145 MB | about 2 min |
| linux-x64 | 86 MB | 214 MB | about 50 min on a busy laptop |
| win32-x64 | 81 MB | 190 MB | about 30 min on a busy laptop, from a Visual Studio x64 developer prompt |

The Windows kit carries the Visual C++ runtime DLLs (Microsoft's redistributable files) beside its executables. The
Linux kit is built on Ubuntu 24.04 and needs glibc 2.39 or later.
