#!/usr/bin/env bun
// Builds an app's NativeScript modules into what Exact links: its own modules/apple/native.ts, if
// it has one, and the apple/native.ts of each NativeScript package it uses.
//   bun scripts/nsx.mjs check <app dir> [--json]   type-check them against the SDK; build and js run it first
//   bun scripts/nsx.mjs build <app dir>            everything, including NSExact.xcframework
//   bun scripts/nsx.mjs js <app dir>               only the bytecode a running development app reloads
//   bun scripts/nsx.mjs js <app dir> --out <file>  the same, written to <file> (an app launched with NSX_DEV_PATH=<file> reloads it)
//   bun scripts/nsx.mjs js <app dir> --watch       rebuild it on each edit, for a simulator or the Mac
//   bun scripts/nsx.mjs js <app dir> --target ios --serve [--port N]   serve it to a phone, rebuilt on each edit
//   bun scripts/nsx.mjs package <package dir>      write the package's Swift adapter, apple/NSExactPackage.swift
// Each app verb takes --target ios-sim|ios|macos (default ios-sim; ios is a device); build and js take --no-check.
// --target android hands build, check and js to scripts/nsx-android.mjs, whose build takes --exact [args] to run
// Exact's Android build after. --target linux and --target windows hand build, check and js to scripts/nsx-desktop.mjs,
// which writes the one package that carries NativeScript onto Exact's painted hosts (--triple, --probe; Windows for
// development). Their js takes --out <file> only.
// A module is modules/apple/native.ts, or native.ios.ts and native.macos.ts, each importing shared files.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const [verb, appArg, ...rest] = process.argv.slice(2);
if (!['build', 'js', 'check', 'package'].includes(verb) || !appArg) { console.error('usage: nsx.mjs check|build|js <app dir> [--target ios-sim|ios|macos] [--json] [--no-check] | package <package dir>'); process.exit(2); }
const app = resolve(appArg);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

if (verb === 'package') {
  const impl = readJson(resolve(app, 'apple/exact.json')), name = readJson(resolve(app, 'exact.json')).name;
  if (!impl.sources?.swift?.includes('NSExactPackage.swift')) throw new Error('apple/exact.json must list NSExactPackage.swift in sources.swift');
  if (!/^[A-Za-z_]\w*$/.test(impl.class ?? '')) throw new Error('apple/exact.json must name a Swift class in `class`');
  if (!['native.ts', 'native.ios.ts', 'native.macos.ts'].some((f) => existsSync(resolve(app, 'apple', f)))) throw new Error('the package has no apple/native.ts, native.ios.ts or native.macos.ts');
  const template = readFileSync(resolve(root, 'bridge/NSExactPackage.swift'), 'utf8');
  writeFileSync(resolve(app, 'apple/NSExactPackage.swift'), template.replaceAll('__CLASS__', impl.class).replaceAll('__PACKAGE__', name));
  console.log(`apple/NSExactPackage.swift: ${impl.class} serves ${name}`);
  process.exit(0);
}
const targetName = rest[rest.indexOf('--target') + 1] && rest.includes('--target') ? rest[rest.indexOf('--target') + 1] : 'ios-sim';
if (targetName === 'linux' || targetName === 'windows') {
  if (!['build', 'check', 'js'].includes(verb)) throw new Error(`${verb} has no ${targetName} form; build, check and js do (scripts/nsx-desktop.mjs)`);
  const args = [resolve(root, 'scripts/nsx-desktop.mjs'), verb, app, ...rest];
  process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1);
}
if (targetName === 'android') {
  if (!['build', 'check', 'js'].includes(verb)) throw new Error(`${verb} has no Android form; build, check and js do (scripts/nsx-android.mjs)`);
  const args = [resolve(root, 'scripts/nsx-android.mjs'), verb, app, ...rest.filter((a, i) => a !== '--target' && rest[i - 1] !== '--target')];
  process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1);
}
const dev = !rest.includes('--release');
const option = (name) => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
const outFile = option('--out') && resolve(option('--out'));
if (outFile && verb !== 'js') throw new Error('--out is for js');
if (outFile && (rest.includes('--watch') || rest.includes('--serve'))) throw new Error('--out writes one file once: not with --watch or --serve');
// A development slice reloads bytecode from outside the app; Exact's production trust ships none.
if (verb === 'build' && dev && process.env.EXACT_UPDATE_TRUST === 'production') {
  console.error('EXACT_UPDATE_TRUST=production builds a production app, which carries no development code: pass --release');
  process.exit(1);
}

