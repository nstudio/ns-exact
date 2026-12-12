// The host side of the library: makes the Hermes VM NativeScript runs on and attaches the runtime to it, the job
// React Native does for @nativescript/react-native (packages/react-native/android/src/main/cpp/NativeScriptRnInstall.cpp
// in the runtimes checkout, whose two com.tns entry points are reproduced here).
//
// Everything here runs on the thread that called NativeScript.start, which must be the main thread: the runtime
// binds the main Looper there. Java may still call into JS from another thread (a JS-implemented interface handed
// to an executor); the VM is a thread-safe one, whose lock registers each entering thread's stack with Hermes.

#include <jni.h>

#include <hermes/hermes.h>
#include <jsi/jsi.h>
#include <jsi/threadsafe.h>

#include <android/log.h>

#include <cstring>

#include <map>
#include <memory>
#include <mutex>
#include <string>

#include "ArgConverter.h"
#include "NativeScriptException.h"
#include "ObjectManager.h"
#include "Runtime.h"

using namespace tns;
namespace jsi = facebook::jsi;

namespace {

// Process lifetime. The com.tns.Runtime attached to it is never detached (an app holds NativeScript until the
// process dies), so nothing may free the VM out from under it.
// NativeScript is handed this decorator, not the VM under it: the guest flavour's EngineHost takes only its own
// mutex, so the per-call lock here is what makes an entry from a Java thread safe.
std::unique_ptr<jsi::ThreadSafeRuntime> s_vm;

void ThrowJava(JNIEnv *env, const char *message) {
    if (env->ExceptionCheck()) return;
    jclass cls = env->FindClass("org/nativescript/exact/NativeScriptError");
    env->ThrowNew(cls, message);
    env->DeleteLocalRef(cls);
}

template<typename F>
auto Guard(JNIEnv *env, F &&body) -> decltype(body()) {
    try {
        return body();
    } catch (const jsi::JSError &e) {
        ThrowJava(env, (e.getMessage() + "\n" + e.getStack()).c_str());
    } catch (const NativeScriptException &e) {
        ThrowJava(env, e.what());
    } catch (const std::exception &e) {
        ThrowJava(env, e.what());
    } catch (...) {
        ThrowJava(env, "unknown C++ exception");
    }
    return decltype(body())();
}

jstring EvaluateBuffer(JNIEnv *env, jint runtimeId, std::shared_ptr<const jsi::Buffer> buffer,
                       const std::string &url) {
    return Guard(env, [&]() -> jstring {
        Runtime *runtime = Runtime::GetRuntime(runtimeId);
        std::string text;
        {
            // The scope drains the microtask queue as it closes, after the result is read.
            JSScope scope(runtime->GetEngineHost());
            jsi::Value result = s_vm->evaluateJavaScript(buffer, url);
            text = result.isUndefined() ? "undefined" : result.toString(*s_vm).utf8(*s_vm);
        }
        return env->NewStringUTF(text.c_str());
    });
}

class ByteBuffer : public jsi::Buffer {
public:
    explicit ByteBuffer(std::string bytes) : bytes_(std::move(bytes)) {}
    size_t size() const override { return bytes_.size(); }
    const uint8_t *data() const override { return reinterpret_cast<const uint8_t *>(bytes_.data()); }

private:
    std::string bytes_;
};

// Host.eval's answers: each eval whose thenable had not settled within its turn, and its answer once it did (empty
// until then). A Java thread may settle one (a JS-implemented callback it calls), so under the lock.
std::mutex s_evalsLock;
std::map<int64_t, std::string> s_evals;
int64_t s_nextEval = 1;
constexpr size_t kKeptEvals = 64;

std::string Quoted(const std::string &text) {
    std::string out = "\"";
    for (unsigned char c : text) {
        if (c == '"' || c == '\\') { out += '\\'; out += static_cast<char>(c); }
        else if (c == '\n') out += "\\n";
        else if (c < 0x20) { char esc[8]; snprintf(esc, sizeof esc, "\\u%04x", c); out += esc; }
        else out += static_cast<char>(c);
    }
    return out + "\"";
}

std::string ErrorJson(const std::string &message) { return "{\"error\":" + Quoted(message) + "}"; }

// JSON.stringify in the VM; undefined, and anything else it answers with no text for, is null.
std::string ValueJson(jsi::Runtime &rt, const jsi::Value &value) {
    auto json = rt.global().getPropertyAsObject(rt, "JSON").getPropertyAsFunction(rt, "stringify").call(rt, value);
    return "{\"value\":" + (json.isString() ? json.getString(rt).utf8(rt) : std::string("null")) + "}";
}

std::string RejectionJson(jsi::Runtime &rt, const jsi::Value &reason) {
    try {
        std::string message = reason.toString(rt).utf8(rt);
        if (reason.isObject()) {
            // A stack opens with the error's own text.
            auto stack = reason.getObject(rt).getProperty(rt, "stack");
            if (stack.isString()) message = stack.getString(rt).utf8(rt);
        }
        return ErrorJson(message);
    } catch (const std::exception &e) {
        return ErrorJson(e.what());
    }
}

// The oldest dropped past kKeptEvals: an answer nobody polls (its caller gave up). The lock is held.
void KeepEval(int64_t id) {
    s_evals[id] = "";
    while (s_evals.size() > kKeptEvals) s_evals.erase(s_evals.begin());
}

// A jstring from UTF-8, which NewStringUTF reads as modified UTF-8 and so refuses outside the BMP.
jstring JavaString(JNIEnv *env, const std::string &utf8) {
    std::u16string utf16;
    for (size_t i = 0; i < utf8.size();) {
        unsigned char c = utf8[i];
        uint32_t cp;
        size_t n = c < 0x80 ? 1 : (c >> 5) == 6 ? 2 : (c >> 4) == 14 ? 3 : (c >> 3) == 30 ? 4 : 0;
        if (n == 0 || i + n > utf8.size()) { cp = 0xFFFD; n = 1; }
        else if (n == 1) cp = c;
        else {
            cp = c & (0x7F >> n);
            for (size_t k = 1; k < n; k++) cp = (cp << 6) | (static_cast<unsigned char>(utf8[i + k]) & 0x3F);
        }
        i += n;
        if (cp >= 0x10000) {
            cp -= 0x10000;
            utf16 += static_cast<char16_t>(0xD800 + (cp >> 10));
            utf16 += static_cast<char16_t>(0xDC00 + (cp & 0x3FF));
        } else {
            utf16 += static_cast<char16_t>(cp);
        }
    }
    return env->NewString(reinterpret_cast<const jchar *>(utf16.data()), static_cast<jsize>(utf16.size()));
}

std::string Poll(int64_t id, bool *pending) {
    std::lock_guard<std::mutex> lock(s_evalsLock);
    auto found = s_evals.find(id);
    if (found == s_evals.end()) return ErrorJson("no such eval: " + std::to_string(id));
    if (found->second.empty()) {
        *pending = true;
        return "";
    }
    std::string json = std::move(found->second);
    s_evals.erase(found);
    return json;
}

}  // namespace

