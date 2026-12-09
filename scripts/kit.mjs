#!/usr/bin/env bun
// Packs the toolchain an edge host runs on a Mac without this checkout: Exact's TypeScript bake
// (exact-js-bake) with what it reads at run time, Hermes's compiler, Bun, and nsx.mjs's `js` step.
//   bun scripts/kit.mjs [--out <dir>]   writes <dir>/exact-kit.tar.gz and <dir>/kit.json (default .gen/kit)
//
// The bake finds its own scripts, node_modules and hermesc at the absolute paths it was compiled
// with. So it is compiled from a copy of Exact at a fixed path, /private/tmp/ns-edge-exact-kit-<id>,
// and whoever unpacks the kit makes that path a symlink to it: <fixed>/exact and <fixed>/hermes are
// then the kit's own exact/ and hermes/. The id is a digest of every input, so two kits never share
// the path.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const exact = resolve(root, 'vendor/exact');
const args = process.argv.slice(2);
const out = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : resolve(root, '.gen/kit'));

const run = (cmd, argv, options = {}) => {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28, ...options });
  if (r.status !== 0) { console.error([r.stdout, r.stderr].filter(Boolean).join('\n')); throw new Error(`${basename(cmd)} ${argv[0] ?? ''} failed`); }
  return r.stdout.trim();
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sizeOf = (path) => {
  const st = lstatSync(path);
  return st.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0) : st.size;
};
const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('the kit is for Apple Silicon Macs: pack it on one');
const bunPin = JSON.parse(readFileSync(resolve(exact, 'package.json'), 'utf8')).packageManager?.replace(/^bun@/, '');
if (Bun.version !== bunPin) throw new Error(`Exact pins Bun ${bunPin}; this is Bun ${Bun.version}, and the kit ships the Bun that runs this script`);
const bunLicense = resolve(root, `scripts/kit-licenses/bun-${Bun.version}-LICENSE.md`);
if (!existsSync(bunLicense)) throw new Error(`no ${relative(root, bunLicense)}: add Bun ${Bun.version}'s LICENSE.md`);
if (run('git', ['-C', exact, 'status', '--porcelain', '--untracked-files=no'])) throw new Error('vendor/exact has changes to tracked files; the kit is built from its commit');

// The pinned lean Hermes for the Mac, found as hermes-lean-sys finds it.
const support = readFileSync(resolve(exact, 'vendor/ibex/crates/hermes-lean-sys/build_support.rs'), 'utf8');
const hermesTag = support.match(/RELEASE_TAG: &str = "([^"]+)"/)?.[1];
const hermesPin = [...support.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === 'aarch64-apple-darwin')?.[2];
if (!hermesTag || !hermesPin) throw new Error("cannot read Exact's Hermes pin for aarch64-apple-darwin");
const hermesBundle = resolve(process.env.CARGO_HOME || resolve(homedir(), '.cargo'), 'hermes-lean-sys', hermesTag, hermesPin);
if (!existsSync(resolve(hermesBundle, 'hermes-input-receipt.json'))) throw new Error(`no Hermes ${hermesTag} at ${hermesBundle}: build any Exact app for the Mac first`);

const exactCommit = run('git', ['-C', exact, 'rev-parse', 'HEAD']);
const nsxSources = ['scripts/nsx.mjs', 'bridge/runtime.ts', 'scripts/kit.mjs'];
const nsxDigest = sha256(nsxSources.map((f) => `${f}\n${sha256(readFileSync(resolve(root, f)))}\n`).join(''));
const id = sha256(JSON.stringify({ exact: exactCommit, hermes: hermesPin, bun: Bun.version, nsx: nsxDigest })).slice(0, 12);
const fixed = `/private/tmp/ns-edge-exact-kit-${id}`;
const marker = '.ns-edge-exact-kit-staging';
console.log(`kit ${id}: Exact ${exactCommit.slice(0, 7)}, ${hermesTag}, Bun ${Bun.version}`);

// The fixed path is ours to stage in only when nothing else is there.
const existing = (() => { try { return lstatSync(fixed); } catch { return null; } })();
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
run('tar', ['-xf', archive, '-C', resolve(fixed, 'exact')]);
rmSync(archive);
cpSync(resolve(exact, 'node_modules'), resolve(fixed, 'exact/node_modules'), { recursive: true, verbatimSymlinks: true });
cpSync(hermesBundle, resolve(fixed, 'hermes'), { recursive: true });

