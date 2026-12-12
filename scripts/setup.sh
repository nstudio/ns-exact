#!/bin/zsh
# Fetches the pinned Exact and NativeScript sources, and builds NativeScript's metadata tools from them.
set -e
ROOT=${0:A:h:h}
EXACT_COMMIT=9f23fa5326898560f79152b344b2b4a7319a9878
RUNTIMES_COMMIT=c68bbeff9e53d9768341b25352c842dc10e97a50
# The binary metadata comes from this older generator: it keeps the categories of the classes a release
# build retains (UIColor's system colours), which the newer one's whitelist drops.
GENERATOR_V1_COMMIT=3549e1989e20d8b80c6308bc82856e15eb5b84d0
# NativeScript's Linux runtime (triniwiz/linux-runtime), which desktop/linux/ links into libnsx.so.
LINUX_RUNTIME_COMMIT=85cb6236b723c284c16cd56ad7c8ceee44b8a675
TOOLS=$ROOT/.gen/metadata-tools

if [ ! -d $ROOT/vendor/exact/.git ]; then
  git clone https://github.com/expo/exact.git $ROOT/vendor/exact
fi
if [ "$(git -C $ROOT/vendor/exact rev-parse HEAD)" != $EXACT_COMMIT ]; then
  if [ -n "$(git -C $ROOT/vendor/exact status --porcelain --untracked-files=no)" ]; then
    echo "setup.sh: vendor/exact has changes to tracked files; commit or stash them to move it to $EXACT_COMMIT" >&2
    exit 1
  fi
  git -C $ROOT/vendor/exact fetch origin $EXACT_COMMIT
  git -C $ROOT/vendor/exact checkout --detach $EXACT_COMMIT
fi
# Its patches, each applied once (a reverse check that passes means it is already in the tree): metadata globals as
# accessors where the engine refuses a Proxy in the global's prototype chain, as the Hermes Exact pins does, and an
# entry point for a host that embeds the engine itself. scripts/build-linux-runtime.mjs builds it, on Linux.
if [ ! -d $ROOT/vendor/linux-runtime/.git ]; then
  git clone --filter=blob:none --no-checkout https://github.com/triniwiz/linux-runtime.git $ROOT/vendor/linux-runtime
fi
if [ "$(git -C $ROOT/vendor/linux-runtime rev-parse HEAD 2>/dev/null)" != $LINUX_RUNTIME_COMMIT ]; then
  git -C $ROOT/vendor/linux-runtime fetch origin $LINUX_RUNTIME_COMMIT
  git -C $ROOT/vendor/linux-runtime checkout --detach $LINUX_RUNTIME_COMMIT
fi
for patch in linux-runtime-lazy-globals linux-runtime-embed; do
  git -C $ROOT/vendor/linux-runtime apply --reverse --check $ROOT/patches/$patch.patch 2>/dev/null ||
    git -C $ROOT/vendor/linux-runtime apply $ROOT/patches/$patch.patch
done

# Exact's setup names everything a host lacks and exits non-zero for any of it, Chrome for its web tests included;
# the Apple builds here need only Xcode and its Hermes bundles, which it reports above.
(cd $ROOT/vendor/exact && bun scripts/exact.mjs setup) || echo "setup.sh: exact setup reported what this Mac lacks; continuing"

if [ ! -d $ROOT/vendor/ns-runtimes/.git ]; then
  git clone --filter=blob:none --no-checkout https://github.com/NativeScript/runtimes.git $ROOT/vendor/ns-runtimes
  git -C $ROOT/vendor/ns-runtimes fetch origin $RUNTIMES_COMMIT
  git -C $ROOT/vendor/ns-runtimes sparse-checkout init --no-cone
  git -C $ROOT/vendor/ns-runtimes sparse-checkout set /NativeScript/ffi/objc/ /NativeScript/jsi/ /packages/objc-node-api/ \
    /NativeScript/libffi/iphonesimulator-universal/ /NativeScript/libffi/iphoneos-arm64/ \
    /NativeScript/libffi/macosx-universal/ /metadata-generator/
  git -C $ROOT/vendor/ns-runtimes checkout $RUNTIMES_COMMIT
  git -C $ROOT/vendor/ns-runtimes apply $ROOT/patches/ns-lean-globals.patch $ROOT/patches/ns-objc-extend-types.patch
fi
git -C $ROOT/vendor/ns-runtimes sparse-checkout add /metadata-generator/