extern "C" JNIEXPORT jlong JNICALL
Java_org_nativescript_exact_NativeScript_nativeCreateVm(JNIEnv *env, jclass) {
    return Guard(env, []() -> jlong {
        if (!s_vm) {
            // The VM NativeScript's own standalone Hermes build makes (EngineHost::Create).
            auto config = ::hermes::vm::RuntimeConfig::Builder()
                    .withMicrotaskQueue(true)
                    .withES6BlockScoping(true)
                    .withEnableAsyncGenerators(true)
                    .withEnableEval(true)
                    .build();
            s_vm = facebook::hermes::makeThreadSafeHermesRuntime(config);
        }
        return reinterpret_cast<jlong>(static_cast<jsi::Runtime *>(s_vm.get()));
    });
}

extern "C" JNIEXPORT jstring JNICALL
Java_org_nativescript_exact_NativeScript_nativeEvaluate(JNIEnv *env, jclass, jint runtimeId,
                                                        jstring source, jstring sourceUrl) {
    auto buffer = std::make_shared<jsi::StringBuffer>(ArgConverter::jstringToString(source));
    return EvaluateBuffer(env, runtimeId, buffer, ArgConverter::jstringToString(sourceUrl));
}

// Hermes's evaluateJavaScript takes bytecode as well as source: it checks the HBC magic first.
extern "C" JNIEXPORT jstring JNICALL
Java_org_nativescript_exact_NativeScript_nativeEvaluateBytecode(JNIEnv *env, jclass, jint runtimeId,
                                                                jbyteArray bytecode, jstring sourceUrl) {
    jsize length = env->GetArrayLength(bytecode);
    std::string bytes(static_cast<size_t>(length), '\0');
    env->GetByteArrayRegion(bytecode, 0, length, reinterpret_cast<jbyte *>(bytes.data()));
    auto buffer = std::make_shared<ByteBuffer>(std::move(bytes));
    return EvaluateBuffer(env, runtimeId, buffer, ArgConverter::jstringToString(sourceUrl));
}