// 2. The bake and the filesystem helper, built with the host settings Exact's own scripts use.
const { withHostDeployment } = await import(resolve(fixed, 'exact/scripts/filesystem.mjs'));
// One target directory per kit: build scripts keep absolute paths from the fixed path they were built at.
const targetDir = resolve(root, '.gen/kit-target', id);
if (existsSync(dirname(targetDir))) for (const other of readdirSync(dirname(targetDir))) if (other !== id) rmSync(resolve(dirname(targetDir), other), { recursive: true, force: true });
const env = { ...process.env };
for (const name of Object.keys(env)) if (name.startsWith('HERMES_LEAN_SYS_DIR') || name.startsWith('EXACT_') || name === 'CARGO_TARGET_DIR') delete env[name];
delete env.MACOSX_DEPLOYMENT_TARGET;
const buildEnv = withHostDeployment({ ...env, CARGO_TARGET_DIR: targetDir, HERMES_LEAN_SYS_DIR_aarch64_apple_darwin: resolve(fixed, 'hermes') });
console.log('building exact-js-bake and exact-filesystem from the staged copy...');
run('cargo', ['build', '--locked', '--profile', 'host-dev', '-p', 'exact-js-bake'], { cwd: resolve(fixed, 'exact'), env: buildEnv, stdio: ['ignore', 'pipe', 'pipe'] });
run('cargo', ['build', '--locked', '-p', 'exact-filesystem'], { cwd: resolve(fixed, 'exact'), env: { ...buildEnv, HERMES_LEAN_SYS_OFFLINE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
const built = Math.round((performance.now() - started) / 1000);

// 3. The kit: what the bake and nsx.mjs js read at run time, nothing Exact's NOTICE marks "with permission".
const stage = resolve(root, '.gen/kit-stage');
rmSync(stage, { recursive: true, force: true });
const K = (...p) => resolve(stage, ...p);
const take = (from, to, filter) => {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, ...(filter ? { filter } : {}) });
};
const runtimeFiles = [
  'package.json', 'LICENSE', 'NOTICE', 'scripts/filesystem.mjs',
  'node_modules/.bin/tsc', 'node_modules/.bin/rolldown',
  // typescript is only the native compiler's launcher here; its dist/ is an API nothing loads.
  ...['bin', 'lib', 'package.json', 'LICENSE', 'NOTICE.txt'].map((f) => `node_modules/typescript/${f}`),
  'node_modules/@typescript/typescript-darwin-arm64',
  'node_modules/rolldown', 'node_modules/@rolldown/binding-darwin-arm64', 'node_modules/@rolldown/pluginutils', 'node_modules/@oxc-project/types',
];
for (const f of runtimeFiles) take(resolve(fixed, 'exact', f), K('exact', f));
take(resolve(fixed, 'exact/js/bake/src'), K('exact/js/bake/src'), (src) => statSync(src).isDirectory() || /\.(mjs|d\.ts)$/.test(src));
for (const f of ['bin/hermesc', 'hermes-input-receipt.json', 'LICENSE.hermes']) take(resolve(fixed, 'hermes', f), K('hermes', f));

mkdirSync(K('bin'), { recursive: true });
copyFileSync(resolve(targetDir, 'host-dev/exact-js-bake'), K('bin/exact-js-bake'));
// Local symbols only; strip breaks the linker's ad hoc signature, which arm64 needs to run it.
run('strip', ['-x', K('bin/exact-js-bake')]);
run('codesign', ['--force', '--sign', '-', K('bin/exact-js-bake')]);
copyFileSync(process.execPath, K('bin/bun'));
chmodSync(K('bin/bun'), 0o755);
symlinkSync('../hermes/bin/hermesc', K('bin/hermesc'));

// filesystem.mjs takes a helper named by its digest in its own checkout's target/exact-filesystem-tool.
const helperBytes = readFileSync(resolve(targetDir, 'debug/exact-filesystem'));
const helper = `exact/target/exact-filesystem-tool/exact-filesystem-${sha256(helperBytes)}`;
mkdirSync(dirname(K(helper)), { recursive: true });
writeFileSync(K(helper), helperBytes, { mode: 0o755 });

for (const f of [...nsxSources.filter((f) => f !== 'scripts/kit.mjs'), 'LICENSE']) take(resolve(root, f), K('nsx', f));
mkdirSync(K('nsx/vendor'), { recursive: true });
symlinkSync('../../exact', K('nsx/vendor/exact'));

// Licences: each shipped component's, and every Rust crate linked into the two binaries.
const licenses = K('licenses');
mkdirSync(resolve(licenses, 'rust'), { recursive: true });
const licenseCopies = [
  [resolve(fixed, 'exact/LICENSE'), 'Exact-LICENSE'], [resolve(fixed, 'exact/NOTICE'), 'Exact-NOTICE'],
  [resolve(fixed, 'hermes/LICENSE.hermes'), 'Hermes-LICENSE'], [bunLicense, 'Bun-LICENSE.md'],
  [resolve(root, 'LICENSE'), 'NativeScript-in-Exact-LICENSE'],
  [resolve(fixed, 'exact/node_modules/typescript/LICENSE'), 'TypeScript-LICENSE'], [resolve(fixed, 'exact/node_modules/typescript/NOTICE.txt'), 'TypeScript-NOTICE.txt'],
  [resolve(fixed, 'exact/node_modules/@typescript/typescript-darwin-arm64/LICENSE'), 'TypeScript-native-LICENSE'],
  [resolve(fixed, 'exact/node_modules/@typescript/typescript-darwin-arm64/NOTICE.txt'), 'TypeScript-native-NOTICE.txt'],
  [resolve(fixed, 'exact/node_modules/rolldown/LICENSE'), 'Rolldown-LICENSE'], [resolve(fixed, 'exact/node_modules/rolldown/THIRD-PARTY-LICENSE'), 'Rolldown-THIRD-PARTY-LICENSE'],
  [resolve(fixed, 'exact/node_modules/@rolldown/pluginutils/LICENSE'), 'Rolldown-pluginutils-LICENSE'], [resolve(fixed, 'exact/node_modules/@oxc-project/types/LICENSE'), 'oxc-types-LICENSE'],
];
for (const [from, name] of licenseCopies) copyFileSync(from, resolve(licenses, name));
const metadata = JSON.parse(run('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', 'aarch64-apple-darwin'], { cwd: resolve(fixed, 'exact'), env: buildEnv }));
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
  const own = relative(resolve(fixed, 'exact'), dir);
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
  id, exact: exactCommit, hermes: hermesTag, hermesDigest: hermesPin, bun: Bun.version, fixedPath: fixed,
  files: { bake: 'bin/exact-js-bake', bun: 'bin/bun', hermesc: 'bin/hermesc', hermes: 'hermes', nsx: 'nsx/scripts/nsx.mjs', filesystemHelper: helper },
  // Relative to the unpacked kit with symlinks resolved: filesystem.mjs compares the helper's real directory.
  env: { BUN: 'bin/bun', HERMES_LEAN_SYS_DIR: 'hermes', EXACT_FILESYSTEM_HELPER: helper },
};
writeFileSync(K('kit.json'), `${JSON.stringify(kit, null, 2)}\n`);
rmSync(fixed, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const tarball = resolve(out, 'exact-kit.tar.gz');
run('tar', ['-czf', `${tarball}.tmp`, '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
run('mv', ['-f', `${tarball}.tmp`, tarball]);
copyFileSync(K('kit.json'), resolve(out, 'kit.json'));
const unpacked = sizeOf(stage);

// 5. The kit as a runtime uses it: unpacked elsewhere, the fixed path a link to it, and nothing of this Mac's.
const scratch = mkdtempSync(resolve(tmpdir(), 'ns-edge-kit-check-'));
try {
  const unpack = resolve(scratch, 'kit'), home = resolve(scratch, 'home'), app = resolve(scratch, 'app');
  for (const d of [unpack, home, resolve(app, 'modules/apple')]) mkdirSync(d, { recursive: true });
  run('tar', ['-xzf', tarball, '-C', unpack]);
  for (const f of ['app.json', 'app.contract', 'app.ts', 'modules/apple/native.ts']) copyFileSync(resolve(root, 'apps/nsmac', f), resolve(app, f));
  symlinkSync(unpack, fixed);
  const real = (p) => run('realpath', [p]);
  const kitEnv = { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: scratch, BUN: resolve(unpack, 'bin/bun'), HERMES_LEAN_SYS_DIR: resolve(unpack, 'hermes'), EXACT_FILESYSTEM_HELPER: real(resolve(unpack, helper)) };
  run(resolve(unpack, 'bin/exact-js-bake'), [app, '--out', resolve(scratch, 'gen')], { env: kitEnv });
  run(resolve(unpack, 'bin/bun'), [resolve(unpack, 'nsx/scripts/nsx.mjs'), 'js', app, '--target', 'macos', '--no-check', '--out', resolve(scratch, 'native.hbc')], { env: kitEnv });
  if (!existsSync(resolve(scratch, 'gen/app.plan')) || !existsSync(resolve(scratch, 'native.hbc'))) throw new Error('the unpacked kit did not bake apps/nsmac');
} finally {
  if (lstatSync(fixed, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(fixed);
  rmSync(scratch, { recursive: true, force: true });
}
rmSync(stage, { recursive: true, force: true });
console.log(`${tarball}: ${mb(statSync(tarball).size)}, ${mb(unpacked)} unpacked; built in ${built} s; checked unpacked at ${fixed}`);
