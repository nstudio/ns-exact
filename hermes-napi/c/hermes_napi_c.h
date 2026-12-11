// C linkage for the Hermes-specific entry points of napi/hermes_napi.h, which
// that header declares as C++ (mangled, with default arguments). The napi_*
// functions themselves are C already (hermes/napi/js_native_api.h).
//
// The structs are napi/hermes_napi.h's, field for field: in C++ this header
// takes them from there, in C it declares the same layout.
#ifndef HERMES_NAPI_C_H
#define HERMES_NAPI_C_H

#ifdef __cplusplus
#include "napi/hermes_napi.h"
#else
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "hermes/napi/node_api.h"

struct hermes_napi_host {
  void (*post_work)(
      void *loop_data,
      void *work_data,
      void (*execute)(void *work_data),
      void (*complete)(void *work_data, napi_status status));
  bool (*cancel_work)(void *loop_data, void *work_data);
  void (*post_task)(
      void *loop_data,
      void *task_data,
      void (*callback)(void *task_data));
  void *data;
  struct uv_loop_s *uv_loop;
  void (*fatal_exception)(void *data, napi_env env, napi_value err);
  void (*ref_loop)(void *loop_data);
  void (*unref_loop)(void *loop_data);
};

struct hermes_run_script_flags {
  size_t struct_size;
  bool strict;
  bool enable_ts;
  bool persistent;
};

struct hermes_bytecode_flags {
  size_t struct_size;
  bool persistent;
  bool hides_epilogue;
  bool funcs_are_builtins;
};
#endif

typedef void (*hermes_napi_c_finalize_buffer)(
    const uint8_t *data,
    size_t size,
    void *hint);

EXTERN_C_START

// hermes_runtime is a hermes::vm::Runtime * (from JSI:
// castInterface<IHermes>(runtime)->getVMRuntimeUnsafe()). host may be null.
NAPI_EXTERN napi_env NAPI_CDECL hermes_napi_c_create_env(
    void *hermes_runtime,
    struct hermes_napi_host *host);
NAPI_EXTERN napi_status NAPI_CDECL
hermes_napi_c_drain_finalizers(napi_env env);
// Before the Runtime is destroyed.
NAPI_EXTERN napi_status NAPI_CDECL hermes_napi_c_shutdown_env(napi_env env);
// After the Runtime is destroyed.
NAPI_EXTERN void NAPI_CDECL hermes_napi_c_delete_env(napi_env env);
NAPI_EXTERN const napi_module *NAPI_CDECL
hermes_napi_c_get_last_registered_module(void);
NAPI_EXTERN napi_status NAPI_CDECL hermes_napi_c_load_module(
    napi_env env,
    const char *path,
    napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL hermes_napi_c_run_script(
    napi_env env,
    const uint8_t *data,
    size_t size,
    hermes_napi_c_finalize_buffer finalize_cb,
    void *finalize_hint,
    const char *source_url,
    const struct hermes_run_script_flags *flags,
    napi_value *result);
NAPI_EXTERN napi_status NAPI_CDECL hermes_napi_c_run_bytecode(
    napi_env env,
    const uint8_t *data,
    size_t size,
    hermes_napi_c_finalize_buffer finalize_cb,
    void *finalize_hint,
    const char *source_url,
    const struct hermes_bytecode_flags *flags,
    napi_value *result);

EXTERN_C_END

#endif // HERMES_NAPI_C_H
