//! The app's native module on a painted Exact host (Linux, Windows): NativeScript, behind the nsx_* C ABI of
//! desktop/nsx_desktop.h in the library this package declares (`exact.json` `native.library`). Written by
//! scripts/nsx-desktop.mjs from desktop/shim/lib.rs; do not edit. It names `exact_js` and the standard library only.
//!
//! An app has one native slot, so this one module serves the app's own module and every NativeScript package the
//! bundle holds: a request with `"nsx:package": <name>` goes to that package as `{name, args}`, anything else to the
//! app's module. Each attaches on its first request, and the first attach starts NativeScript with the bundle.
//!
//! - `call` forwards to `nsx_call`, which runs one turn on the library's JS thread while the caller waits.
//! - `later` forwards to `nsx_later`, which queues the turn and returns; the library's `reply` settles the
//!   `NativeReply` from the JS thread.
//! - The library's `changed` is the `Changed` the host gave `changes()`.

use exact_js::{json, Changed, Json, LaterHandler, NativeModule, NativeReply, NativeStorage};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// The seam test's build: each answer carries `shim`, the threads and timings it checks.
const PROBE: bool = __PROBE__;

type LogFn = extern "C" fn(*mut c_void, *const c_char);
type ReplyFn = extern "C" fn(*mut c_void, u64, c_int, *const c_char);

/// desktop/nsx_desktop.h `NSXDesktopHost`, field for field; a null callback is one this host does not give.
#[repr(C)]
struct NsxHost {
    ctx: *mut c_void,
    log: Option<LogFn>,
    changed: Option<LogFn>,
    reply: Option<ReplyFn>,
    now: *const c_void,
    after: *const c_void,
    cancel_after: *const c_void,
    frames: *const c_void,
    diag: *const c_void,
    agent: u32,
}

#[link(name = "nsx")]
extern "C" {
    fn nsx_attach(module: *const c_char, host: *const NsxHost, bytecode: *const u8, length: usize, error: *mut *mut c_char) -> u64;
    fn nsx_detach(client: u64);
    fn nsx_free(text: *mut c_char);
    fn nsx_call(client: u64, request: *const c_char, error: *mut *mut c_char) -> *mut c_char;
    fn nsx_later(client: u64, request: *const c_char, token: u64);
    fn nsx_running() -> c_int;
    fn nsx_thread_id() -> u64;
}

/// Hermes bytecode of bridge/runtime.ts, the app's module and the packages' implementations.
static BYTECODE: &[u8] = include_bytes!("native.hbc");

const PACKAGE: &str = "nsx:package";

struct Pending {
    reply: NativeReply,
    began: Instant,
    thread: u64,
}

/// What the library's callbacks reach through `ctx`; it outlives every client (detached in `Drop`).
struct Shared {
    /// Each module's client. `None` once the module is dropped: a later handler that outlives it attaches nothing,
    /// since the library would keep calling into this `Shared` through `ctx`.
    clients: Mutex<Option<HashMap<String, u64>>>,
    replies: Mutex<HashMap<u64, Pending>>,
    next: AtomicU64,
    changed: Mutex<Option<Changed>>,
    logs: Mutex<Vec<String>>,
}

fn shared<'a>(ctx: *mut c_void) -> &'a Shared {
    unsafe { &*(ctx as *const Shared) }
}

/// The library's string, freed.
fn take(text: *mut c_char) -> String {
    if text.is_null() {
        return String::new();
    }
    let owned = unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned();
    unsafe { nsx_free(text) };
    owned
}

fn lossy<'a>(text: *const c_char) -> std::borrow::Cow<'a, str> {
    if text.is_null() {
        return "".into();
    }
    unsafe { CStr::from_ptr(text) }.to_string_lossy()
}

extern "C" fn on_log(ctx: *mut c_void, line: *const c_char) {
    let line = lossy(line).into_owned();
    eprintln!("[ns] {line}");
    if PROBE {
        shared(ctx).logs.lock().unwrap_or_else(|e| e.into_inner()).push(line);
    }
}

extern "C" fn on_changed(ctx: *mut c_void, topic: *const c_char) {
    let topic = lossy(topic);
    let changed = shared(ctx).changed.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(changed) = changed {
        changed(&topic);
    }
}

extern "C" fn on_reply(ctx: *mut c_void, token: u64, status: c_int, body: *const c_char) {
    let body = lossy(body).into_owned();
    let pending = shared(ctx).replies.lock().unwrap_or_else(|e| e.into_inner()).remove(&token);
    let Some(Pending { reply, began, thread }) = pending else { return };
    let result = if status == 200 {
        body.parse::<Json>().map_err(|e| e.to_string()).map(|mut value| {
            if PROBE && value.is_object() {
                value["shim"] = json!({
                    "laterThread": thread,
                    "replyThread": unsafe { nsx_thread_id() },
                    "ms": began.elapsed().as_secs_f64() * 1000.0,
                });
            }
            value
        })
    } else {
        Err(body)
    };
    reply.send(result);
}

