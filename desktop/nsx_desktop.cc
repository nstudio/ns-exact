// NativeScript's VM for a painted Exact host (desktop/nsx_desktop.h): the module's own copy of the Hermes Exact
// pins, a JS thread the library owns, and a Node-API env over the same runtime (hermes-napi/), with
// bridge/runtime.ts as the JavaScript side. It binds no platform API itself: a NativeScript runtime that does
// attaches through nsx_napi_attach.
#include <hermes/hermes.h>
#include <jsi/hermes-interfaces.h>
#include <jsi/instrumentation.h>
#include <jsi/jsi.h>

#include "c/hermes_napi_c.h"

#include <algorithm>
#include <cctype>
#include <atomic>
#include <cmath>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <filesystem>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#if defined(_WIN32)
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <psapi.h>
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "ws2_32.lib")
#elif defined(__APPLE__)
#include <mach/mach.h>
#include <pthread.h>
#endif
#if !defined(_WIN32)
#include <netdb.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#if !defined(__APPLE__)
#include <sys/syscall.h>
#endif
#endif

#if defined(_WIN32)
#define NSX_API __declspec(dllexport)
#else
#define NSX_API __attribute__((visibility("default")))
#endif

// Only nsx_* (NSX_API) and Node-API (by the link) are exported; Hermes and JSI stay hidden, so the library
// never binds to a Hermes the host executable links, nor that to it.
#include "nsx_desktop.h"

using namespace facebook;

namespace {

using Clock = std::chrono::steady_clock;
constexpr uint32_t kTurnBudgetMs = 100;
const Clock::time_point loadedAt = Clock::now();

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
#if defined(_WIN32)
  return GetCurrentThreadId();
#elif defined(__APPLE__)
  uint64_t id = 0;
  pthread_threadid_np(nullptr, &id);
  return id;
#else
  return static_cast<uint64_t>(syscall(SYS_gettid));
#endif
}

double residentMB() {
#if defined(_WIN32)
  PROCESS_MEMORY_COUNTERS counters;
  if (!GetProcessMemoryInfo(GetCurrentProcess(), &counters, sizeof counters)) return 0;
  return counters.WorkingSetSize / 1048576.0;
#elif defined(__APPLE__)
  task_vm_info_data_t info;
  mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
  if (task_info(mach_task_self(), TASK_VM_INFO, reinterpret_cast<task_info_t>(&info), &count) != KERN_SUCCESS) return 0;
  return info.phys_footprint / 1048576.0;
#else
  long pages = 0, resident = 0;
  FILE *statm = fopen("/proc/self/statm", "r");
  if (!statm) return 0;
  int read = fscanf(statm, "%ld %ld", &pages, &resident);
  fclose(statm);
  return read == 2 ? resident * static_cast<double>(sysconf(_SC_PAGESIZE)) / 1048576.0 : 0;
#endif
}

double msSince(Clock::time_point from) { return std::chrono::duration<double, std::milli>(Clock::now() - from).count(); }

// The JS thread's loop: tasks first, then due timers, and on Windows its window messages before both. Guarded by
// `mu`. Never destroyed: the detached JS thread may still wait on them while the process exits.
struct Timer {
  uint64_t client;
  uint64_t token;
};
// Set in a token that is a global timer's (setTimeout's) id rather than a session.after token from bridge/runtime.ts,
// whose tokens count up from 1 and never reach it.
constexpr uint64_t kGlobalTimer = 1ull << 52;
std::mutex &mu = *new std::mutex;
std::condition_variable &wake = *new std::condition_variable;
std::deque<std::function<void()>> &tasks = *new std::deque<std::function<void()>>;
std::multimap<Clock::time_point, Timer> &timers = *new std::multimap<Clock::time_point, Timer>;
bool loopStarted = false;
thread_local bool onJsThread = false;
std::atomic<bool> running{false};

void fireTimer(const Timer &timer);

#if defined(_WIN32)
void dispatchMessages();

// On Windows the JS thread is a UI thread too: a runtime attached there (NativeScript's Windows runtime) makes it a
// single-threaded apartment with a DispatcherQueue, whose work, WinRT's completions and COM's calls in arrive as
// window messages. So the loop waits on the thread's message queue as well as on this event.
HANDLE wakeEvent() {
  static HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  return event;
}
#endif

void notify() {
  wake.notify_one();
#if defined(_WIN32)
  SetEvent(wakeEvent());
#endif
}

