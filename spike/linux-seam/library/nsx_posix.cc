// A stand-in for NativeScript's nsx library on a host with no main run loop to borrow, as Exact's
// Linux host is: the nsx_* seam of bridge/nsx.h over the module's own Hermes, with bridge/runtime.ts
// as the JavaScript side unchanged. It binds no platform API; it is the shape a libnsx.so takes.
//
// Threads: every entry point may be called from any thread. JavaScript runs only on one thread the
// library owns, started by the first nsx_attach: nsx_call and nsx_attach wait for their turn there,
// nsx_later queues its turn and returns. Host callbacks (log, changed, reply) are made from that
// thread. Timers a session arms with `after` run on that thread's clock when the host gives no
// `after` of its own.
#include <hermes/hermes.h>
#include <jsi/jsi.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fstream>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#if defined(__APPLE__)
#include <pthread.h>
#else
#include <sys/syscall.h>
#include <unistd.h>
#endif

// The seam is all the library exports; Hermes, JSI and the rest stay hidden.
#pragma GCC visibility push(default)
#include "nsx.h"
extern "C" {
// Spike additions to nsx.h.
int nsx_load(const uint8_t *bytecode, size_t length, char **error);
int nsx_running(void);
uint64_t nsx_thread_id(void);
}
#pragma GCC visibility pop

using namespace facebook;

namespace {

using Clock = std::chrono::steady_clock;
constexpr uint32_t kTurnBudgetMs = 100;

class OwnedBytes : public jsi::Buffer {
 public:
  explicit OwnedBytes(std::vector<uint8_t> bytes) : bytes_(std::move(bytes)) {}
  size_t size() const override { return bytes_.size(); }
  const uint8_t *data() const override { return bytes_.data(); }

 private:
  std::vector<uint8_t> bytes_;
};

char *dupString(const std::string &text) {
  char *out = static_cast<char *>(malloc(text.size() + 1));
  memcpy(out, text.c_str(), text.size() + 1);
  return out;
}

uint64_t threadId() {
#if defined(__APPLE__)
  uint64_t id = 0;
  pthread_threadid_np(nullptr, &id);
  return id;
#else
  return static_cast<uint64_t>(syscall(SYS_gettid));
#endif
}

// The loop: what the JS thread runs, guarded by `mu`.
struct Timer {
  uint64_t client;
  uint64_t token;
};
std::mutex mu;
std::condition_variable wake;
std::deque<std::function<void()>> tasks;
std::multimap<Clock::time_point, Timer> timers;
bool loopStarted = false;
std::shared_ptr<jsi::Buffer> loaded;
thread_local bool onJsThread = false;
std::atomic<bool> running{false};
const Clock::time_point epoch = Clock::now();

void fireTimer(const Timer &timer);

void loop() {
  onJsThread = true;
  std::unique_lock<std::mutex> lock(mu);
  for (;;) {
    if (!tasks.empty()) {
      auto task = std::move(tasks.front());
      tasks.pop_front();
      lock.unlock();
      task();
      lock.lock();
    } else if (!timers.empty() && timers.begin()->first <= Clock::now()) {
      Timer timer = timers.begin()->second;
      timers.erase(timers.begin());
      lock.unlock();
      fireTimer(timer);
      lock.lock();
    } else if (timers.empty()) {
      wake.wait(lock);
    } else {
      wake.wait_until(lock, timers.begin()->first);
    }
  }
}

void post(std::function<void()> task) {
  {
    std::lock_guard<std::mutex> lock(mu);
    if (!loopStarted) {
      loopStarted = true;
      std::thread(loop).detach();
    }
    tasks.push_back(std::move(task));
  }
  wake.notify_one();
}

template <typename T>
T onJs(std::function<T()> fn) {
  if (onJsThread) return fn();
  std::packaged_task<T()> task(std::move(fn));
  auto result = task.get_future();
  post([&task] { task(); });
  return result.get();
}

struct VM {
  std::unique_ptr<facebook::hermes::HermesRuntime> rt;
  std::map<uint64_t, NSXHost> clients;
  uint64_t nextClient = 1;
  uint64_t current = 0;
  std::string startError;
  std::string startCost;
  // Callbacks a worker thread settles, by id; JS thread only.
  std::map<uint64_t, std::shared_ptr<jsi::Function>> work;
  uint64_t nextWork = 1;
};

// The bridge caches JSI values it never releases, so the VM lives for the process. JS thread only.
VM *vm = nullptr;

const NSXHost *hostFor(uint64_t client) {
  auto found = vm->clients.find(client);
  if (found != vm->clients.end()) return &found->second;
  return vm->clients.empty() ? nullptr : &vm->clients.begin()->second;
}

void report(const std::string &message) {
  if (auto *host = hostFor(vm->current); host && host->log) host->log(host->ctx, message.c_str());
  else fprintf(stderr, "[ns] %s\n", message.c_str());
}

jsi::Object seam() { return vm->rt->global().getPropertyAsObject(*vm->rt, "__nsx"); }

std::string explained(const std::string &message) {
  if (message.find("timed out") == std::string::npos) return message;
  return "TimeoutError: native.ts ran longer than " + std::to_string(kTurnBudgetMs) +
         " ms in one turn and was stopped; move long work into a Promise that native code settles";
}

template <typename Fn>
bool guarded(uint64_t client, char **error, Fn &&fn) {
  uint64_t outer = vm->current;
  vm->current = client;
  bool ok = false;
  if (!outer) vm->rt->watchTimeLimit(kTurnBudgetMs);
  try {
    fn();
    ok = true;
  } catch (const jsi::JSError &e) {
    std::string message = explained(e.getMessage() + "\n" + e.getStack());
    if (error) *error = dupString(message); else report(message);
  } catch (const std::exception &e) {
    std::string message = explained(e.what());
    if (error) *error = dupString(message); else report(message);
  }
  if (!outer) {
    vm->rt->unwatchTimeLimit();
    try {
      seam().getPropertyAsFunction(*vm->rt, "breakCheck").call(*vm->rt);
    } catch (const std::exception &) {
    }
  }
  try {
    vm->rt->drainMicrotasks();
  } catch (const std::exception &e) {
    report(e.what());
  }
  vm->current = outer;
  return ok;
}

void fireTimer(const Timer &timer) {
  if (!vm || !vm->rt || !vm->clients.count(timer.client)) return;
  guarded(timer.client, nullptr, [&] {
    seam().getPropertyAsFunction(*vm->rt, "fireAfter").call(*vm->rt, static_cast<double>(timer.client), static_cast<double>(timer.token));
  });
}

jsi::Value str(jsi::Runtime &rt, const char *text) { return jsi::String::createFromUtf8(rt, text ? text : ""); }
std::string text(jsi::Runtime &rt, const jsi::Value &v) { return v.isString() ? v.getString(rt).utf8(rt) : std::string(); }
uint64_t number(const jsi::Value &v) { return v.isNumber() ? static_cast<uint64_t>(v.getNumber()) : 0; }

template <typename Fn>
void hostFn(jsi::Runtime &rt, jsi::Object &target, const char *name, Fn fn) {
  target.setProperty(rt, name, jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, name), 0,
      [fn](jsi::Runtime &r, const jsi::Value &, const jsi::Value *a, size_t count) -> jsi::Value {
        const NSXHost *host = count ? hostFor(number(a[0])) : nullptr;
        if (!host) return jsi::Value::undefined();
        return fn(r, *host, number(a[0]), a);
      }));
}

