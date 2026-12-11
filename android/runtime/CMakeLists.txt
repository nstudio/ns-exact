cmake_minimum_required(VERSION 3.22.1)
project(nativescript_exact CXX)

# NativeScript's Android JSI runtime and a Hermes VM of its own, linked into one library that depends on nothing
# but the NDK. The runtime is the guest flavour @nativescript/react-native builds (its CMakeLists.txt is the
# reference for the definitions and source filters here); the "host" whose jsi::Runtime it attaches to is
# src/main/cpp/NativeScriptExact.cpp, which makes the VM.
#
#   NS_ROOT     the runtimes checkout's NativeScript/ directory
#   HERMES_DIR  the unpacked hermes-vanilla bundle for this ABI (lib/, include/)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if (NOT NS_ROOT OR NOT EXISTS "${NS_ROOT}/runtime/android/jsi")
    message(FATAL_ERROR "NS_ROOT must name NativeScript/ in a runtimes checkout with the Android sources")
endif ()
if (NOT HERMES_DIR OR NOT EXISTS "${HERMES_DIR}/lib/libhermesvm_a.a")
    message(FATAL_ERROR "HERMES_DIR must name an unpacked hermes-vanilla bundle for ${ANDROID_ABI}")
endif ()

set(NS_ANDROID_RUNTIME_DIR "${NS_ROOT}/runtime/android/jsi")
set(NS_JNI_DIR "${NS_ROOT}/ffi/jni/jsi")

# NS_NO_CRASH_HANDLERS: the app's own crash reporting keeps SIGABRT, SIGSEGV and std::terminate
# (patches/ns-android-host-signals.patch).
# NS_JSI_HOST_DRAINS_MICROTASKS: nothing but NativeScript enters this VM, so the runtime drains its microtasks as
# the outermost scope leaves JS, as the standalone runtime does (patches/ns-android-host-microtasks.patch).
add_compile_definitions(
        NS_JSI_HOST_RUNTIME
        TARGET_ENGINE_HERMES
        NS_NO_INSPECTOR
        NATIVESCRIPT_REACT_NATIVE
        __HERMES__
        NS_NO_CRASH_HANDLERS
        NS_JSI_HOST_DRAINS_MICROTASKS
)

include_directories(
        # Before the bundle's include/: rooted includes ("jsi/hermes/HermesRuntime.h") resolve from NS_ROOT, and
        # NS_ROOT/jsi has no jsi.h, so <jsi/jsi.h> still falls through to the bundle's.
        ${NS_ROOT}
        ${NS_ANDROID_RUNTIME_DIR}
        ${NS_ANDROID_RUNTIME_DIR}/messageloop
        ${NS_ANDROID_RUNTIME_DIR}/modules
        ${NS_ANDROID_RUNTIME_DIR}/sighandler
        ${NS_ANDROID_RUNTIME_DIR}/util
        ${NS_ANDROID_RUNTIME_DIR}/version
        ${NS_ANDROID_RUNTIME_DIR}/workers
        ${NS_JNI_DIR}
        ${NS_JNI_DIR}/callbackhandlers
        ${NS_JNI_DIR}/constants
        ${NS_JNI_DIR}/conversion
        ${NS_JNI_DIR}/exceptions
        ${NS_JNI_DIR}/finalizer
        ${NS_JNI_DIR}/global
        ${NS_JNI_DIR}/jni
        ${NS_JNI_DIR}/jsonhelper
        ${NS_JNI_DIR}/metadata
        ${NS_JNI_DIR}/objectmanager
        ${NS_JNI_DIR}/weakref
        ${NS_ROOT}/napi/common
        ${HERMES_DIR}/include
)

file(GLOB_RECURSE RUNTIME_SOURCES "${NS_ANDROID_RUNTIME_DIR}/*.cpp")
file(GLOB_RECURSE JNI_SOURCES "${NS_JNI_DIR}/*.cpp")
list(FILTER JNI_SOURCES EXCLUDE REGEX "_test\\.cpp$")

# What a guest never reaches; the reasons are in packages/react-native/android/CMakeLists.txt.
list(FILTER RUNTIME_SOURCES EXCLUDE REGEX "/assetextractor/")
list(FILTER RUNTIME_SOURCES EXCLUDE REGEX "/workers/(WorkerWrapper|ConcurrentQueue)\\.cpp$")
list(FILTER RUNTIME_SOURCES EXCLUDE REGEX "/modules/(module|console|timers|performance)/")
list(FILTER RUNTIME_SOURCES EXCLUDE REGEX "/profiler/")
list(FILTER RUNTIME_SOURCES EXCLUDE REGEX "/instrumentation/")

add_library(nativescript_exact SHARED
        ${RUNTIME_SOURCES}
        ${JNI_SOURCES}
        ${CMAKE_CURRENT_SOURCE_DIR}/src/main/cpp/NativeScriptExact.cpp
)

target_compile_options(nativescript_exact PRIVATE
        -fexceptions -frtti -fvisibility=hidden -fvisibility-inlines-hidden
        -ffunction-sections -fdata-sections -Oz)

foreach (archive hermesvm_a jsi boost_context icui18n icuuc icudata-en)
    add_library(hermes_${archive} STATIC IMPORTED)
    set_target_properties(hermes_${archive} PROPERTIES IMPORTED_LOCATION "${HERMES_DIR}/lib/lib${archive}.a")
endforeach ()

find_library(LOG_LIB log)
find_library(ANDROID_LIB android)

set(EXPORTS "${CMAKE_CURRENT_SOURCE_DIR}/src/main/cpp/exports.map")
# The archives' own symbols stay out of the dynamic table, so the app can load another Hermes (Exact's) or
# another libc++ beside this library without either binding to ours. Only JNI's entry points are exported.
target_link_options(nativescript_exact PRIVATE
        "-Wl,--version-script=${EXPORTS}"
        "-Wl,--exclude-libs,ALL"
        "-Wl,--gc-sections"
        "-Wl,--icf=all"
        "-Wl,-z,max-page-size=16384")
set_property(TARGET nativescript_exact APPEND PROPERTY LINK_DEPENDS "${EXPORTS}")

# The bundle's receipt lists this link order (hermes-input-receipt.json, linkDirectives).
target_link_libraries(nativescript_exact
        hermes_hermesvm_a
        hermes_jsi
        hermes_boost_context
        hermes_icui18n
        hermes_icuuc
        hermes_icudata-en
        ${LOG_LIB}
        ${ANDROID_LIB}
        dl
        m
)
