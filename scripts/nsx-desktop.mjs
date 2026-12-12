#!/usr/bin/env bun
// The painted-host half of nsx.mjs: Exact's Linux host, and for development its Windows host.
// Exact gives native code one way into these hosts, the app's one native slot: a package whose exact.json declares
// `native`, a Rust NativeModule beside a prebuilt library. So one generated package carries all of NativeScript:
//
//   bun scripts/nsx-desktop.mjs check <app dir> [--target linux|windows] [--json]   type-check the modules; build runs it first
//   bun scripts/nsx-desktop.mjs build <app dir> [--target linux|windows] [--triple <rust triple>] [--no-check] [--release] [--probe] [--companion <file.rs>] [--no-install] [--no-build]
//   bun scripts/nsx-desktop.mjs js <app dir> --out <file> [--target linux|windows] [--triple <rust triple>] [--no-check] [--eval <file.js>]
//
// writes <app>/.nsx/<target>/package, @ns-exact/native-module:
//   - native/native.hbc: one Hermes bytecode file of bridge/runtime.ts, the app's own module and each NativeScript
//     package's Linux implementation, which the shim embeds (include_bytes!);
//   - native/lib.rs: the shim (desktop/shim/lib.rs), which routes a request to the app's module, or with
//     `"nsx:package": <name>` to that package, through the nsx_* seam of desktop/nsx_desktop.h;
//   - exact.json: `native` naming the shim and, under `library`, the nsx library built here for the triple, by file:
//     URL and SHA-256. Entries for other triples stay while their files do.
// and names it in the app's package.json dependencies (file:), then runs bun install, which copies it in.
//
// js writes only the bundle's bytecode, as a new file renamed over <file>: what a development build launched with
// NSX_DEV_PATH=<file> runs in place of its own and reloads in the same VM (desktop/nsx_desktop.h nsx_dev_bytecode).
// A build with --release leaves that out of the library and the shim, and the shim refuses it when Exact builds the
// app with production trust (EXACT_UPDATE_TRUST=production). With --eval it compiles that script alone, as nsx_eval
// takes it (the VM compiles no source); on Linux the script first names its identifiers to the runtime, as the bundle
// does.
//
// The app's module is modules/linux/native.ts (native.linux.ts where there is one). A package's Linux implementation
// is linux/native.ts in a package the app depends on directly. Windows reads modules/windows and windows/native.ts
// first, then the Linux ones.
//
// Windows is development only. Exact links a package's `native.library` only for Apple and Linux targets
// (vendor/exact/scripts/package-libraries.mjs libraryFor), so there the package declares none: the shim loads
// nsx.dll on first use, from beside the executable, else from where this script built it, whose path it carries. This
// script runs the app's `bun exact.mjs windows` (not with --no-build) and puts nsx.dll beside the executable in
// dist-windows/ (EXACT_WINDOWS_OUTPUT). Nothing packages it into a release, so --release is refused here and the shim
// refuses to compile for EXACT_UPDATE_TRUST=production.
// Run it from a Visual Studio x64 developer prompt (cl.exe and link.exe on PATH). There nsx.dll also links
// NativeScript's Windows runtime (desktop/windows, built by scripts/build-ns-windows.mjs), attached to the VM's
// Node-API env before any module runs, so a module reaches Win32 and the Windows Runtime.
//
// --triple: the Exact host's target. On a Mac it is the Mac's (aarch64-apple-darwin), for the Linux host built for
// the Mac and run headless, as Exact's own tests run it; the library is then a zipped xcframework. On Linux it is the
// machine's own (x86_64-unknown-linux-gnu, aarch64-unknown-linux-gnu), and the library libnsx.so; on Windows
// x86_64-pc-windows-msvc and nsx.dll. The library links libhermesNapi from scripts/build-hermes-napi.mjs for the
// same triple.
//
// On Linux the library also carries NativeScript's Linux runtime (desktop/linux/, triniwiz/linux-runtime's C interop),
// from scripts/build-linux-runtime.mjs for the same triple, and its libc and GLib metadata: all of it in a development
// build; with --release, as nsx.mjs filters Apple's, only what the bundle names and the records those use. The bundle
// then starts by naming, through __nsxNativeGlobals, every identifier it contains: the runtime makes those the
// metadata declares globals, resolved on first read.
//
// check type-checks the modules against the typings generated with the runtime, desktop/linux/interop.d.ts and
// desktop/globals.d.ts, where the library is built (on the Mac, whose library carries no runtime, build skips it).
//
// --probe: the seam test's build (desktop/test/run.mjs): desktop/probe.cc in the library and `shim` in each answer.
//
// --companion <file.rs>: a development build's companion, a Rust module of the shim (native/companion.rs) that names
// the standard library and exact_js only. Its `pub fn start()` runs once per process, when Exact first makes the
// module, and it may call the shim's `eval_bytecode`, nsx_eval for an embedder's tooling. Not with --release.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { arch, homedir, platform } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inputsDigest as nsWindowsInputs } from './build-ns-windows.mjs';

