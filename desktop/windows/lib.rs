//! NativeScript's Windows runtime (NativeScript/windows `runtime`, its Node-API engine) on the Node-API env of
//! nsx.dll's own Hermes. Linked into nsx.dll; desktop/windows.cc attaches it with nsx_napi_attach, so it runs on the
//! library's JS thread before any module's bytecode.
//!
//! A module then has the globals NativeScript's standalone Windows hosts give an app: `Windows`, the Windows Runtime
//! from the system's own metadata; `NSWinRT`, with `toPromise`, `interop`, `asDelegate` and `win32` (any DLL export,
//! typed at the call); `TextEncoder` and `TextDecoder`; `queueMicrotask`. Not the runtime's timers, WebSocket or
//! module loader, which its own event loop drives, nor `NSWinRT.dotnet` and the XAML items source, which need a
//! .NET bridge and a window.
//!
//! The runtime makes the JS thread a single-threaded apartment with a DispatcherQueue: what it hands that thread
//! from others (WinRT completions, delegates invoked elsewhere) arrives as window messages, which the library's JS
//! thread dispatches (desktop/nsx_desktop.cc).
//!
//! The runtime's own JavaScript (its prelude, the JS layers of its natives, the constructor wrapper of each WinRT
//! class) runs from bytecode scripts/build-ns-windows.mjs compiled with the hermesc Exact pins, found by a hash of
//! the source the runtime would compile. A source with no bytecode is compiled at run time, and counted in
//! `__nsxWindows.fromSource`.

use napi::{sys, Env, JsFunction, NapiRaw, NapiValue, Property};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr};
use std::time::Instant;

/// Hermes reads bytecode in place, aligned.
#[repr(C, align(16))]
struct Aligned<B: ?Sized>(B);

// `PRECOMPILED: &[(u64, usize, &CStr, &Aligned<[u8]>)]`: each source's FNV-1a 64 hash and length in UTF-8 bytes,
// the URL its stack frames name, and its bytecode.
include!(env!("NSX_WINDOWS_PRECOMPILED"));

/// hermes-napi/c/hermes_napi_c.h `struct hermes_bytecode_flags`.
#[repr(C)]
struct BytecodeFlags {
    struct_size: usize,
    persistent: bool,
    hides_epilogue: bool,
    funcs_are_builtins: bool,
}

extern "C" {
    // In the libhermesNapi nsx.dll links with this library.
    fn hermes_napi_c_run_bytecode(
        env: sys::napi_env,
        data: *const u8,
        size: usize,
        finalize_cb: *const c_void,
        finalize_hint: *mut c_void,
        source_url: *const c_char,
        flags: *const BytecodeFlags,
        result: *mut sys::napi_value,
    ) -> sys::napi_status;
}

fn fnv1a(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ byte as u64).wrapping_mul(0x0100_0000_01b3))
}

thread_local! {
    static FROM_SOURCE: Cell<u32> = const { Cell::new(0) };
    /// By env and hash. A precompiled function closes over nothing, so one serves every caller.
    static FUNCTIONS: RefCell<HashMap<(usize, u64), sys::napi_ref>> = RefCell::new(HashMap::new());
}

fn check(env: &Env, status: sys::napi_status, what: &str) -> napi::Result<()> {
    if status == sys::Status::napi_ok {
        return Ok(());
    }
    let mut pending = false;
    unsafe { sys::napi_is_exception_pending(env.raw(), &mut pending) };
    Err(napi::Error::new(napi::Status::from(status), format!("{what}{}", if pending { " (it threw)" } else { "" })))
}

/// What `source` evaluates to, run from its bytecode; None, counted, when there is none for it.
fn run_precompiled(env: &Env, source: &str, hash: u64) -> napi::Result<Option<sys::napi_value>> {
    let Some((_, _, url, bytecode)) = PRECOMPILED.iter().find(|(h, len, ..)| *h == hash && *len == source.len()) else {
        FROM_SOURCE.with(|n| n.set(n.get() + 1));
        return Ok(None);
    };
    let flags = BytecodeFlags {
        struct_size: std::mem::size_of::<BytecodeFlags>(),
        persistent: true,
        hides_epilogue: false,
        funcs_are_builtins: false,
    };
    let mut result: sys::napi_value = std::ptr::null_mut();
    let status = unsafe {
        hermes_napi_c_run_bytecode(env.raw(), bytecode.0.as_ptr(), bytecode.0.len(), std::ptr::null(), std::ptr::null_mut(),
            url.as_ptr(), &flags, &mut result)
    };
    check(env, status, &format!("{} did not run", url.to_string_lossy()))?;
    Ok(Some(result))
}

