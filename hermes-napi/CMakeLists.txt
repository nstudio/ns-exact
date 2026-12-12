# Node-API for the Hermes Exact pins, built outside the Hermes tree against the pinned bundle's VM.
# scripts/build-hermes-napi.mjs configures it:
#
#   cmake -S hermes-napi -B <build> -G Ninja -DHERMES_SRC=<facebook/hermes at the bundle's sourceCommit>
#         -DHERMES_BUNDLE=<the bundle> <the bundle receipt's build.flags>
#
# Targets: hermesNapi (static, no VM in it), napi-smoke and NapiTests (linked against the bundle's VM), and
# Hermes's own hermesc, built from the source, whose output must match the bundle's.
cmake_minimum_required(VERSION 3.20)
project(HermesNapiPin C CXX)

set(HERMES_SRC "" CACHE PATH "facebook/hermes at the pinned bundle's sourceCommit")
set(HERMES_BUNDLE "" CACHE PATH "The pinned hermes-lean-sys bundle: lib/, include/, bin/hermesc")
if(NOT EXISTS "${HERMES_SRC}/include/hermes/VM/Runtime.h")
  message(FATAL_ERROR "HERMES_SRC must name a Hermes source tree")
endif()
if(NOT EXISTS "${HERMES_BUNDLE}/hermes-input-receipt.json")
  message(FATAL_ERROR "HERMES_BUNDLE must name a hermes-lean-sys bundle")
endif()

add_subdirectory(${HERMES_SRC} hermes)

# Hermes sets its defines, include paths and C/C++ flags per directory. Several of the defines
# (HERMESVM_COMPRESSED_POINTERS, HERMESVM_BOXED_DOUBLES, HERMES_ENABLE_DEBUGGER, ...) change VM object
# layout, so code that touches VM internals must compile with exactly the set the bundle's VM was built with.
foreach(prop COMPILE_DEFINITIONS COMPILE_OPTIONS INCLUDE_DIRECTORIES)
  get_directory_property(_v DIRECTORY ${HERMES_SRC} ${prop})
  set_property(DIRECTORY PROPERTY ${prop} "${_v}")
endforeach()
foreach(var CMAKE_C_FLAGS CMAKE_CXX_FLAGS CMAKE_CXX_STANDARD CMAKE_CXX_STANDARD_REQUIRED HERMES_EXTRA_LINKER_FLAGS LLVH_SOURCE_DIR HERMES_COMMON_DIR HERMES_ENABLE_EH HERMES_ENABLE_RTTI
            PROJECT_VERSION_MAJOR PROJECT_VERSION_MINOR PROJECT_VERSION_PATCH)
  get_directory_property(_v DIRECTORY ${HERMES_SRC} DEFINITION ${var})
  set(${var} "${_v}")
endforeach()
set(HERMES_NAPI_ROOT ${CMAKE_CURRENT_SOURCE_DIR})

# The bundle's VM, which everything that runs JavaScript here links: never one built from HERMES_SRC. Its
# archives and system libraries are the receipt's linkDirectives (scripts/build-hermes-napi.mjs).
set(HERMES_BUNDLE_ARCHIVES "hermesvm_a;jsi;boost_context" CACHE STRING "The bundle's archives, in link order")
set(HERMES_BUNDLE_SYSTEM_LIBS "" CACHE STRING "System libraries the bundle's archives need")
add_library(bundle_vm INTERFACE)
foreach(lib ${HERMES_BUNDLE_ARCHIVES})
  add_library(bundle_${lib} STATIC IMPORTED GLOBAL)
  set_target_properties(bundle_${lib} PROPERTIES
    IMPORTED_LOCATION "${HERMES_BUNDLE}/lib/${CMAKE_STATIC_LIBRARY_PREFIX}${lib}${CMAKE_STATIC_LIBRARY_SUFFIX}")
  target_link_libraries(bundle_vm INTERFACE bundle_${lib})
endforeach()
target_link_libraries(bundle_vm INTERFACE ${HERMES_BUNDLE_SYSTEM_LIBS})
if(APPLE)
  target_link_libraries(bundle_vm INTERFACE "-framework Foundation" icucore)
elseif(UNIX)
  target_link_libraries(bundle_vm INTERFACE pthread dl)
endif()

add_subdirectory(napi)
add_subdirectory(smoke)
add_subdirectory(unittests)
