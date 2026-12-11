#!/usr/bin/env bun
// Builds hermes-napi/ (Node-API, ported to the Hermes Exact pins) for one Rust target, against the pinned
// hermes-lean-sys bundle for it, and checks it:
//   - the library, libhermesNapi, holds no VM: whatever links it links the bundle's libhermesvm_a;
//   - napi-smoke and upstream's Node-API unit tests run on the bundle's VM;
//   - hermesc built from the Hermes source compiles a few files to the same bytes as the bundle's hermesc, so the
//     VM headers hermesNapi was compiled against are the ones the bundle's VM was built from.
//
//   bun scripts/build-hermes-napi.mjs [--target <triple>] [--no-test] [--jobs N]
//
// Targets, each built on its own kind of machine (no cross-compiling: the tests run where they are built):
//   aarch64-apple-darwin, x86_64-apple-darwin   a Mac (the default there)
//   x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu   Linux on that architecture (the default there)
//   x86_64-pc-windows-msvc   Windows, from a Visual Studio developer prompt (cl.exe, ninja and cmake on PATH)
//
// The Hermes source, facebook/hermes at the bundle receipt's sourceCommit, is fetched shallow once into
// ~/.cache/ns-exact/hermes-src/<commit>. The build goes to ~/.cache/ns-exact/hermes-napi/<triple>/build, and what
// scripts/nsx-desktop.mjs links to .../out: lib/, include/ and receipt.json.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const hostTriple = {
  darwin: { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' },
  linux: { arm64: 'aarch64-unknown-linux-gnu', x64: 'x86_64-unknown-linux-gnu' },
  win32: { x64: 'x86_64-pc-windows-msvc' },
}[platform()]?.[arch()];
const triple = option('--target') ?? hostTriple;
if (!triple) throw new Error(`no default target for ${platform()} ${arch()}: pass --target`);
if (triple !== hostTriple) throw new Error(`${triple} builds on its own kind of machine; this one is ${hostTriple ?? `${platform()} ${arch()}`}`);
const windows = triple.endsWith('-windows-msvc');
const exe = windows ? '.exe' : '';

const cache = resolve(homedir(), '.cache/ns-exact');
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')} (exit ${r.status}):\n${(r.stdout ?? '').slice(-4000)}\n${(r.stderr ?? '').slice(-4000)}`);
  return (r.stdout ?? '').trim();
};
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const step = (text) => console.log(`-- ${text}`);
// Of the build's inputs under hermes-napi/ (not its docs or licences): scripts/nsx-desktop.mjs refuses a build
// made from other sources.
function sourcesDigest() {
  const dir = resolve(root, 'hermes-napi'), hash = createHash('sha256');
  for (const f of readdirSync(dir, { recursive: true }).map(String).filter((f) => !/(^|[\\/])(\.DS_Store|\.clang-format|LICENSE|[^\\/]*\.md)$/.test(f)).sort()) {
    const file = resolve(dir, f);
    if (statSync(file).isFile()) hash.update(`${f.replaceAll('\\', '/')}\0${sha256(file)}\0`);
  }
  return hash.digest('hex');
}

// The bundle, found as hermes-lean-sys finds it (scripts/nsx.mjs hermesFor).
function bundleFor(target) {
  const override = process.env[`HERMES_LEAN_SYS_DIR_${target.replace(/[-.]/g, '_')}`] || process.env.HERMES_LEAN_SYS_DIR;
  let dir = override && resolve(override);
  if (!dir) {
    const text = readFileSync(resolve(root, 'vendor/exact/vendor/ibex/crates/hermes-lean-sys/build_support.rs'), 'utf8');
    const tag = text.match(/RELEASE_TAG: &str = "([^"]+)"/)?.[1];
    const pin = [...text.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === target)?.[2];
    if (!tag || !pin) throw new Error(`Exact pins no Hermes for ${target}`);
    dir = resolve(process.env.CARGO_HOME || resolve(homedir(), '.cargo'), 'hermes-lean-sys', tag, pin);
  }
  const receipt = resolve(dir, 'hermes-input-receipt.json');
  if (!existsSync(receipt)) throw new Error(`no Hermes for ${target} at ${dir}; build any Exact app for it, or run bun scripts/exact.mjs setup in vendor/exact`);
  return { dir, receipt: JSON.parse(readFileSync(receipt, 'utf8')) };
}

