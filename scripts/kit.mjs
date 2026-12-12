#!/usr/bin/env bun
// Packs the toolchain an edge host runs without this checkout: Exact's TypeScript bake (exact-js-bake) with what it
// reads at run time, Hermes's compiler, Bun, and the nsx scripts' `js` step. One kit per kind of machine, packed on
// that kind: an Apple Silicon Mac (nsx.mjs for macos and the iOS Simulator, nsx-android.mjs for Android), Linux x64
// and Windows x64 (nsx.mjs for linux or windows, which hands it to nsx-desktop.mjs).
//   bun scripts/kit.mjs [--out <dir>]   writes <dir>/exact-kit.tar.gz and <dir>/kit.json (default .gen/kit)
//   NS_EXACT_KIT_TARGET=<dir>           where the per-kit Cargo target directories go (default .gen/kit-target)
//
// The bake finds its own scripts, node_modules and hermesc at the absolute paths it was compiled with. So it is
// compiled from a copy of Exact at a fixed path, and whoever unpacks the kit makes that path a link to it (a
// directory junction on Windows, which needs no privilege): <fixed>/exact and <fixed>/hermes are then the kit's own
// exact/ and hermes/. The id is a digest of every input, so two kits never share the path.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const exact = resolve(root, 'vendor/exact');
const args = process.argv.slice(2);
const out = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : resolve(root, '.gen/kit'));

const hosts = {
  'darwin-arm64': { triple: 'aarch64-apple-darwin', fixed: (id) => `/private/tmp/ns-edge-exact-kit-${id}`, npm: 'darwin-arm64', rolldown: 'darwin-arm64' },
  'linux-x64': { triple: 'x86_64-unknown-linux-gnu', fixed: (id) => `/tmp/ns-edge-exact-kit-${id}`, npm: 'linux-x64', rolldown: 'linux-x64-gnu' },
  'win32-x64': { triple: 'x86_64-pc-windows-msvc', fixed: (id) => `C:\\ProgramData\\ns-edge\\exact-kit-${id}`, npm: 'win32-x64', rolldown: 'win32-x64-msvc' },
};
const hostName = `${process.platform}-${process.arch}`;
const host = hosts[hostName];
if (!host) throw new Error(`a kit is packed on the kind of machine it is for (${Object.keys(hosts).join(', ')}); this is ${hostName}`);
const darwin = process.platform === 'darwin', windows = process.platform === 'win32';
const exe = windows ? '.exe' : '';
// Windows's own bsdtar: a GNU tar earlier on PATH (Git's) reads C: as a remote host.
const tar = windows ? resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32/tar.exe') : 'tar';

const run = (cmd, argv, options = {}) => {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  if (r.status !== 0) { console.error([r.stdout, r.stderr, r.error?.message].filter(Boolean).join('\n')); throw new Error(`${basename(cmd)} ${argv[0] ?? ''} failed`); }
  return r.stdout.trim();
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sizeOf = (path) => {
  const st = lstatSync(path);
  return st.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0) : st.size;
};
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;
const lstatOrNull = (path) => { try { return lstatSync(path); } catch { return null; } };
// A junction is a link to Bun on some versions and a directory to others; removing it never follows it.
const unlinkFixed = (path) => {
  if (windows) { try { rmdirSync(path); } catch {} } else if (lstatOrNull(path)?.isSymbolicLink()) rmSync(path);
};

const bunPin = JSON.parse(readFileSync(resolve(exact, 'package.json'), 'utf8')).packageManager?.replace(/^bun@/, '');
if (Bun.version !== bunPin) throw new Error(`Exact pins Bun ${bunPin}; this is Bun ${Bun.version}, and the kit ships the Bun that runs this script`);
const bunLicense = resolve(root, `scripts/kit-licenses/bun-${Bun.version}-LICENSE.md`);
if (!existsSync(bunLicense)) throw new Error(`no ${relative(root, bunLicense)}: add Bun ${Bun.version}'s LICENSE.md`);
if (run('git', ['-C', exact, 'status', '--porcelain', '--untracked-files=no'])) throw new Error('vendor/exact has changes to tracked files; the kit is built from its commit');