const root = resolve(import.meta.dir, '..');
const [verb, appArg, ...rest] = process.argv.slice(2);
if (!['build', 'check', 'js'].includes(verb) || !appArg) {
  console.error('usage: nsx-desktop.mjs check|build|js <app dir> [--target linux|windows] [--triple <rust triple>] [--json] [--no-check] [--release] [--probe] [--companion <file.rs>] [--no-install] [--no-build] [--out <file>] [--eval <file.js>]');
  process.exit(2);
}
const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
const outFile = option('--out') && resolve(option('--out'));
if (verb === 'js' && (!outFile || rest.includes('--release'))) throw new Error('js writes development bytecode to --out <file>, for a development build: not with --release');
if (verb !== 'js' && outFile) throw new Error('--out is for js');
const app = resolve(appArg);
const target = option('--target') ?? 'linux';
if (target !== 'linux' && target !== 'windows') throw new Error(`unknown target ${target}: linux, windows`);
const windows = target === 'windows';
if (windows && (rest.includes('--release') || process.env.EXACT_UPDATE_TRUST === 'production')) {
  console.error('A release Windows build of NativeScript waits for Exact to link a package\'s native.library on Windows: it does for Apple and Linux targets only (vendor/exact/scripts/package-libraries.mjs libraryFor), so nothing would package nsx.dll. --target windows builds for development.');
  process.exit(1);
}
const dev = !rest.includes('--release');
if (verb === 'build' && dev && process.env.EXACT_UPDATE_TRUST === 'production') {
  console.error('EXACT_UPDATE_TRUST=production builds a production app, which carries no development code: pass --release');
  process.exit(1);
}
const hostTriple = {
  darwin: { arm64: 'aarch64-apple-darwin', x64: 'x86_64-apple-darwin' },
  linux: { arm64: 'aarch64-unknown-linux-gnu', x64: 'x86_64-unknown-linux-gnu' },
  win32: { x64: 'x86_64-pc-windows-msvc' },
}[platform()]?.[arch()];
const triple = option('--triple') ?? hostTriple;
if (!triple) throw new Error(`no default triple for ${platform()} ${arch()}: pass --triple`);
if (triple !== hostTriple) throw new Error(`the library for ${triple} is built on that kind of machine; this one is ${hostTriple}`);
if (windows !== triple.endsWith('-windows-msvc')) throw new Error(`--target ${target} builds on ${windows ? 'Windows' : 'a Mac or Linux'}; this is ${triple}`);
const mac = triple.endsWith('-apple-darwin');
const probe = rest.includes('--probe');
const companion = option('--companion') && resolve(option('--companion'));
if (companion && (verb !== 'build' || !dev)) throw new Error('--companion is for a development build');
if (companion && !existsSync(companion)) throw new Error(`no companion at ${companion}`);

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const run = (cmd, args, options = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  if (r.status !== 0) { console.error([r.stdout, r.stderr].filter(Boolean).join('\n')); throw new Error(`${basename(cmd)} failed`); }
  return r.stdout.trim();
};

let checkMs;
const gen = resolve(app, '.nsx', target);
mkdirSync(gen, { recursive: true });
const suffixes = windows ? ['.windows', '.linux', ''] : ['.linux', ''];
const platformDirs = windows ? ['windows', 'linux'] : ['linux'];
const platformFile = (base) => suffixes.map((s) => `${base}${s}.ts`).find((f) => existsSync(f));

// The app's own module, then each direct dependency with a Linux implementation in TypeScript. A `file:`
// dependency is read where it lives, as nsx.mjs does, so an edit needs no `bun install`.
const SHIM = '@ns-exact/native-module';
const manifestPath = resolve(app, 'package.json');
const manifest = existsSync(manifestPath) ? readJson(manifestPath) : {};
const installed = (name) => {
  for (let dir = app; ; dir = dirname(dir)) {
    const at = resolve(dir, 'node_modules', name);
    if (existsSync(resolve(at, 'package.json'))) return at;
    if (dirname(dir) === dir) return null;
  }
};
const modules = [];
const ownModule = platformDirs.map((d) => platformFile(resolve(app, `modules/${d}/native`))).find(Boolean);
if (ownModule) modules.push({ name: 'app', file: ownModule });
for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
  if (name === SHIM) continue;
  const dir = typeof spec === 'string' && spec.startsWith('file:') ? resolve(app, spec.slice(5)) : installed(name);
  const file = dir && platformDirs.map((d) => platformFile(resolve(dir, d, 'native'))).find(Boolean);
  if (file) modules.push({ name, file });
}
if (!modules.length) throw new Error(`${app} has no modules/{${platformDirs}}/native.ts and depends on no package with {${platformDirs}}/native.ts`);

