# Recipe: a native module in TypeScript

The app's native module is `modules/apple/native.ts`, or `native.ios.ts` and `native.macos.ts` with the code they
share in plain files they import (`apps/atlas`). It calls UIKit, AppKit and every other Objective-C API directly
through NativeScript. Do not write Swift: `NSExactModule.swift`,
`NSExactTags.swift` and `NSExact.xcframework` are generated.

```ts
import { defineModule } from 'nativescript-exact';

defineModule((session) => ({           // made once per session; session is its clock and diagnostics
  call(request) {                     // native.call: cheap, synchronous, on main, inside the answer's 100 ms
    if (request.op === 'device') return { name: UIDevice.currentDevice.name };
    throw new Error('no such op');    // a refusal
  },
  later(request, reply) {             // native.later: reply once with reply.send(json) or reply.fail(message)
    reply.send({ ok: true });         // or return a Promise of the JSON
  },
  views: {                            // tags listed in app.json "modules"
    'my-view': (props, events) => ({  // props are strings; `value` and `src` are the box's, so name yours otherwise
      view: someUIView,
      setProps(next) {},              // all props, on every change
      destroy() {},
    }),
  },
  hatches: {                          // words in app.json "hatches"; node marked hatch="word"
    word: { element(el) { el.view.addSubview(x); }, ended(el) {} },
  },
}));
```

`app.ts` asks the module as in the Swift recipe: `native.call({op})` and `await native.later({op})`, guarded by
`native?.available`.

- **Names:** Objective-C names, with selector parts joined: `addTarget:action:forControlEvents:` is
  `addTargetActionForControlEvents`, `initWithFrame:` is `initWithFrame`. Properties are properties,
  `Foo.alloc().init()` and `Foo.new()` work. Enums are `UIControlEvents.ValueChanged`. A selector argument is its
  string. Every SDK class, function and constant is already declared, with its types: never `declare` one.
