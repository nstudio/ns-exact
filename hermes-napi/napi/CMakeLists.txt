# Hermes Node-API (facebook/hermes API/napi), compiled against the pinned Hermes's headers. The VM itself is
# linked by whatever links this: the bundle's libhermesvm_a.
set(HERMES_NAPI_SOURCES
  hermes_napi.cpp
  hermes_napi_arraybuffer.cpp
  hermes_napi_async_context.cpp
  hermes_napi_async_work.cpp
  hermes_napi_bigint.cpp
  hermes_napi_buffer.cpp
  hermes_napi_dataview.cpp
  hermes_napi_error.cpp
  hermes_napi_external.cpp
  hermes_napi_function.cpp
  hermes_napi_object.cpp
  hermes_napi_promise.cpp
  hermes_napi_reference.cpp
  hermes_napi_scope.cpp
  hermes_napi_string.cpp
  hermes_napi_tsfn.cpp
  hermes_napi_typedarray.cpp
  hermes_napi_typetag.cpp
  hermes_napi_value.cpp
  hermes_napi_wrap.cpp
  ${HERMES_NAPI_ROOT}/c/hermes_napi_c.cpp
)

function(hermes_napi_target name)
  add_library(${name} STATIC ${ARGN})
  set_property(TARGET ${name} PROPERTY POSITION_INDEPENDENT_CODE ON)
  hermes_update_cxx_flags(${name})
  target_include_directories(${name}
    PUBLIC ${HERMES_NAPI_ROOT}/include ${HERMES_NAPI_ROOT}
    PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}
            $<TARGET_PROPERTY:hermesVMRuntime_obj,INTERFACE_INCLUDE_DIRECTORIES>)
  target_compile_definitions(${name} PRIVATE
    HERMES_VERSION_MAJOR=${PROJECT_VERSION_MAJOR}
    HERMES_VERSION_MINOR=${PROJECT_VERSION_MINOR}
    HERMES_VERSION_PATCH=${PROJECT_VERSION_PATCH}
    NAPI_VERSION=10)
endfunction()

hermes_napi_target(hermesNapi ${HERMES_NAPI_SOURCES})
# hermes_compile_to_bytecode, which needs the compiler in the VM it links; nothing here uses it.
hermes_napi_target(hermesNapiCompile hermes_napi_compile.cpp)
set_target_properties(hermesNapiCompile PROPERTIES EXCLUDE_FROM_ALL ON)
