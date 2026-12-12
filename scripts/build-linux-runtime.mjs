#!/usr/bin/env bun
// Builds NativeScript's Linux runtime for the nsx library (desktop/linux/), on Linux, for this machine's triple:
//   - the metadata generator from vendor/linux-runtime (scripts/setup.sh pins it and applies
//     patches/linux-runtime-*.patch), against the distribution's LLVM 17 (llvm-17-dev, libclang-17-dev, lld,
//     libzstd-dev, libncurses-dev) in place of the LLVM build of its own that build_llvm.sh makes;
//   - metadata for libc and GLib (GLib, GObject, GIO) from this machine's headers, and their typings;
//   - desktop/linux/ as a static library with that metadata built in, which scripts/nsx-desktop.mjs links into
//     libnsx.so: the metadata ships inside the library, so nothing but a new native build replaces it.
//
//   bun scripts/build-linux-runtime.mjs [--modules libc,GLib]
//   bun scripts/build-linux-runtime.mjs --digest     the digest a build's receipt must carry to be linked
//
// The build goes to ~/.cache/ns-exact/linux-runtime/<triple>, and what nsx-desktop.mjs links to .../out:
// libnsx_linux.a, metadata.bin, typings/ and receipt.json.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const vendor = resolve(root, 'vendor/linux-runtime');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PATCHES = ['linux-runtime-lazy-globals', 'linux-runtime-embed'];

// The pin scripts/setup.sh checks out, desktop/linux/ and the patches: a receipt from other inputs is refused.
export function linuxDigest() {
  const pin = readFileSync(resolve(root, 'scripts/setup.sh'), 'utf8').match(/^LINUX_RUNTIME_COMMIT=([0-9a-f]{40})$/m)?.[1];
  if (!pin) throw new Error('scripts/setup.sh pins no LINUX_RUNTIME_COMMIT');
  const hash = createHash('sha256').update(`${pin}\0`);
  const dir = resolve(root, 'desktop/linux');
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => !/(^|[\\/])(target|\.DS_Store)([\\/]|$)/.test(f)).sort();
  for (const f of [...files.map((f) => resolve(dir, f)), resolve(root, 'desktop/linux.cc'), ...PATCHES.map((p) => resolve(root, `patches/${p}.patch`))]) {
    if (statSync(f).isFile()) hash.update(`${relative(root, f)}\0${sha256(readFileSync(f))}\0`);
  }
  return hash.digest('hex');
}

