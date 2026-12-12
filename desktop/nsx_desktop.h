// C seam between a painted Exact host (Linux, Windows) and NativeScript's VM, reached through the Rust shim that
// scripts/nsx-desktop.mjs generates on the app's native slot. One VM serves the process; the app's module and each
// NativeScript package attach to it as clients. It differs from bridge/nsx.h, the Apple seam, where it must:
//
// - The library owns the one thread JavaScript runs on, started by the first nsx_attach. Every entry point may be
//   called from any thread: nsx_attach, nsx_detach and nsx_call wait for their turn there, nsx_later queues its
//   turn and returns. Host callbacks are made from that thread.
// - The module's bytecode comes with the attach that starts the VM, or in a development library from a file that it
//   watches (nsx_dev_bytecode).
// - A painted host places no platform views, so there are no view or element entry points.
// - Every host callback may be null; the library falls back to its own clock and timers.
// - JavaScript has setTimeout, setInterval, clearTimeout and clearInterval, run by the JS thread's loop, or by a
//   client's `after` for the timers that client owns: those made in its turns, or while it is the only client.
// - The VM carries a Node-API env (nsx_napi_attach), through which NativeScript's Node-API runtimes bind.
// - On Windows the JS thread also dispatches its window messages, each batch a turn, so a runtime may make it a UI
//   thread: a single-threaded COM apartment with a DispatcherQueue, as NativeScript's Windows runtime does.
//
// Each entry into JavaScript is stopped after 100 ms, Exact's budget for a turn: a call then refuses and a later's
// reply fails.
#pragma once

#include <stddef.h>
#include <stdint.h>

// The library defines NSX_API as its export attribute before including this; to a caller it is empty.
#ifndef NSX_API
#define NSX_API
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*NSXLogFn)(void *ctx, const char *line);
typedef void (*NSXTopicFn)(void *ctx, const char *topic);
typedef double (*NSXNowFn)(void *ctx);
typedef void (*NSXFramesFn)(void *ctx, uint64_t token, int start);
typedef void (*NSXAfterFn)(void *ctx, uint64_t token, double ms);
typedef void (*NSXCancelFn)(void *ctx, uint64_t token);
typedef void (*NSXReplyFn)(void *ctx, uint64_t token, int status, const char *body);
// kind is ExactDiagnostics' record kind: 1 count (value: by), 2 measure (value: ms), 3 begin (returns the span's
// token), 4 end (value: that token), 5 publish (text: the value as JSON).
typedef uint64_t (*NSXDiagFn)(void *ctx, uint32_t kind, const char *name, double value, const char *text);

typedef struct NSXDesktopHost {
  void *ctx;
  // Null: the line goes to stderr.
  NSXLogFn log;
  // Null: the module's announcements go nowhere.
  NSXTopicFn changed;
  // Null: a later's answer goes nowhere.
  NSXReplyFn reply;
  // Null: the library's own monotonic clock, in ms since it loaded.
  NSXNowFn now;
  // Null (both): the library's own timers on that clock. Given, the host calls nsx_fire_after when one is due.
  NSXAfterFn after;
  NSXCancelFn cancel_after;
  // Null: session.frames is refused with a log line. Given, the host calls nsx_tick each frame.
  NSXFramesFn frames;
  // Null: the module's diagnostics are dropped.
  NSXDiagFn diag;
  // Nonzero under the agent, whose virtual clock cannot settle past a ticker that never stops.
  uint32_t agent;
} NSXDesktopHost;

// `module` is "app" for the app's own module, or a package's name. The attach that starts the VM evaluates
// `bytecode` (copied; Hermes bytecode of bridge/runtime.ts and the modules); a later attach passes the same bytes
// or none. Returns 0 with *error set (free with nsx_free) when the VM did not start, the bytecode differs from what
// runs, or no such module is defined.
NSX_API uint64_t nsx_attach(const char *module, const NSXDesktopHost *host, const uint8_t *bytecode, size_t length, char **error);
NSX_API void nsx_detach(uint64_t client);
NSX_API void nsx_free(char *text);

// Null with *error set on a refusal; otherwise a JSON string to free.
NSX_API char *nsx_call(uint64_t client, const char *request, char **error);
// Answered through the client's `reply` with `token`: status 200 and the answer as JSON, or 500 and a message.
NSX_API void nsx_later(uint64_t client, const char *request, uint64_t token);

// For a host that gave `after` and `frames`.
NSX_API void nsx_fire_after(uint64_t client, uint64_t token);
NSX_API void nsx_tick(uint64_t client, uint64_t token, double now, double seq);

// A development library only (nsx-desktop.mjs build without --release): `source` names where development bytecode
// comes from. A file, as nsx-desktop.mjs js --out writes it, runs in place of the attach's bytecode when the VM starts,
// if it exists then, and again each time it changes. An http:// URL is long-polled: GET <url>?after=<SHA-256 hex of
// the bytecode last received>, 200 with other bytecode, 204 or 304 when there is none after a hold, as Android's
// development builds ask. Either runs in the same VM, after which every client's log hears "reloaded native.ts" and
// its `changed` "nsx:reload". The attach's bytecode still names the bundle a later attach must match. Call it before
// the attach that starts the VM; the shim does, with NSX_DEV_PATH, else nsx/native.hbc beside EXACT_DEV_PLAN's URL,
// unless Exact builds it with production trust. Returns 0 with *error set (free with nsx_free) in a release library,
// for no source or an https one, or once the VM has started.
NSX_API int nsx_dev_bytecode(const char *source, char **error);

// The agent's runOnDevice, as bridge/nsx.h's: only while development bytecode is followed (nsx_dev_bytecode), and
// refused by a release library; any other answers {"error":…}. Runs Hermes bytecode (the VM compiles no source;
// compile it with -emit-async-break-check, or the 100 ms budget cannot stop it) as one turn on the JS thread, then
// drains microtasks. Answers {"value":…} with the completion value as JSON.stringify
// gives it (undefined is null), {"error":"…"}, or {"pending":<n>} when it is a thenable that has not settled yet.
// Free the answer with nsx_free.
NSX_API char *nsx_eval(const uint8_t *bytecode, size_t length);
// A pending eval's {"value":…} or {"error":"…"}, once, or null while it is pending; {"error":…} for an id it does not
// know. Free the answer with nsx_free.
NSX_API char *nsx_eval_poll(uint64_t pending);

// 1 once the VM has started.
NSX_API int nsx_running(void);
// The calling thread's id, as the library reports threads.
NSX_API uint64_t nsx_thread_id(void);

// Node-API over the VM's own Hermes. `fn` runs on the JS thread, inside a handle scope, with the env: when the VM
// starts, before any module's bytecode runs, or at once (waiting for the JS thread) when it already has. The env
// lives as long as the VM, which is the process. The library exports the napi_* and node_api_* functions, so a
// runtime loaded later binds to them.
struct napi_env__;
typedef void (*NSXNapiAttachFn)(void *ctx, struct napi_env__ *env);
NSX_API void nsx_napi_attach(NSXNapiAttachFn fn, void *ctx);

#ifdef __cplusplus
}
#endif
