// Linked into the library only by `nsx-desktop.mjs build --probe`, for the seam test (desktop/test/run.mjs): a
// stand-in for a NativeScript runtime that binds through Node-API. It attaches as such a runtime would, through
// nsx_napi_attach, and gives modules two globals:
//
// - __nsxThread(): the calling thread's id.
// - __nsxWorker(ms, done): a thread of its own sleeps `ms`, then calls done(itsThreadId) through a thread-safe
//   function, which re-enters JavaScript as a turn on the JS thread, as a native API's completion would.
// - On Windows, __nsxCrashFilter(): hands the process's unhandled-exception filter a made-up exception that the
//   probe's own filter, installed when the library loads (before any runtime attaches, as a host's crash reporter
//   would be), resumes. Answers { replaced, forwarded, verdict }: whether the filter now installed is another, how
//   many times it passed the exception to the probe's, and what it returned. Nothing is raised, so nothing crashes.
#include "c/hermes_napi_c.h"
#include "nsx_desktop.h"

#include <chrono>
#include <thread>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#endif

namespace {

napi_value thread(napi_env env, napi_callback_info) {
  napi_value id;
  napi_create_double(env, static_cast<double>(nsx_thread_id()), &id);
  return id;
}

void settle(napi_env env, napi_value done, void *, void *data) {
  auto *worker = static_cast<uint64_t *>(data);
  if (env && done) {
    napi_value arg, receiver;
    napi_create_double(env, static_cast<double>(*worker), &arg);
    napi_get_undefined(env, &receiver);
    napi_call_function(env, receiver, done, 1, &arg, nullptr);
  }
  delete worker;
}

napi_value worker(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_valuetype type = napi_undefined;
  if (argc == 2) napi_typeof(env, argv[1], &type);
  if (type != napi_function) {
    napi_throw_type_error(env, nullptr, "__nsxWorker(ms, done)");
    return nullptr;
  }
  double ms = 0;
  napi_get_value_double(env, argv[0], &ms);
  napi_value name;
  napi_create_string_utf8(env, "__nsxWorker", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function tsfn;
  if (napi_create_threadsafe_function(env, argv[1], nullptr, name, 0, 1, nullptr, nullptr, nullptr, settle, &tsfn) != napi_ok) {
    napi_throw_error(env, nullptr, "__nsxWorker: no thread-safe function");
    return nullptr;
  }
  std::thread([tsfn, ms] {
    std::this_thread::sleep_for(std::chrono::microseconds(static_cast<int64_t>(ms * 1000)));
    napi_call_threadsafe_function(tsfn, new uint64_t(nsx_thread_id()), napi_tsfn_blocking);
    napi_release_threadsafe_function(tsfn, napi_tsfn_release);
  }).detach();
  return nullptr;
}

#ifdef _WIN32
// The customer bit set: no system exception has this code.
constexpr DWORD kMadeUp = 0xE0C5F17E;
LPTOP_LEVEL_EXCEPTION_FILTER before = nullptr;
LONG forwarded = 0;

LONG WINAPI filter(EXCEPTION_POINTERS *info) {
  if (info && info->ExceptionRecord && info->ExceptionRecord->ExceptionCode == kMadeUp) {
    forwarded++;
    return EXCEPTION_CONTINUE_EXECUTION;
  }
  return before ? before(info) : EXCEPTION_CONTINUE_SEARCH;
}

const bool filtering = (before = SetUnhandledExceptionFilter(filter), true);

napi_value crashFilter(napi_env env, napi_callback_info) {
  // The installed filter is only read by replacing it, so it is put straight back.
  LPTOP_LEVEL_EXCEPTION_FILTER top = SetUnhandledExceptionFilter(nullptr);
  SetUnhandledExceptionFilter(top);
  EXCEPTION_RECORD record{};
  record.ExceptionCode = kMadeUp;
  CONTEXT context{};
  RtlCaptureContext(&context);
  EXCEPTION_POINTERS pointers{&record, &context};
  LONG was = forwarded;
  LONG verdict = top ? top(&pointers) : EXCEPTION_CONTINUE_SEARCH;
  napi_value answer, value;
  napi_create_object(env, &answer);
  napi_get_boolean(env, top != nullptr && top != filter, &value);
  napi_set_named_property(env, answer, "replaced", value);
  napi_create_int32(env, forwarded - was, &value);
  napi_set_named_property(env, answer, "forwarded", value);
  napi_create_int32(env, verdict, &value);
  napi_set_named_property(env, answer, "verdict", value);
  return answer;
}
#endif

void install(void *, napi_env env) {
  napi_value global, fn;
  napi_get_global(env, &global);
  napi_create_function(env, "__nsxThread", NAPI_AUTO_LENGTH, thread, nullptr, &fn);
  napi_set_named_property(env, global, "__nsxThread", fn);
  napi_create_function(env, "__nsxWorker", NAPI_AUTO_LENGTH, worker, nullptr, &fn);
  napi_set_named_property(env, global, "__nsxWorker", fn);
#ifdef _WIN32
  napi_create_function(env, "__nsxCrashFilter", NAPI_AUTO_LENGTH, crashFilter, nullptr, &fn);
  napi_set_named_property(env, global, "__nsxCrashFilter", fn);
#endif
}

const bool attached = (nsx_napi_attach(install, nullptr), true);

}  // namespace
