# NativeScript's embedding, on the bundle's VM: JSI's HermesRuntime, a napi_env over its VM runtime made
# through the C entry points (c/hermes_napi_c.h, also compiled as C here), and bytecode from the pinned hermesc.
add_executable(napi-smoke napi-smoke.cpp c_api.c)
hermes_update_cxx_flags(napi-smoke)
target_include_directories(napi-smoke PRIVATE ${HERMES_BUNDLE}/include ${HERMES_NAPI_ROOT}/include ${HERMES_NAPI_ROOT})
target_link_libraries(napi-smoke PRIVATE hermesNapi bundle_vm)
