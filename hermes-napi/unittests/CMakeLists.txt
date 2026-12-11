# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.

# Upstream's Node-API unit tests, linked against the bundle's VM.

# Turn on EH and RTTI for test code (gtest requires them).
set(HERMES_ENABLE_EH ON)
set(HERMES_ENABLE_RTTI ON)
set(LLVM_ENABLE_RTTI ON)

# A Node-API addon for NapiModuleLoadTest, built against the Node-API headers only: its napi_* symbols resolve
# at load time from the test executable. Windows linkers reject a DLL with unresolved symbols, so neither the
# addon nor the test is built there.
if(NOT WIN32)
  add_library(napi_test_addon SHARED test_addon.c)
  target_include_directories(napi_test_addon PRIVATE ${HERMES_NAPI_ROOT}/include)
  set_target_properties(napi_test_addon PROPERTIES PREFIX "" SUFFIX ".node")
  if(APPLE)
    target_link_options(napi_test_addon PRIVATE -undefined dynamic_lookup)
  endif()
endif()

set(napi_test_sources
  NapiAddFinalizerTest.cpp
  NapiArrayBufferTest.cpp
  NapiAsyncContextTest.cpp
  NapiAsyncWorkTest.cpp
  NapiBigIntTest.cpp
  NapiCallbackScopeTest.cpp
  NapiCleanupHookTest.cpp
  NapiExternalArrayBufferTest.cpp
  NapiCallFunctionTest.cpp
  NapiCoercionTest.cpp
  NapiComparisonTest.cpp
  NapiCreateFunctionTest.cpp
  NapiDataViewTest.cpp
  NapiDefineClassTest.cpp
  NapiEnvTest.cpp
  NapiExceptionTest.cpp
  NapiExternalTest.cpp
  NapiFunctionTest.cpp
  NapiHandleScopeTest.cpp
  NapiInstanceDataTest.cpp
  NapiModuleTest.cpp
  NapiNewInstanceTest.cpp
  NapiObjectTest.cpp
  NapiPromiseTest.cpp
  NapiReferenceTest.cpp
  NapiRunScriptTest.cpp
  NapiStringTest.cpp
  NapiTsfnTest.cpp
  NapiTypedArrayTest.cpp
  NapiTypeTagTest.cpp
  NapiValueTest.cpp
  NapiWrapTest.cpp
)
if(NOT WIN32)
  list(APPEND napi_test_sources NapiModuleLoadTest.cpp)
endif()

add_hermes_unittest(NapiTests
  ${napi_test_sources}
  LINK_LIBS hermesNapi bundle_vm
)
# The tests reach the env's internals (hermes_napi_impl.h) and the VM's headers.
target_include_directories(NapiTests PRIVATE
  ${HERMES_NAPI_ROOT}/napi
  $<TARGET_PROPERTY:hermesvm_a,INTERFACE_INCLUDE_DIRECTORIES>)
target_compile_definitions(NapiTests PRIVATE NAPI_VERSION=10)

# The executable exports its napi_* symbols for the addon it dlopens.
if(APPLE)
  target_link_options(NapiTests PRIVATE -Wl,-export_dynamic)
elseif(UNIX)
  target_link_options(NapiTests PRIVATE -rdynamic)
endif()
if(NOT WIN32)
  add_dependencies(NapiTests napi_test_addon)
  target_compile_definitions(NapiTests PRIVATE NAPI_TEST_ADDON_PATH="$<TARGET_FILE:napi_test_addon>")
endif()