const targets = {
  'ios-sim': { sdk: 'iphonesimulator', triple: 'arm64-apple-ios17.0-simulator', hermes: 'aarch64-apple-ios-sim', libffi: 'iphonesimulator-universal', id: 'ios-arm64-simulator', platform: 'ios', variant: 'simulator' },
  ios: { sdk: 'iphoneos', triple: 'arm64-apple-ios17.0', hermes: 'aarch64-apple-ios', libffi: 'iphoneos-arm64', id: 'ios-arm64', platform: 'ios' },
  macos: { sdk: 'macosx', triple: 'arm64-apple-macos14.0', hermes: 'aarch64-apple-darwin', libffi: 'macosx-universal', id: 'macos-arm64', platform: 'macos' },
};
const target = targets[targetName];
if (!target) throw new Error(`unknown target ${targetName}`);

const run = (cmd, args, options = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...options });
  if (r.status !== 0) { console.error([r.stdout, r.stderr].filter(Boolean).join('\n')); throw new Error(`${basename(cmd)} failed`); }
  return r.stdout.trim();
};
// NativeScript's metadata generators and symbol analyzer, which scripts/setup.sh builds from the pinned sources.
const tool = (path) => {
  const file = resolve(process.env.NSX_METADATA_TOOLS ?? resolve(root, '.gen/metadata-tools'), path);
  if (!existsSync(file)) throw new Error(`no ${relative(root, file)}: run scripts/setup.sh, which builds NativeScript's metadata tools`);
  return file;
};
const newest = (files) => Math.max(...files.map((f) => statSync(f).mtimeMs));

