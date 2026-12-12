//! NativeScript's Linux runtime on the nsx library's Node-API env: triniwiz/linux-runtime's C interop
//! (vendor/linux-runtime, with patches/linux-runtime-*.patch), built without an engine of its own and
//! linked into libnsx.so. desktop/linux.cc attaches `nsx_linux_install` through nsx_napi_attach, so it
//! runs on the JS thread before any module.
//!
//! The metadata is not in this library: each app's libnsx.so links it as `nsx_linux_metadata` to
//! `nsx_linux_metadata_end` (scripts/nsx-desktop.mjs), all of what scripts/build-linux-runtime.mjs
//! generated in a development build, and in a release only what the bundle names.
//!
//! What JavaScript gets:
//! - `interop`, as in every NativeScript Linux runtime.
//! - `__nsxNativeGlobals(names)`: makes each name that the metadata declares a global, resolved on first
//!   read. The bundle scripts/nsx-desktop.mjs writes calls it first, with the names it reads; Hermes
//!   refuses the Proxy in the global's prototype chain the runtime otherwise resolves globals with.
//! - `__nsxLinux`: what installing cost, for the seam test.
//!
//! GLib: the JS thread's GMainContext (C callbacks made on other threads, GIO's async results) is
//! dispatched as a Node-API turn whenever a thread of this library, polling its fds, sees it wake.
use nativescript_core::glib::{g_main_context_iteration, gpointer};
use nativescript_napi::embed;
use nativescript_napi::js::Js;
use nativescript_napi::sys::*;
use nativescript_napi::{MetaFile, MetaSet};
use std::ffi::{c_int, c_void};
use std::ptr::null_mut;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

extern "C" {
    static nsx_linux_metadata: u8;
    static nsx_linux_metadata_end: u8;
}

fn metadata() -> &'static [u8] {
    // SAFETY: the link places both symbols around one read-only blob, start before end.
    unsafe {
        let start = std::ptr::addr_of!(nsx_linux_metadata);
        let end = std::ptr::addr_of!(nsx_linux_metadata_end);
        std::slice::from_raw_parts(start, end.offset_from(start) as usize)
    }
}

type ThreadsafeFunction = *mut c_void;
type CallJs = unsafe extern "C" fn(napi_env, napi_value, *mut c_void, *mut c_void);

#[repr(C)]
#[derive(Clone, Copy)]
struct GPollFd {
    fd: c_int,
    events: u16,
    revents: u16,
}

// G_MAIN_CONTEXT_FLAGS_OWNERLESS_POLLING (GLib 2.72): a source attached while no thread owns the context
// wakes the poll here, which polls it without owning it.
const OWNERLESS_POLLING: c_int = 1;

extern "C" {
    fn napi_create_threadsafe_function(
        env: napi_env,
        func: napi_value,
        resource: napi_value,
        name: napi_value,
        max_queue: usize,
        threads: usize,
        finalize_data: *mut c_void,
        finalize: napi_finalize,
        context: *mut c_void,
        call_js: Option<CallJs>,
        result: *mut ThreadsafeFunction,
    ) -> napi_status;
    fn napi_call_threadsafe_function(tsfn: ThreadsafeFunction, data: *mut c_void, blocking: c_int) -> napi_status;

    fn g_main_context_new_with_flags(flags: c_int) -> gpointer;
    fn g_main_context_push_thread_default(context: gpointer);
    fn g_main_context_get_thread_default() -> gpointer;
    fn g_main_context_acquire(context: gpointer) -> c_int;
    fn g_main_context_release(context: gpointer);
    fn g_main_context_prepare(context: gpointer, priority: *mut c_int) -> c_int;
    fn g_main_context_query(context: gpointer, max_priority: c_int, timeout: *mut c_int, fds: *mut GPollFd, n: c_int) -> c_int;
    fn g_poll(fds: *mut GPollFd, n: u32, timeout: c_int) -> c_int;
}

/// # Safety
/// Called by nsx_napi_attach on the JS thread, inside a handle scope, once.
#[no_mangle]
pub unsafe extern "C" fn nsx_linux_install(_ctx: *mut c_void, env: napi_env) {
    let js = Js(env);
    let started = Instant::now();
    // Made before the runtime's state, which takes the thread-default context it finds.
    // Pushing it also acquires it, which would keep the poll thread from preparing it: released at once, it stays
    // this thread's default and is owned only while a thread prepares or dispatches it.
    if g_main_context_get_thread_default().is_null() {
        let context = g_main_context_new_with_flags(OWNERLESS_POLLING);
        g_main_context_push_thread_default(context);
        g_main_context_release(context);
    }
    let meta = match MetaFile::from_static(metadata()) {
        Ok(meta) => meta,
        Err(e) => return js.throw(&format!("NativeScript's Linux metadata: {e}")),
    };
    if let Err(e) = embed::install(env, Arc::new(MetaSet::new(vec![meta]))) {
        return js.throw(&format!("NativeScript's Linux runtime: {e}"));
    }
    let global = js.global();
    js.set(global, "__nsxNativeGlobals", js.function("__nsxNativeGlobals", Some(native_globals), null_mut()));
    if let Some(context) = embed::main_context() {
        start_pump(env, context);
    }
    let cost = js.object();
    js.set(cost, "installMs", js.number(started.elapsed().as_secs_f64() * 1000.0));
    js.set(cost, "metadataBytes", js.number(metadata().len() as f64));
    js.set(global, "__nsxLinux", cost);
}