if (import.meta.main) {
  if (args.includes('--digest')) {
    console.log(linuxDigest());
    process.exit(0);
  }
  const triple = { arm64: 'aarch64-unknown-linux-gnu', x64: 'x86_64-unknown-linux-gnu' }[arch()];
  if (platform() !== 'linux' || !triple) throw new Error(`NativeScript's Linux runtime builds on Linux (x86_64, aarch64); this is ${platform()} ${arch()}`);
  const machine = triple.split('-')[0];
  const run = (cmd, argv, opts = {}) => {
    const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
    if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')} (exit ${r.status}):\n${(r.stdout ?? '').slice(-4000)}\n${(r.stderr ?? '').slice(-4000)}`);
    return r;
  };
  const step = (text) => console.log(`-- ${text}`);
  const started = performance.now();

  const pin = readFileSync(resolve(root, 'scripts/setup.sh'), 'utf8').match(/^LINUX_RUNTIME_COMMIT=([0-9a-f]{40})$/m)[1];
  if (run('git', ['-C', vendor, 'rev-parse', 'HEAD']).stdout.trim() !== pin) throw new Error(`vendor/linux-runtime is not at ${pin}: scripts/setup.sh`);
  for (const p of PATCHES) {
    if (spawnSync('git', ['-C', vendor, 'apply', '--reverse', '--check', resolve(root, `patches/${p}.patch`)]).status !== 0) {
      throw new Error(`vendor/linux-runtime lacks patches/${p}.patch: scripts/setup.sh`);
    }
  }

  const cache = resolve(homedir(), '.cache/ns-exact/linux-runtime', triple);
  const out = resolve(cache, 'out');
  mkdirSync(out, { recursive: true });

  // The generator's CMake takes an LLVM root laid out as build_llvm.sh lays out its own.
  const llvmDir = '/usr/lib/llvm-17';
  if (!existsSync(resolve(llvmDir, 'lib/libclangAST.a'))) throw new Error(`no LLVM 17 at ${llvmDir}: sudo apt install llvm-17-dev libclang-17-dev lld libzstd-dev libncurses-dev`);
  const llvm = resolve(cache, 'llvm');
  rmSync(llvm, { recursive: true, force: true });
  mkdirSync(llvm, { recursive: true });
  symlinkSync(resolve(llvmDir, 'include'), resolve(llvm, 'include'));
  symlinkSync(resolve(llvmDir, 'lib'), resolve(llvm, `lib_${machine}`));
  const mdg = resolve(cache, 'mdg');
  step('metadata generator');
  // The distribution's LLVMSupport links zstd and terminfo, which build_llvm.sh turns off.
  run('cmake', ['-S', resolve(vendor, 'metadata-generator'), '-B', mdg, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release',
    `-DMETADATA_BINARY_ARCH=${machine}`, `-DNS_LLVM_ROOT=${llvm}`, '-DCMAKE_C_COMPILER=clang', '-DCMAKE_CXX_COMPILER=clang++',
    '-DCMAKE_CXX_STANDARD_LIBRARIES=-lzstd -ltinfo']);
  run('cmake', ['--build', mdg, '-j', String(navigator.hardwareConcurrency || 4)]);

  const modules = option('--modules') ?? 'libc,GLib';
  step(`metadata: ${modules}`);
  const meta = resolve(cache, 'meta');
  rmSync(meta, { recursive: true, force: true });
  mkdirSync(meta, { recursive: true });
  run('python3', [resolve(vendor, 'metadata-generator/linux/gen-sdk.py'), '--out', resolve(meta, 'sdk'), '--only', modules]);
  const clangArgs = readFileSync(resolve(meta, 'sdk/clang-args.txt'), 'utf8').split('\n').filter(Boolean);
  // clang finds its builtin headers relative to the generator's directory.
  const generated = run(resolve(mdg, 'bin/metadata-generator'), ['-input-umbrella', resolve(meta, 'sdk/umbrella.h'),
    '-output-bin', resolve(meta, 'metadata.bin'), '-output-typescript', resolve(meta, 'typings'), 'Xclang',
    `-fmodule-map-file=${resolve(meta, 'sdk/module.modulemap')}`, ...clangArgs], { cwd: resolve(mdg, 'bin') });
  const declarations = Number(generated.stdout.match(/Result: (\d+) declarations/)?.[1] ?? 0);

  step('desktop/linux');
  const target = resolve(cache, 'target');
  const built = run('cargo', ['rustc', '--release', '--locked', '--target-dir', target, '--', '--print', 'native-static-libs'], {
    cwd: resolve(root, 'desktop/linux'),
    env: { ...process.env, NSX_LINUX_METADATA: resolve(meta, 'metadata.bin') },
  });
  const previous = existsSync(resolve(out, 'receipt.json')) ? JSON.parse(readFileSync(resolve(out, 'receipt.json'), 'utf8')) : null;
  // Printed only when rustc ran; otherwise the last build's still holds.
  const printed = built.stderr.match(/native-static-libs: (.+)/)?.[1];
  const system = printed ? [...new Set(printed.trim().split(/\s+/).filter((f) => f.startsWith('-l')).map((f) => f.slice(2)))] : previous?.system;
  if (!system) throw new Error('cargo printed no native-static-libs and no earlier receipt has them: remove the target directory and build again');

  cpSync(resolve(target, 'release/libnsx_linux.a'), resolve(out, 'libnsx_linux.a'));
  cpSync(resolve(meta, 'metadata.bin'), resolve(out, 'metadata.bin'));
  rmSync(resolve(out, 'typings'), { recursive: true, force: true });
  cpSync(resolve(meta, 'typings'), resolve(out, 'typings'), { recursive: true });
  const metadata = readFileSync(resolve(out, 'metadata.bin'));
  const receipt = {
    sources: linuxDigest(),
    linuxRuntime: pin,
    library: 'libnsx_linux.a',
    system,
    metadata: { modules: modules.split(','), declarations, bytes: metadata.length, sha256: sha256(metadata) },
    llvm: run(resolve(llvmDir, 'bin/llvm-config'), ['--version']).stdout.trim(),
  };
  writeFileSync(resolve(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(`NativeScript's Linux runtime for ${triple} -> ${out} in ${Math.round((performance.now() - started) / 1000)} s`,
    { library: statSync(resolve(out, 'libnsx_linux.a')).size, metadata: receipt.metadata, system });
}