// The pinned lean Hermes for this machine, found as hermes-lean-sys finds it.
const support = readFileSync(resolve(exact, 'vendor/ibex/crates/hermes-lean-sys/build_support.rs'), 'utf8');
const hermesTag = support.match(/RELEASE_TAG: &str = "([^"]+)"/)?.[1];
const hermesPin = [...support.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === host.triple)?.[2];
if (!hermesTag || !hermesPin) throw new Error(`cannot read Exact's Hermes pin for ${host.triple}`);
const hermesBundle = resolve(process.env.CARGO_HOME || resolve(homedir(), '.cargo'), 'hermes-lean-sys', hermesTag, hermesPin);
if (!existsSync(resolve(hermesBundle, 'hermes-input-receipt.json'))) throw new Error(`no Hermes ${hermesTag} at ${hermesBundle}: build any Exact app for ${host.triple} first`);
const hermescFile = JSON.parse(readFileSync(resolve(hermesBundle, 'hermes-input-receipt.json'), 'utf8')).compiler?.binary ?? `bin/hermesc${exe}`;

// What the sidecar runs of this checkout, with what those read: nsx.mjs hands linux and windows to nsx-desktop.mjs,
// which imports build-ns-windows.mjs (for its build, never its js), and android to nsx-android.mjs.
const nsxShipped = ['scripts/nsx.mjs', 'bridge/runtime.ts', ...(darwin
  ? ['scripts/nsx-android.mjs', 'android/exact/runtime.ts']
  : ['scripts/nsx-desktop.mjs', 'scripts/build-ns-windows.mjs'])];
const nsxSources = [...nsxShipped, 'scripts/kit.mjs'];
const exactCommit = run('git', ['-C', exact, 'rev-parse', 'HEAD']);
const nsxDigest = sha256(nsxSources.map((f) => `${f}\n${sha256(readFileSync(resolve(root, f)))}\n`).join(''));
// Windows' binaries link the Visual C++ runtime, which ships app-locally beside each of them (a developer shell's
// VCToolsRedistDir names the Build Tools' redistributable folder).
const crt = windows ? resolve(process.env.VCToolsRedistDir ?? '', 'x64', 'Microsoft.VC143.CRT') : null;
if (windows && !(process.env.VCToolsRedistDir && existsSync(crt))) throw new Error('no Visual C++ redistributable: run from a Visual Studio developer shell (VCToolsRedistDir)');
const crtFiles = windows ? readdirSync(crt).filter((f) => f.toLowerCase().endsWith('.dll')).sort() : [];
const crtDigest = windows ? sha256(crtFiles.map((f) => `${f}\n${sha256(readFileSync(resolve(crt, f)))}\n`).join('')) : undefined;
const id = sha256(JSON.stringify({ host: hostName, exact: exactCommit, hermes: hermesPin, bun: Bun.version, nsx: nsxDigest, crt: crtDigest })).slice(0, 12);
const fixed = host.fixed(id);
const marker = '.ns-edge-exact-kit-staging';
console.log(`kit ${id} for ${hostName}: Exact ${exactCommit.slice(0, 7)}, ${hermesTag}, Bun ${Bun.version}`);

// The fixed path is ours to stage in only when nothing else is there.
const existing = lstatOrNull(fixed);
if (existing?.isSymbolicLink()) throw new Error(`${fixed} links to an unpacked kit (${readlinkSync(fixed)}); remove the link to pack this kit`);
if (existing && !existsSync(resolve(fixed, marker))) throw new Error(`${fixed} exists and is not a kit staging directory; remove it to pack`);
rmSync(fixed, { recursive: true, force: true });