# Android: the runtime's JSI and JNI sources, its Java half, the metadata generator and the ts_helpers asset, which
# android/ builds into org.nativescript.exact:runtime. Each patch is applied once: a reverse check that passes means
# it is already in the tree.
git -C $ROOT/vendor/ns-runtimes sparse-checkout add /NativeScript/runtime/android/jsi/ /NativeScript/ffi/jni/jsi/ \
  /NativeScript/napi/common/ /platforms/android/test-app/runtime/src/main/java/ \
  /platforms/android/test-app/runtime/consumer-rules.pro /platforms/android/test-app/runtime-binding-generator/src/main/java/ \
  /platforms/android/test-app/build-tools/android-metadata-generator/ /packages/react-native/android/
for patch in ns-android-host-signals ns-android-host-microtasks ns-android-host-exits; do
  git -C $ROOT/vendor/ns-runtimes apply --reverse --check $ROOT/patches/$patch.patch 2>/dev/null ||
    git -C $ROOT/vendor/ns-runtimes apply $ROOT/patches/$patch.patch
done

# The Android Hermes the runtime AAR links: the bundle Exact pins for its own Android VM, so one hermesc writes
# bytecode for both.
PINS=$ROOT/vendor/exact/vendor/ibex/crates/hermes-lean-sys/build_support.rs
HERMES_TAG=$(sed -n 's/.*RELEASE_TAG: &str = "\([^"]*\)".*/\1/p' $PINS)
HERMES_ANDROID=$HOME/.cache/ns-exact/hermes/$HERMES_TAG/aarch64-linux-android
if [ ! -f $HERMES_ANDROID/hermes-input-receipt.json ]; then
  asset=hermes-vanilla-aarch64-linux-android.tar.gz
  sha=$(grep -A2 'target: "aarch64-linux-android"' $PINS | sed -n 's/.*sha256: "\([0-9a-f]*\)".*/\1/p')
  mkdir -p $HERMES_ANDROID.tmp
  curl -fsSL -o $HERMES_ANDROID.tmp/$asset https://github.com/expo/ibex2/releases/download/$HERMES_TAG/$asset
  if [ "$(shasum -a 256 $HERMES_ANDROID.tmp/$asset | cut -d' ' -f1)" != "$sha" ]; then
    echo "setup.sh: $asset does not match the sha256 Exact pins ($sha)" >&2
    rm -rf $HERMES_ANDROID.tmp
    exit 1
  fi
  tar -xzf $HERMES_ANDROID.tmp/$asset -C $HERMES_ANDROID.tmp
  rm $HERMES_ANDROID.tmp/$asset
  mv $HERMES_ANDROID.tmp $HERMES_ANDROID
fi

if [ ! -d $ROOT/vendor/ns-metadata-generator-v1/.git ]; then
  git clone --filter=blob:none --no-checkout https://github.com/NativeScript/runtimes.git $ROOT/vendor/ns-metadata-generator-v1
  git -C $ROOT/vendor/ns-metadata-generator-v1 fetch origin $GENERATOR_V1_COMMIT
  git -C $ROOT/vendor/ns-metadata-generator-v1 sparse-checkout init --no-cone
  git -C $ROOT/vendor/ns-metadata-generator-v1 sparse-checkout set /metadata-generator/
  git -C $ROOT/vendor/ns-metadata-generator-v1 checkout $GENERATOR_V1_COMMIT
  git -C $ROOT/vendor/ns-metadata-generator-v1 apply $ROOT/patches/ns-runtimes-metadata-filter.patch
fi

# The generators link Xcode's libclang, so they need CMake and nothing else; the analyzer is a Cargo crate.
generator() {
  [ -x $2/bin/objc-metadata-generator ] && return
  cmake -S $1/metadata-generator -B $2 -DCMAKE_BUILD_TYPE=Release -DMETADATA_BINARY_ARCH=arm64 -DCMAKE_OSX_ARCHITECTURES=arm64
  cmake --build $2 -j$(sysctl -n hw.ncpu)
}
generator $ROOT/vendor/ns-runtimes $TOOLS/build
generator $ROOT/vendor/ns-metadata-generator-v1 $TOOLS/build-v1
[ -x $TOOLS/analyzer/release/ns-metadata-symbols ] || cargo +stable build --locked --release \
  --manifest-path $ROOT/vendor/ns-runtimes/metadata-generator/symbol-analyzer/Cargo.toml --target-dir $TOOLS/analyzer
echo "metadata tools: $TOOLS"
