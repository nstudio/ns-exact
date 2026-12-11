// Compiled as C: c/hermes_napi_c.h must stay a C header.
#include "c/hermes_napi_c.h"

napi_env smoke_create_env_c(void *vm_runtime) {
  return hermes_napi_c_create_env(vm_runtime, NULL);
}

size_t smoke_c_layout(size_t *host, size_t *script_flags, size_t *bytecode_flags) {
  *host = sizeof(struct hermes_napi_host);
  *script_flags = sizeof(struct hermes_run_script_flags);
  *bytecode_flags = sizeof(struct hermes_bytecode_flags);
  return 0;
}