- **The checker:** `bun ../../scripts/nsx.mjs check .` type-checks `native.ts` against the whole SDK in under a
  second, and `js` and `build` run it first and stop on an error. Each line is `file:line:col [id] message`
  (`--json`: `contract build --json`'s shape). `ns-unknown-member` and `ns-unknown-name` are a misspelled or
  hallucinated API. Swift-only APIs (`AppStore`, StoreKit 2, FoundationModels) do not exist here.
- **Cast what the SDK leaves untyped:** an `NSArray` element, an `id` return or a completion handler's array is
  `any`, and nothing read from it is checked. Name its class: `items.objectAtIndex(0) as MKMapItem`.
- **Subclasses, targets and delegates:** `NSObject.extend({ fire(sender) {} }, { name: 'UniqueName', exposedMethods:
  { fire: { returns: interop.types.void, params: [interop.types.id] } } })`. Keep a reference in JS, as UIKit holds
  targets weakly. `class X extends NSObject` does not work. Blocks are plain functions.
- **The 100 ms budget:** every entry into `native.ts` runs on the main thread and is stopped after 100 ms. A
  `call` then refuses and a `later` fails, with `TimeoutError: native.ts ran longer than 100 ms…` in `logs`. Long
  work goes into a Promise that a native completion handler settles. Hermes cannot stop a single native call
  that blocks (`NSProcessInfo.hostName` resolves the host's name on the network): the entry then finishes, and
  `logs` says `native.ts ran N ms, over its 100 ms budget, in native calls Hermes cannot stop`.
- **`call` on Android:** Exact asks it on its own thread, which waits while the main thread runs it. The main thread
  in turn waits for Exact's thread after the first frame, on Back and on an accessibility action, so a `call` made
  then can't run: it is refused within about 50 ms (`native.call can't run now: …`) rather than holding both
  threads, and once the main thread is free the module raises `nsx:reload`, so an answer that watches it is asked
  again (up to three refusals in a row). Exact fails a resource whose answer threw and asks it again only for a
  topic, so an answer that calls native code watches `nsx:reload`, or awaits `native.later`, which never makes
  Exact's thread wait.
- **Agent input:** a view's `agentInput(input)` takes the driver's `type`: `{text}` replaces its value, `{key,
  phase}` presses a key; throw before changing anything to refuse. On the Mac, `agent macos "type slider 80"` reaches
  it. Exact's iOS driver does not send `type` to native views yet, so on iOS drive a native view with `--touch platform`: for a slider,
  `agent ios --touch platform "tap slider drag 80 0 over 300"` (a tap on its track moves nothing).
- **Events:** `events.message(text)` runs the node's `message=`; also `press()`, `change(v)`, `load()`, and
  `intrinsicSize(w, h)`, the natural size.
- **Sessions:** an app embedding Exact can run several sessions in one process, and each gets its own module from
  the function `defineModule` takes, as each gets its own Swift module. Use its `session`, not the global `exact`,
  which knows the session only inside a call from Exact or when only one is running: in a target-action or a
  completion handler with two sessions it throws.
- **`NSError **` parameters:** pass `new interop.Reference<NSError>()` and read `.value` when the call answers nil or
  false; `null` ignores the error. `packages/haptic-pattern` wraps this as `checked(what, (e) => …)`.
- **Errors in native callbacks:** an error a target-action, delegate method or completion handler throws, outside
  any call from JavaScript, aborts the app: NativeScript rethrows it as an Objective-C exception. Catch there, and
  settle the `reply` or Promise with the failure.
- **Time:** `session.after(ms, fn)` and `session.frames(fn)`, never `NSTimer` or `CADisplayLink`, so `clock +N` moves
  it. Under the agent (`session.agent`), start nothing that ticks forever, such as an endless animation: the
  agent's clock settles by running every tick due, and fails with `HatchFireLimit` on one that never ends.
- **Reloads:** a reload evaluates the bundle again in the same VM, so what must outlive one (a live native view, a
  ticker to stop) goes on `globalThis`, which the new code takes over: as one property,
  `const kept = (globalThis as any).__name ??= {}`. `globalThis` itself in a variable, or `globalThis[name]`, turns
  off the release build's metadata filter, and `build --release` refuses. `bundleStamp()` says when the bundle's newest
  source was saved and when it was built. `session.changed(topic)` re-asks answers that called `native.watch(topic)`.
- **Hatches:** Exact owns the node's frame and paint, including `layer` borders and backgrounds. Add subviews,
  sublayers and gesture recognizers.
- **Logs:** `console.log` shows in `bun exact.mjs agent ios logs`, and a thrown error names its line in
  `.nsx/ios-sim/native.bundle.js`.
- **Diagnostics:** `session.diagnostics.count(name, by?)`, `measure(name, ms)`, `begin(name).end()` and
  `publish(name, value)`, as Swift's `context.diagnostics`. Counters and snapshots show in `agent ios state` under
  `hatches.scopes.module`, timings in `agent ios perf hatches`. Names are lowercase letters, digits, `-` and `.`.

## Platform files

- For each target, `nsx.mjs` takes `native.<platform>.ts` (`ios` for the simulator and the phone, `macos`) where it
  exists, else `native.ts`, and resolves every relative import the same way: `./map` is `map.ios.ts` on iOS where
  that exists, else `map.ts`. The checker reads the same files, so a shared file is checked against each SDK it
  runs on, and `UIView` in a file the Mac imports is an error.
- Put what both SDKs name alike in the shared file (MapKit, NaturalLanguage, Foundation), and pass it what differs
  (haptics, colours, a control's target-action), as `apps/atlas/modules/apple/atlas.ts` takes a `Platform`.
- A package does the same in `apple/`: `native.ts`, or `native.ios.ts` and `native.macos.ts`.

## The loop

- Edit the module, then `bun ../../scripts/nsx.mjs js .` (the check and bytecode, well under a second). The next
  `bun exact.mjs agent ios` drive runs it. No native rebuild. `js . --watch` (`--target macos` for the Mac)
  rebuilds on every save, and a running app takes it within 50 ms; answers that called `native.watch('nsx:reload')`
  ask again, so the screen shows what the new code answers.
- On a phone, the app cannot read the Mac's files: build it with `nsx.mjs build . --target ios`, then keep
  `bun ../../scripts/nsx.mjs js . --target ios --serve` running. It rebuilds on each save and the phone runs the new
  code about half a second later, signed with a key the build embedded. The build records the Mac's address
  (`NSX_DEV_HOST` overrides it); when the address changes, build again.
- A new view tag in `app.json`, a new hatch word or a new framework needs
  `bun ../../scripts/nsx.mjs build . && bun exact.mjs ios` (about 20 s). A framework the app did not link goes in
  `app.json` `host.ios.link`, as `"-framework", "Name"`.

## On the Mac

The same `modules/apple/native.ts`, written against AppKit, with `--target macos` on `check`, `js` and `build`,
then `bun exact.mjs mac`. `apps/nsmac` is a whole one: a call, a later and an `NSSlider` view. An app whose module
runs on both iOS and macOS cannot type-check one file against UIKit and AppKit at once, so for now it is one
platform's. The app's `host.macos.minimumOS` must be 26.0 or later: the bundled libffi is built for it.

## A package in TypeScript

A package keeps working beside an app's own Swift module. Contract calls its names directly, with
`use … from "@scope/name"`, as it calls any Exact package; `packages/local-search` is a whole one,
and `apps/mixed` uses it beside a Swift module.

- `exact.json` is an ordinary Exact interface: its shapes, its `names` (a `source` or a `send`, with
  `options` and `answers`) and its `views`.
- `apple/exact.json` is the implementation: `"sources": {"swift": ["NSExactPackage.swift"]}`, a `class` name
  unique in the app, and the system `frameworks` it needs.
- `apple/native.ts` answers each name:

  ```ts
  import { definePackage } from 'nativescript-exact';
  export default definePackage({
    names: {
      searchNearby: ({ query }) => new Promise((resolve, reject) => { /* … */ }),  // a send's or a source's answer
    },
    views: { 'ns-spinner': (props, events) => ({ view, setProps(next) {} }) },
  });
  ```

  A handler returns the answer or a Promise of it. One that throws or rejects answers `{error}` with the
  error's `name`, a DOMException name such as `NotSupportedError` or `TypeError`, else `OperationError`.
- `bun scripts/nsx.mjs package <package dir>` writes `apple/NSExactPackage.swift`, the package's adapter. Run it
  again after a change to `class` or the package's name.
- The app installs it like any package (`"@scope/name": "file:<path>"` in `package.json`, then `bun install`).
  `nsx.mjs` reads a `file:` package's `native.ts` from its source directory, so an edit needs no new `bun install`.
  `nsx.mjs check`, `js` and `build` find every NativeScript package the app uses, with Exact's own resolver, and
  check and bundle them with the app's `native.ts`, if it has one, into one VM.
- `definePackage` takes a function of the session too. A package has `session.after`, but not `frames`, hatches or
  diagnostics: Exact gives packages none of them.