void loop() {
  onJsThread = true;
  std::unique_lock<std::mutex> lock(mu);
  for (;;) {
#if defined(_WIN32)
    if (HIWORD(GetQueueStatus(QS_ALLINPUT))) {
      lock.unlock();
      dispatchMessages();
      lock.lock();
    }
#endif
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
    } else {
#if defined(_WIN32)
      DWORD ms = INFINITE;
      if (!timers.empty()) {
        auto until = std::chrono::ceil<std::chrono::milliseconds>(timers.begin()->first - Clock::now()).count();
        ms = static_cast<DWORD>(std::min<long long>(std::max<long long>(until, 0), INFINITE - 1));
      }
      HANDLE event = wakeEvent();
      lock.unlock();
      MsgWaitForMultipleObjectsEx(1, &event, ms, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
      lock.lock();
#else
      if (timers.empty()) wake.wait(lock);
      else wake.wait_until(lock, timers.begin()->first);
#endif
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
  notify();
}

// Runs fn on the JS thread and waits for it; on the JS thread itself, runs it at once.
template <typename T>
T onJs(std::function<T()> fn) {
  if (onJsThread) return fn();
  auto task = std::make_shared<std::packaged_task<T()>>(std::move(fn));
  auto result = task->get_future();
  post([task] { (*task)(); });
  return result.get();
}

struct NapiAttach {
  NSXNapiAttachFn fn;
  void *ctx;
};

// Registered before the VM started; static-initialization order makes these function-local.
std::mutex &napiMu() {
  static std::mutex m;
  return m;
}
std::vector<NapiAttach> &napiPending() {
  static std::vector<NapiAttach> pending;
  return pending;
}
// Set, under napiMu, once the env exists and the pending attaches are taken: a later attach runs on the JS thread.
bool napiOpen = false;

// One setTimeout or setInterval. Times are ms on its owner's clock (the host's `now`, else the library's).
struct JsTimer {
  jsi::Value callback;
  jsi::Value self;
  std::vector<jsi::Value> args;
  // The client whose turn made it (or the only client attached), whose detach drops it; 0 for none.
  uint64_t owner = 0;
  bool repeats = false;
  double interval = 0;
  double start = 0;
  double due = 0;
  int nesting = 0;
};

struct VM {
  std::unique_ptr<facebook::hermes::HermesRuntime> rt;
  napi_env env = nullptr;
  hermes_napi_host napiHost{};
  std::shared_ptr<OwnedBytes> bytecode;
  // The bundle evaluated last: the attach's, or development bytecode that replaced it.
  std::shared_ptr<OwnedBytes> live;
  std::map<uint64_t, NSXDesktopHost> clients;
  uint64_t nextClient = 1;
  // Whose turn is running: console output from JavaScript goes to its log.
  uint64_t current = 0;
  // Turns entered and not yet left: only the outermost runs under the budget.
  int depth = 0;
  std::string startError;
  // What starting cost, logged once to the first client.
  std::string startCost;
  std::map<uint64_t, JsTimer> jsTimers;
  uint64_t nextJsTimer = 1;
  // The nesting level of the timer whose callback is running, 0 outside one.
  int timerNesting = 0;
  // nsx_eval results by id; an empty string is one still pending.
  std::map<uint64_t, std::string> evals;
  uint64_t nextEval = 1;
};

// The bridge caches JSI values it never releases, so the VM lives for the process. JS thread only.
VM *vm = nullptr;

// A detached client's host is gone: what JavaScript still sends it (a late reply) is dropped, never sent to another.
const NSXDesktopHost *hostFor(uint64_t client) {
  auto found = vm->clients.find(client);
  return found != vm->clients.end() ? &found->second : nullptr;
}

// Log lines with no client of their own (Node-API turns, the runtime's own) go to the first client's log.
const NSXDesktopHost *logHost(uint64_t client) {
  if (const NSXDesktopHost *host = hostFor(client)) return host;
  return vm->clients.empty() ? nullptr : &vm->clients.begin()->second;
}

void logLine(const NSXDesktopHost *host, const std::string &line) {
  if (host && host->log) host->log(host->ctx, line.c_str());
  else fprintf(stderr, "[ns] %s\n", line.c_str());
}

void report(const std::string &message) { logLine(vm ? logHost(vm->current) : nullptr, message); }

jsi::Object seam() { return vm->rt->global().getPropertyAsObject(*vm->rt, "__nsx"); }

// Hermes raises its timeout as an error no JavaScript can catch; say what stopped it.
std::string explained(const std::string &message) {
  if (message.find("timed out") == std::string::npos) return message;
  return "TimeoutError: native.ts ran longer than " + std::to_string(kTurnBudgetMs) +
         " ms in one turn and was stopped; move long work into a Promise that native code settles";
}

// One turn of JavaScript on the JS thread. The outermost turn runs under the budget (unless `budget` is false) and
// is followed by microtasks and the finalizers Node-API queued; a nested turn (a host callback calling back in)
// runs inside it, so microtasks never run in the middle of synchronous JavaScript.
template <typename Fn>
bool guarded(uint64_t client, char **error, Fn &&fn, bool budget = true) {
  if (!vm || !vm->rt) {
    if (error) *error = dupString("NativeScript is not running");
    return false;
  }
  uint64_t outer = vm->current;
  bool outermost = vm->depth++ == 0;
  budget = budget && outermost;
  vm->current = client;
  bool ok = false;
  if (budget) vm->rt->watchTimeLimit(kTurnBudgetMs);
  auto started = Clock::now();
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
  if (budget) {
    vm->rt->unwatchTimeLimit();
    double ms = msSince(started);
    if (ms >= kTurnBudgetMs) {
      try {
        seam().getPropertyAsFunction(*vm->rt, "breakCheck").call(*vm->rt);
      } catch (const std::exception &) {
      }
      if (ok) report("native.ts ran " + std::to_string(static_cast<int>(ms)) + " ms, over its " + std::to_string(kTurnBudgetMs) +
                     " ms budget, in native calls Hermes cannot stop");
    }
  }
  if (outermost) {
    try {
      vm->rt->drainMicrotasks();
    } catch (const std::exception &e) {
      report(e.what());
    }
    if (vm->env) hermes_napi_c_drain_finalizers(vm->env);
  }
  vm->current = outer;
  vm->depth--;
  return ok;
}

void fireJsTimer(uint64_t client, uint64_t id);

void fireTimer(const Timer &timer) {
  if (!vm || !vm->rt) return;
  if (timer.token & kGlobalTimer) return fireJsTimer(timer.client, timer.token & ~kGlobalTimer);
  if (!vm->clients.count(timer.client)) return;
  guarded(timer.client, nullptr, [&] {
    seam().getPropertyAsFunction(*vm->rt, "fireAfter").call(*vm->rt, static_cast<double>(timer.client), static_cast<double>(timer.token));
  });
}

jsi::Value str(jsi::Runtime &rt, const char *text) { return jsi::String::createFromUtf8(rt, text ? text : ""); }
std::string text(jsi::Runtime &rt, const jsi::Value &v) { return v.isString() ? v.getString(rt).utf8(rt) : std::string(); }
double real(const jsi::Value &v) {
  double d = v.isNumber() ? v.getNumber() : 0;
  return d == d ? d : 0;
}
uint64_t number(const jsi::Value &v) {
  double d = real(v);
  return d > 0 && d < 18446744073709549568.0 ? static_cast<uint64_t>(d) : 0;
}
bool truthy(const jsi::Value &v) { return v.isBool() ? v.getBool() : real(v) != 0; }

constexpr size_t kHostArgs = 5;

// Every host function takes the client first; missing arguments read as undefined.
template <typename Fn>
void hostFn(jsi::Runtime &rt, jsi::Object &target, const char *name, Fn fn) {
  target.setProperty(rt, name, jsi::Function::createFromHostFunction(
      rt, jsi::PropNameID::forAscii(rt, name), 0,
      [fn](jsi::Runtime &r, const jsi::Value &, const jsi::Value *args, size_t count) -> jsi::Value {
        jsi::Value a[kHostArgs];
        for (size_t i = 0; i < kHostArgs && i < count; i++) a[i] = jsi::Value(r, args[i]);
        const NSXDesktopHost *host = hostFor(number(a[0]));
        if (!host) return jsi::Value::undefined();
        return fn(r, *host, number(a[0]), static_cast<const jsi::Value *>(a));
      }));
}

void installHost() {
  jsi::Runtime &rt = *vm->rt;
  jsi::Object host(rt);
  hostFn(rt, host, "log", [](jsi::Runtime &r, const NSXDesktopHost &h, uint64_t, const jsi::Value *a) {
    logLine(&h, text(r, a[1]));
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "changed", [](jsi::Runtime &r, const NSXDesktopHost &h, uint64_t, const jsi::Value *a) {
    if (h.changed) h.changed(h.ctx, text(r, a[1]).c_str());
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "now", [](jsi::Runtime &, const NSXDesktopHost &h, uint64_t, const jsi::Value *) {
    return jsi::Value(h.now ? h.now(h.ctx) : msSince(loadedAt));
  });
  hostFn(rt, host, "frames", [](jsi::Runtime &, const NSXDesktopHost &h, uint64_t, const jsi::Value *a) {
    if (h.frames) h.frames(h.ctx, number(a[1]), truthy(a[2]) ? 1 : 0);
    else if (truthy(a[2])) report("session.frames: this host gives a module no frame clock");
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "after", [](jsi::Runtime &, const NSXDesktopHost &h, uint64_t client, const jsi::Value *a) {
    if (h.after) {
      h.after(h.ctx, number(a[1]), real(a[2]));
      return jsi::Value::undefined();
    }
    double ms = std::min(std::max(real(a[2]), 0.0), 2147483647.0);
    auto due = Clock::now() + std::chrono::microseconds(static_cast<int64_t>(ms * 1000));
    {
      std::lock_guard<std::mutex> lock(mu);
      timers.emplace(due, Timer{client, number(a[1])});
    }
    notify();
    return jsi::Value::undefined();
  });
  hostFn(rt, host, "cancelAfter", [](jsi::Runtime &, const NSXDesktopHost &h, uint64_t client, const jsi::Value *a) {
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
  hostFn(rt, host, "reply", [](jsi::Runtime &r, const NSXDesktopHost &h, uint64_t, const jsi::Value *a) {
    if (h.reply) h.reply(h.ctx, number(a[1]), static_cast<int>(number(a[2])), text(r, a[3]).c_str());
    return jsi::Value::undefined();
  });
  // A painted host places no platform views, so a module's view events and element actions go nowhere.
  hostFn(rt, host, "event", [](jsi::Runtime &, const NSXDesktopHost &, uint64_t, const jsi::Value *) { return jsi::Value::undefined(); });
  hostFn(rt, host, "act", [](jsi::Runtime &, const NSXDesktopHost &, uint64_t, const jsi::Value *) { return jsi::Value::undefined(); });
  hostFn(rt, host, "diag", [](jsi::Runtime &r, const NSXDesktopHost &h, uint64_t, const jsi::Value *a) {
    if (!h.diag) return jsi::Value(0);
    return jsi::Value(static_cast<double>(h.diag(h.ctx, static_cast<uint32_t>(number(a[1])), text(r, a[2]).c_str(), real(a[3]),
                                                  text(r, a[4]).c_str())));
  });
  rt.global().setProperty(rt, "__nsxHost", host);
}

// setTimeout, setInterval, clearTimeout and clearInterval, as NativeScript's runtimes give them (the Android
// runtime's Timers is the model): each callback is a turn of its own on the JS thread, microtasks drained after it;
// it gets the extra arguments, and as `this` the object setTimeout was called on, else the global. Timers due
// together fire in the order they were made. A delay that is not a positive number is 0, and past 2^31 - 1 ms it is
// that. From the fifth nested level on, a delay under 4 ms is 4 ms. An interval keeps to multiples of its period
// from its start, skipping those it missed. A host that gives `after` drives the timers its client owns, so the
// agent's clock moves them as it moves session.after; otherwise the library's loop does, on its own clock.
uint64_t timerOwner() {
  if (vm->current && vm->clients.count(vm->current)) return vm->current;
  return vm->clients.size() == 1 ? vm->clients.begin()->first : 0;
}

double clockOf(uint64_t owner) {
  const NSXDesktopHost *host = hostFor(owner);
  return host && host->now ? host->now(host->ctx) : msSince(loadedAt);
}

void armJsTimer(uint64_t id, JsTimer &t, int nesting) {
  double now = clockOf(t.owner);
  t.nesting = nesting + 1;
  if (t.nesting >= 5 && t.interval < 4) {
    t.interval = 4;
    t.start = now;
  }
  t.due = t.interval <= 0 ? now : t.start + t.interval * (std::floor(std::max(now - t.start, 0.0) / t.interval) + 1);
  uint64_t token = kGlobalTimer | id;
  const NSXDesktopHost *host = hostFor(t.owner);
  if (host && host->after) {
    host->after(host->ctx, token, t.due - now);
    return;
  }
  // On the library's clock the due time is exact, so timers made in order stay in order.
  auto due = host && host->now ? Clock::now() + std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double, std::milli>(t.due - now))
                               : loadedAt + std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double, std::milli>(t.due));
  {
    std::lock_guard<std::mutex> lock(mu);
    timers.emplace(due, Timer{t.owner, token});
  }
  notify();
}

void disarmJsTimer(uint64_t id, const JsTimer &t) {
  uint64_t token = kGlobalTimer | id;
  const NSXDesktopHost *host = hostFor(t.owner);
  if (host && host->after) {
    if (host->cancel_after) host->cancel_after(host->ctx, token);
    return;
  }
  std::lock_guard<std::mutex> lock(mu);
  for (auto it = timers.begin(); it != timers.end();) {
    if (it->second.token == token) it = timers.erase(it);
    else ++it;
  }
}

void fireJsTimer(uint64_t client, uint64_t id) {
  auto found = vm->jsTimers.find(id);
  if (found == vm->jsTimers.end() || found->second.owner != client) return;
  jsi::Runtime &rt = *vm->rt;
  JsTimer &t = found->second;
  int nesting = t.nesting;
  jsi::Value callback(rt, t.callback), self(rt, t.self);
  std::vector<jsi::Value> args;
  for (const auto &a : t.args) args.emplace_back(rt, a);
  // An interval is armed again before its callback, which may clear it.
  if (t.repeats) {
    t.start = t.due;
    armJsTimer(id, t, nesting);
  } else {
    vm->jsTimers.erase(found);
  }
  vm->timerNesting = nesting;
  guarded(client, nullptr, [&] {
    callback.getObject(rt).getFunction(rt).callWithThis(rt, self.getObject(rt), static_cast<const jsi::Value *>(args.data()), args.size());
  });
  vm->timerNesting = 0;
}

double delayOf(jsi::Runtime &rt, const jsi::Value &v) {
  double ms = 0;
  if (v.isNumber()) ms = v.getNumber();
  else if (v.isBool()) ms = v.getBool() ? 1 : 0;
  else if (v.isString()) ms = std::strtod(v.getString(rt).utf8(rt).c_str(), nullptr);
  return ms > 0 ? std::min(ms, 2147483647.0) : 0;
}

void installTimers() {
  jsi::Runtime &rt = *vm->rt;
  jsi::Object global = rt.global();
  auto set = [&](const char *name, bool repeats) {
    global.setProperty(rt, name, jsi::Function::createFromHostFunction(
        rt, jsi::PropNameID::forAscii(rt, name), 2,
        [name, repeats](jsi::Runtime &r, const jsi::Value &self, const jsi::Value *args, size_t count) -> jsi::Value {
          if (!count || !args[0].isObject() || !args[0].getObject(r).isFunction(r))
            throw jsi::JSError(r, r.global().getPropertyAsFunction(r, "TypeError").callAsConstructor(
                r, jsi::String::createFromUtf8(r, std::string(name) + " takes a function; this VM compiles no source, so no string of code")));
          uint64_t id = vm->nextJsTimer++;
          JsTimer &t = vm->jsTimers[id];
          t.callback = jsi::Value(r, args[0]);
          t.self = self.isObject() ? jsi::Value(r, self) : jsi::Value(r.global());
          for (size_t i = 2; i < count; i++) t.args.emplace_back(r, args[i]);
          t.owner = timerOwner();
          t.repeats = repeats;
          t.interval = count > 1 ? delayOf(r, args[1]) : 0;
          t.start = clockOf(t.owner);
          armJsTimer(id, t, vm->timerNesting);
          return jsi::Value(static_cast<double>(id));
        }));
  };
  set("setTimeout", false);
  set("setInterval", true);
  auto clear = [](jsi::Runtime &, const jsi::Value &, const jsi::Value *args, size_t count) -> jsi::Value {
    uint64_t id = count ? number(args[0]) : 0;
    auto found = vm->jsTimers.find(id);
    if (found == vm->jsTimers.end()) return jsi::Value::undefined();
    disarmJsTimer(id, found->second);
    vm->jsTimers.erase(found);
    return jsi::Value::undefined();
  };
  global.setProperty(rt, "clearTimeout", jsi::Function::createFromHostFunction(rt, jsi::PropNameID::forAscii(rt, "clearTimeout"), 1, clear));
  global.setProperty(rt, "clearInterval", jsi::Function::createFromHostFunction(rt, jsi::PropNameID::forAscii(rt, "clearInterval"), 1, clear));
}

// `exception` as a string, empty when it has none.
std::string napiText(napi_env env, napi_value exception) {
  napi_value text = nullptr;
  size_t length = 0;
  if (!exception || napi_coerce_to_string(env, exception, &text) != napi_ok ||
      napi_get_value_string_utf8(env, text, nullptr, 0, &length) != napi_ok)
    return "";
  std::string value(length, '\0');
  napi_get_value_string_utf8(env, text, value.data(), length + 1, &length);
  return value;
}

// A JavaScript error inside a Node-API call stays pending on the env, not thrown: report and clear it, so it
// never surfaces in the next, unrelated call.
void reportNapiException() {
  bool pending = false;
  if (!vm->env || napi_is_exception_pending(vm->env, &pending) != napi_ok || !pending) return;
  napi_value exception = nullptr;
  napi_get_and_clear_last_exception(vm->env, &exception);
  std::string value = napiText(vm->env, exception);
  report("Node-API: uncaught exception" + (value.empty() ? "" : ": " + explained(value)));
}

// A turn on behalf of Node-API: its env's handle scope around it, and its pending exception reported after.
template <typename Fn>
void napiTurn(Fn &&fn, bool budget = true) {
  if (!vm || !vm->rt || !vm->env) return;
  napi_handle_scope scope = nullptr;
  napi_open_handle_scope(vm->env, &scope);
  guarded(0, nullptr, [&] {
    fn();
    reportNapiException();
  }, budget);
  if (scope) napi_close_handle_scope(vm->env, scope);
}

// Node-API's event loop is the JS thread's: a task is a turn there, and async work runs on a thread of its own
// whose completion is a turn.
#if defined(_WIN32)
// The JS thread's window messages, in one turn: what they run reaches JavaScript through Node-API.
void dispatchMessages() {
  auto dispatch = [] {
    MSG msg;
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }
  };
  if (vm && vm->rt && vm->env) napiTurn(dispatch);
  else dispatch();
}
#endif

void napiPostTask(void *, void *data, void (*callback)(void *)) {
  post([data, callback] { napiTurn([&] { callback(data); }); });
}

void napiPostWork(void *, void *data, void (*execute)(void *), void (*complete)(void *, napi_status)) {
  std::thread([data, execute, complete] {
    execute(data);
    post([data, complete] { napiTurn([&] { complete(data, napi_ok); }); });
  }).detach();
}

bool napiCancelWork(void *, void *) { return false; }

// A runtime's uncaught error (a C callback's exception): reported, never fatal.
void napiFatal(void *, napi_env env, napi_value exception) {
  std::string value = napiText(env, exception);
  report("Node-API: uncaught exception" + (value.empty() ? "" : ": " + explained(value)));
}

// A runtime's own setup is not a module's turn: it runs without the budget.
void runNapiAttach(const NapiAttach &attach) {
  napiTurn([&] { attach.fn(attach.ctx, vm->env); }, false);
}

std::unique_ptr<facebook::hermes::HermesRuntime> makeRuntime() {
  auto gc = ::hermes::vm::GCConfig::Builder().withMaxHeapSize(64 << 20).build();
  auto config = ::hermes::vm::RuntimeConfig::Builder().withEnableEval(false).withMicrotaskQueue(true).withGCConfig(gc).build();
  return facebook::hermes::makeHermesRuntime(config);
}

// After a failed start: the env shuts down before the Runtime it points into is destroyed, and is deleted after.
void stopped() {
  vm->jsTimers.clear();
  if (vm->env) hermes_napi_c_shutdown_env(vm->env);
  vm->rt.reset();
  if (vm->env) hermes_napi_c_delete_env(vm->env);
  vm->env = nullptr;
}

#ifndef NSX_RELEASE
// Development bytecode (nsx_dev_bytecode): a file the library reads when the VM starts and then watches, or a URL it
// long-polls. A sidecar replaces the file by renaming a new one over it; a reader that caught a partial write sees the
// file change again.
std::mutex &devMu() {
  static std::mutex m;
  return m;
}
std::string &devPath() {
  static std::string path;
  return path;
}

struct DevStamp {
  bool exists = false;
  std::filesystem::file_time_type time{};
  uintmax_t size = 0;
  bool operator==(const DevStamp &o) const { return exists == o.exists && time == o.time && size == o.size; }
};

std::filesystem::path fsPath(const std::string &utf8) {
  return std::filesystem::path(std::u8string(reinterpret_cast<const char8_t *>(utf8.data()), utf8.size()));
}

DevStamp stampOf(const std::string &path) {
  DevStamp s;
  std::error_code ec;
  auto p = fsPath(path);
  s.time = std::filesystem::last_write_time(p, ec);
  if (ec) return s;
  s.size = std::filesystem::file_size(p, ec);
  s.exists = !ec;
  return s;
}

// Empty when the file is missing or empty. On Windows it is opened sharing delete, so a writer can rename a new file
// over it while it is read.
std::shared_ptr<OwnedBytes> readDev(const std::string &path) {
  std::vector<uint8_t> bytes;
#if defined(_WIN32)
  int wide = MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, nullptr, 0);
  std::wstring name(wide > 0 ? wide : 0, L'\0');
  if (wide > 0) MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, name.data(), wide);
  HANDLE file = CreateFileW(name.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return nullptr;
  char buffer[64 * 1024];
  DWORD read = 0;
  while (ReadFile(file, buffer, sizeof buffer, &read, nullptr) && read) bytes.insert(bytes.end(), buffer, buffer + read);
  CloseHandle(file);
#else
  FILE *file = fopen(path.c_str(), "rb");
  if (!file) return nullptr;
  char buffer[64 * 1024];
  size_t read;
  while ((read = fread(buffer, 1, sizeof buffer, file)) > 0) bytes.insert(bytes.end(), buffer, buffer + read);
  fclose(file);
#endif
  if (bytes.empty()) return nullptr;
  return std::make_shared<OwnedBytes>(std::move(bytes));
}

bool sameContent(const OwnedBytes &a, const OwnedBytes &b) { return a.size() == b.size() && memcmp(a.data(), b.data(), a.size()) == 0; }

// JS thread only. Evaluates `bytes` in the running VM; the bundle that ran before stays when it throws.
void runDev(const std::shared_ptr<OwnedBytes> &bytes, const std::string &path) {
  if (!vm || !vm->rt || (vm->live && sameContent(*vm->live, *bytes))) return;
  char *error = nullptr;
  bool ok = guarded(0, &error, [&] { vm->rt->evaluateJavaScript(bytes, "native.hbc"); }, false);
  if (!ok) {
    report("development bytecode from " + path + " did not run, so the bundle before it still does: " + (error ? error : ""));
    free(error);
    return;
  }
  vm->live = bytes;
  std::vector<NSXDesktopHost> hosts;
  for (const auto &entry : vm->clients) hosts.push_back(entry.second);
  for (const auto &h : hosts) {
    logLine(&h, "reloaded native.ts");
    if (h.changed) h.changed(h.ctx, "nsx:reload");
  }
}

bool isUrl(const std::string &source) { return source.rfind("http://", 0) == 0; }

// SHA-256, as lowercase hex: the version a development server compares `after` with.
std::string sha256Hex(const uint8_t *data, size_t size) {
  static const uint32_t k[64] = {
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
      0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
      0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
      0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
      0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
      0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
  uint32_t h[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  auto rotr = [](uint32_t x, int n) { return (x >> n) | (x << (32 - n)); };
  std::vector<uint8_t> m(data, data + size);
  m.push_back(0x80);
  while (m.size() % 64 != 56) m.push_back(0);
  uint64_t bits = static_cast<uint64_t>(size) * 8;
  for (int i = 7; i >= 0; i--) m.push_back(static_cast<uint8_t>(bits >> (i * 8)));
  for (size_t off = 0; off < m.size(); off += 64) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++)
      w[i] = (uint32_t(m[off + 4 * i]) << 24) | (uint32_t(m[off + 4 * i + 1]) << 16) | (uint32_t(m[off + 4 * i + 2]) << 8) | m[off + 4 * i + 3];
    for (int i = 16; i < 64; i++) {
      uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
      uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (int i = 0; i < 64; i++) {
      uint32_t t1 = hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
      uint32_t t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      hh = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  static const char digits[] = "0123456789abcdef";
  std::string hex;
  for (uint32_t v : h)
    for (int i = 28; i >= 0; i -= 4) hex += digits[(v >> i) & 15];
  return hex;
}

#if defined(_WIN32)
using Socket = SOCKET;
const Socket kNoSocket = INVALID_SOCKET;
void closeSocket(Socket s) { closesocket(s); }
#else
using Socket = int;
const Socket kNoSocket = -1;
void closeSocket(Socket s) { close(s); }
#endif

// One GET to http://host[:port]/path over a socket of its own, Connection: close. Returns the status (0 when the
// exchange failed) and fills `body` for a 200.
int httpGet(const std::string &url, std::vector<uint8_t> &body) {
#if defined(_WIN32)
  static bool started = [] {
    WSADATA data;
    return WSAStartup(MAKEWORD(2, 2), &data) == 0;
  }();
  if (!started) return 0;
#endif
  std::string rest = url.substr(7);
  size_t slash = rest.find('/');
  std::string authority = rest.substr(0, slash), target = slash == std::string::npos ? "/" : rest.substr(slash);
  std::string host = authority, port = "80";
  size_t colon = authority.rfind(':');
  if (colon != std::string::npos && authority.find(']') == std::string::npos) {
    host = authority.substr(0, colon);
    port = authority.substr(colon + 1);
  }
  if (!host.empty() && host.front() == '[') host = host.substr(1, host.size() - 2);
  addrinfo hints{}, *found = nullptr;
  hints.ai_socktype = SOCK_STREAM;
  if (getaddrinfo(host.c_str(), port.c_str(), &hints, &found) != 0 || !found) return 0;
  Socket s = kNoSocket;
  for (addrinfo *a = found; a && s == kNoSocket; a = a->ai_next) {
    s = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
    if (s == kNoSocket) continue;
    if (connect(s, a->ai_addr, static_cast<int>(a->ai_addrlen)) != 0) {
      closeSocket(s);
      s = kNoSocket;
    }
  }
  freeaddrinfo(found);
  if (s == kNoSocket) return 0;
  // Longer than a long-polling server holds a request.
#if defined(_WIN32)
  DWORD wait = 60000;
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&wait), sizeof wait);
#else
  timeval wait{60, 0};
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof wait);
#endif
  std::string request = "GET " + target + " HTTP/1.1\r\nHost: " + authority + "\r\nAccept: application/octet-stream\r\nConnection: close\r\n\r\n";
  bool sent = send(s, request.data(), static_cast<int>(request.size()), 0) == static_cast<int>(request.size());
  std::vector<uint8_t> raw;
  char buffer[64 * 1024];
  for (;;) {
    int got = sent ? static_cast<int>(recv(s, buffer, sizeof buffer, 0)) : 0;
    if (got <= 0) break;
    raw.insert(raw.end(), buffer, buffer + got);
  }
  closeSocket(s);
  static const char separator[] = "\r\n\r\n";
  auto end = std::search(raw.begin(), raw.end(), separator, separator + 4);
  if (end == raw.end()) return 0;
  std::string head(raw.begin(), end);
  int status = 0;
  if (sscanf(head.c_str(), "HTTP/1.%*d %d", &status) != 1) return 0;
  if (status != 200) return status;
  std::string lower = head;
  std::transform(lower.begin(), lower.end(), lower.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
  std::vector<uint8_t> payload(end + 4, raw.end());
  if (lower.find("transfer-encoding: chunked") != std::string::npos) {
    size_t at = 0;
    for (;;) {
      size_t line = std::search(payload.begin() + at, payload.end(), separator, separator + 2) - payload.begin();
      if (line >= payload.size()) return 0;
      size_t chunk = std::strtoul(std::string(payload.begin() + at, payload.begin() + line).c_str(), nullptr, 16);
      at = line + 2;
      if (!chunk) break;
      if (at + chunk > payload.size()) return 0;
      body.insert(body.end(), payload.begin() + at, payload.begin() + at + chunk);
      at += chunk + 2;
    }
  } else {
    size_t length = lower.find("content-length:");
    if (length != std::string::npos) {
      size_t want = std::strtoul(lower.c_str() + length + 15, nullptr, 10);
      if (payload.size() < want) return 0;
      payload.resize(want);
    }
    body = std::move(payload);
  }
  return status;
}

// Long-polls `url`?after=<the version last received>: 200 is other bytecode, 204 or 304 none newer. A server that
// answers at once without holding the request is asked at most four times a second; one that fails, once a second.
void pollDev(std::string url, std::string seen) {
  std::thread([url, seen]() mutable {
    for (;;) {
      auto began = Clock::now();
      std::vector<uint8_t> body;
      int status = httpGet(url + (url.find('?') == std::string::npos ? "?" : "&") + "after=" + seen, body);
      bool changed = false;
      if (status == 200 && !body.empty()) {
        std::string version = sha256Hex(body.data(), body.size());
        if (version != seen) {
          seen = version;
          changed = true;
          auto bytes = std::make_shared<OwnedBytes>(std::move(body));
          post([bytes, url] { runDev(bytes, url); });
        }
      }
      auto pause = status == 0 || status >= 400 ? std::chrono::milliseconds(1000)
                   : !changed && Clock::now() - began < std::chrono::milliseconds(250) ? std::chrono::milliseconds(250)
                                                                                         : std::chrono::milliseconds(0);
      std::this_thread::sleep_for(pause);
    }
  }).detach();
}

std::string quoted(const std::string &text) {
  std::string out = "\"";
  for (unsigned char c : text) {
    if (c == '"' || c == '\\') { out += '\\'; out += static_cast<char>(c); }
    else if (c == '\n') out += "\\n";
    else if (c < 0x20) { char esc[8]; snprintf(esc, sizeof esc, "\\u%04x", c); out += esc; }
    else out += static_cast<char>(c);
  }
  return out + "\"";
}

std::string errorJson(const std::string &message) { return "{\"error\":" + quoted(message) + "}"; }

// JSON.stringify inside the VM; undefined, and anything else it answers with no text for, is null.
std::string valueJson(jsi::Runtime &rt, const jsi::Value &value) {
  auto json = rt.global().getPropertyAsObject(rt, "JSON").getPropertyAsFunction(rt, "stringify").call(rt, value);
  return "{\"value\":" + (json.isString() ? json.getString(rt).utf8(rt) : std::string("null")) + "}";
}

std::string rejectionJson(jsi::Runtime &rt, const jsi::Value &reason) {
  try {
    std::string message = reason.toString(rt).utf8(rt);
    if (reason.isObject()) {
      auto stack = reason.getObject(rt).getProperty(rt, "stack");
      // A stack opens with the error's own text.
      if (stack.isString()) message = stack.getString(rt).utf8(rt);
    }
    return errorJson(message);
  } catch (const std::exception &e) {
    return errorJson(e.what());
  }
}

// A result nobody polls (its caller gave up) is dropped, oldest first.
void keepEval(uint64_t id, std::string json) {
  vm->evals[id] = std::move(json);
  while (vm->evals.size() > 64) vm->evals.erase(vm->evals.begin());
}

// JS thread only.
std::string evalHere(std::shared_ptr<OwnedBytes> bytes) {
  if (!vm || !vm->rt) return errorJson("NativeScript is not running" + (vm ? ": " + vm->startError : std::string()));
  uint64_t client = vm->clients.empty() ? 0 : vm->clients.begin()->first;
  uint64_t pending = 0;
  std::string out;
  char *error = nullptr;
  bool ok = guarded(client, &error, [&] {
    jsi::Runtime &rt = *vm->rt;
    jsi::Value value = rt.evaluateJavaScript(bytes, "eval.hbc");
    rt.drainMicrotasks();
    jsi::Value then = value.isObject() ? value.getObject(rt).getProperty(rt, "then") : jsi::Value::undefined();
    if (!then.isObject() || !then.getObject(rt).isFunction(rt)) {
      out = valueJson(rt, value);
      return;
    }
    uint64_t id = vm->nextEval++;
    auto settle = [&rt, id](bool fulfilled) {
      return jsi::Function::createFromHostFunction(rt, jsi::PropNameID::forAscii(rt, fulfilled ? "fulfilled" : "rejected"), 1,
          [id, fulfilled](jsi::Runtime &r, const jsi::Value &, const jsi::Value *a, size_t count) -> jsi::Value {
            jsi::Value arg = count ? jsi::Value(r, a[0]) : jsi::Value::undefined();
            std::string json;
            if (!fulfilled) json = rejectionJson(r, arg);
            else try { json = valueJson(r, arg); } catch (const std::exception &e) { json = errorJson(e.what()); }
            auto kept = vm->evals.find(id);
            if (kept != vm->evals.end()) kept->second = json;
            return jsi::Value::undefined();
          });
    };
    keepEval(id, "");
    pending = id;
    then.getObject(rt).getFunction(rt).callWithThis(rt, value.getObject(rt), settle(true), settle(false));
  });
  if (!ok) {
    std::string message = error ? error : "eval failed";
    free(error);
    if (pending) vm->evals.erase(pending);
    return errorJson(message);
  }
  if (!pending) return out;
  // A thenable that settled within the turn answers at once.
  auto settled = vm->evals.find(pending);
  if (settled != vm->evals.end() && !settled->second.empty()) {
    std::string json = std::move(settled->second);
    vm->evals.erase(settled);
    return json;
  }
  return "{\"pending\":" + std::to_string(pending) + "}";
}

void watchDev(std::string path, DevStamp seen) {
  std::thread([path, seen]() mutable {
    for (;;) {
      std::this_thread::sleep_for(std::chrono::milliseconds(50));
      DevStamp now = stampOf(path);
      if (now == seen) continue;
      seen = now;
      if (!now.exists) continue;
      auto bytes = readDev(path);
      if (bytes) post([bytes, path] { runDev(bytes, path); });
    }
  }).detach();
}
#endif

// JS thread only. Makes the VM and its Node-API env, runs what attached to the env, then evaluates `bytes`.
bool start(std::shared_ptr<OwnedBytes> bytes, std::string &error) {
  if (vm) {
    if (!vm->rt) error = vm->startError;
    return vm->rt != nullptr;
  }
  if (!bytes) {
    error = "no module bytecode: the attach that starts NativeScript passes it";
    return false;
  }
  vm = new VM();
  vm->bytecode = bytes;
  double mark = residentMB();
  auto began = Clock::now();
  auto step = [&](const char *name) {
    double now = residentMB();
    char line[160];
    snprintf(line, sizeof line, "%s%s +%.1f MB %.1f ms", vm->startCost.empty() ? "NativeScript start: " : ", ", name, now - mark, msSince(began));
    vm->startCost += line;
    mark = now;
    began = Clock::now();
  };
  try {
    vm->rt = makeRuntime();
    step("vm");
    auto *hermes = jsi::castInterface<facebook::hermes::IHermes>(vm->rt.get());
    vm->napiHost.post_task = napiPostTask;
    vm->napiHost.post_work = napiPostWork;
    vm->napiHost.cancel_work = napiCancelWork;
    vm->napiHost.fatal_exception = napiFatal;
    vm->env = hermes ? hermes_napi_c_create_env(hermes->getVMRuntimeUnsafe(), &vm->napiHost) : nullptr;
    if (!vm->env) throw std::runtime_error("no Node-API env over the module's Hermes");
    installTimers();
    std::vector<NapiAttach> attached;
    {
      std::lock_guard<std::mutex> lock(napiMu());
      attached.swap(napiPending());
      napiOpen = true;
    }
    for (const auto &a : attached) runNapiAttach(a);
    step("node-api");
    installHost();
    vm->rt->evaluateJavaScript(bytes, "native.hbc");
    vm->rt->drainMicrotasks();
    vm->live = bytes;
    vm->rt->instrumentation().collectGarbage("nsx modules");
    step("modules");
    char tail[120];
    snprintf(tail, sizeof tail, " (%zu bytes of bytecode, on thread %llu)", bytes->size(), static_cast<unsigned long long>(threadId()));
    vm->startCost += tail;
  } catch (const jsi::JSError &e) {
    vm->startError = e.getMessage() + "\n" + e.getStack();
    stopped();
    error = vm->startError;
    return false;
  } catch (const std::exception &e) {
    vm->startError = e.what();
    stopped();
    error = vm->startError;
    return false;
  }
  running = true;
#ifndef NSX_RELEASE
  // The attach's bundle runs first, so a development file that does not run leaves a working VM behind it.
  std::string path;
  {
    std::lock_guard<std::mutex> lock(devMu());
    path = devPath();
  }
  if (isUrl(path)) {
    pollDev(path, sha256Hex(bytes->data(), bytes->size()));
  } else if (!path.empty()) {
    DevStamp seen = stampOf(path);
    if (seen.exists) {
      if (auto dev = readDev(path)) runDev(dev, path);
    }
    watchDev(path, seen);
  }
#endif
  return true;
}

bool sameBytes(const OwnedBytes &a, const uint8_t *b, size_t length) { return a.size() == length && memcmp(a.data(), b, length) == 0; }

}  // namespace

extern "C" {

NSX_API uint64_t nsx_attach(const char *module, const NSXDesktopHost *host, const uint8_t *bytecode, size_t length, char **error) {
  std::string name = module ? module : "";
  NSXDesktopHost copy = host ? *host : NSXDesktopHost{};
  // Copied on the caller's thread: the bytes need not outlive this call.
  std::shared_ptr<OwnedBytes> bytes;
  if (bytecode && length && !running) bytes = std::make_shared<OwnedBytes>(std::vector<uint8_t>(bytecode, bytecode + length));
  return onJs<uint64_t>([&]() -> uint64_t {
    std::string why;
    if (!start(bytes, why)) {
      if (error) *error = dupString("NativeScript did not start: " + why);
      return 0;
    }
    if (bytecode && length && !sameBytes(*vm->bytecode, bytecode, length)) {
      if (error) *error = dupString("nsx_attach: other bytecode already runs in this process; one bundle serves every module");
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
    if (!vm->startCost.empty()) {
      logLine(&copy, vm->startCost);
      vm->startCost.clear();
    }
    return client;
  });
}

NSX_API void nsx_detach(uint64_t client) {
  onJs<int>([&] {
    if (!vm || !vm->rt || !vm->clients.count(client)) return 0;
    guarded(client, nullptr, [&] {
      seam().getPropertyAsFunction(*vm->rt, "detach").call(*vm->rt, static_cast<double>(client));
    });
    vm->clients.erase(client);
    for (auto it = vm->jsTimers.begin(); it != vm->jsTimers.end();) {
      if (it->second.owner == client) it = vm->jsTimers.erase(it);
      else ++it;
    }
    std::lock_guard<std::mutex> lock(mu);
    for (auto it = timers.begin(); it != timers.end();) {
      if (it->second.client == client) it = timers.erase(it);
      else ++it;
    }
    return 0;
  });
}

NSX_API void nsx_free(char *text) { free(text); }

NSX_API char *nsx_call(uint64_t client, const char *request, char **error) {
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

NSX_API void nsx_later(uint64_t client, const char *request, uint64_t token) {
  std::string body = request ? request : "";
  post([client, body, token] {
    if (!vm || !vm->rt || !vm->clients.count(client)) return;
    char *error = nullptr;
    bool ok = guarded(client, &error, [&] {
      jsi::Runtime &rt = *vm->rt;
      seam().getPropertyAsFunction(rt, "later").call(rt, static_cast<double>(client), str(rt, body.c_str()), static_cast<double>(token));
    });
    // The runtime's own catch answers ordinary errors; this is the turn stopped outside it.
    if (!ok) {
      std::string message = error ? error : "native.later failed";
      free(error);
      report(message);
      const NSXDesktopHost *host = hostFor(client);
      if (host && host->reply) host->reply(host->ctx, token, 500, message.c_str());
    }
  });
}

NSX_API void nsx_fire_after(uint64_t client, uint64_t token) {
  post([client, token] { fireTimer(Timer{client, token}); });
}

NSX_API void nsx_tick(uint64_t client, uint64_t token, double now, double seq) {
  post([client, token, now, seq] {
    if (!vm || !vm->rt || !vm->clients.count(client)) return;
    guarded(client, nullptr, [&] {
      seam().getPropertyAsFunction(*vm->rt, "tick").call(*vm->rt, static_cast<double>(client), static_cast<double>(token), now, seq);
    });
  });
}

NSX_API int nsx_dev_bytecode(const char *path, char **error) {
#ifdef NSX_RELEASE
  (void)path;
  if (error) *error = dupString("refused development bytecode: this nsx library is a release build, which runs only the bytecode built into the app");
  return 0;
#else
  std::string named = path ? path : "";
  if (named.empty()) {
    if (error) *error = dupString("nsx_dev_bytecode: no path");
    return 0;
  }
  if (named.rfind("https://", 0) == 0) {
    if (error) *error = dupString("nsx_dev_bytecode: " + named + ": the library fetches development bytecode over http only");
    return 0;
  }
  std::lock_guard<std::mutex> lock(devMu());
  if (running && devPath() != named) {
    if (error) *error = dupString("nsx_dev_bytecode: NativeScript has started, so " + named + " is not watched; name it before the first attach");
    return 0;
  }
  devPath() = named;
  return 1;
#endif
}

NSX_API char *nsx_eval(const uint8_t *code, size_t length) {
#ifdef NSX_RELEASE
  (void)code;
  (void)length;
  return dupString("{\"error\":\"nsx_eval is refused: this nsx library is a release build\"}");
#else
  bool following;
  {
    std::lock_guard<std::mutex> lock(devMu());
    following = !devPath().empty();
  }
  if (!following) return dupString(errorJson("nsx_eval runs only in a development build that follows development bytecode (NSX_DEV_PATH, or EXACT_DEV_PLAN's URL)"));
  if (!running) return dupString(errorJson("NativeScript is not running"));
  if (!code || !length) return dupString(errorJson("no bytecode"));
  auto bytes = std::make_shared<OwnedBytes>(std::vector<uint8_t>(code, code + length));
  return dupString(onJs<std::string>([&] { return evalHere(bytes); }));
#endif
}

NSX_API char *nsx_eval_poll(uint64_t pending) {
#ifdef NSX_RELEASE
  (void)pending;
  return dupString("{\"error\":\"nsx_eval is refused: this nsx library is a release build\"}");
#else
  if (!running) return dupString(errorJson("no such eval: " + std::to_string(pending)));
  return onJs<char *>([&]() -> char * {
    auto found = vm->evals.find(pending);
    if (found == vm->evals.end()) return dupString(errorJson("no such eval: " + std::to_string(pending)));
    if (found->second.empty()) return nullptr;
    std::string json = std::move(found->second);
    vm->evals.erase(found);
    return dupString(json);
  });
#endif
}

NSX_API int nsx_running(void) { return running ? 1 : 0; }

NSX_API uint64_t nsx_thread_id(void) { return threadId(); }

NSX_API void nsx_napi_attach(NSXNapiAttachFn fn, void *ctx) {
  if (!fn) return;
  {
    std::lock_guard<std::mutex> lock(napiMu());
    if (!napiOpen) {
      napiPending().push_back({fn, ctx});
      return;
    }
  }
  onJs<int>([&] {
    runNapiAttach({fn, ctx});
    return 0;
  });
}

}  // extern "C"