// The declarations a module is checked against: those of the runtime the library carries, generated with it from
// the headers of the machine that builds it (the metadata the library embeds and the typings are one generator run),
// so a check runs where the library is built. The Mac-hosted library carries no runtime, and none is checked there.
// The fixed copy goes to .gen/types, named for its inputs; bump TYPINGS_FIXES when the fixes change. The generator
// writes parameters named with reserved words (`in`, `delete`), which TypeScript cannot parse. Its Linux typings also
// type two things otherwise than the Linux runtime marshals them: a C array field, which reads as a JavaScript array,
// as `interop.Reference<T>`; and a struct pointer parameter, which also takes the struct, as only a pointer or buffer.
const TYPINGS_FIXES = '2';
const typingsSource = windows ? resolve(homedir(), '.cache/ns-exact/ns-windows', triple, 'out/typings')
  : resolve(homedir(), '.cache/ns-exact/linux-runtime', triple, 'out/typings');
function desktopTypings() {
  const files = existsSync(typingsSource) ? readdirSync(typingsSource).filter((f) => f.endsWith('.d.ts')).sort() : [];
  if (!files.length) {
    throw new Error(`no ${target} typings at ${typingsSource}: ${windows ? 'bun scripts/build-ns-windows.mjs' : 'bun scripts/build-linux-runtime.mjs'} generates them with the runtime`);
  }
  const hash = createHash('sha256').update(`${TYPINGS_FIXES}\0`);
  for (const f of files) hash.update(`${f}\0${sha256(readFileSync(resolve(typingsSource, f)))}\0`);
  const dir = resolve(root, '.gen/types', `${target}-${triple}-${hash.digest('hex').slice(0, 16)}`);
  if (!existsSync(dir)) {
    const reserved = 'break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|function|if|import|in|instanceof|new|null|return|super|switch|throw|true|try|typeof|var|void|while|with';
    const param = new RegExp(`([(,] ?)(${reserved})(\\??: )`, 'g');
    const staging = `${dir}.${process.pid}.tmp`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const texts = files.map((f) => readFileSync(resolve(typingsSource, f), 'utf8').replace(param, '$1$2_$3'));
    if (!windows) {
      const structs = new Set(texts.flatMap((t) => [...t.matchAll(/^declare var ([\w$]+): interop\.StructType</gm)].map((m) => m[1])));
      texts.forEach((t, i) => {
        texts[i] = t.replace(/^(\t[\w$]+\??: )interop\.Reference<([^<>]+)>;$/gm, '$1$2[];')
          .replace(/interop\.Reference<([\w$]+)> \| ArrayBufferLike \| ArrayBufferView/g, (all, name) => (structs.has(name) ? `${all} | ${name}` : all));
      });
    }
    files.forEach((f, i) => writeFileSync(resolve(staging, f), texts[i]));
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
  }
  return files.map((f) => resolve(dir, f));
}

