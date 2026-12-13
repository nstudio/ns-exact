#!/usr/bin/env bun
// Builds NativeScript's Windows runtime as the static library nsx.dll links (desktop/windows), on Windows x64, from
// a Visual Studio x64 developer prompt (cl.exe, link.exe and ml64.exe on PATH, for libffi):
//
//   bun scripts/build-ns-windows.mjs
//
// - vendor/ns-windows: NativeScript/windows at the commit desktop/windows/pin.json names, only the paths the runtime
//   builds from, with pin.json's patches (patches/) applied in order, once: a change to the pin, the list or a patch
//   puts the checkout back at the pin and applies them all again.
// - desktop/windows/Cargo.lock pins the crates; with none, the first build writes it, starting from the lock file of
//   NativeScript's own Hermes package (packages/windows-hermes), the same runtime on another Hermes.
// - The runtime's own JavaScript is compiled ahead of time with the hermesc Exact pins (as nsx-desktop.mjs finds it)
//   into ~/.cache/ns-exact/ns-windows/<triple>/precompiled, which the library embeds (desktop/windows/lib.rs).
// - The library goes to ~/.cache/ns-exact/ns-windows/<triple>/out: lib/nsx_windows.lib and receipt.json, which names
//   the system libraries it needs and a digest of its inputs; scripts/nsx-desktop.mjs refuses a stale one.
// - Its typings go to out/typings, all of whose .d.ts files a program includes: windows.d.ts, the WinRT namespaces of
//   this machine's metadata, written by NativeScript's typings-generator (desktop/windows/typings builds it);
//   nswinrt-helpers.d.ts, NativeScript's for NSWinRT; nsx-windows.d.ts, what the runtime at the pin adds to them.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { dirname, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const vendor = resolve(root, 'vendor/ns-windows');
const triple = 'x86_64-pc-windows-msvc';
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')} (exit ${r.status}):\n${(r.stdout ?? '').slice(-4000)}\n${(r.stderr ?? '').slice(-6000)}`);
  return r;
};
const git = (...argv) => run('git', ['-C', vendor, ...argv]).stdout.trim();
const step = (text) => console.log(`-- ${text}`);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readPin = () => JSON.parse(readFileSync(resolve(root, 'desktop/windows/pin.json'), 'utf8'));

// The Hermes Exact pins for the triple, found as scripts/nsx-desktop.mjs finds it.
const hermesFor = (t) => {
  const override = process.env[`HERMES_LEAN_SYS_DIR_${t.replace(/[-.]/g, '_')}`] || process.env.HERMES_LEAN_SYS_DIR;
  let dir = override && resolve(override);
  if (!dir) {
    const text = readFileSync(resolve(root, 'vendor/exact/vendor/ibex/crates/hermes-lean-sys/build_support.rs'), 'utf8');
    const tag = text.match(/RELEASE_TAG: &str = "([^"]+)"/)?.[1];
    const pin = [...text.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === t)?.[2];
    if (!tag || !pin) throw new Error(`Exact pins no Hermes for ${t}`);
    dir = resolve(process.env.CARGO_HOME || resolve(homedir(), '.cargo'), 'hermes-lean-sys', tag, pin);
  }
  const receipt = resolve(dir, 'hermes-input-receipt.json');
  if (!existsSync(receipt)) throw new Error(`no Hermes for ${t} at ${dir}; build any Exact app for it, or run bun scripts/exact.mjs setup in vendor/exact`);
  const parsed = JSON.parse(readFileSync(receipt, 'utf8'));
  return { hermesc: resolve(dir, parsed.compiler?.binary ?? 'bin/hermesc'), compiler: parsed.compiler?.digest, bytecode: parsed.bytecode?.version };
};

