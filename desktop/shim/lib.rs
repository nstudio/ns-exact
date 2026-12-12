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
//! - In a development build, NSX_DEV_PATH=<file> names bytecode the library runs in place of the bundle's and runs
//!   again each time it changes; without it, a development plan URL (EXACT_DEV_PLAN=http://…) names
//!   nsx/native.hbc beside it, long-polled (desktop/nsx_desktop.h `nsx_dev_bytecode`). A build made with `--release`,
//!   or by Exact with production trust (EXACT_UPDATE_TRUST=production), runs only the bundle's.

use exact_js::{json, Changed, Json, LaterHandler, NativeModule, NativeReply, NativeStorage};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::Instant;

/// The seam test's build: each answer carries `shim`, the threads and timings it checks.
const PROBE: bool = __PROBE__;

/// Written false by `nsx-desktop.mjs build --release`.
const DEVELOPMENT: bool = __DEVELOPMENT__;

const fn production(trust: Option<&str>) -> bool {
    match trust {
        Some(trust) => matches!(trust.as_bytes(), b"production"),
        None => false,
    }
}

/// Exact's trust for this build, read when Exact compiles the package: it may build a development package with
/// production trust, and that build takes no development bytecode.
const PRODUCTION: bool = production(option_env!("EXACT_UPDATE_TRUST"));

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

#[cfg(not(windows))]
#[link(name = "nsx")]
extern "C" {
    fn nsx_attach(module: *const c_char, host: *const NsxHost, bytecode: *const u8, length: usize, error: *mut *mut c_char) -> u64;
    fn nsx_detach(client: u64);
    fn nsx_free(text: *mut c_char);
    fn nsx_call(client: u64, request: *const c_char, error: *mut *mut c_char) -> *mut c_char;
    fn nsx_later(client: u64, request: *const c_char, token: u64);
    fn nsx_dev_bytecode(path: *const c_char, error: *mut *mut c_char) -> c_int;
    fn nsx_eval(code: *const u8, length: usize) -> *mut c_char;
    fn nsx_eval_poll(pending: u64) -> *mut c_char;
    fn nsx_running() -> c_int;
    fn nsx_thread_id() -> u64;
}

/// Windows loads nsx.dll on first use: Exact links a package's library only for Apple and Linux targets, so nothing
/// carries it beside every executable a development build makes (the agent's builds run from directories of their
/// own). It is found beside the executable, else where scripts/nsx-desktop.mjs built it. The functions keep the
/// extern block's names and signatures; before the DLL loads, nsx_running and nsx_thread_id answer 0.
#[cfg(windows)]
mod nsx_dll {
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;
    use std::sync::OnceLock;

