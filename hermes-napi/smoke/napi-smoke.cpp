// Node-API smoke test shaped like NativeScript's embedding: a JSI HermesRuntime,
// the VM runtime reached through IHermes, a napi_env on top of it made through
// the C entry points, JS run both from source (napi_run_script) and from
// bytecode built by the pinned hermesc, microtasks drained through JSI.
//
//   napi-smoke <bytecode.hbc>

#include "hermes/hermes.h"
#include "jsi/hermes-interfaces.h"
#include "jsi/instrumentation.h"
#include "c/hermes_napi_c.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

static int failures = 0;
#define CHECK(cond)                                                  \
  do {                                                               \
    if (!(cond)) {                                                   \
      std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++failures;                                                    \
    }                                                                \
  } while (0)
#define OK(call) CHECK((call) == napi_ok)

// c_api.c: the C entry points and their structs as a C compiler sees them.
extern "C" napi_env smoke_create_env_c(void *vm_runtime);
extern "C" size_t smoke_c_layout(size_t *host, size_t *script_flags, size_t *bytecode_flags);

static int wrapFinalized = 0;
static int externalFinalized = 0;

struct Point {
  double x, y;
};

static napi_value nativeAdd(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double a = 0, b = 0;
  napi_get_value_double(env, argv[0], &a);
  napi_get_value_double(env, argv[1], &b);
  napi_value out;
  napi_create_double(env, a + b, &out);
  return out;
}

static napi_value nativeThrow(napi_env env, napi_callback_info) {
  napi_throw_type_error(env, "E_NATIVE", "thrown from C");
  return nullptr;
}

static napi_value pointCtor(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2], self;
  napi_get_cb_info(env, info, &argc, argv, &self, nullptr);
  auto *p = new Point{0, 0};
  napi_get_value_double(env, argv[0], &p->x);
  napi_get_value_double(env, argv[1], &p->y);
  napi_wrap(
      env, self, p,
      [](napi_env, void *data, void *) {
        delete static_cast<Point *>(data);
        ++wrapFinalized;
      },
      nullptr, nullptr);
  return self;
}

static napi_value pointLength(napi_env env, napi_callback_info info) {
  napi_value self;
  napi_get_cb_info(env, info, nullptr, nullptr, &self, nullptr);
  Point *p = nullptr;
  napi_unwrap(env, self, reinterpret_cast<void **>(&p));
  napi_value out;
  napi_create_double(env, p ? p->x * p->x + p->y * p->y : -1, &out);
  return out;
}

static napi_deferred pendingDeferred = nullptr;
static napi_value nativePromise(napi_env env, napi_callback_info) {
  napi_value promise;
  napi_create_promise(env, &pendingDeferred, &promise);
  return promise;
}

static napi_value global(napi_env env, const char *name) {
  napi_value g, v;
  napi_get_global(env, &g);
  napi_get_named_property(env, g, name, &v);
  return v;
}

static std::string str(napi_env env, napi_value v) {
  char buf[256];
  size_t len = 0;
  if (napi_get_value_string_utf8(env, v, buf, sizeof(buf), &len) != napi_ok)
    return "<not a string>";
  return std::string(buf, len);
}