void installHost() {
  jsi::Runtime &rt = *vm->rt;
  jsi::Object host(rt);
  hostFn(rt, host, "log", [](jsi::Runtime &r, const NSXHost &h, uint64_t, const jsi::Value *a) {
    if (h.log) h.log(h.ctx, text(r, a[1]).c_str());
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "changed", [](jsi::Runtime &r, const NSXHost &h, uint64_t, const jsi::Value *a) {
    if (h.changed) h.changed(h.ctx, text(r, a[1]).c_str());
    return jsi::Value::undefined();
  });
  // With no clock from the host, the library's own: ms since it loaded.
  hostFn(rt, host, "now", [](jsi::Runtime &, const NSXHost &h, uint64_t, const jsi::Value *) {
    if (h.now) return jsi::Value(h.now(h.ctx));
    return jsi::Value(std::chrono::duration<double, std::milli>(Clock::now() - epoch).count());
  });
  hostFn(rt, host, "frames", [](jsi::Runtime &, const NSXHost &h, uint64_t client, const jsi::Value *a) {
    if (h.frames) h.frames(h.ctx, number(a[1]), a[2].getBool() ? 1 : 0);
    else if (a[2].getBool()) report("session.frames: this host gives a module no frame clock");
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "after", [](jsi::Runtime &, const NSXHost &h, uint64_t client, const jsi::Value *a) {
    if (h.after) {
      h.after(h.ctx, number(a[1]), a[2].getNumber());
    } else {
      auto due = Clock::now() + std::chrono::microseconds(static_cast<int64_t>(a[2].getNumber() * 1000));
      std::lock_guard<std::mutex> lock(mu);
      timers.emplace(due, Timer{client, number(a[1])});
    }
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "cancelAfter", [](jsi::Runtime &, const NSXHost &h, uint64_t client, const jsi::Value *a) {
    if (h.cancel_after) {
      h.cancel_after(h.ctx, number(a[1]));
      return jsi::Value::undefined();
    }
    std::lock_guard<std::mutex> lock(mu);
    for (auto it = timers.begin(); it != timers.end();) {
      if (it->second.client == client && it->second.token == number(a[1])) it = timers.erase(it);
      else ++it;
    }
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "reply", [](jsi::Runtime &r, const NSXHost &h, uint64_t, const jsi::Value *a) {
    if (h.reply) h.reply(h.ctx, number(a[1]), static_cast<int>(a[2].getNumber()), text(r, a[3]).c_str());
    return jsi::Value::undefined();
  });
  // A painted host places no platform views, so a module's views and hatches have nowhere to go.
  hostFn(rt, host, "event", [](jsi::Runtime &, const NSXHost &, uint64_t, const jsi::Value *) { return jsi::Value::undefined(); });
  hostFn(rt, host, "act", [](jsi::Runtime &, const NSXHost &, uint64_t, const jsi::Value *) { return jsi::Value::undefined(); });
  hostFn(rt, host, "diag", [](jsi::Runtime &r, const NSXHost &h, uint64_t, const jsi::Value *a) {
    if (!h.diag) return jsi::Value(0);
    return jsi::Value(static_cast<double>(h.diag(h.ctx, static_cast<uint32_t>(a[1].getNumber()), text(r, a[2]).c_str(),
                                                  a[3].isNumber() ? a[3].getNumber() : 0, text(r, a[4]).c_str())));
  });
  rt.global().setProperty(rt, "__nsxHost", host);

  // What a native API's completion looks like on this host: work on a thread of its own, whose
  // result re-enters JavaScript as a turn on the JS thread. `__nsxWorker(ms, done)` calls
  // done(workerThreadId) after ms; `__nsxThread()` is the calling thread's id.
  rt.global().setProperty(rt, "__nsxThread", jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "__nsxThread"), 0,
      [](jsi::Runtime &, const jsi::Value &, const jsi::Value *, size_t) { return jsi::Value(static_cast<double>(threadId())); }));
  rt.global().setProperty(rt, "__nsxWorker", jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, "__nsxWorker"), 2,
      [](jsi::Runtime &r, const jsi::Value &, const jsi::Value *a, size_t count) -> jsi::Value {
        if (count < 2 || !a[1].isObject() || !a[1].getObject(r).isFunction(r)) throw jsi::JSError(r, "__nsxWorker(ms, done)");
        uint64_t id = vm->nextWork++;
        vm->work[id] = std::make_shared<jsi::Function>(a[1].getObject(r).getFunction(r));
        double ms = a[0].isNumber() ? a[0].getNumber() : 0;
        std::thread([id, ms] {
          std::this_thread::sleep_for(std::chrono::microseconds(static_cast<int64_t>(ms * 1000)));
          uint64_t worker = threadId();
          post([id, worker] {
            auto found = vm->work.find(id);
            if (found == vm->work.end()) return;
            auto done = found->second;
            vm->work.erase(found);
            guarded(0, nullptr, [&] { done->call(*vm->rt, static_cast<double>(worker)); });
          });
        }).detach();
        return jsi::Value::undefined();
      }));
}