    const BUILT: &str = __NSX_DLL__;

    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryW(name: *const u16) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
    }

    struct Api {
        attach: unsafe extern "C" fn(*const c_char, *const super::NsxHost, *const u8, usize, *mut *mut c_char) -> u64,
        detach: unsafe extern "C" fn(u64),
        free: unsafe extern "C" fn(*mut c_char),
        call: unsafe extern "C" fn(u64, *const c_char, *mut *mut c_char) -> *mut c_char,
        later: unsafe extern "C" fn(u64, *const c_char, u64),
        dev_bytecode: unsafe extern "C" fn(*const c_char, *mut *mut c_char) -> c_int,
        eval: unsafe extern "C" fn(*const u8, usize) -> *mut c_char,
        eval_poll: unsafe extern "C" fn(u64) -> *mut c_char,
        running: unsafe extern "C" fn() -> c_int,
        thread_id: unsafe extern "C" fn() -> u64,
    }

    static API: OnceLock<Result<Api, String>> = OnceLock::new();

    fn load() -> Result<Api, String> {
        let beside = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("nsx.dll")));
        let path = beside.clone().filter(|p| p.is_file()).or_else(|| Some(PathBuf::from(BUILT)).filter(|p| p.is_file())).ok_or_else(|| {
            format!("nsx.dll is neither beside the executable ({}) nor at {BUILT}", beside.map(|p| p.display().to_string()).unwrap_or_default())
        })?;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let module = unsafe { LoadLibraryW(wide.as_ptr()) };
        if module.is_null() {
            return Err(format!("{}: {}", path.display(), std::io::Error::last_os_error()));
        }
        let symbol = |name: &CStr| {
            let found = unsafe { GetProcAddress(module, name.as_ptr()) };
            if found.is_null() { Err(format!("{} exports no {}", path.display(), name.to_string_lossy())) } else { Ok(found) }
        };
        unsafe {
            Ok(Api {
                attach: std::mem::transmute(symbol(c"nsx_attach")?),
                detach: std::mem::transmute(symbol(c"nsx_detach")?),
                free: std::mem::transmute(symbol(c"nsx_free")?),
                call: std::mem::transmute(symbol(c"nsx_call")?),
                later: std::mem::transmute(symbol(c"nsx_later")?),
                dev_bytecode: std::mem::transmute(symbol(c"nsx_dev_bytecode")?),
                eval: std::mem::transmute(symbol(c"nsx_eval")?),
                eval_poll: std::mem::transmute(symbol(c"nsx_eval_poll")?),
                running: std::mem::transmute(symbol(c"nsx_running")?),
                thread_id: std::mem::transmute(symbol(c"nsx_thread_id")?),
            })
        }
    }

    fn api() -> Option<&'static Api> {
        API.get_or_init(load).as_ref().ok()
    }

    /// Why nsx.dll did not load, or None once it has.
    pub fn load_error() -> Option<String> {
        API.get_or_init(load).as_ref().err().cloned()
    }

    pub unsafe fn nsx_attach(module: *const c_char, host: *const super::NsxHost, bytecode: *const u8, length: usize, error: *mut *mut c_char) -> u64 {
        api().map_or(0, |a| (a.attach)(module, host, bytecode, length, error))
    }
    pub unsafe fn nsx_detach(client: u64) {
        if let Some(a) = api() { (a.detach)(client) }
    }
    pub unsafe fn nsx_free(text: *mut c_char) {
        if let Some(a) = api() { (a.free)(text) }
    }
    pub unsafe fn nsx_call(client: u64, request: *const c_char, error: *mut *mut c_char) -> *mut c_char {
        api().map_or(std::ptr::null_mut(), |a| (a.call)(client, request, error))
    }
    pub unsafe fn nsx_later(client: u64, request: *const c_char, token: u64) {
        if let Some(a) = api() { (a.later)(client, request, token) }
    }
    pub unsafe fn nsx_dev_bytecode(path: *const c_char, error: *mut *mut c_char) -> c_int {
        api().map_or(0, |a| (a.dev_bytecode)(path, error))
    }
    pub unsafe fn nsx_eval(code: *const u8, length: usize) -> *mut c_char {
        api().map_or(std::ptr::null_mut(), |a| (a.eval)(code, length))
    }
    pub unsafe fn nsx_eval_poll(pending: u64) -> *mut c_char {
        api().map_or(std::ptr::null_mut(), |a| (a.eval_poll)(pending))
    }
    pub unsafe fn nsx_running() -> c_int {
        API.get().and_then(|r| r.as_ref().ok()).map_or(0, |a| (a.running)())
    }
    pub unsafe fn nsx_thread_id() -> u64 {
        API.get().and_then(|r| r.as_ref().ok()).map_or(0, |a| (a.thread_id)())
    }
}
#[cfg(windows)]
use nsx_dll::*;

/// Nothing puts nsx.dll in a Windows release, so a production build is refused here.
#[cfg(windows)]
const _: () = {
    assert!(
        !PRODUCTION,
        "NativeScript on Windows builds for development only: a release waits for Exact to link a package's native.library on Windows"
    );
};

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

fn log(shared: &Shared, line: String) {
    eprintln!("[ns] {line}");
    if PROBE {
        shared.logs.lock().unwrap_or_else(|e| e.into_inner()).push(line);
    }
}

extern "C" fn on_log(ctx: *mut c_void, line: *const c_char) {
    log(shared(ctx), lossy(line).into_owned());
}

/// nsx/native.hbc beside a development plan's URL: its directory, without query or fragment.
fn beside(plan: &str) -> Option<String> {
    if !plan.starts_with("http://") && !plan.starts_with("https://") {
        return None;
    }
    let plan = plan.split(['?', '#']).next().unwrap_or(plan);
    let host_end = plan.find("://").map(|i| i + 3).and_then(|start| plan[start..].find('/').map(|i| start + i));
    let dir = match host_end {
        Some(path) => &plan[..path + plan[path..].rfind('/').unwrap_or(0) + 1],
        None => return Some(format!("{plan}/nsx/native.hbc")),
    };
    Some(format!("{dir}nsx/native.hbc"))
}