static double num(napi_env env, napi_value v) {
  double d = -999;
  napi_get_value_double(env, v, &d);
  return d;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    std::fprintf(stderr, "usage: napi-smoke <bytecode.hbc>\n");
    return 2;
  }
  std::ifstream in(argv[1], std::ios::binary);
  std::vector<char> hbc((std::istreambuf_iterator<char>(in)), {});
  auto *root = facebook::jsi::castInterface<facebook::hermes::IHermesRootAPI>(
      facebook::hermes::makeHermesRootAPI());
  CHECK(root->isHermesBytecode(
      reinterpret_cast<const uint8_t *>(hbc.data()), hbc.size()));
  std::printf(
      "runtime bytecode version %u, file %zu bytes\n",
      root->getBytecodeVersion(), hbc.size());

  auto config = ::hermes::vm::RuntimeConfig::Builder()
                    .withMicrotaskQueue(true)
                    .build();
  std::unique_ptr<facebook::hermes::HermesRuntime> rt =
      facebook::hermes::makeHermesRuntime(config);
  auto *ih = facebook::jsi::castInterface<facebook::hermes::IHermes>(rt.get());
  CHECK(ih != nullptr);
  size_t hostSize = 0, scriptSize = 0, bytecodeSize = 0;
  smoke_c_layout(&hostSize, &scriptSize, &bytecodeSize);
  CHECK(hostSize == sizeof(hermes_napi_host));
  CHECK(scriptSize == sizeof(hermes_run_script_flags));
  CHECK(bytecodeSize == sizeof(hermes_bytecode_flags));
  napi_env env = smoke_create_env_c(ih->getVMRuntimeUnsafe());
  CHECK(env != nullptr);

  napi_handle_scope scope;
  OK(napi_open_handle_scope(env, &scope));

  // Objects, functions, strings, classes with wrap/unwrap.
  napi_value g, fn, obj, s, cls;
  OK(napi_get_global(env, &g));
  OK(napi_create_function(env, "nativeAdd", NAPI_AUTO_LENGTH, nativeAdd, nullptr, &fn));
  OK(napi_set_named_property(env, g, "nativeAdd", fn));
  OK(napi_create_function(env, "nativeThrow", NAPI_AUTO_LENGTH, nativeThrow, nullptr, &fn));
  OK(napi_set_named_property(env, g, "nativeThrow", fn));
  OK(napi_create_function(env, "nativePromise", NAPI_AUTO_LENGTH, nativePromise, nullptr, &fn));
  OK(napi_set_named_property(env, g, "nativePromise", fn));
  napi_property_descriptor methods[] = {
      {"length2", nullptr, pointLength, nullptr, nullptr, nullptr, napi_default, nullptr}};
  OK(napi_define_class(env, "Point", NAPI_AUTO_LENGTH, pointCtor, nullptr, 1, methods, &cls));
  OK(napi_set_named_property(env, g, "Point", cls));
  OK(napi_create_object(env, &obj));
  OK(napi_create_string_utf8(env, "héllo ✓", NAPI_AUTO_LENGTH, &s));
  OK(napi_set_named_property(env, obj, "greeting", s));
  OK(napi_set_named_property(env, g, "fromNative", obj));

  // External with a finalizer, dropped so the GC can take it.
  {
    napi_handle_scope inner;
    OK(napi_open_handle_scope(env, &inner));
    napi_value ext;
    OK(napi_create_external(
        env, nullptr, [](napi_env, void *, void *) { ++externalFinalized; },
        nullptr, &ext));
    OK(napi_close_handle_scope(env, inner));
  }

  // References: a weak ref to an object that JS keeps alive survives GC.
  napi_value kept;
  OK(napi_create_object(env, &kept));
  OK(napi_set_named_property(env, g, "kept", kept));
  napi_ref keptRef;
  OK(napi_create_reference(env, kept, 0, &keptRef));

  // Source through napi_run_script.
  napi_value src, res;
  OK(napi_create_string_utf8(
      env,
      "globalThis.srcResult = nativeAdd(40, 2) + ':' + fromNative.greeting;"
      "srcResult",
      NAPI_AUTO_LENGTH, &src));
  OK(napi_run_script(env, src, &res));
  CHECK(str(env, res) == "42:héllo ✓");

  // Bytecode from the pinned hermesc.
  auto *copy = new uint8_t[hbc.size()];
  std::memcpy(copy, hbc.data(), hbc.size());
  hermes_bytecode_flags bflags{};
  bflags.struct_size = sizeof(bflags);
  napi_status st = hermes_napi_c_run_bytecode(
      env, copy, hbc.size(),
      [](const uint8_t *d, size_t, void *) { delete[] d; }, nullptr,
      "smoke.hbc", &bflags, &res);
  CHECK(st == napi_ok);
  if (st != napi_ok) {
    napi_value err;
    napi_get_and_clear_last_exception(env, &err);
    napi_value msg;
    napi_coerce_to_string(env, err, &msg);
    std::fprintf(stderr, "bytecode threw: %s\n", str(env, msg).c_str());
  }
  CHECK(num(env, global(env, "bcAdd")) == 7);
  CHECK(str(env, global(env, "bcCaught")) == "TypeError:thrown from C:E_NATIVE");
  CHECK(num(env, global(env, "bcPointLen")) == 25);
  CHECK(str(env, global(env, "bcStack")).find("smoke") != std::string::npos);

  // Exceptions thrown by JS surface as napi_pending_exception.
  OK(napi_create_string_utf8(env, "throw new RangeError('from JS')", NAPI_AUTO_LENGTH, &src));
  CHECK(napi_run_script(env, src, &res) == napi_pending_exception);
  bool pending = false;
  OK(napi_is_exception_pending(env, &pending));
  CHECK(pending);
  napi_value err, msg;
  OK(napi_get_and_clear_last_exception(env, &err));
  OK(napi_get_named_property(env, err, "message", &msg));
  CHECK(str(env, msg) == "from JS");

  // Promises: resolve from C, continuation runs when JSI drains microtasks.
  CHECK(pendingDeferred != nullptr);
  napi_value fortyTwo;
  OK(napi_create_int32(env, 42, &fortyTwo));
  OK(napi_resolve_deferred(env, pendingDeferred, fortyTwo));
  CHECK(num(env, global(env, "bcAwaited")) == -1);
  rt->drainMicrotasks();
  CHECK(num(env, global(env, "bcAwaited")) == 42);
  napi_value jsPromise = global(env, "bcJsPromise");
  bool isPromise = false;
  OK(napi_is_promise(env, jsPromise, &isPromise));
  CHECK(isPromise);

  // GC: the external is collected, the weakly referenced global survives.
  OK(napi_close_handle_scope(env, scope));
  OK(napi_open_handle_scope(env, &scope));
  rt->instrumentation().collectGarbage("smoke");
  OK(hermes_napi_c_drain_finalizers(env));
  CHECK(externalFinalized == 1);
  napi_value keptAgain;
  OK(napi_get_reference_value(env, keptRef, &keptAgain));
  CHECK(keptAgain != nullptr);
  OK(napi_delete_reference(env, keptRef));
  OK(napi_close_handle_scope(env, scope));

  // Teardown in the embedder-driven order; wrapped Points still reachable
  // from JS are finalized by the Runtime's finalizeAll.
  int wrapsBefore = wrapFinalized;
  OK(hermes_napi_c_shutdown_env(env));
  rt.reset();
  hermes_napi_c_delete_env(env);
  CHECK(wrapFinalized > wrapsBefore);

  std::printf(
      "%s (wrap finalizers %d, external finalizers %d)\n",
      failures ? "FAILED" : "all checks passed", wrapFinalized,
      externalFinalized);
  return failures ? 1 : 0;
}