/// `__nsxNativeGlobals(names)`: how many it defined.
unsafe extern "C" fn native_globals(env: napi_env, info: napi_callback_info) -> napi_value {
    let js = Js(env);
    let started = Instant::now();
    let mut argc = 1;
    let mut names = null_mut();
    napi_get_cb_info(env, info, &mut argc, &mut names, null_mut(), null_mut());
    let mut length = 0;
    if argc < 1 || napi_get_array_length(env, names, &mut length) != 0 {
        js.throw("__nsxNativeGlobals(names: string[])");
        return null_mut();
    }
    let mut list = Vec::with_capacity(length as usize);
    for i in 0..length {
        let mut name = null_mut();
        napi_get_element(env, names, i, &mut name);
        if let Ok(name) = js.rust_string(name) {
            list.push(name);
        }
    }
    match embed::define_globals(Some(list.iter().map(String::as_str))) {
        Ok(defined) => {
            if let Ok(cost) = js.get(js.global(), "__nsxLinux") {
                js.set(cost, "globalsMs", js.number(started.elapsed().as_secs_f64() * 1000.0));
                js.set(cost, "globalsAsked", js.number(list.len() as f64));
                js.set(cost, "globalsDefined", js.number(defined as f64));
            }
            js.number(defined as f64)
        }
        Err(e) => {
            js.throw(&e);
            null_mut()
        }
    }
}

/// A dispatch the poll thread asked for, done when the JS thread has run it.
struct Pump {
    context: usize,
    done: Mutex<bool>,
    finished: Condvar,
}

/// The poll thread: asks the context what to wait for, waits without owning it, then has the JS thread
/// dispatch it, one turn at a time.
unsafe fn start_pump(env: napi_env, context: usize) {
    let js = Js(env);
    let pump = Arc::new(Pump { context, done: Mutex::new(true), finished: Condvar::new() });
    let mut tsfn = null_mut();
    let status = napi_create_threadsafe_function(
        env,
        null_mut(),
        null_mut(),
        js.string("GLib"),
        0,
        1,
        null_mut(),
        None,
        Arc::into_raw(pump.clone()) as *mut c_void,
        Some(dispatch),
        &mut tsfn,
    );
    if status != 0 {
        return js.throw("NativeScript's Linux runtime: no thread-safe function for GLib");
    }
    let tsfn = tsfn as usize;
    std::thread::Builder::new()
        .name("nsx-glib".into())
        .spawn(move || {
            let context = pump.context as gpointer;
            let mut fds = vec![GPollFd { fd: -1, events: 0, revents: 0 }; 16];
            loop {
                if g_main_context_acquire(context) == 0 {
                    // the JS thread is iterating it itself, inside a call
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    continue;
                }
                let mut priority = 0;
                let ready = g_main_context_prepare(context, &mut priority) != 0;
                let mut timeout = -1;
                let mut n;
                loop {
                    n = g_main_context_query(context, priority, &mut timeout, fds.as_mut_ptr(), fds.len() as c_int) as usize;
                    if n <= fds.len() {
                        break;
                    }
                    fds.resize(n, GPollFd { fd: -1, events: 0, revents: 0 });
                }
                g_main_context_release(context);
                if !ready {
                    g_poll(fds.as_mut_ptr(), n as u32, timeout);
                }
                *pump.done.lock().unwrap() = false;
                if napi_call_threadsafe_function(tsfn as ThreadsafeFunction, null_mut(), 1) != 0 {
                    return;
                }
                let mut done = pump.done.lock().unwrap();
                while !*done {
                    done = pump.finished.wait(done).unwrap();
                }
            }
        })
        .ok();
}

unsafe extern "C" fn dispatch(_env: napi_env, _js_cb: napi_value, context: *mut c_void, _data: *mut c_void) {
    let pump = &*(context as *const Pump);
    // bounded: a source that keeps itself ready can't hold the JS thread
    for _ in 0..64 {
        if g_main_context_iteration(pump.context as gpointer, 0) == 0 {
            break;
        }
    }
    *pump.done.lock().unwrap() = true;
    pump.finished.notify_one();
}