std::unique_ptr<facebook::hermes::HermesRuntime> makeRuntime() {
  auto gc = ::hermes::vm::GCConfig::Builder().withMaxHeapSize(64 << 20).build();
  auto config = ::hermes::vm::RuntimeConfig::Builder().withEnableEval(false).withMicrotaskQueue(true).withGCConfig(gc).build();
  return facebook::hermes::makeHermesRuntime(config);
}

// JS thread only. Evaluates the bytecode the last nsx_load gave; once started, a later nsx_load is
// not evaluated.
bool start() {
  if (vm) return vm->rt != nullptr;
  vm = new VM();
  std::shared_ptr<jsi::Buffer> bytes;
  {
    std::lock_guard<std::mutex> lock(mu);
    bytes = loaded;
  }
  if (!bytes) {
    vm->startError = "no module bytecode: call nsx_load first";
    return false;
  }
  auto began = Clock::now();
  auto ms = [&] { return std::chrono::duration<double, std::milli>(Clock::now() - began).count(); };
  try {
    vm->rt = makeRuntime();
    double made = ms();
    installHost();
    vm->rt->evaluateJavaScript(bytes, "native.hbc");
    vm->rt->drainMicrotasks();
    char line[200];
    snprintf(line, sizeof line, "NativeScript stand-in start: vm %.1f ms, bytecode (%zu bytes) %.1f ms, on thread %llu", made,
             bytes->size(), ms() - made, static_cast<unsigned long long>(threadId()));
    vm->startCost = line;
  } catch (const jsi::JSError &e) {
    vm->startError = e.getMessage() + "\n" + e.getStack();
    vm->rt.reset();
    return false;
  } catch (const std::exception &e) {
    vm->startError = e.what();
    vm->rt.reset();
    return false;
  }
  running = true;
  return true;
}

}  // namespace

