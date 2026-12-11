/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

// Pieces of Hermes that API/napi relies on but the pinned Hermes release
// (hermes-v260318099.0.4, d412d3bd8512) predates.

#ifndef HERMES_NAPI_PIN_COMPAT_H
#define HERMES_NAPI_PIN_COMPAT_H

#include "hermes/Support/Buffer.h"
#include "hermes/VM/Predefined.h"

#include <string>

namespace hermes {

/// A Buffer that calls a callback on destruction.
class CallbackBuffer : public Buffer {
 public:
  using FinalizeCb = void (*)(const uint8_t *data, size_t size, void *hint);

  CallbackBuffer(const uint8_t *data, size_t size, FinalizeCb cb, void *hint)
      : Buffer(data, size), cb_(cb), hint_(hint) {}

  ~CallbackBuffer() override {
    if (cb_)
      cb_(data_, size_, hint_);
  }

 private:
  FinalizeCb cb_;
  void *hint_;
};

/// A Buffer that owns a std::string.
class StdStringBuffer : public Buffer {
 public:
  StdStringBuffer(std::string &&str) : str_(std::move(str)) {
    data_ = reinterpret_cast<const uint8_t *>(str_.data());
    size_ = str_.size();
  }

 private:
  std::string str_;
};

namespace napi_compat {

/// The internal property that holds an object's NapiObjectData. This Hermes
/// has no InternalPropertyNapiData, so it borrows NamedPropForUnitTestOnly, the
/// one named internal property the VM itself never reads or writes; Hermes's
/// own InternalPropertiesTest is its only other user, and that test never runs
/// in the same Runtime as Node-API.
inline vm::SymbolID napiDataSymbolID() {
  return vm::Predefined::getSymbolID(
      vm::Predefined::InternalPropertyNamedPropForUnitTestOnly);
}

} // namespace napi_compat
} // namespace hermes

#endif // HERMES_NAPI_PIN_COMPAT_H