// What the library is built from in this checkout, and the hermesc that compiles the runtime's JavaScript.
export const inputsDigest = () => {
  const hash = createHash('sha256');
  const crate = resolve(root, 'desktop/windows');
  const files = readdirSync(crate, { recursive: true }).map(String).filter((f) => !/(^|[\\/])target([\\/]|$)/.test(f)).sort()
    .map((f) => [`desktop/windows/${f.replaceAll('\\', '/')}`, resolve(crate, f)]);
  files.push(...readPin().patches.map((p) => [`patches/${p}`, resolve(root, 'patches', p)]));
  files.push(['scripts/build-ns-windows.mjs', resolve(root, 'scripts/build-ns-windows.mjs')]);
  for (const [name, file] of files) if (statSync(file).isFile()) hash.update(`${name}\0${sha256(readFileSync(file))}\0`);
  hash.update(`hermesc\0${hermesFor(triple).compiler}\0`);
  return hash.digest('hex');
};

// The runtime's JavaScript, what it compiles where it would compile it: compile_function's sources (the patched
// runtime/src/napi_engine/value.rs) as functions of their parameters, the prelude (desktop/windows/lib.rs) as a
// script. Only what desktop/windows/lib.rs installs; `__nsxWindows.fromSource` counts what is compiled at run time.
const PRECOMPILE = [
  { name: 'prelude', from: ['packages/common/src/prelude.rs', 'PRELUDE'], script: true },
  { name: 'interop', from: ['runtime/src/napi_engine/interop.rs', 'INTEROP_HELPERS_JS'] },
  { name: 'events', file: 'runtime/src/js/events.js' },
  { name: 'crypto', file: 'runtime/src/js/crypto.js' },
  { name: 'delegate', from: ['runtime/src/napi_engine/delegate.rs', 'AS_DELEGATE_HELPER_JS'] },
  { name: 'win32', from: ['runtime/src/napi_engine/win32.rs', 'WIN32_JS'] },
  { name: 'winrt-class', from: ['runtime/src/napi_engine/ns_hostobject.rs', 'BODY'], params: ['native', 'sharedProto', 'clsName', 'sealed'] },
];

