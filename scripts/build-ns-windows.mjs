#!/usr/bin/env bun
// Builds NativeScript's Windows runtime as the static library nsx.dll links (desktop/windows), on Windows x64, from
// a Visual Studio x64 developer prompt (cl.exe, link.exe and ml64.exe on PATH, for libffi):
//
//   bun scripts/build-ns-windows.mjs
//
// - vendor/ns-windows: NativeScript/windows at the commit desktop/windows/pin.json names, only the paths the runtime
//   builds from, with pin.json's patches (patches/) applied once each.
// - desktop/windows/Cargo.lock pins the crates; with none, the first build writes it, starting from the lock file of
//   NativeScript's own Hermes package (packages/windows-hermes), the same runtime on another Hermes.
// - The library goes to ~/.cache/ns-exact/ns-windows/<triple>/out: lib/nsx_windows.lib and receipt.json, which names
//   the system libraries it needs and a digest of its inputs; scripts/nsx-desktop.mjs refuses a stale one.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { resolve } from 'node:path';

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

// Of everything the library is built from in this checkout.
export const inputsDigest = () => {
  const hash = createHash('sha256');
  const crate = resolve(root, 'desktop/windows');
  const files = readdirSync(crate, { recursive: true }).map(String).filter((f) => !/(^|[\\/])target([\\/]|$)/.test(f)).sort()
    .map((f) => [`desktop/windows/${f.replaceAll('\\', '/')}`, resolve(crate, f)]);
  const pin = JSON.parse(readFileSync(resolve(crate, 'pin.json'), 'utf8'));
  files.push(...pin.patches.map((p) => [`patches/${p}`, resolve(root, 'patches', p)]));
  for (const [name, file] of files) if (statSync(file).isFile()) hash.update(`${name}\0${createHash('sha256').update(readFileSync(file)).digest('hex')}\0`);
  return hash.digest('hex');
};
if (import.meta.main) await build();

async function build() {
  if (platform() !== 'win32' || arch() !== 'x64') throw new Error(`NativeScript's Windows runtime builds on Windows x64; this is ${platform()} ${arch()}`);
  const pin = JSON.parse(readFileSync(resolve(root, 'desktop/windows/pin.json'), 'utf8'));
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
  const head = git('rev-parse', 'HEAD');
  if (head !== pin.commit) throw new Error(`vendor/ns-windows is at ${head}, not ${pin.commit}: remove it to fetch the pin`);
  for (const patch of pin.patches) {
    const file = resolve(root, 'patches', patch);
    if (spawnSync('git', ['-C', vendor, 'apply', '--reverse', '--check', file]).status === 0) continue;
    step(`applying ${patch}`);
    git('apply', file);
  }

  const lock = resolve(root, 'desktop/windows/Cargo.lock');
  const locked = existsSync(lock);
  if (!locked) cpSync(resolve(vendor, 'packages/windows-hermes/Cargo.lock'), lock);

  // One rustc run builds the library and prints what links it.
  step('building desktop/windows');
  const t0 = performance.now();
  const target = resolve(work, 'target');
  const built = run('cargo', ['rustc', '--release', ...(locked ? ['--locked'] : []), '--manifest-path', resolve(root, 'desktop/windows/Cargo.toml'),
    '--target-dir', target, '--', '--print=native-static-libs'], { stdio: ['ignore', 'pipe', 'pipe'] });
  console.log(`   built in ${Math.round((performance.now() - t0) / 1000)} s`);
  if (!locked) console.log(`   wrote ${lock} from packages/windows-hermes's lock file: commit it`);
  const system = built.stderr.match(/native-static-libs: (.+)/)?.[1]?.trim().split(/\s+/);
  if (!system) throw new Error(`rustc printed no native-static-libs:\n${built.stderr.slice(-4000)}`);

  const library = resolve(target, 'release', 'nsx_windows.lib');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(resolve(out, 'lib'), { recursive: true });
  cpSync(library, resolve(out, 'lib', 'nsx_windows.lib'));
  const receipt = {
    target: triple,
    nativescript: { repository: pin.repository, commit: pin.commit, patches: pin.patches },
    inputs: inputsDigest(),
    library: { path: 'lib/nsx_windows.lib', bytes: statSync(library).size },
    link: { system },
  };
  writeFileSync(resolve(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(`${out}: nsx_windows.lib ${(receipt.library.bytes / 1048576).toFixed(1)} MB; links ${system.join(' ')}`);
}