// 1. Exact's tracked files, its node_modules (the build runs rolldown) and the Hermes bundle, at the fixed path.
const started = performance.now();
mkdirSync(resolve(fixed, 'exact'), { recursive: true });
writeFileSync(resolve(fixed, marker), '');
process.on('exit', () => { if (existsSync(resolve(fixed, marker))) rmSync(fixed, { recursive: true, force: true }); });
const archive = resolve(fixed, 'exact.tar');
run('git', ['-C', exact, 'archive', '--format=tar', '-o', archive, 'HEAD']);
// Windows makes no symlink without a privilege; none of Exact's is read by the bake or its build.
const links = windows ? run('git', ['-C', exact, 'ls-files', '-s']).split('\n').filter((l) => l.startsWith('120000 ')).map((l) => l.split('\t')[1]) : [];
run(tar, ['-xf', archive, '-C', resolve(fixed, 'exact'), ...links.flatMap((l) => ['--exclude', l])]);
rmSync(archive);
cpSync(resolve(exact, 'node_modules'), resolve(fixed, 'exact/node_modules'), { recursive: true, verbatimSymlinks: true });
cpSync(hermesBundle, resolve(fixed, 'hermes'), { recursive: true });

// 2. The bake and the filesystem helper, built with the host settings Exact's own scripts use.
const { withHostDeployment } = await import(resolve(fixed, 'exact/scripts/filesystem.mjs'));
// One target directory per kit: build scripts keep absolute paths from the fixed path they were built at.
const targets = resolve(process.env.NS_EXACT_KIT_TARGET || resolve(root, '.gen/kit-target'));
const targetDir = resolve(targets, id);
if (existsSync(targets)) for (const other of readdirSync(targets)) if (other !== id && /^[0-9a-f]{12}$/.test(other)) rmSync(resolve(targets, other), { recursive: true, force: true });
const env = { ...process.env };
for (const name of Object.keys(env)) if (name.startsWith('HERMES_LEAN_SYS_DIR') || name.startsWith('EXACT_') || name === 'CARGO_TARGET_DIR') delete env[name];
delete env.MACOSX_DEPLOYMENT_TARGET;
const buildEnv = withHostDeployment({ ...env, CARGO_TARGET_DIR: targetDir, [`HERMES_LEAN_SYS_DIR_${host.triple.replace(/[-.]/g, '_')}`]: resolve(fixed, 'hermes') });
console.log('building exact-js-bake and exact-filesystem from the staged copy...');
run('cargo', ['build', '--locked', '--profile', 'host-dev', '-p', 'exact-js-bake'], { cwd: resolve(fixed, 'exact'), env: buildEnv, stdio: ['ignore', 'pipe', 'pipe'] });
run('cargo', ['build', '--locked', '-p', 'exact-filesystem'], { cwd: resolve(fixed, 'exact'), env: { ...buildEnv, HERMES_LEAN_SYS_OFFLINE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
const built = Math.round((performance.now() - started) / 1000);

// 3. The kit: what the bake and the nsx scripts' js read at run time, nothing Exact's NOTICE marks "with permission".
const stage = resolve(root, '.gen/kit-stage');
rmSync(stage, { recursive: true, force: true });
const K = (...p) => resolve(stage, ...p);
const take = (from, to, filter) => {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, ...(filter ? { filter } : {}) });
};
const typescriptNative = `node_modules/@typescript/typescript-${host.npm}`;
const runtimeFiles = [
  'package.json', 'LICENSE', 'NOTICE', 'scripts/filesystem.mjs',
  // On Windows the bake runs the packages' own scripts, not node_modules/.bin (js/package_tool.rs).
  ...(windows ? [] : ['node_modules/.bin/tsc', 'node_modules/.bin/rolldown']),
  // The native compiler's launcher loads typescript's own API (dist/, vendor/), so the package goes whole.
  'node_modules/typescript', typescriptNative,
  'node_modules/rolldown', `node_modules/@rolldown/binding-${host.rolldown}`, 'node_modules/@rolldown/pluginutils', 'node_modules/@oxc-project/types',
];
for (const f of runtimeFiles) take(resolve(fixed, 'exact', f), K('exact', f));
take(resolve(fixed, 'exact/js/bake/src'), K('exact/js/bake/src'), (src) => statSync(src).isDirectory() || /\.(mjs|d\.ts)$/.test(src));
for (const f of [hermescFile, 'hermes-input-receipt.json', 'LICENSE.hermes']) take(resolve(fixed, 'hermes', f), K('hermes', f));

mkdirSync(K('bin'), { recursive: true });
copyFileSync(resolve(targetDir, `host-dev/exact-js-bake${exe}`), K(`bin/exact-js-bake${exe}`));
if (darwin) {
  // Local symbols only; strip breaks the linker's ad hoc signature, which arm64 needs to run it.
  run('strip', ['-x', K('bin/exact-js-bake')]);
  run('codesign', ['--force', '--sign', '-', K('bin/exact-js-bake')]);
} else if (!windows) {
  run('strip', ['--strip-debug', '--discard-all', K('bin/exact-js-bake')]);
}
copyFileSync(process.execPath, K(`bin/bun${exe}`));
chmodSync(K(`bin/bun${exe}`), 0o755);
if (windows) copyFileSync(K('hermes', hermescFile), K(`bin/hermesc${exe}`));
else symlinkSync(`../hermes/${hermescFile}`, K('bin/hermesc'));

// filesystem.mjs takes a helper named by its digest in its own checkout's target/exact-filesystem-tool.
const helperBytes = readFileSync(resolve(targetDir, `debug/exact-filesystem${exe}`));
const helper = `exact/target/exact-filesystem-tool/exact-filesystem-${sha256(helperBytes)}${exe}`;
mkdirSync(dirname(K(helper)), { recursive: true });
writeFileSync(K(helper), helperBytes, { mode: 0o755 });

// hermesc runs from bin\ and from hermes\bin\, as the bake may name either.
for (const dir of windows ? [K('bin'), dirname(K(helper)), dirname(K('hermes', hermescFile))] : []) {
  for (const f of crtFiles) copyFileSync(resolve(crt, f), resolve(dir, f));
}

for (const f of [...nsxShipped, 'LICENSE']) take(resolve(root, f), K('nsx', f));
// nsx.mjs's Apple js and nsx-android.mjs read Exact's js/bake/src/typescript.mjs under vendor/exact; the desktop js
// reads nothing of Exact.
if (darwin) {
  mkdirSync(K('nsx/vendor'), { recursive: true });
  symlinkSync('../../exact', K('nsx/vendor/exact'));
}

// Licences: each shipped component's, and every Rust crate linked into the two binaries.
const licenses = K('licenses');
mkdirSync(resolve(licenses, 'rust'), { recursive: true });
const licenseCopies = [
  [resolve(fixed, 'exact/LICENSE'), 'Exact-LICENSE'], [resolve(fixed, 'exact/NOTICE'), 'Exact-NOTICE'],
  [resolve(fixed, 'hermes/LICENSE.hermes'), 'Hermes-LICENSE'], [bunLicense, 'Bun-LICENSE.md'],
  [resolve(root, 'LICENSE'), 'NativeScript-in-Exact-LICENSE'],
  [resolve(fixed, 'exact/node_modules/typescript/LICENSE'), 'TypeScript-LICENSE'], [resolve(fixed, 'exact/node_modules/typescript/NOTICE.txt'), 'TypeScript-NOTICE.txt'],
  [resolve(fixed, 'exact', typescriptNative, 'LICENSE'), 'TypeScript-native-LICENSE'],
  [resolve(fixed, 'exact', typescriptNative, 'NOTICE.txt'), 'TypeScript-native-NOTICE.txt'],
  [resolve(fixed, 'exact/node_modules/rolldown/LICENSE'), 'Rolldown-LICENSE'], [resolve(fixed, 'exact/node_modules/rolldown/THIRD-PARTY-LICENSE'), 'Rolldown-THIRD-PARTY-LICENSE'],
  [resolve(fixed, 'exact/node_modules/@rolldown/pluginutils/LICENSE'), 'Rolldown-pluginutils-LICENSE'], [resolve(fixed, 'exact/node_modules/@oxc-project/types/LICENSE'), 'oxc-types-LICENSE'],
];
for (const [from, name] of licenseCopies) copyFileSync(from, resolve(licenses, name));
if (windows) {
  writeFileSync(
    resolve(licenses, 'Microsoft-Visual-C++-runtime.txt'),
    `${crtFiles.join(', ')} beside the kit's executables are Microsoft's Visual C++ 2015-2022 redistributable files (Microsoft.VC143.CRT), shipped app-locally under the Visual Studio licence's distributable code terms.\n`,
  );
}
const metadata = JSON.parse(run('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', host.triple], { cwd: resolve(fixed, 'exact'), env: buildEnv }));
const packages = new Map(metadata.packages.map((p) => [p.id, p]));
const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
const linked = new Set(), queue = metadata.packages.filter((p) => ['exact-js-bake', 'exact-filesystem'].includes(p.name) && !p.source).map((p) => p.id);
while (queue.length) {
  const at = queue.pop();
  if (linked.has(at)) continue;
  linked.add(at);
  for (const dep of nodes.get(at)?.deps ?? []) if (dep.dep_kinds.some((k) => k.kind === null)) queue.push(dep.pkg);
}
const index = [];
for (const pkgId of [...linked].sort()) {
  const p = packages.get(pkgId), dir = dirname(p.manifest_path);
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice|copyright)/i.test(f) && statSync(resolve(dir, f)).isFile());
  const own = relative(resolve(fixed, 'exact'), dir).replaceAll('\\', '/');
  // Exact's own crates are under its LICENSE; what it vendors keeps the licence files beside it.
  if (!p.source && !own.startsWith('vendor/') && !files.length) { index.push(`${p.name} ${p.version}  ${p.license ?? 'MIT'} (Exact)`); continue; }
  index.push(`${p.name} ${p.version}  ${p.license ?? 'see files'}${files.length ? '' : ' (no licence file in the crate)'}`);
  if (files.length) {
    const to = resolve(licenses, 'rust', `${p.name}-${p.version}`);
    mkdirSync(to, { recursive: true });
    for (const f of files) copyFileSync(resolve(dir, f), resolve(to, f));
  }
}
writeFileSync(resolve(licenses, 'rust/INDEX.txt'), `Rust crates linked into bin/exact-js-bake and the filesystem helper, as name version licence.\n\n${index.join('\n')}\n`);