/// Where development bytecode comes from, handed to the library, or refused, once per process and before
/// NativeScript starts.
fn develop(shared: &Shared) {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let named = std::env::var_os("NSX_DEV_PATH").filter(|p| !p.is_empty()).map(|p| ("NSX_DEV_PATH", p.to_string_lossy().into_owned()));
        let planned = || std::env::var("EXACT_DEV_PLAN").ok().and_then(|plan| beside(&plan)).map(|url| ("EXACT_DEV_PLAN", url));
        let Some((from, source)) = named.or_else(planned) else { return };
        if PRODUCTION || !DEVELOPMENT {
            let why = if PRODUCTION { "Exact built this app with production trust" } else { "the module was built with --release" };
            return log(shared, format!("refused development bytecode from {from}: {why}, so it runs only the bytecode built into it"));
        }
        let Some(path) = CString::new(source).ok() else {
            return log(shared, format!("{from} holds a NUL"));
        };
        let mut error = null_mut();
        if unsafe { nsx_dev_bytecode(path.as_ptr(), &mut error) } == 0 {
            log(shared, take(error));
        }
    });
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
    #[cfg(windows)]
    if let Some(error) = load_error() {
        return Err(error);
    }
    develop(shared);
    let name = CString::new(module).map_err(|e| e.to_string())?;
    let mut error = null_mut();
    let client = unsafe { nsx_attach(name.as_ptr(), &host, BYTECODE.as_ptr(), BYTECODE.len(), &mut error) };
    if client == 0 {
        return Err(take(error));
    }
    clients.insert(module.to_owned(), client);
    Ok(client)
}

// __COMPANION__

/// nsx_eval for a companion: Hermes bytecode run in the module's VM, answered once it settles or `timeout` passes, as
/// `{"value":…}` or `{"error":"…"}`. Blocks the calling thread, never Exact's.
#[allow(dead_code)]
pub(crate) fn eval_bytecode(code: &[u8], timeout: std::time::Duration) -> Json {
    let parse = |text: *mut c_char| {
        if text.is_null() {
            return json!({ "error": "NativeScript hasn't started in this app yet" });
        }
        take(text).parse::<Json>().unwrap_or_else(|e| json!({ "error": e.to_string() }))
    };
    let first = parse(unsafe { nsx_eval(code.as_ptr(), code.len()) });
    let Some(pending) = first.get("pending").and_then(|p| p.as_u64()) else { return first };
    let deadline = Instant::now() + timeout;
    loop {
        let answer = unsafe { nsx_eval_poll(pending) };
        if !answer.is_null() {
            return parse(answer);
        }
        if Instant::now() > deadline {
            return json!({ "error": format!("no answer within {} s", timeout.as_secs()) });
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

/// The seam test's way to nsx_eval, as a companion would call it: bytecode from NSX_PROBE_EVAL_DIR/<name>.hbc, its
/// first answer, then the settled one.
fn probe_eval(name: &str) -> Result<Json, String> {
    let dir = std::env::var_os("NSX_PROBE_EVAL_DIR").ok_or("no NSX_PROBE_EVAL_DIR")?;
    let code = std::fs::read(std::path::Path::new(&dir).join(format!("{name}.hbc"))).map_err(|e| format!("{name}.hbc: {e}"))?;
    let parse = |text: *mut c_char| take(text).parse::<Json>().unwrap_or(Json::Null);
    let first = parse(unsafe { nsx_eval(code.as_ptr(), code.len()) });
    let Some(pending) = first.get("pending").and_then(|p| p.as_u64()) else { return Ok(json!({ "first": first })) };
    let deadline = Instant::now() + std::time::Duration::from_secs(2);
    loop {
        let answer = unsafe { nsx_eval_poll(pending) };
        if !answer.is_null() {
            return Ok(json!({ "first": first, "settled": parse(answer), "again": parse(unsafe { nsx_eval_poll(pending) }) }));
        }
        if Instant::now() > deadline {
            return Ok(json!({ "first": first, "settled": "timed out" }));
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

pub struct NsExact {
    app: String,
    shared: Arc<Shared>,
}

impl NsExact {
    pub fn new(app: &str) -> Self {
        static COMPANION: Once = Once::new();
        if DEVELOPMENT && !PRODUCTION {
            COMPANION.call_once(start_companion);
        }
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
        if PROBE {
            if let Some(name) = request.get("nsx:eval").and_then(|c| c.as_str()) {
                return probe_eval(name);
            }
        }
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