extern "C" JNIEXPORT void JNICALL
Java_org_nativescript_exact_NativeScript_nativeSetGlobal(JNIEnv *env, jclass, jint runtimeId,
                                                         jstring name, jobject value) {
    Guard(env, [&]() -> int {
        Runtime *runtime = Runtime::GetRuntime(runtimeId);
        JSScope scope(runtime->GetEngineHost());
        engine::Runtime &rt = runtime->GetJSRuntime();
        engine::Value js = engine::Value::null();
        if (value != nullptr) {
            ObjectManager *objects = runtime->GetObjectManager();
            jint id = objects->GetOrCreateObjectId(value);
            js = objects->GetJsObjectByJavaObject(id);
            if (js.isUndefined() || js.isNull()) {
                // The instance's own class names the wrapper; the type name is only used without an instance.
                js = objects->CreateJSWrapper(id, "Ljava/lang/Object;", value);
            }
        }
        rt.global().setProperty(rt, ArgConverter::jstringToString(name).c_str(), js);
        return 0;
    });
}

extern "C" JNIEXPORT void JNICALL Java_com_tns_Runtime_attachNativeScript(
        JNIEnv *env, jobject obj, jint runtimeId, jstring metadataPath, jlong hostRuntimePtr,
        jboolean verboseLoggingEnabled, jint maxLogcatObjectSize, jboolean forceLog,
        jstring bootstrapScript) {
    try {
        if (hostRuntimePtr == 0) {
            throw NativeScriptException("No JavaScript runtime was provided.");
        }
        auto *hostRuntime = reinterpret_cast<jsi::Runtime *>(hostRuntimePtr);
        std::string metadataDir = ArgConverter::jstringToString(metadataPath);

        Runtime *runtime = Runtime::Attach(env, obj, runtimeId, *hostRuntime, metadataDir,
                                           verboseLoggingEnabled == JNI_TRUE, maxLogcatObjectSize,
                                           forceLog == JNI_TRUE);

        // ts_helpers.js defines __extends and __createNativeProxy, which every Java object handed to JS goes
        // through; with no module loader the embedder runs it.
        if (bootstrapScript != nullptr) {
            std::string source = ArgConverter::jstringToString(bootstrapScript);
            if (!source.empty()) {
                JSScope scope(runtime->GetEngineHost());
                runtime->GetEngineHost()->ExecuteScript(source, "internal/ts_helpers.js");
            }
        }
    } catch (NativeScriptException &e) {
        e.ReThrowToJava(nullptr);
    } catch (std::exception &e) {
        NativeScriptException nsEx(std::string("Error: c++ exception: ") + e.what());
        nsEx.ReThrowToJava(nullptr);
    } catch (...) {
        NativeScriptException nsEx(std::string("Error: c++ exception!"));
        nsEx.ReThrowToJava(nullptr);
    }
}

extern "C" JNIEXPORT void JNICALL Java_com_tns_Runtime_detachNativeScript(JNIEnv *, jobject,
                                                                         jint runtimeId) {
    try {
        Runtime::DisposeRuntime(Runtime::GetRuntime(runtimeId));
    } catch (NativeScriptException &e) {
        e.ReThrowToJava(nullptr);
    } catch (std::exception &e) {
        NativeScriptException nsEx(std::string("Error: c++ exception: ") + e.what());
        nsEx.ReThrowToJava(nullptr);
    } catch (...) {
        NativeScriptException nsEx(std::string("Error: c++ exception!"));
        nsEx.ReThrowToJava(nullptr);
    }
}