// The module's headers and bytecode must be the Hermes the host links, so the bundle is found
// exactly as hermes-lean-sys finds it: its overrides, else its pin table and its cache.
const hermesFor = (triple) => {
  const override = process.env[`HERMES_LEAN_SYS_DIR_${triple.replace(/[-.]/g, '_')}`] || process.env.HERMES_LEAN_SYS_DIR;
  let dir = override && resolve(override);
  if (!dir) {
    const support = resolve(root, 'vendor/exact/vendor/ibex/crates/hermes-lean-sys/build_support.rs');
    const text = readFileSync(support, 'utf8');
    const tag = text.match(/RELEASE_TAG: &str = "([^"]+)"/)?.[1];
    const pin = [...text.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === triple)?.[2];
    if (!tag) throw new Error(`cannot read Exact's Hermes pins from ${relative(root, support)}`);
    if (!pin) throw new Error(`Exact pins no Hermes for ${triple}`);
    dir = resolve(process.env.CARGO_HOME || resolve(homedir(), '.cargo'), 'hermes-lean-sys', tag, pin);
  }
  const receipt = resolve(dir, 'hermes-input-receipt.json');
  if (!existsSync(receipt)) throw new Error(`no Hermes for ${triple} at ${dir}; build any Exact app for it, or run bun scripts/exact.mjs setup in vendor/exact`);
  return { dir, receipt: readJson(receipt) };
};
const hostHermes = hermesFor(process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin');
const targetHermes = hermesFor(target.hermes);
for (const key of ['upstream.sourceCommit', 'bytecode.version']) {
  const read = (r) => key.split('.').reduce((o, k) => o?.[k], r);
  if (read(hostHermes.receipt) !== read(targetHermes.receipt)) throw new Error(`Hermes ${key} differs between the compiler (${read(hostHermes.receipt)}, ${hostHermes.dir}) and ${target.hermes} (${read(targetHermes.receipt)}, ${targetHermes.dir})`);
}
const hermes = targetHermes.dir;
const hermesc = resolve(hostHermes.dir, hostHermes.receipt.compiler?.binary ?? 'bin/hermesc');

// With --out nothing is written into the app: its intermediates go to a directory removed on exit.
const gen = outFile ? mkdtempSync(resolve(tmpdir(), 'nsx-js-')) : resolve(app, '.nsx', targetName);
if (outFile) process.on('exit', () => rmSync(gen, { recursive: true, force: true }));
mkdirSync(outFile ? dirname(outFile) : gen, { recursive: true });
// The app's own module, then each NativeScript package the app uses: Exact's own reading of
// which package implementations an app links, narrowed to those served by NSExactPackage.swift.
// A module's file for one platform is `native.<platform>.ts` where it has one, else `native.ts`; its
// relative imports resolve the same way, in the checker (`moduleSuffixes`) and the bundle alike.
const suffixes = [`.${target.platform}`, ''];
const platformFile = (base) => suffixes.map((s) => `${base}${s}.ts`).find((f) => existsSync(f)) ?? `${base}.ts`;
const ownModule = platformFile(resolve(app, 'modules/apple/native'));
const { appleImplementations, moduleInterfaces, usedPackages } = await import(resolve(root, 'vendor/exact/js/bake/src/typescript.mjs'));
// Exact binds the implementations of the extensions its compiled plan names: the newest bake's for this
// target and trust, unless the app's sources changed after it. Otherwise they are the interfaces the app
// imports, or whose views it places.
const bakedExtensions = () => {
  const name = `${target.platform}-${target.hermes}.artifacts.json`, bakes = resolve(app, 'target/bake'), trust = dev ? 'development' : 'production';
  const found = (existsSync(bakes) ? readdirSync(bakes) : []).map((key) => resolve(bakes, key, readJson(resolve(app, 'app.json')).app?.id ?? '', trust, name))
    .filter((f) => existsSync(f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  const sources = ['app.contract', 'app.ts', 'app.json', 'package.json'].map((f) => resolve(app, f)).filter((f) => existsSync(f));
  return found && newest(sources) <= statSync(found).mtimeMs ? readJson(found).extensions : undefined;
};
const inferredExtensions = () => {
  const used = usedPackages(app);
  const placesView = (i) => (Array.isArray(i.declaration.views) ? i.declaration.views : Object.keys(i.declaration.views ?? {}))
    .some((tag) => new RegExp(`(^|[^\\w-])${tag}([^\\w-]|$)`).test(used.text));
  return Object.fromEntries(moduleInterfaces(app).filter((i) => used.names.has(i.name) || placesView(i))
    .map((i) => [i.name.split('/').at(-1), i.name]));
};
const extensions = bakedExtensions() ?? inferredExtensions();
// Bun copies a `file:` dependency into node_modules, so its native.ts is read from the source
// directory: an edit there then reaches the bundle without another `bun install`.
const appDependencies = existsSync(resolve(app, 'package.json')) ? readJson(resolve(app, 'package.json')).dependencies ?? {} : {};
const sourceOf = (name, installed) => {
  const spec = appDependencies[name];
  return platformFile(typeof spec === 'string' && spec.startsWith('file:') ? resolve(app, spec.slice(5), 'apple/native') : installed);
};
const packages = appleImplementations(app, target.platform, extensions)
  .filter((p) => p.sources.some((f) => basename(f) === 'NSExactPackage.swift'))
  .map((p) => {
    const dir = dirname(p.sources.find((f) => basename(f) === 'NSExactPackage.swift'));
    const name = readJson(resolve(dir, '../exact.json')).name;
    return { name, file: sourceOf(name, resolve(dir, 'native')) };
  });
const modules = [...(existsSync(ownModule) ? [{ name: 'app', file: ownModule }] : []), ...packages];
if (!modules.length) throw new Error(`${app} has no modules/apple/native.ts and uses no NativeScript package`);
for (const m of modules) if (!existsSync(m.file)) throw new Error(`${m.name}: ${m.file} does not exist`);

// Typings for the whole SDK, made once per SDK version. The generator writes parameters and functions
// named with reserved words (`in`, `delete`), nameless struct fields, and C left in field types
// (`Foo::(unnamed at …)`, `volatile struct X`), which TypeScript cannot parse. Bump the directory's
// suffix when these fixes change.
function sdkTypings() {
  const version = run('xcrun', ['--sdk', target.sdk, '--show-sdk-version']);
  const dir = resolve(root, '.gen/types', `${targetName}-${version}-3`);
  if (existsSync(resolve(dir, 'index.d.ts'))) return dir;
  const staging = `${dir}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  run(tool('build/bin/objc-metadata-generator'), [`types=${staging}`, 'ts-index-mode=all', '-output-bin', resolve(staging, '.nsmd'),
    '-output-umbrella', resolve(staging, '.h'), 'Xclang', '-isysroot', run('xcrun', ['--sdk', target.sdk, '--show-sdk-path']), '-std=gnu99',
    '-target', target.triple.replace('ios17.0', 'ios26.0')]);
  const reserved = 'break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|function|if|import|in|instanceof|new|null|return|super|switch|throw|true|try|typeof|var|void|while|with';
  const param = new RegExp(`([(,] ?)(${reserved})(\\??: )`, 'g');
  for (const f of readdirSync(staging).filter((f) => f.endsWith('.d.ts'))) {
    const text = readFileSync(resolve(staging, f), 'utf8');
    const fixed = text.replace(param, '$1$2_$3').replace(/^\s*: [^;\n]+;\n/gm, '').replace(/interop\.Enum<typeof [\w:]+\(unnamed at [^)]*\)>/g, 'number')
      .replace(/: (?:volatile |const )+(?:struct )?(\w+);/g, ': $1;').replace(new RegExp(`^declare function (?:${reserved})\\(.*\n`, 'gm'), '');
    if (fixed !== text) writeFileSync(resolve(staging, f), fixed);
  }
  rmSync(dir, { recursive: true, force: true });
  run('mv', [staging, dir]);
  return dir;
}

// What TypeScript says, in the shape of `contract build --json`, with ids an agent can act on.
const diagnosticIds = {
  2304: ['ns-unknown-name', 'no such class, function or constant in the SDK'],
  2552: ['ns-unknown-name', 'no such class, function or constant in the SDK'],
  2339: ['ns-unknown-member', 'no such property or method; selector parts are joined in camelCase'],
  2551: ['ns-unknown-member', 'no such property or method; selector parts are joined in camelCase'],
  2554: ['ns-arity', 'each selector part takes one argument'],
  2322: ['ns-type', ''],
  2345: ['ns-type', ''],
  2300: ['ns-redeclared', 'remove the `declare`: the SDK typings declare it'],
  2451: ['ns-redeclared', 'remove the `declare`: the SDK typings declare it'],
};

// A misremembered selector is usually a prefix of the real one (`neighborsForStringMaximumCount` for
// `neighborsForStringMaximumCountDistanceType`), which TypeScript's spelling suggestion does not offer.
let sdkClasses = null;
function nearMembers(type, wanted) {
  if (!sdkClasses) {
    sdkClasses = new Map();
    const dir = sdkTypings();
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.d.ts'))) {
      let current = null;
      for (const line of readFileSync(resolve(dir, f), 'utf8').split('\n')) {
        const head = line.match(/^declare (?:class|interface) ([\w$]+)(?:<[^{]*?>)?(?: extends ([\w$.]+))?/);
        if (head) { current = sdkClasses.get(head[1]) ?? { parent: head[2], members: [] }; sdkClasses.set(head[1], current); continue; }
        if (line.startsWith('}')) { current = null; continue; }
        const member = current && line.match(/^\s+(?:static\s+)?(?:readonly\s+)?([\w$]+)\??[(:<]/);
        if (member) current.members.push({ name: member[1], signature: line.trim().replace(/;$/, '') });
      }
    }
  }
  const shared = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };
  const seen = new Set(), scored = [];
  for (let t = type; t && sdkClasses.has(t) && t !== 'NSObject'; t = sdkClasses.get(t).parent) {
    for (const { name, signature } of sdkClasses.get(t).members) {
      if (seen.has(name)) continue;
      seen.add(name);
      const score = shared(name, wanted);
      if (score >= Math.min(8, wanted.length)) scored.push({ score, signature });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.signature.length - b.signature.length).slice(0, 3).map((s) => s.signature);
}

function check() {
  const out = resolve(gen, 'tsconfig.json');
  writeFileSync(out, JSON.stringify({
    compilerOptions: {
      target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: false, noEmit: true, skipLibCheck: true,
      lib: ['es2022'], types: [], moduleSuffixes: suffixes, paths: { 'nativescript-exact': [resolve(root, 'bridge/runtime.ts')] },
    },
    files: [resolve(root, 'vendor/ns-runtimes/packages/objc-node-api/index.d.ts'), resolve(sdkTypings(), 'index.d.ts'), ...modules.map((m) => m.file)],
  }, null, 2));
  const tsc = spawnSync(resolve(root, 'vendor/exact/node_modules/.bin/tsc'), ['-p', out, '--pretty', 'false'], { encoding: 'utf8' });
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
  for (const d of found) {
    const m = d.id === 'ns-unknown-member' && !d.message.includes('Did you mean') && d.message.match(/Property '([\w$]+)' does not exist on type '([\w$]+)'/);
    const near = m ? nearMembers(m[2], m[1]) : [];
    if (near.length) d.message += ` The SDK's nearest: ${near.join('; ')}`;
  }
  // In a module a `declare const X: any` shadows the SDK's X without an error, and nothing it names is checked.
  for (const { file } of modules) readFileSync(file, 'utf8').split('\n').forEach((source, i) => {
    const m = source.match(/^(\s*declare\s+(?:const|let|var)\s+)([\w$]+)/);
    if (m) found.push({ col: m[1].length + 1, end_col: m[1].length + 1 + m[2].length, file: relative(process.cwd(), file), id: 'ns-shadowed',
      line: i + 1, message: `\`declare\` hides the SDK's types for ${m[2]}, so nothing it names is checked; remove it`, related: [], severity: 'error' });
  });
  return found;
}

if (verb === 'check' || !rest.includes('--no-check')) {
  const found = check();
  if (rest.includes('--json')) console.log(JSON.stringify(found));
  else for (const d of found) console.error(`${d.file}:${d.line}:${d.col} [${d.id}] ${d.message}`);
  if (found.some((d) => d.severity === 'error')) process.exit(1);
  if (verb === 'check') process.exit(0);
}

function compileBytecode(source, out) {
  run(hermesc, ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary', '-out', out, source, '-w']);
}

async function buildJs() {
  const entry = resolve(gen, 'entry.ts'), stamp = resolve(gen, 'stamp.ts');
  const sources = [...new Set(modules.map((m) => dirname(m.file)))].flatMap((d) => readdirSync(d, { recursive: true })
    .filter((f) => String(f).endsWith('.ts') && !String(f).endsWith('.d.ts')).map((f) => resolve(d, String(f))));
  writeFileSync(stamp, `(globalThis as any).__nsxBundle = { saved: ${Math.round(newest(sources))}, built: ${Date.now()} };\n`);
  writeFileSync(entry, [
    `import ${JSON.stringify(stamp)};`,
    "import { __register } from 'nativescript-exact';",
    ...modules.map((m, i) => m.name === 'app' ? `import ${JSON.stringify(m.file)};` : `import p${i} from ${JSON.stringify(m.file)};\n__register(${JSON.stringify(m.name)}, p${i});`),
  ].join('\n') + '\n');
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    minify: false,
    plugins: [{ name: 'nsx', setup(b) {
      b.onResolve({ filter: /^nativescript-exact$/ }, () => ({ path: resolve(root, 'bridge/runtime.ts') }));
      b.onResolve({ filter: /^\.\.?\// }, (args) => {
        const base = resolve(dirname(args.importer), args.path).replace(/\.ts$/, '');
        const found = suffixes.map((s) => `${base}${s}.ts`).find((f) => existsSync(f));
        return found ? { path: found } : undefined;
      });
    } }],
  });
  if (!built.success) { for (const log of built.logs) console.error(String(log)); throw new Error('bundle failed'); }
  const js = resolve(gen, 'native.bundle.js');
  writeFileSync(js, await built.outputs[0].text());
  const hbc = outFile ?? resolve(gen, 'native.hbc');
  // A new file renamed over the old one, so a running app never reads half of it.
  const staging = `${hbc}.${process.pid}.tmp`;
  try {
    compileBytecode(js, staging);
    renameSync(staging, hbc);
  } finally {
    rmSync(staging, { force: true });
  }
  return { js, hbc };
}

// A phone cannot read the Mac's files, so its development build fetches the bytecode from `js --serve`
// at the Mac's address, and runs only what is signed with the key the build embedded.
const servesPhone = dev && targetName === 'ios';
const devKey = resolve(gen, 'dev.key');
const devPort = Number(rest.includes('--port') ? rest[rest.indexOf('--port') + 1] : 8790);
const macAddress = () => process.env.NSX_DEV_HOST ?? [...(networkInterfaces().en0 ?? []), ...Object.values(networkInterfaces()).flat()]
  .find((n) => n?.family === 'IPv4' && !n.internal)?.address;

const started = performance.now();
let { js, hbc } = await buildJs();
const serving = verb === 'js' && rest.includes('--serve');
if (verb === 'js' && (serving || rest.includes('--watch'))) {
  if (serving && !servesPhone) throw new Error('--serve is for a phone: --target ios, without --release; --watch is for a simulator or the Mac');
  if (!serving && servesPhone) throw new Error('a phone reads no file on this Mac: --serve, not --watch');
  let key, bytes, version;
  const waiting = new Set();
  const sign = () => { bytes = readFileSync(hbc); version = createHmac('sha256', key).update(bytes).digest('hex'); };
  if (serving) {
    if (!existsSync(devKey)) throw new Error(`no ${relative(process.cwd(), devKey)}: build the phone's development app first (nsx.mjs build <app> --target ios)`);
    key = readFileSync(devKey);
    sign();
    const answer = () => new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'X-NSX-Signature': version } });
    Bun.serve({
      port: devPort,
      hostname: '0.0.0.0',
      idleTimeout: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== '/native.hbc') return new Response('not found', { status: 404 });
        if (new URL(request.url).searchParams.get('after') !== version) return answer();
        return new Promise((settle) => {
          const held = { settle: () => settle(answer()) };
          waiting.add(held);
          setTimeout(() => { if (waiting.delete(held)) settle(new Response(null, { status: 204 })); }, 30000);
        });
      },
    });
  }
  const dirs = [...new Set(modules.map((m) => dirname(m.file)))];
  console.log(`${serving ? `serving ${basename(hbc)} on port ${devPort}` : `watching for ${targetName}`}; an edit to a .ts file in ${dirs.map((d) => relative(process.cwd(), d) || '.').join(', ')} rebuilds it`);
  let timer = null;
  const rebuild = async () => {
    const t0 = performance.now();
    const found = check();
    for (const d of found) console.error(`${d.file}:${d.line}:${d.col} [${d.id}] ${d.message}`);
    if (found.some((d) => d.severity === 'error')) return;
    try { ({ js, hbc } = await buildJs()); } catch (e) { console.error(e.message); return; }
    if (serving) { sign(); for (const held of waiting) held.settle(); }
    console.log(`rebuilt in ${Math.round(performance.now() - t0)} ms${serving ? `; sent to ${waiting.size} waiting` : ''}`);
    waiting.clear();
  };
  const { watch } = await import('node:fs');
  // Directories, not files: an editor that saves by replacing the file ends a file's watch.
  for (const dir of dirs) {
    watch(dir, { recursive: true }, (_, name) => {
      if (name && name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.includes('.xcframework')) { clearTimeout(timer); timer = setTimeout(rebuild, 50); }
    });
  }
  await new Promise(() => {});
}
if (verb === 'js') {
  console.log(`${modules.map((m) => m.name).join(', ')} -> ${outFile ?? basename(hbc)} in ${Math.round(performance.now() - started)} ms (a running development app reloads it)`);
  process.exit(0);
}