/// runtime::napi_engine::value::Precompiled.
fn precompiled_function(env: &Env, source: &str) -> napi::Result<Option<JsFunction>> {
    let hash = fnv1a(source);
    let key = (env.raw() as usize, hash);
    let mut value: sys::napi_value = std::ptr::null_mut();
    if let Some(reference) = FUNCTIONS.with(|f| f.borrow().get(&key).copied()) {
        check(env, unsafe { sys::napi_get_reference_value(env.raw(), reference, &mut value) }, "a precompiled function")?;
        return Ok(Some(unsafe { JsFunction::from_raw_unchecked(env.raw(), value) }));
    }
    let Some(value) = run_precompiled(env, source, hash)? else { return Ok(None) };
    let mut kind = sys::ValueType::napi_undefined;
    check(env, unsafe { sys::napi_typeof(env.raw(), value, &mut kind) }, "a precompiled function")?;
    if kind != sys::ValueType::napi_function {
        return Err(napi::Error::new(napi::Status::FunctionExpected, "precompiled source evaluated to no function".to_owned()));
    }
    let mut reference: sys::napi_ref = std::ptr::null_mut();
    check(env, unsafe { sys::napi_create_reference(env.raw(), value, 1, &mut reference) }, "a precompiled function")?;
    FUNCTIONS.with(|f| f.borrow_mut().insert(key, reference));
    Ok(Some(unsafe { JsFunction::from_raw_unchecked(env.raw(), value) }))
}

fn run_script(env: &Env, source: &str) -> napi::Result<()> {
    if run_precompiled(env, source, fnv1a(source))?.is_some() {
        return Ok(());
    }
    let script = env.create_string(source)?;
    let mut result: sys::napi_value = std::ptr::null_mut();
    let status = unsafe { sys::napi_run_script(env.raw(), script.raw(), &mut result) };
    check(env, status, "the runtime's prelude did not run")
}

unsafe extern "C" fn from_source(env: sys::napi_env, _: sys::napi_callback_info) -> sys::napi_value {
    let mut count: sys::napi_value = std::ptr::null_mut();
    sys::napi_create_uint32(env, FROM_SOURCE.with(Cell::get), &mut count);
    count
}

/// Leaves `__nsxWindows`, what each step of attaching took in ms and `fromSource`, for the seam test (desktop/test).
fn install(env: &Env) -> napi::Result<()> {
    use runtime::napi_engine::{delegate, interop, invoke, ns_proxy, text_encoding, win32};
    let mut cost = env.create_object()?;
    let mut mark = Instant::now();
    let mut step = |cost: &mut napi::JsObject, name: &str| -> napi::Result<()> {
        cost.set_named_property(name, env.create_double(mark.elapsed().as_secs_f64() * 1000.0)?)?;
        mark = Instant::now();
        Ok(())
    };
    invoke::ensure_winrt_initialized();
    step(&mut cost, "winrt")?;
    text_encoding::install(env)?;
    interop::install_interop(env)?;
    delegate::install_as_delegate(env)?;
    win32::install_win32(env)?;
    step(&mut cost, "natives")?;
    let windows = ns_proxy::create_namespace_proxy(env, "Windows")?;
    let mut global = env.get_global()?;
    global.set_named_property("Windows", windows)?;
    step(&mut cost, "namespace")?;
    run_script(env, ns_windows_common::prelude::PRELUDE)?;
    step(&mut cost, "prelude")?;
    cost.define_properties(&[Property::new("fromSource")?.with_getter(from_source)])?;
    global.set_named_property("__nsxWindows", cost)
}

/// desktop/nsx_desktop.h `NSXNapiAttachFn`. A failure is thrown into the env, where the library reports it.
#[no_mangle]
pub unsafe extern "C" fn nsx_windows_attach(_ctx: *mut c_void, env: sys::napi_env) {
    std::mem::forget(sys::setup());
    runtime::napi_engine::value::set_precompiled(precompiled_function);
    let env = Env::from_raw(env);
    if let Err(e) = install(&env) {
        let mut pending = false;
        sys::napi_is_exception_pending(env.raw(), &mut pending);
        if !pending {
            let _ = env.throw_error(&format!("NativeScript's Windows runtime: {}", e.reason), None);
        }
    }
}