// Host.eval: Hermes bytecode as one turn in the VM, microtasks drained, answered as JSON (Host.eval says how).
extern "C" JNIEXPORT jstring JNICALL
Java_org_nativescript_exact_NativeScript_nativeEval(JNIEnv *env, jclass, jint runtimeId, jbyteArray code) {
    jsize length = code ? env->GetArrayLength(code) : 0;
    if (length == 0) return JavaString(env, ErrorJson("no bytecode"));
    std::string bytes(static_cast<size_t>(length), '\0');
    env->GetByteArrayRegion(code, 0, length, reinterpret_cast<jbyte *>(bytes.data()));
    // One contract on every platform: the Apple and desktop VMs have no compiler.
    // HBC's magic, which Hermes checks first: 0x1F1903C103BC1FC6, little-endian.
    static const unsigned char kMagic[] = {0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f};
    if (bytes.size() < sizeof kMagic || memcmp(bytes.data(), kMagic, sizeof kMagic) != 0) {
        return JavaString(env, ErrorJson("eval takes Hermes bytecode: compile it with the pinned hermesc -emit-async-break-check"));
    }
    auto buffer = std::make_shared<ByteBuffer>(std::move(bytes));
    std::string out;
    int64_t pending = 0;
    bool failed = false;
    try {
        Runtime *runtime = Runtime::GetRuntime(runtimeId);
        JSScope scope(runtime->GetEngineHost());
        jsi::Runtime &rt = *s_vm;
        try {
            jsi::Value value = rt.evaluateJavaScript(buffer, "eval.hbc");
            jsi::Value then = value.isObject() ? value.getObject(rt).getProperty(rt, "then") : jsi::Value::undefined();
            if (!then.isObject() || !then.getObject(rt).isFunction(rt)) {
                out = ValueJson(rt, value);
            } else {
                {
                    std::lock_guard<std::mutex> lock(s_evalsLock);
                    pending = s_nextEval++;
                    KeepEval(pending);
                }
                auto settle = [&rt, id = pending](bool fulfilled) {
                    return jsi::Function::createFromHostFunction(
                            rt, jsi::PropNameID::forAscii(rt, fulfilled ? "fulfilled" : "rejected"), 1,
                            [id, fulfilled](jsi::Runtime &r, const jsi::Value &, const jsi::Value *a, size_t count) -> jsi::Value {
                                jsi::Value arg = count ? jsi::Value(r, a[0]) : jsi::Value::undefined();
                                std::string json;
                                if (!fulfilled) json = RejectionJson(r, arg);
                                else try { json = ValueJson(r, arg); } catch (const std::exception &e) { json = ErrorJson(e.what()); }
                                std::lock_guard<std::mutex> lock(s_evalsLock);
                                auto kept = s_evals.find(id);
                                if (kept != s_evals.end()) kept->second = json;
                                return jsi::Value::undefined();
                            });
                };
                then.getObject(rt).getFunction(rt).callWithThis(rt, value.getObject(rt), settle(true), settle(false));
            }
        } catch (const jsi::JSError &e) {
            failed = true;
            out = ErrorJson(e.getMessage() + "\n" + e.getStack());
        }
        // A job that throws is the job's error, not the eval's.
        try {
            rt.drainMicrotasks();
        } catch (const std::exception &e) {
            __android_log_print(ANDROID_LOG_ERROR, "NSExact", "a microtask threw after an eval: %s", e.what());
        }
    } catch (const std::exception &e) {
        failed = true;
        out = ErrorJson(e.what());
    }
    if (failed && pending) {
        std::lock_guard<std::mutex> lock(s_evalsLock);
        s_evals.erase(pending);
        pending = 0;
    }
    if (!pending) return JavaString(env, out);
    // A thenable that settled within the turn answers at once.
    bool waiting = false;
    std::string settled = Poll(pending, &waiting);
    return JavaString(env, waiting ? "{\"pending\":" + std::to_string(pending) + "}" : settled);
}

// Host.evalPoll: a pending eval's answer once, null while it is pending.
extern "C" JNIEXPORT jstring JNICALL
Java_org_nativescript_exact_NativeScript_nativeEvalPoll(JNIEnv *env, jclass, jlong id) {
    bool waiting = false;
    std::string json = Poll(id, &waiting);
    return waiting ? nullptr : JavaString(env, json);
}