extern "C" {

int nsx_load(const uint8_t *bytecode, size_t length, char **error) {
  if (!bytecode || !length) {
    if (error) *error = dupString("nsx_load: no bytecode");
    return 0;
  }
  std::lock_guard<std::mutex> lock(mu);
  loaded = std::make_shared<OwnedBytes>(std::vector<uint8_t>(bytecode, bytecode + length));
  return 1;
}

int nsx_running(void) { return running ? 1 : 0; }

uint64_t nsx_thread_id(void) { return threadId(); }

uint64_t nsx_attach(const char *module, const NSXHost *host, char **error) {
  std::string name = module ? module : "";
  NSXHost copy = *host;
  return onJs<uint64_t>([&]() -> uint64_t {
    if (!start()) {
      if (error) *error = dupString("NativeScript did not start: " + vm->startError);
      return 0;
    }
    uint64_t client = vm->nextClient++;
    vm->clients[client] = copy;
    bool ok = guarded(client, error, [&] {
      jsi::Runtime &rt = *vm->rt;
      seam().getPropertyAsFunction(rt, "attach").call(rt, static_cast<double>(client), str(rt, name.c_str()), copy.agent != 0);
    });
    if (!ok) {
      vm->clients.erase(client);
      return 0;
    }
    if (!vm->startCost.empty() && copy.log) {
      copy.log(copy.ctx, vm->startCost.c_str());
      vm->startCost.clear();
    }
    return client;
  });
}

uint64_t nsx_attach_flat(const char *module, void *ctx, NSXLogFn log, NSXTopicFn changed, NSXNowFn now,
                         NSXFramesFn frames, NSXAfterFn after, NSXCancelFn cancel_after, NSXReplyFn reply,
                         NSXEventFn event, NSXActFn act, uint32_t agent, char **error) {
  NSXHost host{ctx, log, changed, now, frames, after, cancel_after, reply, event, act, nullptr, agent};
  return nsx_attach(module, &host, error);
}

void nsx_detach(uint64_t client) {
  onJs<int>([&] {
    if (!vm || !vm->rt || !vm->clients.count(client)) return 0;
    guarded(client, nullptr, [&] {
      seam().getPropertyAsFunction(*vm->rt, "detach").call(*vm->rt, static_cast<double>(client));
    });
    vm->clients.erase(client);
    std::lock_guard<std::mutex> lock(mu);
    for (auto it = timers.begin(); it != timers.end();) {
      if (it->second.client == client) it = timers.erase(it);
      else ++it;
    }
    return 0;
  });
}

void nsx_free(char *text) { free(text); }

char *nsx_call(uint64_t client, const char *request, char **error) {
  std::string body = request ? request : "";
  return onJs<char *>([&]() -> char * {
    if (!vm || !vm->rt || !vm->clients.count(client)) {
      if (error) *error = dupString("no NativeScript client " + std::to_string(client));
      return nullptr;
    }
    char *out = nullptr;
    guarded(client, error, [&] {
      jsi::Runtime &rt = *vm->rt;
      auto result = seam().getPropertyAsFunction(rt, "call").call(rt, static_cast<double>(client), str(rt, body.c_str()));
      out = dupString(result.isString() ? result.getString(rt).utf8(rt) : "{}");
    });
    return out;
  });
}

void nsx_later(uint64_t client, const char *request, uint64_t token) {
  std::string body = request ? request : "";
  post([client, body, token] {
    const NSXHost *host = vm && vm->rt ? hostFor(client) : nullptr;
    if (!host || !vm->clients.count(client)) return;
    char *error = nullptr;
    bool ok = guarded(client, &error, [&] {
      jsi::Runtime &rt = *vm->rt;
      seam().getPropertyAsFunction(rt, "later").call(rt, static_cast<double>(client), str(rt, body.c_str()), static_cast<double>(token));
    });
    if (!ok) {
      report(error ? error : "native.later failed");
      if (host->reply) host->reply(host->ctx, token, 500, error ? error : "native.later failed");
      free(error);
    }
  });
}

void nsx_fire_after(uint64_t client, uint64_t token) {
  post([client, token] { fireTimer(Timer{client, token}); });
}

}  // extern "C"