const ns = resolve(root, 'vendor/ns-runtimes');
const lib = resolve(root, '.gen/bridge', targetName);
mkdirSync(lib, { recursive: true });
const sdkPath = run('xcrun', ['--sdk', target.sdk, '--show-sdk-path']);
const common = ['-target', target.triple, '-isysroot', sdkPath, '-Os', '-g0', '-w'];
const cxx = [...common, '-std=c++20', '-stdlib=libc++', '-fno-objc-arc', '-fexceptions', '-frtti',
  '-DTARGET_ENGINE_HERMES=1', '-DNS_GSD_BACKEND_HERMES=0', '-DNATIVESCRIPT_REACT_NATIVE=1', '-DNDEBUG',
  `-I${resolve(hermes, 'include')}`, `-I${resolve(ns, 'NativeScript')}`, `-I${resolve(ns, 'metadata-generator/include')}`,
  `-I${resolve(ns, 'NativeScript/libffi', target.libffi, 'include')}`, `-I${ns}`, `-I${resolve(root, 'bridge')}`];

const bridgeInputs = [resolve(ns, 'NativeScript/ffi/objc/hermes/NativeApiJsi.mm'), resolve(ns, 'NativeScript/ffi/objc/shared/bridge/Install.mm')];
const bridgeObj = resolve(lib, 'bridge.o');
if (!existsSync(bridgeObj) || newest(bridgeInputs) > statSync(bridgeObj).mtimeMs) {
  console.log('compiling the NativeScript bridge (about 30 s)...');
  run('xcrun', ['--sdk', target.sdk, 'clang++', ...cxx, '-c', bridgeInputs[0], '-o', bridgeObj]);
}
const seamObj = resolve(lib, 'nsx.o');
const seamInputs = [resolve(root, 'bridge/nsx.mm'), resolve(root, 'bridge/nsx.h')];
if (!existsSync(seamObj) || newest(seamInputs) > statSync(seamObj).mtimeMs) {
  run('xcrun', ['--sdk', target.sdk, 'clang++', ...cxx, '-c', seamInputs[0], '-o', seamObj]);
}

