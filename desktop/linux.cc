// Linked into the library for Linux triples (scripts/nsx-desktop.mjs): attaches NativeScript's Linux
// runtime, desktop/linux/, to the VM's Node-API env, so its globals exist before any module runs.
#include "c/hermes_napi_c.h"
#include "nsx_desktop.h"

extern "C" void nsx_linux_install(void *ctx, napi_env env);

namespace {
const bool attached = (nsx_napi_attach(nsx_linux_install, nullptr), true);
}