/// The module a request is for, and the request that module takes.
fn route(request: &Json) -> (String, Json) {
    match request.get(PACKAGE).and_then(|p| p.as_str()) {
        Some(name) => (name.to_owned(), json!({ "name": request["name"].clone(), "args": request["args"].clone() })),
        None => ("app".to_owned(), request.clone()),
    }
}

/// The module's client, attaching the first time: NativeScript starts on the first attach and nowhere earlier.
/// The lock is held across nsx_attach so a module attaches once; no callback from the library takes it.
fn attach(shared: &Arc<Shared>, module: &str) -> Result<u64, String> {
    let mut guard = shared.clients.lock().unwrap_or_else(|e| e.into_inner());
    let Some(clients) = guard.as_mut() else {
        return Err("the NativeScript module was dropped".to_owned());
    };
    if let Some(&client) = clients.get(module) {
        return Ok(client);
    }
    let host = NsxHost {
        ctx: Arc::as_ptr(shared) as *mut c_void,
        log: Some(on_log),
        changed: Some(on_changed),
        reply: Some(on_reply),
        now: null(),
        after: null(),
        cancel_after: null(),
        frames: null(),
        diag: null(),
        agent: 0,
    };
    let name = CString::new(module).map_err(|e| e.to_string())?;
    let mut error = null_mut();
    let client = unsafe { nsx_attach(name.as_ptr(), &host, BYTECODE.as_ptr(), BYTECODE.len(), &mut error) };
    if client == 0 {
        return Err(take(error));
    }
    clients.insert(module.to_owned(), client);
    Ok(client)
}

pub struct NsExact {
    app: String,
    shared: Arc<Shared>,
}

impl NsExact {
    pub fn new(app: &str) -> Self {
        Self {
            app: app.to_owned(),
            shared: Arc::new(Shared {
                clients: Mutex::new(Some(HashMap::new())),
                replies: Mutex::new(HashMap::new()),
                next: AtomicU64::new(1),
                changed: Mutex::new(None),
                logs: Mutex::new(Vec::new()),
            }),
        }
    }
}

impl Drop for NsExact {
    fn drop(&mut self) {
        let clients = self.shared.clients.lock().unwrap_or_else(|e| e.into_inner()).take().unwrap_or_default();
        for client in clients.into_values() {
            unsafe { nsx_detach(client) };
        }
        // Detached, the library calls back for none of them, so what is still pending will never be answered.
        let pending = std::mem::take(&mut *self.shared.replies.lock().unwrap_or_else(|e| e.into_inner()));
        for Pending { reply, .. } in pending.into_values() {
            reply.send(Err("the NativeScript module was dropped".to_owned()));
        }
    }
}

impl NativeModule for NsExact {
    fn configure_storage(&mut self, _storage: NativeStorage) -> Result<(), String> {
        Ok(())
    }

    fn call(&mut self, request: &Json) -> Result<Json, String> {
        let began = Instant::now();
        let running_before = unsafe { nsx_running() } != 0;
        let (module, forwarded) = route(request);
        let client = attach(&self.shared, &module)?;
        let attached = began.elapsed();
        let text = CString::new(forwarded.to_string()).map_err(|e| e.to_string())?;
        let mut error = null_mut();
        let answer = unsafe { nsx_call(client, text.as_ptr(), &mut error) };
        if answer.is_null() {
            return Err(take(error));
        }
        let mut value = take(answer).parse::<Json>().map_err(|e| e.to_string())?;
        if PROBE && value.is_object() {
            let logs = std::mem::take(&mut *self.shared.logs.lock().unwrap_or_else(|e| e.into_inner()));
            value["shim"] = json!({
                "app": self.app,
                "runningBefore": running_before,
                "callThread": unsafe { nsx_thread_id() },
                "attachMs": attached.as_secs_f64() * 1000.0,
                "ms": began.elapsed().as_secs_f64() * 1000.0,
                "logs": logs,
            });
        }
        Ok(value)
    }

    fn later(&mut self) -> Option<LaterHandler> {
        let shared = self.shared.clone();
        Some(Arc::new(move |request: Json, reply: NativeReply| {
            let thread = unsafe { nsx_thread_id() };
            let (module, forwarded) = route(&request);
            let client = match attach(&shared, &module) {
                Ok(client) => client,
                Err(e) => return reply.send(Err(e)),
            };
            let text = match CString::new(forwarded.to_string()) {
                Ok(text) => text,
                Err(e) => return reply.send(Err(e.to_string())),
            };
            let token = shared.next.fetch_add(1, Ordering::Relaxed);
            let pending = Pending { reply, began: Instant::now(), thread };
            shared.replies.lock().unwrap_or_else(|e| e.into_inner()).insert(token, pending);
            let open = shared.clients.lock().unwrap_or_else(|e| e.into_inner()).is_some();
            if !open {
                let pending = shared.replies.lock().unwrap_or_else(|e| e.into_inner()).remove(&token);
                if let Some(Pending { reply, .. }) = pending {
                    reply.send(Err("the NativeScript module was dropped".to_owned()));
                }
                return;
            }
            unsafe { nsx_later(client, text.as_ptr(), token) };
        }))
    }

    fn changes(&mut self, changed: Changed) {
        *self.shared.changed.lock().unwrap_or_else(|e| e.into_inner()) = Some(changed);
    }
}