// The module's own Hermes, the build Exact pins: the full VM, which compiles source, in a development
// build, the lean one in a release. One relocatable object holds it with the bridge, the seam and JSI,
// and exports only the seam's nsx_* functions, so it never binds to the Hermes and JSI an Exact
// development executable exports, nor they to it. Hermes's boost context switching is assembly whose
// objects lack MH_SUBSECTIONS_VIA_SYMBOLS, which would stop the final link dead-stripping the module's
// object; it is a second object whose symbols stay private externs, linkable but never exported.
const vm = resolve(hermes, 'lib', dev ? 'libhermesvm_a.a' : 'libhermesvmlean_a.a');
const exportsList = resolve(lib, 'exports.txt'), noExports = resolve(lib, 'no-exports.txt');
writeFileSync(exportsList, '_nsx_*\n');
writeFileSync(noExports, '');
const relocatable = (out, inputs, list, extra = []) => run('xcrun', ['--sdk', target.sdk, 'clang++', '-target', target.triple, '-r', '-nostdlib',
  '-o', out, ...inputs, `-Wl,-exported_symbols_list,${list}`, ...extra]);
const moduleObj = resolve(lib, dev ? 'module.o' : 'module-lean.o'), boostObj = resolve(lib, 'boost.o');
relocatable(moduleObj, [bridgeObj, seamObj, vm, resolve(hermes, 'lib/libjsi.a')], exportsList);
relocatable(boostObj, ['-Wl,-all_load', resolve(hermes, 'lib/libboost_context.a')], noExports, ['-Wl,-keep_private_externs']);

