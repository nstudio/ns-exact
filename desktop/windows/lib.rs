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

use napi::{sys, Env, NapiRaw};
use std::ffi::c_void;
use std::time::Instant;

fn run_script(env: &Env, source: &str) -> napi::Result<()> {
    let script = env.create_string(source)?;
    let mut result: sys::napi_value = std::ptr::null_mut();
    let status = unsafe { sys::napi_run_script(env.raw(), script.raw(), &mut result) };
    if status != sys::Status::napi_ok {
        return Err(napi::Error::new(napi::Status::from(status), "the runtime's prelude did not run".to_owned()));
    }
    Ok(())
}

/// Leaves `__nsxWindows`, what each step of attaching took in ms, for the seam test (desktop/test).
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
    global.set_named_property("__nsxWindows", cost)
}

/// desktop/nsx_desktop.h `NSXNapiAttachFn`. A failure is thrown into the env, where the library reports it.
#[no_mangle]
pub unsafe extern "C" fn nsx_windows_attach(_ctx: *mut c_void, env: sys::napi_env) {
    std::mem::forget(sys::setup());
    let env = Env::from_raw(env);
    if let Err(e) = install(&env) {
        let mut pending = false;
        sys::napi_is_exception_pending(env.raw(), &mut pending);
        if !pending {
            let _ = env.throw_error(&format!("NativeScript's Windows runtime: {}", e.reason), None);
        }
    }
}