// What TypeScript says, in the shape of `contract build --json` (nsx.mjs check).
const diagnosticIds = {
  2304: ['ns-unknown-name', `no such function, type or constant in the ${target} typings`],
  2552: ['ns-unknown-name', `no such function, type or constant in the ${target} typings`],
  2339: ['ns-unknown-member', ''],
  2551: ['ns-unknown-member', ''],
  2554: ['ns-arity', ''],
  2322: ['ns-type', ''],
  2345: ['ns-type', ''],
  2300: ['ns-redeclared', 'remove the `declare`: the typings declare it'],
  2451: ['ns-redeclared', 'remove the `declare`: the typings declare it'],
};
function check() {
  const typings = [...(windows ? [] : [resolve(root, 'desktop/linux/interop.d.ts')]), ...desktopTypings()];
  const globals = resolve(root, 'desktop/globals.d.ts');
  const out = resolve(gen, 'tsconfig.json');
  writeFileSync(out, JSON.stringify({
    compilerOptions: {
      target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: false, noEmit: true, skipLibCheck: true,
      lib: ['es2022'], types: [], moduleSuffixes: suffixes, paths: { 'nativescript-exact': [resolve(root, 'bridge/runtime.ts')] },
    },
    files: [...(existsSync(globals) ? [globals] : []), ...typings, ...modules.map((m) => m.file)],
  }, null, 2));
  const tsc = spawnSync(process.execPath, [resolve(root, 'vendor/exact/node_modules/typescript/bin/tsc'), '-p', out, '--pretty', 'false'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const found = [];
  for (const line of `${tsc.stdout}${tsc.stderr}`.split('\n')) {
    const m = line.match(/^(.+?)\((\d+),(\d+)\): (error|warning) TS(\d+): (.*)$/);
    if (m) {
      const [id, hint] = diagnosticIds[m[5]] ?? [`ns-ts${m[5]}`, ''];
      const file = resolve(m[1]);
      const source = existsSync(file) ? readFileSync(file, 'utf8').split('\n')[Number(m[2]) - 1] ?? '' : '';
      const col = Number(m[3]);
      const word = source.slice(col - 1).match(/^[\w$]+/)?.[0] ?? ' ';
      found.push({ col, end_col: col + word.length, file: relative(process.cwd(), file), id, line: Number(m[2]),
        message: hint ? `${m[6]} (${hint})` : m[6], related: [], severity: m[4] });
    } else if (line.startsWith('  ') && found.length) {
      found.at(-1).message += ` ${line.trim()}`;
    }
  }
  if (tsc.status !== 0 && !found.length) throw new Error(`tsc failed: ${tsc.stderr || tsc.stdout}`);
  // In a module a `declare` shadows the typings' declaration of the name without an error, and nothing it names is
  // checked. A name the typings lack (what a probe or the host defines) may be declared.
  const declared = new Set();
  for (const f of typings) {
    for (const m of readFileSync(f, 'utf8').matchAll(/^(?:declare\s+(?:const\s+enum|const|let|var|function|class|enum|namespace|module)|interface|type)\s+([\w$]+)/gm)) declared.add(m[1]);
  }
  for (const { file } of modules) readFileSync(file, 'utf8').split('\n').forEach((source, i) => {
    const m = source.match(/^(\s*declare\s+(?:const|let|var|function|class)\s+)([\w$]+)/);
    if (m && declared.has(m[2])) found.push({ col: m[1].length + 1, end_col: m[1].length + 1 + m[2].length, file: relative(process.cwd(), file), id: 'ns-shadowed',
      line: i + 1, message: `\`declare\` hides the ${target} typings' ${m[2]}, so nothing it names is checked; remove it`, related: [], severity: 'error' });
  });
  return found;
}

if (verb === 'check' || !rest.includes('--no-check')) {
  if (mac) {
    if (verb === 'check') {
      console.error('The Linux typings are generated on Linux with its runtime (scripts/build-linux-runtime.mjs, into ~/.cache/ns-exact/linux-runtime/<triple>/out/typings), and the library built for the Mac carries no Linux runtime: run check on Linux.');
      process.exit(1);
    }
    console.log('not checked: the library built for the Mac carries no Linux runtime, whose typings are generated on Linux');
  } else {
    const began = performance.now();
    const found = check();
    if (rest.includes('--json')) console.log(JSON.stringify(found));
    else for (const d of found) console.error(`${d.file}:${d.line}:${d.col} [${d.id}] ${d.message}`);
    if (found.some((d) => d.severity === 'error')) process.exit(1);
    if (verb === 'check') {
      if (!rest.includes('--json')) console.log(`${modules.map((m) => m.name).join(', ')}: checked against the ${target} typings in ${Math.round(performance.now() - began)} ms`);
      process.exit(0);
    }
    checkMs = Math.round(performance.now() - began);
  }
}

// The Hermes Exact pins for a triple, found as hermes-lean-sys finds it (nsx.mjs hermesFor).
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
  return { dir, receipt: readJson(receipt) };
};
const hermes = hermesFor(triple);
const hermesc = resolve(hermes.dir, hermes.receipt.compiler?.binary ?? 'bin/hermesc');
// Every identifier but a property after a dot: the Linux runtime keeps those the metadata declares and no global has.
const nativeNames = (code) => [...new Set(code.match(/(?<![.\w$])[A-Za-z_$][\w$]*/g))].sort();

if (verb === 'js' && option('--eval')) {
  let code = readFileSync(resolve(option('--eval')), 'utf8');
  if (!mac && !windows) code = `typeof __nsxNativeGlobals === 'function' && __nsxNativeGlobals(${JSON.stringify(nativeNames(code))});\n${code}`;
  const js = resolve(gen, 'eval.js'), staging = `${outFile}.${process.pid}.tmp`;
  writeFileSync(js, code);
  mkdirSync(dirname(outFile), { recursive: true });
  // Relative, as stack traces show it.
  run(hermesc, ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary', '-out', staging, 'eval.js', '-w'], { cwd: gen });
  renameSync(staging, outFile);
  process.exit(0);
}

// libhermesNapi for the triple, built from these hermes-napi/ sources against this bundle.
const napi = resolve(homedir(), '.cache/ns-exact/hermes-napi', triple, 'out');
const napiDigest = () => {
  const dir = resolve(root, 'hermes-napi'), hash = createHash('sha256');
  for (const f of readdirSync(dir, { recursive: true }).map(String).filter((f) => !/(^|[\\/])(\.DS_Store|\.clang-format|LICENSE|[^\\/]*\.md)$/.test(f)).sort()) {
    const file = resolve(dir, f);
    if (statSync(file).isFile()) hash.update(`${f.replaceAll('\\', '/')}\0${sha256(readFileSync(file))}\0`);
  }
  return hash.digest('hex');
};
const napiReceipt = existsSync(resolve(napi, 'receipt.json')) ? readJson(resolve(napi, 'receipt.json')) : null;
const rebuild = `bun scripts/build-hermes-napi.mjs --target ${triple}`;
if (verb === 'build') {
  if (!napiReceipt) throw new Error(`no Node-API library for ${triple} at ${napi}: ${rebuild}`);
  if (napiReceipt.hermes?.engineDigest !== hermes.receipt.engine?.binaryDigest) throw new Error(`${napi} was built against another Hermes than the one Exact pins: ${rebuild}`);
  if (napiReceipt.sources !== napiDigest()) throw new Error(`${napi} was built from other hermes-napi/ sources: ${rebuild}`);
  if (!mac && !napiReceipt.link) throw new Error(`${napi} predates its receipt's link: ${rebuild}`);
}

// NativeScript's Windows runtime for the triple, built from this checkout's desktop/windows, pin and patches.
const nsWindows = windows ? resolve(homedir(), '.cache/ns-exact/ns-windows', triple, 'out') : null;
const nsWindowsReceipt = nsWindows && existsSync(resolve(nsWindows, 'receipt.json')) ? readJson(resolve(nsWindows, 'receipt.json')) : null;
if (verb === 'build' && windows && nsWindowsReceipt?.inputs !== nsWindowsInputs()) {
  throw new Error(`${nsWindowsReceipt ? `${nsWindows} was built from other desktop/windows sources or patches` : `no NativeScript Windows runtime at ${nsWindows}`}: bun scripts/build-ns-windows.mjs`);
}

// NativeScript's Linux runtime for the triple, built from these desktop/linux/ sources and the pinned, patched
// vendor/linux-runtime (scripts/build-linux-runtime.mjs --digest).
const linuxRuntime = (() => {
  if (mac || windows || verb !== 'build') return null;
  const out = resolve(homedir(), '.cache/ns-exact/linux-runtime', triple, 'out');
  const again = 'bun scripts/build-linux-runtime.mjs';
  if (!existsSync(resolve(out, 'receipt.json'))) throw new Error(`no NativeScript Linux runtime for ${triple} at ${out}: ${again}`);
  const receipt = readJson(resolve(out, 'receipt.json'));
  if (receipt.sources !== run('bun', [resolve(root, 'scripts/build-linux-runtime.mjs'), '--digest'])) {
    throw new Error(`${out} was built from other desktop/linux/ sources, patches or pins: ${again}`);
  }
  const metadata = resolve(out, 'metadata.bin');
  if (!existsSync(metadata) || sha256(readFileSync(metadata)) !== receipt.metadata.sha256) throw new Error(`${metadata} is not the metadata its receipt names: ${again}`);
  if (!receipt.tools) throw new Error(`${out} predates its receipt's tools: ${again}`);
  return { library: resolve(out, receipt.library), system: receipt.system, metadata, tools: receipt.tools, out };
})();

const started = performance.now();
const timings = {};
const timed = async (name, fn) => { const t = performance.now(); const r = await fn(); timings[name] = Math.round(performance.now() - t); return r; };

// The bundle: one IIFE, compiled with the break checks the 100 ms budget needs.
const hbc = await timed('bytecode', async () => {
  const entry = resolve(gen, 'entry.ts'), stamp = resolve(gen, 'stamp.ts');
  const sources = [...new Set(modules.map((m) => dirname(m.file)))].flatMap((d) => readdirSync(d, { recursive: true })
    .filter((f) => String(f).endsWith('.ts') && !String(f).endsWith('.d.ts')).map((f) => resolve(d, String(f))));
  writeFileSync(stamp, `(globalThis as any).__nsxBundle = { saved: ${Math.round(Math.max(...sources.map((f) => statSync(f).mtimeMs)))}, built: ${Date.now()} };\n`);
  writeFileSync(entry, [
    `import ${JSON.stringify(stamp)};`,
    "import { __register } from 'nativescript-exact';",
    ...modules.map((m, i) => m.name === 'app' ? `import ${JSON.stringify(m.file)};` : `import p${i} from ${JSON.stringify(m.file)};\n__register(${JSON.stringify(m.name)}, p${i});`),
  ].join('\n') + '\n');
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    plugins: [{ name: 'nsx-desktop', setup(b) {
      b.onResolve({ filter: /^nativescript-exact$/ }, () => ({ path: resolve(root, 'bridge/runtime.ts') }));
      b.onResolve({ filter: /^\.\.?\// }, (args) => {
        const found = platformFile(resolve(dirname(args.importer), args.path).replace(/\.ts$/, ''));
        return found ? { path: found } : undefined;
      });
    } }],
  });
  if (!built.success) { for (const log of built.logs) console.error(String(log)); throw new Error('bundle failed'); }
  const js = resolve(gen, 'native.bundle.js'), out = resolve(gen, 'native.hbc');
  let code = await built.outputs[0].text();
  // On Linux the library carries NativeScript's Linux runtime.
  if (!mac && !windows) {
    const names = nativeNames(code);
    if (linuxRuntime) linuxRuntime.names = names.length;
    code = `__nsxNativeGlobals(${JSON.stringify(names)});\n${code}`;
  }
  writeFileSync(js, code);
  run(hermesc, ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary', '-out', out, js, '-w']);
  return out;
});

if (verb === 'js') {
  const staging = `${outFile}.${process.pid}.tmp`;
  mkdirSync(dirname(outFile), { recursive: true });
  cpSync(hbc, staging);
  renameSync(staging, outFile);
  console.log(`${modules.map((m) => m.name).join(', ')} -> ${relative(process.cwd(), outFile) || outFile} for ${triple} in ${Math.round(performance.now() - started)} ms`,
    { bytecode: statSync(outFile).size, ...(checkMs === undefined ? {} : { checkMs }), timings });
  process.exit(0);
}

// The metadata libnsx.so links, as desktop/linux/src/lib.rs's nsx_linux_metadata. A development build carries all of
// it, so a bytecode-only reload can name any declaration. A release keeps what the bundle names and the structs and
// unions those use, which ns-metadata-filter adds with the C functions the runtime's own JavaScript calls: the runtime
// indexes every declaration it is given at launch, so all of libc and GLib would cost memory the app never uses.
const metadata = linuxRuntime && await timed('metadata', () => {
  if (dev) return { file: linuxRuntime.metadata };
  const js = resolve(gen, 'native.bundle.js'), whitelist = resolve(gen, 'whitelist.mdg'), file = resolve(gen, 'metadata.bin');
  run(resolve(linuxRuntime.out, linuxRuntime.tools.symbols), ['--no-default-modules', '--output', whitelist, js]);
  if (readFileSync(whitelist, 'utf8').split('\n').includes('*:*')) {
    throw new Error(`the release metadata filter is off: ${relative(process.cwd(), js)} reaches globals dynamically (globalThis in a variable, globalThis[name], (globalThis).name), so all of libc and GLib would ship. Keep state as one property: (globalThis as any).__name ??= {}`);
  }
  return { file, filtered: run(resolve(linuxRuntime.out, linuxRuntime.tools.filter), [linuxRuntime.metadata, file, '--whitelist', whitelist]) };
});

// The library: the seam, its own Hermes (the full VM, whose compiler napi_run_script needs) and Node-API linked
// in. It exports nsx_* and Node-API's functions, nothing of Hermes or JSI, so it never binds to the Hermes the host
// executable links, nor that to it.
const library = await timed('library', () => {
  const dir = resolve(gen, triple);
  mkdirSync(dir, { recursive: true });
  const flags = ['-std=c++20', '-Os', '-fPIC', '-fexceptions', '-frtti', '-fvisibility=hidden', '-DNDEBUG', '-DNAPI_VERSION=10', ...(dev ? [] : ['-DNSX_RELEASE']), '-w',
    `-I${resolve(hermes.dir, 'include')}`, `-I${resolve(napi, 'include')}`, `-I${resolve(root, 'desktop')}`];
  const sources = ['nsx_desktop.cc', ...(windows ? ['windows.cc'] : []), ...(probe ? ['probe.cc'] : []), ...(linuxRuntime ? ['linux.cc'] : [])].map((f) => resolve(root, 'desktop', f));
  const libs = ['libhermesvm_a.a', 'libjsi.a', 'libboost_context.a'].map((l) => resolve(hermes.dir, 'lib', l));
  // Off Apple, what links the VM into a shared library is the Node-API build's receipt `link` (build-hermes-napi.mjs).
  const { archives, system: systemLibs } = napiReceipt.link;
  const napiLib = resolve(napi, napiReceipt.library.path);
  if (windows) {
    // /MD: the bundle's archives are built against the dynamic CRT (their /FAILIFMISMATCH:RuntimeLibrary).
    const objects = sources.map((s) => {
      const o = resolve(dir, `${basename(s, '.cc')}.obj`);
      run('cl', ['/nologo', '/std:c++20', '/O1', '/EHsc', '/GR', '/MD', '/Zc:__cplusplus', '/DNDEBUG', '/DNAPI_VERSION=10', ...(dev ? [] : ['/DNSX_RELEASE']), '/w',
        `/I${resolve(hermes.dir, 'include')}`, `/I${resolve(napi, 'include')}`, `/I${resolve(root, 'desktop')}`, '/c', s, `/Fo${o}`]);
      return o;
    });
    const file = resolve(dir, 'nsx.dll');
    const runtime = resolve(nsWindows, nsWindowsReceipt.library.path);
    run('link', ['/nologo', '/DLL', `/OUT:${file}`, `/IMPLIB:${resolve(dir, 'nsx.lib')}`, ...objects, `/WHOLEARCHIVE:${napiLib}`,
      ...archives, runtime, ...systemLibs.map((l) => `${l}.lib`), ...nsWindowsReceipt.link.system, '/OPT:REF', '/OPT:ICF']);
    return { file, binary: file };
  }
  if (mac) {
    const clang = ['xcrun', 'clang++', '-target', `${triple.split('-')[0].replace('aarch64', 'arm64')}-apple-macos12.0`];
    const objects = sources.map((s) => {
      const o = resolve(dir, `${basename(s, '.cc')}.o`);
      run(clang[0], [...clang.slice(1), ...flags, '-c', s, '-o', o]);
      return o;
    });
    const exportsList = resolve(dir, 'exports.txt');
    writeFileSync(exportsList, '_nsx_*\n_napi_*\n_node_api_*\n');
    const libraries = resolve(dir, 'libraries'), fw = resolve(libraries, 'mac/nsx.framework');
    rmSync(libraries, { recursive: true, force: true });
    mkdirSync(resolve(fw, 'Versions/A/Resources'), { recursive: true });
    run(clang[0], [...clang.slice(1), '-dynamiclib', '-o', resolve(fw, 'Versions/A/nsx'), ...objects, `-Wl,-force_load,${napiLib}`, ...libs,
      '-Wl,-install_name,@rpath/nsx.framework/Versions/A/nsx', `-Wl,-exported_symbols_list,${exportsList}`, '-Wl,-dead_strip',
      '-framework', 'Foundation', '-framework', 'CoreFoundation', '-licucore']);
    symlinkSync('A', resolve(fw, 'Versions/Current'));
    symlinkSync('Versions/Current/nsx', resolve(fw, 'nsx'));
    symlinkSync('Versions/Current/Resources', resolve(fw, 'Resources'));
    writeFileSync(resolve(fw, 'Versions/A/Resources/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>nsx</string><key>CFBundleIdentifier</key><string>org.nativescript.exact.nsx</string><key>CFBundlePackageType</key><string>FMWK</string><key>CFBundleVersion</key><string>1</string></dict></plist>
`);
    run('codesign', ['--force', '--sign', '-', fw]);
    run('xcodebuild', ['-create-xcframework', '-framework', fw, '-output', resolve(libraries, 'nsx.xcframework')]);
    const file = resolve(libraries, 'nsx.xcframework.zip');
    run('ditto', ['-c', '-k', '--keepParent', 'nsx.xcframework', file], { cwd: libraries });
    return { file, binary: resolve(fw, 'Versions/A/nsx') };
  }
  const objects = sources.map((s) => {
    const o = resolve(dir, `${basename(s, '.cc')}.o`);
    run('clang++', [...flags, '-c', s, '-o', o]);
    return o;
  });
  if (metadata) {
    // Hidden: the version script exports nsx_*, and the metadata is the runtime's alone.
    const blob = resolve(dir, 'metadata.S'), o = resolve(dir, 'metadata.o');
    writeFileSync(blob, ['.section .rodata.nsx_linux_metadata,"a"', '.globl nsx_linux_metadata', '.hidden nsx_linux_metadata', '.balign 16',
      'nsx_linux_metadata:', `.incbin ${JSON.stringify(metadata.file)}`, '.globl nsx_linux_metadata_end', '.hidden nsx_linux_metadata_end',
      'nsx_linux_metadata_end:', '.section .note.GNU-stack,"",@progbits', ''].join('\n'));
    run('clang', ['-c', blob, '-o', o]);
    objects.push(o);
  }
  const versionScript = resolve(dir, 'nsx.map');
  writeFileSync(versionScript, '{ global: nsx_*; napi_*; node_api_*; local: *; };\n');
  const file = resolve(dir, 'libnsx.so');
  run('clang++', ['-shared', '-o', file, ...objects, '-Wl,--whole-archive', napiLib, '-Wl,--no-whole-archive',
    ...archives, ...(linuxRuntime ? [linuxRuntime.library] : []), '-Wl,-soname,libnsx.so', `-Wl,--version-script,${versionScript}`,
    '-Wl,-Bsymbolic', '-Wl,--gc-sections', '-Wl,--no-undefined', ...systemLibs.map((l) => `-l${l}`),
    ...(linuxRuntime?.system ?? []).map((l) => `-l${l}`)]);
  return { file, binary: file };
});

// The package, as Exact's native slot reads it.
const pkg = resolve(gen, 'package');
const previous = existsSync(resolve(pkg, 'exact.json')) ? readJson(resolve(pkg, 'exact.json')).native?.library ?? {} : {};
rmSync(pkg, { recursive: true, force: true });
mkdirSync(resolve(pkg, 'native'), { recursive: true });
cpSync(hbc, resolve(pkg, 'native/native.hbc'));
writeFileSync(resolve(pkg, 'native/lib.rs'), readFileSync(resolve(root, 'desktop/shim/lib.rs'), 'utf8').replace('__PROBE__', String(probe)).replace('__DEVELOPMENT__', String(dev))
  .replace('__NSX_DLL__', JSON.stringify(windows ? library.file : ''))
  .replace('// __COMPANION__', companion ? '#[path = "companion.rs"]\nmod companion;\nfn start_companion() {\n    companion::start();\n}' : 'fn start_companion() {}'));
if (companion) cpSync(companion, resolve(pkg, 'native/companion.rs'));
writeFileSync(resolve(pkg, 'package.json'), JSON.stringify({
  name: SHIM,
  version: '0.0.0',
  private: true,
  description: `Written by ns-exact's scripts/nsx-desktop.mjs: NativeScript on Exact's ${target} host, serving ${modules.map((m) => m.name).join(', ')}. Do not edit.`,
  exports: { '.': { types: './driver.d.ts', default: './driver.js' } },
}, null, 2) + '\n');
writeFileSync(resolve(pkg, 'driver.js'), `export const name = ${JSON.stringify(SHIM)};\n`);
writeFileSync(resolve(pkg, 'driver.d.ts'), 'export declare const name: string;\n');
const kept = Object.fromEntries(Object.entries(previous).filter(([t, e]) => {
  if (t === triple) return false;
  try { return sha256(readFileSync(new URL(e.url))) === e.sha256; } catch { return false; }
}));
const bytes = readFileSync(library.file);
writeFileSync(resolve(pkg, 'exact.json'), JSON.stringify({
  name: SHIM,
  version: '0.0.0',
  native: { rust: 'native/lib.rs', class: 'NsExact', link: 'nsx', ...(windows ? {} : { library: { ...kept, [triple]: { url: pathToFileURL(library.file).href, sha256: sha256(bytes) } } }) },
}, null, 2) + '\n');

const spec = `file:${relative(app, pkg)}`;
if (manifest.dependencies?.[SHIM] !== spec) {
  manifest.dependencies = { ...manifest.dependencies, [SHIM]: spec };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`package.json: ${SHIM} is ${spec}`);
}
if (!rest.includes('--no-install')) await timed('install', () => run('bun', ['install'], { cwd: app }));

// Windows: the app's own Exact build, then the library beside its executable.
let executable;
if (windows && !rest.includes('--no-build')) {
  const built = await timed('exact', () => run('bun', ['exact.mjs', 'windows'], { cwd: app }));
  executable = built.match(/^Windows: (.+\.exe)$/m)?.[1];
  if (!executable) throw new Error(`bun exact.mjs windows named no executable:\n${built}`);
  cpSync(library.file, resolve(dirname(executable), 'nsx.dll'));
  console.log(`Windows: ${executable}, nsx.dll beside it`);
}

const exported = windows
  ? run('dumpbin', ['/nologo', '/exports', library.binary]).split('\n').map((l) => l.trim().split(/\s+/).at(-1)).filter((n) => /^(nsx|napi|node_api)_/.test(n))
  : run('nm', ['-g', '--defined-only', ...(mac ? [] : ['-D']), library.binary]).split('\n').filter((l) => / T _?(nsx|napi|node_api)_/.test(l)).map((l) => l.split(' ').at(-1).replace(/^_/, ''));
console.log(`${modules.map((m) => m.name).join(', ')} -> ${relative(process.cwd(), pkg)} for ${triple} in ${Math.round(performance.now() - started)} ms`,
  { bytecode: statSync(hbc).size, library: statSync(library.binary).size, shipped: bytes.length, exported: exported.length, nsx: exported.filter((n) => n.startsWith('nsx_')).length, probe, companion: Boolean(companion),
    ...(linuxRuntime ? { linux: { metadata: statSync(metadata.file).size, ...(metadata.filtered ? { filtered: metadata.filtered } : {}), names: linuxRuntime.names } } : {}),
    ...(checkMs === undefined ? {} : { checkMs }), timings, ...(executable ? { executable } : {}) });