const bundle = bundleFor(triple);
const commit = bundle.receipt.upstream?.sourceCommit;
if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error(`${bundle.dir}'s receipt names no upstream.sourceCommit`);
const free = (() => { const s = statfsSync(cache.startsWith(homedir()) ? homedir() : '/'); return (s.bavail * s.bsize) / 2 ** 30; })();
console.log(`Hermes ${bundle.receipt.upstream.sourceRef ?? commit} for ${triple}, bytecode ${bundle.receipt.bytecode?.version}; ${free.toFixed(0)} GB free`);
if (free < 4) throw new Error('the build needs about 1 GB and leaves about 0.5 GB; free some disk first');

// facebook/hermes at the commit, fetched shallow and kept.
const src = resolve(cache, 'hermes-src', commit);
if (!existsSync(join(src, 'include/hermes/VM/Runtime.h'))) {
  step(`fetching facebook/hermes ${commit.slice(0, 12)} into ${src}`);
  const staging = `${src}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  run('git', ['init', '-q'], { cwd: staging });
  run('git', ['fetch', '-q', '--depth', '1', 'https://github.com/facebook/hermes.git', commit], { cwd: staging });
  run('git', ['-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD'], { cwd: staging });
  rmSync(src, { recursive: true, force: true });
  mkdirSync(resolve(src, '..'), { recursive: true });
  run('mv', [staging, src]);
}
const head = run('git', ['rev-parse', 'HEAD'], { cwd: src });
if (head !== commit) throw new Error(`${src} is at ${head}, not ${commit}`);

// The bundle's own configuration, with Hermes's test suite on for gtest, which only adds test targets.
// HERMES_APPLE_TARGET_PLATFORM names an SDK (macosx), which Hermes passes as the sysroot: here, its path.
const flags = (bundle.receipt.build?.flags ?? []).filter((f) => f.startsWith('-D')).map((f) => {
  const sdk = f.match(/^-DHERMES_APPLE_TARGET_PLATFORM=(\w+)$/)?.[1];
  return sdk ? `-DHERMES_APPLE_TARGET_PLATFORM=${run('xcrun', ['--sdk', sdk, '--show-sdk-path'])}` : f;
});
const work = resolve(cache, 'hermes-napi', triple), build = resolve(work, 'build'), out = resolve(work, 'out');
step(`configuring ${build}`);
run('cmake', ['-S', resolve(root, 'hermes-napi'), '-B', build, '-G', 'Ninja', `-DHERMES_SRC=${src}`, `-DHERMES_BUNDLE=${bundle.dir}`,
  ...flags, '-DHERMES_ENABLE_TEST_SUITE=ON', '-DHERMES_ENABLE_TOOLS=ON', ...(windows ? ['-DCMAKE_C_COMPILER=cl', '-DCMAKE_CXX_COMPILER=cl'] : [])]);
const jobs = option('--jobs');
const targets = ['hermesNapi', 'hermesc', ...(args.includes('--no-test') ? [] : ['napi-smoke', 'NapiTests'])];
step(`building ${targets.join(', ')}`);
const t0 = performance.now();
run('cmake', ['--build', build, '--target', ...targets, ...(jobs ? ['-j', jobs] : [])]);
console.log(`   built in ${Math.round((performance.now() - t0) / 1000)} s`);

const library = resolve(build, 'napi', windows ? 'hermesNapi.lib' : 'libhermesNapi.a');
const builtHermesc = resolve(build, 'bin', `hermesc${exe}`), pinnedHermesc = resolve(bundle.dir, bundle.receipt.compiler?.binary ?? 'bin/hermesc');
const bytecodeFlags = ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary'];
const scratch = resolve(work, 'check');
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });

// The same bytes from both compilers: nsx's own runtime as nsx bundles it, the smoke test's script, and a few of
// Hermes's own tests.
step('hermesc identity: the source-built compiler against the bundle\'s');
const runtimeJs = resolve(scratch, 'runtime.js');
const bundled = await Bun.build({ entrypoints: [resolve(root, 'bridge/runtime.ts')], target: 'browser', format: 'iife' });
if (!bundled.success) throw new Error(bundled.logs.map(String).join('\n'));
writeFileSync(runtimeJs, await bundled.outputs[0].text());
const samples = [runtimeJs, resolve(root, 'hermes-napi/smoke/smoke.js'),
  ...['array-functions.js', 'generator.js', 'proxy.js', 'regexp.js', 'async-function.js'].map((f) => resolve(src, 'test/hermes', f)).filter((f) => existsSync(f))];
const identity = samples.map((file, i) => {
  const a = resolve(scratch, `${i}.built.hbc`), b = resolve(scratch, `${i}.pinned.hbc`);
  run(builtHermesc, [...bytecodeFlags, '-out', a, file, '-w']);
  run(pinnedHermesc, [...bytecodeFlags, '-out', b, file, '-w']);
  const same = sha256(a) === sha256(b);
  console.log(`   ${same ? 'same' : 'DIFFERENT'} ${readFileSync(a).length} bytes  ${file.replace(src, '<hermes>').replace(scratch, '<bundled>').replace(root, '.')}`);
  return { file: file.replace(src, 'hermes').replace(root, 'ns-exact'), sha256: sha256(b), same };
});
if (identity.some((i) => !i.same)) throw new Error('hermesc built from the source differs from the bundle\'s: hermesNapi was compiled against other VM headers than the bundle\'s VM');

let tests = null;
if (!args.includes('--no-test')) {
  step('napi-smoke on the bundle\'s VM');
  const smokeHbc = resolve(scratch, 'smoke.hbc');
  run(pinnedHermesc, [...bytecodeFlags, '-out', smokeHbc, resolve(root, 'hermes-napi/smoke/smoke.js'), '-w']);
  console.log(run(resolve(build, 'smoke', `napi-smoke${exe}`), [smokeHbc]).split('\n').map((l) => `   ${l}`).join('\n'));
  step('upstream Node-API unit tests on the bundle\'s VM');
  const gtest = run(resolve(build, 'unittests', `NapiTests${exe}`), []);
  tests = gtest.match(/\[  PASSED  \] (\d+) tests?/)?.[1];
  const summary = gtest.split('\n').filter((l) => /^\[==========\]|^\[  PASSED  \]|^\[  FAILED  \]/.test(l));
  console.log(summary.map((l) => `   ${l}`).join('\n'));
  if (!tests) throw new Error('NapiTests did not pass');
}

// What a library links: the archive, the Node-API headers, hermes_napi.h and the C entry points.
rmSync(out, { recursive: true, force: true });
mkdirSync(resolve(out, 'lib'), { recursive: true });
cpSync(library, resolve(out, 'lib', windows ? 'hermesNapi.lib' : 'libhermesNapi.a'));
cpSync(resolve(root, 'hermes-napi/include'), resolve(out, 'include'), { recursive: true });
mkdirSync(resolve(out, 'include/napi'), { recursive: true });
mkdirSync(resolve(out, 'include/c'), { recursive: true });
cpSync(resolve(root, 'hermes-napi/napi/hermes_napi.h'), resolve(out, 'include/napi/hermes_napi.h'));
cpSync(resolve(root, 'hermes-napi/c/hermes_napi_c.h'), resolve(out, 'include/c/hermes_napi_c.h'));
const receipt = {
  target: triple,
  hermes: { sourceCommit: commit, sourceRef: bundle.receipt.upstream.sourceRef, bundle: bundle.dir, engineDigest: bundle.receipt.engine?.binaryDigest },
  sources: sourcesDigest(),
  library: { path: `lib/${windows ? 'hermesNapi.lib' : 'libhermesNapi.a'}`, sha256: sha256(library), bytes: readFileSync(library).length },
  hermescIdentity: identity,
  unitTestsPassed: tests ? Number(tests) : null,
};
writeFileSync(resolve(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
console.log(`${out}: libhermesNapi ${(receipt.library.bytes / 1048576).toFixed(1)} MB, ${tests ?? 'no'} unit tests passed, hermesc identical on ${identity.length} files`);
