// Builds the spike's package: the NativeScript module's bytecode (module/native.ts with bridge/runtime.ts),
// the stand-in library (library/nsx_posix.cc on the Hermes Exact pins, every symbol but nsx_* hidden), and a
// copy of package/ whose exact.json declares the library by file: URL and SHA-256, as vault's test/library.mjs
// does. On a Mac the library is a zipped xcframework holding one macOS framework, `@rpath/nsx.framework/…`,
// which the Linux host built for the Mac's own target links; on Linux it is libnsx.so with that SONAME.
//
// usage: bun spike/linux-seam/build.mjs <out>   (prints the package's directory)
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = import.meta.dir, root = resolve(here, '../..');
const out = resolve(process.argv[2] ?? join(here, 'out'));
const mac = process.platform === 'darwin';
const triple = mac ? 'aarch64-apple-darwin' : /^host: (.+)$/m.exec(spawnSync('rustc', ['-vV'], { encoding: 'utf8' }).stdout)[1];

const run = (cmd, args, options = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout.trim();
};

// The Hermes Exact pins for this target, found as hermes-lean-sys finds it (scripts/nsx.mjs hermesFor).
const support = readFileSync(join(root, 'vendor/exact/vendor/ibex/crates/hermes-lean-sys/build_support.rs'), 'utf8');
const tag = support.match(/RELEASE_TAG: &str = "([^"]+)"/)[1];
const pin = [...support.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === triple)?.[2];
const hermes = process.env.HERMES_LEAN_SYS_DIR ?? join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'hermes-lean-sys', tag, pin ?? '');
if (!pin || !existsSync(join(hermes, 'hermes-input-receipt.json'))) throw new Error(`no pinned Hermes for ${triple} at ${hermes}`);

mkdirSync(out, { recursive: true });
const timings = {};
const timed = async (name, fn) => { const t = performance.now(); const r = await fn(); timings[name] = Math.round(performance.now() - t); return r; };

// The module: runtime.ts and native.ts in one IIFE, compiled with the break checks the 100 ms budget needs.
const hbc = await timed('bytecode', async () => {
  const built = await Bun.build({
    entrypoints: [join(here, 'module/native.ts')],
    target: 'browser',
    format: 'iife',
    plugins: [{ name: 'nsx', setup(b) { b.onResolve({ filter: /^nativescript-exact$/ }, () => ({ path: join(root, 'bridge/runtime.ts') })); } }],
  });
  if (!built.success) throw new Error(built.logs.map(String).join('\n'));
  const js = join(out, 'native.bundle.js'), file = join(out, 'native.hbc');
  writeFileSync(js, `globalThis.__nsxBundle = { saved: 0, built: ${Date.now()} };\n` + await built.outputs[0].text());
  run(join(hermes, 'bin/hermesc'), ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary', '-out', file, js, '-w']);
  return file;
});

// The library: its own Hermes linked in, nothing exported but nsx_*, so it never binds to the Hermes the host
// executable links, nor that to it.
const library = await timed('library', async () => {
  const obj = join(out, 'nsx_posix.o');
  const flags = ['-std=c++20', '-Os', '-fPIC', '-fexceptions', '-frtti', '-fvisibility=hidden', '-DNDEBUG', '-w',
    `-I${join(hermes, 'include')}`, `-I${join(root, 'bridge')}`];
  const libs = ['libhermesvmlean_a.a', 'libjsi.a', 'libboost_context.a'].map((l) => join(hermes, 'lib', l));
  if (mac) {
    const target = ['-target', 'arm64-apple-macos14.0'];
    run('xcrun', ['clang++', ...target, ...flags, '-c', join(here, 'library/nsx_posix.cc'), '-o', obj]);
    const exportsList = join(out, 'exports.txt');
    writeFileSync(exportsList, '_nsx_*\n');
    const dir = join(out, 'libraries'), fw = join(dir, 'mac/nsx.framework');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(fw, 'Versions/A/Resources'), { recursive: true });
    run('xcrun', ['clang++', ...target, '-dynamiclib', '-o', join(fw, 'Versions/A/nsx'), obj, ...libs,
      '-Wl,-install_name,@rpath/nsx.framework/Versions/A/nsx', `-Wl,-exported_symbols_list,${exportsList}`, '-Wl,-dead_strip',
      '-framework', 'Foundation', '-framework', 'CoreFoundation']);
    symlinkSync('A', join(fw, 'Versions/Current'));
    symlinkSync('Versions/Current/nsx', join(fw, 'nsx'));
    symlinkSync('Versions/Current/Resources', join(fw, 'Resources'));
    writeFileSync(join(fw, 'Versions/A/Resources/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>nsx</string><key>CFBundleIdentifier</key><string>org.nativescript.exact.nsx-spike</string><key>CFBundlePackageType</key><string>FMWK</string><key>CFBundleVersion</key><string>1</string></dict></plist>
`);
    run('codesign', ['--force', '--sign', '-', fw]);
    run('xcodebuild', ['-create-xcframework', '-framework', fw, '-output', join(dir, 'nsx.xcframework')]);
    const file = join(dir, 'nsx.xcframework.zip');
    run('ditto', ['-c', '-k', '--keepParent', 'nsx.xcframework', file], { cwd: dir });
    return { file, binary: join(fw, 'Versions/A/nsx') };
  }
  const dir = join(out, 'libraries'), file = join(dir, 'libnsx.so');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  run('clang++', [...flags, '-c', join(here, 'library/nsx_posix.cc'), '-o', obj]);
  run('clang++', ['-shared', '-o', file, obj, ...libs, '-Wl,-soname,libnsx.so', '-Wl,--exclude-libs,ALL', '-Wl,--gc-sections', '-lpthread']);
  return { file, binary: file };
});

// The package as published: the template with the bytecode beside the shim, declaring the library.
const pkg = join(out, 'package');
rmSync(pkg, { recursive: true, force: true });
cpSync(join(here, 'package'), pkg, { recursive: true });
cpSync(hbc, join(pkg, 'native/native.hbc'));
const declaration = JSON.parse(readFileSync(join(pkg, 'exact.json'), 'utf8'));
declaration.native.library = { [triple]: { url: pathToFileURL(library.file).href, sha256: createHash('sha256').update(readFileSync(library.file)).digest('hex') } };
writeFileSync(join(pkg, 'exact.json'), JSON.stringify(declaration, null, 2) + '\n');

const size = (f) => readFileSync(f).length;
console.error(JSON.stringify({ timings, bytes: { bytecode: size(hbc), library: size(library.binary), shipped: size(library.file) }, exported: run('nm', ['-gU', library.binary]).split('\n').filter((l) => / T _?nsx_/.test(l)).length }));
console.log(pkg);