// The value of a Rust `&str` constant: string and raw string literals, include_str! and concat! of them.
function rustConstant(file, name) {
  const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const matches = [...text.matchAll(new RegExp(`\\bconst ${name}: &(?:'static )?str =`, 'g'))];
  if (matches.length !== 1) throw new Error(`${file}: ${matches.length} constants ${name}`);
  let i = matches[0].index + matches[0][0].length;
  const space = () => { while (/\s/.test(text[i])) i++; };
  const expect = (s) => { space(); if (!text.startsWith(s, i)) throw new Error(`${file}: ${name}: expected ${s} at ${JSON.stringify(text.slice(i, i + 40))}`); i += s.length; };
  const value = () => {
    space();
    if (text.startsWith('include_str!(', i)) {
      i += 'include_str!('.length;
      const path = value();
      expect(')');
      return readFileSync(resolve(dirname(file), path), 'utf8');
    }
    if (text.startsWith('concat!(', i)) {
      i += 'concat!('.length;
      const parts = [];
      for (space(); text[i] !== ')'; space()) {
        parts.push(value());
        space();
        if (text[i] === ',') i++;
      }
      i++;
      return parts.join('');
    }
    const raw = text.slice(i).match(/^r(#*)"/);
    if (raw) {
      i += raw[0].length;
      const end = text.indexOf(`"${raw[1]}`, i);
      const s = text.slice(i, end);
      i = end + 1 + raw[1].length;
      return s;
    }
    expect('"');
    let s = '';
    for (let c = text[i++]; c !== '"'; c = text[i++]) {
      if (c !== '\\') { s += c; continue; }
      const e = text[i++];
      if (e === '\n') space();
      else if (e === 'x') { s += String.fromCharCode(parseInt(text.slice(i, i + 2), 16)); i += 2; }
      else if (e === 'u') { const end = text.indexOf('}', i); s += String.fromCodePoint(parseInt(text.slice(i + 1, end), 16)); i = end + 1; }
      else if ('ntr0'.includes(e)) s += { n: '\n', t: '\t', r: '\r', 0: '\0' }[e];
      else if ('\\"\''.includes(e)) s += e;
      else throw new Error(`${file}: ${name}: escape \\${e}`);
    }
    return s;
  };
  return value();
}

const fnv1a = (text) => {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(text, 'utf8')) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return hash;
};

// Writes each source, its bytecode and the table desktop/windows/lib.rs includes (NSX_WINDOWS_PRECOMPILED).
function precompile(dir) {
  const { hermesc, bytecode } = hermesFor(triple);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const rows = PRECOMPILE.map(({ name, from, file, params = [], script }) => {
    const body = from ? rustConstant(resolve(vendor, from[0]), from[1]) : readFileSync(resolve(vendor, file), 'utf8');
    const source = script ? body : `(function anonymous(${params.join(',')}\n) {\n${body}\n})`;
    const js = resolve(dir, `${name}.js`), hbc = resolve(dir, `${name}.hbc`);
    writeFileSync(js, source);
    run(hermesc, ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary', '-out', hbc, js, '-w']);
    const bytes = Buffer.byteLength(source, 'utf8');
    return { name, hash: fnv1a(source), bytes, bytecode: statSync(hbc).size, hbc };
  });
  const table = rows.map((r) => `    (0x${r.hash.toString(16).padStart(16, '0')}, ${r.bytes}, c"nsx-windows:${r.name}", &Aligned(*include_bytes!(${JSON.stringify(r.hbc.replaceAll('\\', '/'))}))),`);
  const rs = resolve(dir, 'precompiled.rs');
  writeFileSync(rs, `// Written by scripts/build-ns-windows.mjs: Hermes bytecode version ${bytecode}.\nstatic PRECOMPILED: &[(u64, usize, &CStr, &Aligned<[u8]>)] = &[\n${table.join('\n')}\n];\n`);
  return { rs, rows };
}

// Puts vendor/ns-windows at the pin with pin.json's patches, unless it already is (a marker in its .git names them).
function patchVendor(pin) {
  const marker = resolve(vendor, '.git', 'nsx-patches');
  const want = pin.patches.map((p) => `${p} ${sha256(readFileSync(resolve(root, 'patches', p)))}`).join('\n');
  git('sparse-checkout', 'set', '--no-cone', ...pin.paths);
  if (existsSync(marker) && readFileSync(marker, 'utf8') === want) return;
  if (git('status', '--porcelain', '--untracked-files=no')) {
    step('putting vendor/ns-windows back at the pin');
    git('reset', '-q', '--hard', pin.commit);
  }
  for (const patch of pin.patches) {
    step(`applying ${patch}`);
    git('apply', resolve(root, 'patches', patch));
  }
  writeFileSync(marker, want);
}

// The WinRT typings of this machine's metadata, with NativeScript's NSWinRT typings and this runtime's additions.
function typings(target, out) {
  step('building the typings generator');
  const crate = resolve(root, 'desktop/windows/typings');
  const lock = resolve(crate, 'Cargo.lock');
  const locked = existsSync(lock);
  if (!locked) cpSync(resolve(root, 'desktop/windows/Cargo.lock'), lock);
  run('cargo', ['build', '--release', ...(locked ? ['--locked'] : []), '--manifest-path', resolve(crate, 'Cargo.toml'), '--target-dir', target],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  if (!locked) console.log(`   wrote ${lock} from desktop/windows's lock file: commit it`);
  const dir = resolve(out, 'typings');
  mkdirSync(dir, { recursive: true });
  const t0 = performance.now();
  run(resolve(target, 'release', 'typings-generator.exe'), ['--root', 'Windows', '--out', resolve(dir, 'windows.d.ts')], { cwd: dir });
  console.log(`   generated in ${Math.round((performance.now() - t0) / 1000)} s`);
  cpSync(resolve(vendor, 'typings/nswinrt-helpers.d.ts'), resolve(dir, 'nswinrt-helpers.d.ts'));
  cpSync(resolve(crate, 'nsx-windows.d.ts'), resolve(dir, 'nsx-windows.d.ts'));
  return Object.fromEntries(readdirSync(dir).sort().map((f) => [f, statSync(resolve(dir, f)).size]));
}

if (import.meta.main) await build();

async function build() {
  if (platform() !== 'win32' || arch() !== 'x64') throw new Error(`NativeScript's Windows runtime builds on Windows x64; this is ${platform()} ${arch()}`);
  const pin = readPin();
  const work = resolve(homedir(), '.cache/ns-exact/ns-windows', triple), out = resolve(work, 'out');
  const free = (() => { const s = statfsSync(homedir()); return (s.bavail * s.bsize) / 2 ** 30; })();
  console.log(`NativeScript/windows ${pin.commit.slice(0, 12)} for ${triple}; ${free.toFixed(0)} GB free where it builds`);
  if (free < 12) throw new Error('the build needs about 3 GB; keep at least 8 GB free after it');

  if (!existsSync(resolve(vendor, '.git'))) {
    step(`fetching ${pin.repository} ${pin.commit.slice(0, 12)} into vendor/ns-windows`);
    mkdirSync(vendor, { recursive: true });
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('sparse-checkout', 'set', '--no-cone', ...pin.paths);
    git('fetch', '-q', '--depth', '1', '--filter=blob:none', pin.repository, pin.commit);
    git('-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD');
  }
  if (git('rev-parse', 'HEAD') !== pin.commit) {
    step(`moving vendor/ns-windows to ${pin.commit.slice(0, 12)}`);
    git('fetch', '-q', '--depth', '1', '--filter=blob:none', pin.repository, pin.commit);
    git('-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', 'FETCH_HEAD');
    rmSync(resolve(vendor, '.git', 'nsx-patches'), { force: true });
  }
  patchVendor(pin);

  step('compiling the runtime\'s JavaScript with the pinned hermesc');
  const precompiled = precompile(resolve(work, 'precompiled'));
  for (const r of precompiled.rows) console.log(`   ${r.name}: ${r.bytes} bytes of source, ${r.bytecode} of bytecode`);

  const lock = resolve(root, 'desktop/windows/Cargo.lock');
  const locked = existsSync(lock);
  if (!locked) cpSync(resolve(vendor, 'packages/windows-hermes/Cargo.lock'), lock);

  // One rustc run builds the library and prints what links it.
  step('building desktop/windows');
  const t0 = performance.now();
  const target = resolve(work, 'target');
  const built = run('cargo', ['rustc', '--release', ...(locked ? ['--locked'] : []), '--manifest-path', resolve(root, 'desktop/windows/Cargo.toml'),
    '--target-dir', target, '--', '--print=native-static-libs'],
  { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NSX_WINDOWS_PRECOMPILED: precompiled.rs } });
  console.log(`   built in ${Math.round((performance.now() - t0) / 1000)} s`);
  if (!locked) console.log(`   wrote ${lock} from packages/windows-hermes's lock file: commit it`);
  const system = built.stderr.match(/native-static-libs: (.+)/)?.[1]?.trim().split(/\s+/);
  if (!system) throw new Error(`rustc printed no native-static-libs:\n${built.stderr.slice(-4000)}`);

  const library = resolve(target, 'release', 'nsx_windows.lib');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(resolve(out, 'lib'), { recursive: true });
  cpSync(library, resolve(out, 'lib', 'nsx_windows.lib'));
  const typed = typings(target, out);
  const receipt = {
    target: triple,
    nativescript: { repository: pin.repository, commit: pin.commit, patches: pin.patches },
    inputs: inputsDigest(),
    library: { path: 'lib/nsx_windows.lib', bytes: statSync(library).size },
    precompiled: Object.fromEntries(precompiled.rows.map((r) => [r.name, { source: r.bytes, bytecode: r.bytecode }])),
    typings: typed,
    link: { system },
  };
  writeFileSync(resolve(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(`${out}: nsx_windows.lib ${(receipt.library.bytes / 1048576).toFixed(1)} MB; links ${system.join(' ')}`);
  console.log(`   typings: ${Object.entries(typed).map(([f, n]) => `${f} ${(n / 1024).toFixed(0)} KB`).join(', ')}`);
}
