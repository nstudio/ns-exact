#include "c/hermes_napi_c.h"

#include <type_traits>

static_assert(std::is_standard_layout<hermes_napi_host>::value, "C layout");
static_assert(std::is_standard_layout<hermes_run_script_flags>::value, "C layout");
static_assert(std::is_standard_layout<hermes_bytecode_flags>::value, "C layout");

extern "C" {

napi_env hermes_napi_c_create_env(void *hermes_runtime, hermes_napi_host *host) {
  return hermes_napi_create_env(hermes_runtime, host);
}

napi_status hermes_napi_c_drain_finalizers(napi_env env) {
  return hermes_napi_drain_finalizers(env);
}

napi_status hermes_napi_c_shutdown_env(napi_env env) {
  return hermes_napi_shutdown_env(env);
}

void hermes_napi_c_delete_env(napi_env env) {
  hermes_napi_delete_env(env);
}

const napi_module *hermes_napi_c_get_last_registered_module(void) {
  return hermes_napi_get_last_registered_module();
}

napi_status hermes_napi_c_load_module(napi_env env, const char *path, napi_value *result) {
  return hermes_napi_load_module(env, path, result);
}

napi_status hermes_napi_c_run_script(
    napi_env env,
    const uint8_t *data,
    size_t size,
    hermes_napi_c_finalize_buffer finalize_cb,
    void *finalize_hint,
    const char *source_url,
    const hermes_run_script_flags *flags,
    napi_value *result) {
  return hermes_run_script(env, data, size, finalize_cb, finalize_hint, source_url, flags, result);
}

napi_status hermes_napi_c_run_bytecode(
    napi_env env,
    const uint8_t *data,
    size_t size,
    hermes_napi_c_finalize_buffer finalize_cb,
    void *finalize_hint,
    const char *source_url,
    const hermes_bytecode_flags *flags,
    napi_value *result) {
  return hermes_run_bytecode(env, data, size, finalize_cb, finalize_hint, source_url, flags, result);
}

}  // extern "C"