// The global installer is extracted from the bridge so its bytecode always matches the source being linked.
const install = readFileSync(bridgeInputs[1], 'utf8');
const match = install.match(/R"Engine_GLOBALS\(([\s\S]*?)\)Engine_GLOBALS"/);
if (!match) throw new Error('could not find the global installer in Install.mm');
// A release build defines a global only for each name the bundle reads; the installer
// otherwise defines one for every name in the metadata, which costs memory at launch.
let installer = match[1];
if (!dev) {
  const named = run(tool('analyzer/release/ns-metadata-symbols'), ['--no-default-modules', js])
    .split('\n').filter((l) => l.startsWith('*:')).map((l) => l.slice(2));
  const head = 'function defineLazyGlobal(name, resolve, force, nativeKind) {';
  if (!installer.includes(head)) throw new Error('the global installer has no defineLazyGlobal to filter');
  installer = installer.replace(head, `var nsxNamed = ${JSON.stringify(Object.fromEntries(named.map((n) => [n, 1])))};\n  ${head}\n    if (!nsxNamed[name]) return;`);
}
const globalsJs = resolve(gen, 'globals.js');
writeFileSync(globalsJs, `${installer}("__nativeScriptNativeApi");\n`);
const globalsHbc = resolve(gen, 'globals.hbc');
compileBytecode(globalsJs, globalsHbc);

