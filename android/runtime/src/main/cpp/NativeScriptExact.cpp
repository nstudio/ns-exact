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

#include <memory>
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