// 4. kit.json, the archive, and no staging left at the fixed path to shadow the link a runtime makes there.
const kit = {
  id, platform: process.platform, arch: process.arch, exact: exactCommit, hermes: hermesTag, hermesDigest: hermesPin, bun: Bun.version, fixedPath: fixed,
  files: {
    bake: `bin/exact-js-bake${exe}`, bun: `bin/bun${exe}`, hermesc: `bin/hermesc${exe}`, hermes: 'hermes', nsx: 'nsx/scripts/nsx.mjs',
    ...(darwin ? { nsxAndroid: 'nsx/scripts/nsx-android.mjs' } : { nsxDesktop: 'nsx/scripts/nsx-desktop.mjs' }),
    filesystemHelper: helper,
  },
  // Relative to the unpacked kit with links resolved: filesystem.mjs compares the helper's real directory.
  env: { BUN: `bin/bun${exe}`, HERMES_LEAN_SYS_DIR: 'hermes', EXACT_FILESYSTEM_HELPER: helper },
};
writeFileSync(K('kit.json'), `${JSON.stringify(kit, null, 2)}\n`);
rmSync(fixed, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const tarball = resolve(out, 'exact-kit.tar.gz');
run(tar, ['-czf', `${tarball}.tmp`, '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
renameSync(`${tarball}.tmp`, tarball);
copyFileSync(K('kit.json'), resolve(out, 'kit.json'));
const unpacked = sizeOf(stage);

// 5. The kit as a runtime uses it: unpacked elsewhere, the fixed path a link to it, and nothing of this machine's.
const scratch = mkdtempSync(resolve(tmpdir(), 'ns-edge-kit-check-'));
try {
  const unpack = resolve(scratch, 'kit'), home = resolve(scratch, 'home'), app = resolve(scratch, 'app'), gen = resolve(scratch, 'gen');
  for (const d of [unpack, home, app]) mkdirSync(d, { recursive: true });
  run(tar, ['-xzf', tarball, '-C', unpack]);
  for (const f of ['app.json', 'app.contract', 'app.ts']) copyFileSync(resolve(root, 'apps/nsmac', f), resolve(app, f));
  mkdirSync(dirname(fixed), { recursive: true });
  symlinkSync(unpack, fixed, windows ? 'junction' : undefined);
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  const kitEnv = {
    ...(windows
      ? { USERPROFILE: home, LOCALAPPDATA: resolve(home, 'AppData/Local'), APPDATA: resolve(home, 'AppData/Roaming'), TEMP: scratch, TMP: scratch,
        SystemRoot: system, SystemDrive: process.env.SystemDrive ?? 'C:', ComSpec: resolve(system, 'System32/cmd.exe'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
        Path: `${resolve(system, 'System32')};${system}` }
      : { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: scratch }),
    BUN: resolve(fixed, kit.files.bun), HERMES_LEAN_SYS_DIR: resolve(fixed, 'hermes'), EXACT_FILESYSTEM_HELPER: resolve(realpathSync(unpack), helper),
  };
  const bun = resolve(fixed, kit.files.bun), nsx = resolve(fixed, kit.files.nsx);
  const outputs = [resolve(gen, 'app.plan')];
  run(resolve(fixed, kit.files.bake), [app, '--out', gen], { env: kitEnv });
  if (darwin) {
    mkdirSync(resolve(app, 'modules/apple'), { recursive: true });
    copyFileSync(resolve(root, 'apps/nsmac/modules/apple/native.ts'), resolve(app, 'modules/apple/native.ts'));
    run(bun, [nsx, 'js', app, '--target', 'macos', '--no-check', '--out', resolve(scratch, 'macos.hbc')], { env: kitEnv });
    const droid = resolve(scratch, 'droid');
    mkdirSync(resolve(droid, 'modules/android'), { recursive: true });
    for (const f of ['app.json', 'app.contract', 'app.ts', 'modules/android/native.ts']) copyFileSync(resolve(root, 'apps/nsdroid', f), resolve(droid, f));
    run(bun, [resolve(fixed, kit.files.nsxAndroid), 'js', droid, '--target', 'android', '--no-check', '--out', resolve(scratch, 'android.hbc')], { env: kitEnv });
    writeFileSync(resolve(scratch, 'eval.js'), '({ sum: 40 + 2 })\n');
    run(resolve(fixed, kit.files.hermesc), ['-O', '-emit-async-break-check', '-emit-binary', '-out', resolve(scratch, 'eval.hbc'), resolve(scratch, 'eval.js'), '-w'], { env: kitEnv });
    outputs.push(...['macos', 'android', 'eval'].map((n) => resolve(scratch, `${n}.hbc`)));
  } else {
    const target = windows ? 'windows' : 'linux';
    for (const d of windows ? ['linux', 'windows'] : ['linux']) cpSync(resolve(root, 'desktop/test/fixture/modules', d), resolve(app, 'modules', d), { recursive: true });
    run(bun, [nsx, 'js', app, '--target', target, '--no-check', '--out', resolve(scratch, `${target}.hbc`)], { env: kitEnv });
    writeFileSync(resolve(scratch, 'eval.js'), '({ sum: 40 + 2 })\n');
    run(bun, [nsx, 'js', app, '--target', target, '--no-check', '--eval', resolve(scratch, 'eval.js'), '--out', resolve(scratch, 'eval.hbc')], { env: kitEnv });
    outputs.push(resolve(scratch, `${target}.hbc`), resolve(scratch, 'eval.hbc'));
  }
  const missing = outputs.filter((f) => !existsSync(f));
  if (missing.length) throw new Error(`the unpacked kit wrote no ${missing.join(', ')}`);
} finally {
  unlinkFixed(fixed);
  rmSync(scratch, { recursive: true, force: true });
}
rmSync(stage, { recursive: true, force: true });
console.log(`${tarball}: ${mb(statSync(tarball).size)}, ${mb(unpacked)} unpacked; built in ${built} s, packed and checked in ${Math.round((performance.now() - started) / 1000)} s; checked unpacked at ${fixed}`);
