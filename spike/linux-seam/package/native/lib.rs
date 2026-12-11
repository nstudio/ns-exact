//! The spike's shim on the data module's native slot: a NativeScript module behind the nsx_* C ABI
//! of the package's prebuilt library. It names `exact_js` and the standard library only.
//!
//! - `call` attaches on first use (no runtime before it) and forwards to `nsx_call`, which runs one
//!   turn on the library's JS thread while this, the source's thread, waits.
//! - `later` forwards to `nsx_later`, which queues the turn and returns; the library's `reply`
//!   callback settles the `NativeReply` from the JS thread.
//! - the library's `changed` callback is the `Changed` the host gave `changes()`.
//!
//! Every answer carries `shim`: the threads and timings the drive checks.

use exact_js::{json, Changed, Json, LaterHandler, NativeModule, NativeReply, NativeStorage};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr::null_mut;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

type LogFn = extern "C" fn(*mut c_void, *const c_char);
type ReplyFn = extern "C" fn(*mut c_void, u64, c_int, *const c_char);

/// bridge/nsx.h `NSXHost`, field for field; a null callback is one the host does not give.
#[repr(C)]
struct NsxHost {
    ctx: *mut c_void,
    log: Option<LogFn>,
    changed: Option<LogFn>,
    now: *const c_void,
    frames: *const c_void,
    after: *const c_void,
    cancel_after: *const c_void,
    reply: Option<ReplyFn>,
    event: *const c_void,
    act: *const c_void,
    diag: *const c_void,
    agent: u32,
}

#[link(name = "nsx")]
extern "C" {
    fn nsx_load(bytecode: *const u8, length: usize, error: *mut *mut c_char) -> c_int;
    fn nsx_attach(module: *const c_char, host: *const NsxHost, error: *mut *mut c_char) -> u64;
    fn nsx_detach(client: u64);
    fn nsx_free(text: *mut c_char);
    fn nsx_call(client: u64, request: *const c_char, error: *mut *mut c_char) -> *mut c_char;
    fn nsx_later(client: u64, request: *const c_char, token: u64);
    fn nsx_running() -> c_int;
    fn nsx_thread_id() -> u64;
}

/// The module's bytecode, which build.mjs puts beside this file.
static BYTECODE: &[u8] = include_bytes!("native.hbc");

struct Pending {
    reply: NativeReply,
    began: Instant,
    thread: u64,
}

/// What the library's callbacks reach through `ctx`; it outlives the client (detached in `Drop`).
struct Shared {
    client: Mutex<u64>,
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
    eprintln!("console: {line}");
    let mut logs = shared(ctx).logs.lock().unwrap_or_else(|e| e.into_inner());
    logs.push(line);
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
            if value.is_object() {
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

/// The client, attaching the first time: the runtime starts here and nowhere earlier.
fn attach(shared: &Arc<Shared>) -> Result<u64, String> {
    let mut client = shared.client.lock().unwrap_or_else(|e| e.into_inner());
    if *client != 0 {
        return Ok(*client);
    }
    let mut error = null_mut();
    if unsafe { nsx_load(BYTECODE.as_ptr(), BYTECODE.len(), &mut error) } == 0 {
        return Err(take(error));
    }
    let host = NsxHost {
        ctx: Arc::as_ptr(shared) as *mut c_void,
        log: Some(on_log),
        changed: Some(on_changed),
        now: std::ptr::null(),
        frames: std::ptr::null(),
        after: std::ptr::null(),
        cancel_after: std::ptr::null(),
        reply: Some(on_reply),
        event: std::ptr::null(),
        act: std::ptr::null(),
        diag: std::ptr::null(),
        agent: 0,
    };
    let attached = unsafe { nsx_attach(c"app".as_ptr(), &host, &mut error) };
    if attached == 0 {
        return Err(take(error));
    }
    *client = attached;
    Ok(attached)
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
                client: Mutex::new(0),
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
        let client = *self.shared.client.lock().unwrap_or_else(|e| e.into_inner());
        if client != 0 {
            unsafe { nsx_detach(client) };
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
        let client = attach(&self.shared)?;
        let attached = began.elapsed();
        let text = CString::new(request.to_string()).map_err(|e| e.to_string())?;
        let mut error = null_mut();
        let answer = unsafe { nsx_call(client, text.as_ptr(), &mut error) };
        if answer.is_null() {
            return Err(take(error));
        }
        let mut value = take(answer).parse::<Json>().map_err(|e| e.to_string())?;
        let logs = std::mem::take(&mut *self.shared.logs.lock().unwrap_or_else(|e| e.into_inner()));
        if value.is_object() {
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
            let client = match attach(&shared) {
                Ok(client) => client,
                Err(e) => return reply.send(Err(e)),
            };
            let text = match CString::new(request.to_string()) {
                Ok(text) => text,
                Err(e) => return reply.send(Err(e.to_string())),
            };
            let token = shared.next.fetch_add(1, Ordering::Relaxed);
            let pending = Pending { reply, began: Instant::now(), thread };
            shared.replies.lock().unwrap_or_else(|e| e.into_inner()).insert(token, pending);
            unsafe { nsx_later(client, text.as_ptr(), token) };
        }))
    }

    fn changes(&mut self, changed: Changed) {
        *self.shared.changed.lock().unwrap_or_else(|e| e.into_inner()) = Some(changed);
    }
}