// A development build carries the whole SDK so a bytecode-only reload can name any API.
// A release build keeps what the bundle names and the classes JavaScript values convert to;
// the generator adds what those depend on. The bridge indexes every symbol it is given at
// launch, so all of Foundation and the C runtime would cost memory the app never uses.
const metadata = resolve(gen, dev ? 'metadata.full.nsmd' : 'metadata.nsmd');
const filter = [];
if (!dev) {
  const whitelist = resolve(gen, 'whitelist.mdg');
  const converted = ['NSObject', 'NSString', 'NSNumber', 'NSArray', 'NSMutableArray', 'NSDictionary', 'NSMutableDictionary', 'NSNull', 'NSData', 'NSDate', 'NSError'];
  run(tool('analyzer/release/ns-metadata-symbols'), ['--no-default-modules', '--output', whitelist, js]);
  if (readFileSync(whitelist, 'utf8').split('\n').includes('*:*')) {
    throw new Error(`the release metadata filter is off: ${relative(process.cwd(), js)} reaches globals dynamically (globalThis in a variable, globalThis[name], (globalThis).name), so the whole SDK would ship. Keep state as one property: (globalThis as any).__name ??= {}`);
  }
  writeFileSync(whitelist, `${readFileSync(whitelist, 'utf8')}${converted.map((n) => `*:${n}`).join('\n')}\n`);
  filter.push('-whitelist-modules', whitelist);
}
// build-v1 keeps the categories of retained classes; the newer generator's whitelist drops them.
if (!existsSync(metadata) || !dev) {
  run(tool('build-v1/bin/objc-metadata-generator'), [...filter, '-output-bin', metadata, '-output-umbrella', resolve(gen, 'umbrella.h'),
    'Xclang', '-isysroot', sdkPath, '-std=gnu99', '-target', target.triple.replace('ios17.0', 'ios26.0')]);
}

const blob = resolve(gen, 'app_blob.S');
const embed = (name, file) => `.globl _${name}\n.balign 16\n_${name}:\n.incbin "${file}"\n.globl _${name}_end\n_${name}_end:\n.byte 0\n`;
let devPath = dev ? hbc : '';
if (servesPhone) {
  if (!existsSync(devKey)) writeFileSync(devKey, randomBytes(32));
  const address = macAddress();
  if (!address) throw new Error('no IPv4 address for the phone to reach this Mac; set NSX_DEV_HOST');
  devPath = `http://${address}:${devPort}/native.hbc`;
}
const key = servesPhone ? `.incbin "${devKey}"` : '.space 32';
writeFileSync(blob, `.section __TEXT,__const\n${embed('nsx_metadata', metadata)}${embed('nsx_globals_hbc', globalsHbc)}${embed('nsx_module_hbc', hbc)}.globl _nsx_dev_path\n_nsx_dev_path:\n.asciz "${devPath}"\n.globl _nsx_dev_key\n_nsx_dev_key:\n${key}\n`);
const blobObj = resolve(gen, 'app_blob.o');
run('xcrun', ['--sdk', target.sdk, 'clang', ...common, '-c', blob, '-o', blobObj]);

