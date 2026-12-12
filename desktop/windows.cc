// Linked into nsx.dll on Windows: attaches NativeScript's Windows runtime (desktop/windows, the static library
// scripts/build-ns-windows.mjs builds) to the VM's Node-API env, before any module's bytecode runs.
#include "nsx_desktop.h"

extern "C" void nsx_windows_attach(void *ctx, struct napi_env__ *env);

namespace {

const bool attached = (nsx_napi_attach(nsx_windows_attach, nullptr), true);

}  // namespace