// The xcframework Exact links: a static slice per target built, its archives named by Info.plist.
// Building one target keeps the others' slices, so a phone and a simulator build can alternate.
const xc = resolve(app, 'modules/apple/NSExact.xcframework');
const slice = resolve(xc, target.id);
rmSync(slice, { recursive: true, force: true });
const headers = resolve(slice, 'Headers');
mkdirSync(headers, { recursive: true });
copyFileSync(resolve(root, 'bridge/nsx.h'), resolve(headers, 'nsx.h'));
writeFileSync(resolve(headers, 'module.modulemap'), 'module CNSExact {\n  header "nsx.h"\n  export *\n}\n');
run('xcrun', ['libtool', '-static', '-o', resolve(slice, 'libNSExact.a'), moduleObj, boostObj, blobObj]);
const thin = (from, name) => {
  const out = resolve(slice, name);
  const archs = run('xcrun', ['lipo', '-archs', from]);
  if (archs.includes(' ')) run('xcrun', ['lipo', from, '-thin', 'arm64', '-output', out]); else copyFileSync(from, out);
};
thin(resolve(ns, 'NativeScript/libffi', target.libffi, 'libffi.a'), 'libnsxffi.a');
// Exact compiles the module's Swift against every slice, so each must have the same seam header.
const seamHeader = createHash('sha256').update(readFileSync(resolve(root, 'bridge/nsx.h'))).digest('hex').slice(0, 16);
writeFileSync(resolve(slice, 'slice.json'), JSON.stringify({ id: target.id, platform: target.platform, variant: target.variant, seam: seamHeader }));
const slices = readdirSync(xc).filter((d) => existsSync(resolve(xc, d, 'slice.json'))).map((d) => readJson(resolve(xc, d, 'slice.json')));
const staleSlices = slices.filter((t) => t.seam !== seamHeader).map((t) => Object.keys(targets).find((k) => targets[k].id === t.id) ?? t.id);
writeFileSync(resolve(xc, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>AvailableLibraries</key><array>
${slices.map((t) => `<dict>
<key>HeadersPath</key><string>Headers</string>
<key>LibraryIdentifier</key><string>${t.id}</string>
<key>LibraryPath</key><string>libNSExact.a</string>
<key>SupportedArchitectures</key><array><string>arm64</string></array>
<key>SupportedPlatform</key><string>${t.platform}</string>
${t.variant ? `<key>SupportedPlatformVariant</key><string>${t.variant}</string>` : ''}
</dict>`).join('\n')}
</array>
<key>CFBundlePackageType</key><string>XFWK</string>
<key>XCFrameworkFormatVersion</key><string>1.0</string>
</dict></plist>
`);

const manifest = readJson(resolve(app, 'app.json'));
const generated = ['NSExactModule.swift', 'NSExactTags.swift'].map((f) => resolve(app, 'modules/apple', f));
if (existsSync(ownModule)) {
  copyFileSync(resolve(root, 'bridge/NSExactModule.swift'), generated[0]);
  // Tags the app's own module makes; a package's tags are its exact.json's.
  writeFileSync(generated[1], `let nsxViewTags: [String] = ${JSON.stringify(manifest.modules ?? [])}\n`);
} else {
  for (const f of generated) rmSync(f, { force: true });
}
const link = manifest.host?.[target.platform]?.link ?? [];
const needed = ['-lc++', '-licucore'].filter((a) => !link.includes(a));
if (needed.length) console.error(`app.json host.${target.platform}.link lacks ${needed.join(' ')}, which the bridge needs: add ${JSON.stringify(needed)}`);

// The module links its own Hermes, so no Hermes symbol may be left undefined (-U) in the link. Exact
// does not dead-strip the modules library, and without it the parts of Hermes the module never calls stay,
// statfs among them, which Exact's iOS privacy-manifest check refuses.
const linked = [];
for (let i = 0; i < link.length; i++) {
  if (link[i] === '-Xlinker' && link[i + 1] === '-U' && link[i + 2] === '-Xlinker' && /hermes/.test(link[i + 3] ?? '')) i += 3;
  else linked.push(link[i]);
}
const deadStrip = linked.some((a, i) => a === '-dead_strip' && linked[i - 1] === '-Xlinker');
if (!deadStrip) linked.push('-Xlinker', '-dead_strip');
if (linked.length !== link.length || !deadStrip) {
  manifest.host ??= {};
  manifest.host[target.platform] ??= {};
  manifest.host[target.platform].link = linked;
  writeFileSync(resolve(app, 'app.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`app.json host.${target.platform}.link: no -U flags for Hermes symbols, which the module links itself, and -dead_strip`);
}

const sizes = { metadata: statSync(metadata).size, bytecode: statSync(hbc).size, module: statSync(moduleObj).size };
console.log(`NSExact.xcframework for ${targetName} in ${Math.round(performance.now() - started)} ms`, sizes);
if (staleSlices.length) {
  console.error(`the ${staleSlices.join(', ')} slice${staleSlices.length > 1 ? 's were' : ' was'} built from an older bridge/nsx.h, and Exact compiles the module against every slice: ${staleSlices.map((t) => `nsx.mjs build <app> --target ${t}`).join('; ')}`);
  process.exit(1);
}
