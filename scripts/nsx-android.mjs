#!/usr/bin/env bun
// The Android half of nsx.mjs: builds the app's own modules/android/native.ts, if it has one, and the android/native.ts
// of each NativeScript package it uses into the one bundle the app's APK carries, for the runtime AAR
// (org.nativescript.exact:runtime) the packages pull in.
//   bun scripts/nsx-android.mjs check <app dir> [--json]   type-check them against the Android SDK typings
//   bun scripts/nsx-android.mjs build <app dir> [--no-check] [--release] [--exact [<bun exact.mjs android arguments>]]
//                                     the bundle, as Hermes bytecode in the app's modules/android/NSExactBytecode.kt;
//                                     the app module's adapter, modules/android/NSExactModule.kt; and what JS can
//                                     name (below). With --exact, then Exact's Android build of the app, with the
//                                     runtime's repository served (scripts/maven-dev.mjs) and, when gradle.lockfile
//                                     lacks a library the app or its packages name, --write-locks run first.
//   bun scripts/nsx-android.mjs js <app dir> --out <file> [--no-check]
//                                     only the bundle's bytecode, written whole or not at all: what a development
//                                     server serves at nsx/native.hbc beside Exact's development plan
//   bun scripts/nsx-android.mjs package <package dir>
//                                     write the package's Kotlin adapter, android/NSExactExtension.kt
//
// The bundle is Kotlin, not an APK asset: an app's assets/ ship on every platform and a signed update may replace
// them, and this is code, which only a new APK may change.
//
// NSExactBytecode.development() says whether the runtime may replace the bundle with nsx/native.hbc from the server
// of the development plan a development APK follows (org.nativescript.exact.DevBytecode). It is false under production
// trust: --release, EXACT_UPDATE_TRUST=production, or Exact's --bundle, which builds production.
//
// What JS can name is described per app, from the classes its bundle reaches on the app's release classpath (the SDK,
// its gradle.lockfile's libraries, Exact's own host classes), by the runtime's metadata generator. Two more generated
// files in modules/android carry it: NSExactMetadata.kt, the generator's three streams, deflated, which the adapters
// hand the runtime; and NSExactNames.kt, one int field per library class described, named for the class. The runtime
// AAR's consumer rules keep each class a field names, whole and by name, in a shrunk or obfuscated build: a name,
// unlike a type, needs nothing on the app's compile classpath, which holds none of the libraries Exact itself brings.
// A development build describes that whole classpath instead, and its NSExactNames has one field, `development`, for
// which the consumer rules keep every class: reloaded code reaches what the built bundle never named.
//
// Exact builds into CARGO_TARGET_DIR, vendor/exact/target unless it is set.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { basename, dirname, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const [verb, dirArg, ...args] = process.argv.slice(2);
if (!['check', 'build', 'js', 'package'].includes(verb) || !dirArg) {
  console.error('usage: nsx-android.mjs check|build <app dir> [--json] [--no-check] [--release] [--exact [exact.mjs android args]] | js <app dir> --out <file> [--no-check] | package <package dir>');
  process.exit(2);
}
const exactAt = verb === 'build' ? args.indexOf('--exact') : -1;
const rest = exactAt < 0 ? args : args.slice(0, exactAt), exactArgs = exactAt < 0 ? null : args.slice(exactAt + 1);
const outFile = rest.includes('--out') ? rest[rest.indexOf('--out') + 1] : null;
if (verb === 'js' && !outFile) throw new Error('js writes the bytecode to the file --out names');
const development = process.env.EXACT_UPDATE_TRUST !== 'production' && !rest.includes('--release')
  && !exactArgs?.some((a) => a === '--release' || a === '--bundle');
process.env.CARGO_TARGET_DIR ||= resolve(root, 'vendor/exact/target');

// The runtime AAR's consumer rules keep a class for each NSExactNames field whose name is the class's with '.' as this:
// a letter to the JVM and to Kotlin, and in no Java class name. One rule per package depth, 1 to 12.
const SEPARATOR = '\u01c0', DEPTHS = [1, 12];

const dir = resolve(dirArg);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const run = (cmd, args, options = {}) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...options });
  if (r.status !== 0) { console.error([r.stdout, r.stderr].filter(Boolean).join('\n')); throw new Error(`${basename(cmd)} failed`); }
  return r.stdout.trim();
};

if (verb === 'package') {
  const impl = readJson(resolve(dir, 'android/exact.json')), name = readJson(resolve(dir, 'exact.json')).name;
  const m = /^((?:[a-z_][a-z0-9_]*\.)+)([A-Z]\w*)$/.exec(impl.class ?? '');
  if (!m) throw new Error('android/exact.json must name a Kotlin class in `class`, in a package of its own (nsexact.mypackage.MyPackage)');
  if (!impl.sources?.kotlin?.includes('.')) throw new Error('android/exact.json must list "." in sources.kotlin');
  if (!existsSync(resolve(dir, 'android/native.ts'))) throw new Error('the package has no android/native.ts');
  const template = readFileSync(resolve(root, 'android/exact/NSExactExtension.kt'), 'utf8');
  writeFileSync(resolve(dir, 'android/NSExactExtension.kt'), template.replaceAll('__KOTLIN_PACKAGE__', m[1].slice(0, -1))
    .replaceAll('__CLASS__', m[2]).replaceAll('__PACKAGE__', name));
  console.log(`android/NSExactExtension.kt: ${impl.class} serves ${name}`);
  process.exit(0);
}

const app = dir;
const gen = resolve(app, '.nsx', 'android');
mkdirSync(gen, { recursive: true });

// The Mac's hermesc from the release Exact pins for Android, which the AAR's VM is built from: one bytecode version.
// Found as hermes-lean-sys finds it (nsx.mjs hermesFor): its overrides, else its pin table and its cache.
function hermesc() {
  const triple = process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  const supportFile = resolve(root, 'vendor/exact/vendor/ibex/crates/hermes-lean-sys/build_support.rs');
  // A compiler kit carries no pin table: its Hermes comes by HERMES_LEAN_SYS_DIR.
  const support = existsSync(supportFile) ? readFileSync(supportFile, 'utf8') : '';
  const tag = support.match(/RELEASE_TAG: &str = "([^"]+)"/)?.[1];
  const override = process.env[`HERMES_LEAN_SYS_DIR_${triple.replace(/[-.]/g, '_')}`] || process.env.HERMES_LEAN_SYS_DIR;
  let host = override && resolve(override);
  if (!host) {
    const pin = [...support.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === triple)?.[2];
    if (!tag || !pin) throw new Error(`cannot read Exact's Hermes pin for ${triple} from ${relative(root, supportFile)}`);
    host = resolve(process.env.CARGO_HOME || resolve(homedir(), '.cargo'), 'hermes-lean-sys', tag, pin);
  }
  const receipt = resolve(host, 'hermes-input-receipt.json');
  if (!existsSync(receipt)) throw new Error(`no Hermes for this Mac at ${host}; build any Exact app for the Mac, or run bun scripts/exact.mjs setup in vendor/exact`);
  // The AAR's Hermes receipt is where building the runtime left it, under the pinned release's tag.
  const android = tag && resolve(homedir(), '.cache/ns-exact/hermes', tag, 'aarch64-linux-android/hermes-input-receipt.json');
  if (android && existsSync(android) && readJson(android).bytecode?.version !== readJson(receipt).bytecode?.version) {
    throw new Error(`the Mac's hermesc writes bytecode ${readJson(receipt).bytecode?.version}, the runtime AAR's VM reads ${readJson(android).bytecode?.version}`);
  }
  return resolve(host, readJson(receipt).compiler?.binary ?? 'bin/hermesc');
}

// The SDK typings, @nativescript/types-android, fetched once: API 37, the SDK the metadata describes. Libraries and
// Exact's host classes have no typings here; a module declares what it names of them.
const TYPES_VERSION = '9.1.1';
function androidTypings() {
  const out = resolve(root, '.gen/android-types', TYPES_VERSION);
  const files = ['android-declarations.d.ts', 'android-platform-37.d.ts'].map((f) => resolve(out, f));
  if (files.every((f) => existsSync(f))) return files;
  const staging = `${out}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const tgz = run('npm', ['pack', `@nativescript/types-android@${TYPES_VERSION}`, '--silent', '--pack-destination', staging]).split('\n').at(-1);
  run('tar', ['-xzf', resolve(staging, tgz), '-C', staging, ...files.map((f) => `package/lib/android/${basename(f)}`)]);
  mkdirSync(out, { recursive: true });
  for (const f of files) writeFileSync(f, readFileSync(resolve(staging, 'package/lib/android', basename(f))));
  rmSync(staging, { recursive: true, force: true });
  return files;
}

// Exact's own reading of which package implementations the app binds, narrowed to those this adapter serves.
const { androidImplementations, moduleInterfaces, usedPackages } = await import(resolve(root, 'vendor/exact/js/bake/src/typescript.mjs'));
const used = usedPackages(app);
const placesView = (i) => (Array.isArray(i.declaration.views) ? i.declaration.views : Object.keys(i.declaration.views ?? {}))
  .some((tag) => new RegExp(`(^|[^\\w-])${tag}([^\\w-]|$)`).test(used.text));
const extensions = Object.fromEntries(moduleInterfaces(app).filter((i) => used.names.has(i.name) || placesView(i))
  .map((i) => [i.name.split('/').at(-1), i.name]));
// A `file:` dependency's native.ts is read where it lives, as nsx.mjs does, so an edit needs no `bun install`.
const appDependencies = existsSync(resolve(app, 'package.json')) ? readJson(resolve(app, 'package.json')).dependencies ?? {} : {};
const modules = androidImplementations(app, extensions)
  .flatMap((p) => p.dirs.filter((d) => existsSync(resolve(d, 'NSExactExtension.kt'))).slice(0, 1).map((d) => {
    const name = readJson(resolve(d, '../exact.json')).name, spec = appDependencies[name];
    const source = typeof spec === 'string' && spec.startsWith('file:') ? resolve(app, spec.slice(5), 'android') : d;
    return { name, file: resolve(source, 'native.ts'), maven: readJson(resolve(source, 'exact.json')).maven ?? [] };
  }));
const ownModule = resolve(app, 'modules/android/native.ts');
if (existsSync(ownModule)) modules.unshift({ name: 'app', file: ownModule });
if (!modules.length) throw new Error(`${app} has no modules/android/native.ts and uses no NativeScript package with an Android implementation`);
for (const m of modules) if (!existsSync(m.file)) throw new Error(`${m.name}: ${m.file} does not exist`);

const runtime = resolve(root, 'android/exact/runtime.ts');

function check() {
  const out = resolve(gen, 'tsconfig.json');
  writeFileSync(out, JSON.stringify({
    compilerOptions: {
      target: 'es2022', module: 'esnext', moduleResolution: 'bundler', strict: false, noEmit: true, skipLibCheck: true,
      lib: ['es2022'], types: [], paths: { 'nativescript-exact': [runtime] },
    },
    files: [...androidTypings(), ...modules.map((m) => m.file)],
  }, null, 2));
  const tsc = spawnSync(resolve(root, 'vendor/exact/node_modules/.bin/tsc'), ['-p', out, '--pretty', 'false'], { encoding: 'utf8' });
  const found = [];
  for (const line of `${tsc.stdout}${tsc.stderr}`.split('\n')) {
    const m = line.match(/^(.+?)\((\d+),(\d+)\): (error|warning) TS(\d+): (.*)$/);
    if (m) found.push({ file: relative(process.cwd(), resolve(m[1])), line: Number(m[2]), col: Number(m[3]), id: `ns-ts${m[5]}`, message: m[6], severity: m[4] });
    else if (line.startsWith('  ') && found.length) found.at(-1).message += ` ${line.trim()}`;
  }
  if (tsc.status !== 0 && !found.length) throw new Error(`tsc failed: ${tsc.stderr || tsc.stdout}`);
  return found;
}

if (verb === 'check' || !rest.includes('--no-check')) {
  const found = check();
  if (rest.includes('--json')) console.log(JSON.stringify(found));
  else for (const d of found) console.error(`${d.file}:${d.line}:${d.col} [${d.id}] ${d.message}`);
  if (found.some((d) => d.severity === 'error')) process.exit(1);
  if (verb === 'check') process.exit(0);
}

// The bundle, as JS and as Hermes bytecode in .nsx/android.
async function bundle() {
  const entry = resolve(gen, 'entry.ts');
  writeFileSync(entry, [
    "import { __register } from 'nativescript-exact';",
    ...modules.map((m, i) => m.name === 'app' ? `import ${JSON.stringify(m.file)};` : `import p${i} from ${JSON.stringify(m.file)};\n__register(${JSON.stringify(m.name)}, p${i});`),
  ].join('\n') + '\n');
  // Bun's output names each source relative to the working directory, and the bytecode's source hash covers those
  // names, so the bundle is built from the checkout's root wherever nsx runs: an APK's embedded bytecode and the
  // same sources compiled later for the development server are then the same bytes.
  const cwd = process.cwd();
  process.chdir(root);
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'browser',
    format: 'iife',
    minify: false,
    plugins: [{ name: 'nsx-android', setup(b) {
      b.onResolve({ filter: /^nativescript-exact$/ }, () => ({ path: runtime }));
    } }],
  }).finally(() => process.chdir(cwd));
  if (!built.success) { for (const log of built.logs) console.error(String(log)); throw new Error('bundle failed'); }
  const js = resolve(gen, 'native.bundle.js'), hbc = resolve(gen, 'native.hbc');
  writeFileSync(js, await built.outputs[0].text());
  run(hermesc(), ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary', '-out', hbc, js, '-w']);
  return { js, hbc };
}

if (verb === 'js') {
  const started = performance.now(), { hbc } = await bundle(), out = resolve(outFile);
  const staging = resolve(dirname(out), `.${basename(out)}.${process.pid}.tmp`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(staging, readFileSync(hbc));
  renameSync(staging, out);
  console.log(`${modules.map((m) => m.name).join(', ')} -> ${relative(process.cwd(), out)} (${statSync(out).size} bytes of bytecode) in ${Math.round(performance.now() - started)} ms`);
  process.exit(0);
}

const manifest = readJson(resolve(app, 'app.json'));

// The bundle and the app module's adapter, which need nothing from the app's Gradle locks.
async function sources() {
  const started = performance.now();
  const { js, hbc } = await bundle();
  // Base64 in string constants of at most 60,000 characters: a class file caps each constant at 65,535 bytes.
  const encoded = readFileSync(hbc).toString('base64');
  const chunks = encoded.match(/.{1,60000}/g) ?? [];
  const kotlin = resolve(app, 'modules/android/NSExactBytecode.kt');
  mkdirSync(dirname(kotlin), { recursive: true });
  writeFileSync(kotlin, `// Written by scripts/nsx-android.mjs: the Hermes bytecode of ${modules.map((m) => m.name).join(', ')}. Do not edit.
package exact.app

object NSExactBytecode {
    private val parts = arrayOf(
${chunks.map((c) => `        "${c}",`).join('\n')}
    )

    @JvmStatic
    fun bytes(): ByteArray = java.util.Base64.getDecoder().decode(parts.joinToString(""))

    @JvmStatic
    fun development(): Boolean = ${development}
}
`);
  console.log(`${modules.map((m) => m.name).join(', ')} -> ${relative(process.cwd(), kotlin)} (${statSync(hbc).size} bytes of ${development ? 'development' : 'production'} bytecode) in ${Math.round(performance.now() - started)} ms`);

  // The app module's adapter, with the Android tags of app.json "modules" (a tag, or { tag, hosts } naming android).
  const adapter = resolve(app, 'modules/android/NSExactModule.kt');
  if (existsSync(ownModule)) {
    const tags = (manifest.modules ?? []).flatMap((m) => typeof m === 'string' ? [m] : !m.hosts || m.hosts.includes('android') ? [m.tag] : []);
    writeFileSync(adapter, readFileSync(resolve(root, 'android/exact/NSExactModule.kt'), 'utf8')
      .replace('__TAGS__', tags.map((t) => JSON.stringify(t)).join(', ')));
  } else {
    rmSync(adapter, { force: true });
  }

  return js;
}

// What JS can name, from the app's locked classpath.
async function metadata(js) {
  const started = performance.now();
  const described = await describe(js);
  console.log(`metadata: ${described.summary} -> ${relative(process.cwd(), resolve(app, 'modules/android'))}/NSExactMetadata.kt, NSExactNames.kt in ${Math.round(performance.now() - started)} ms`);
}

if (!exactArgs) {
  await metadata(await sources());
} else {
  const { start, gradleEnv } = await import(resolve(root, 'scripts/maven-dev.mjs'));
  const js = await sources();
  const repository = await start();
  try {
    const env = { ...process.env, ...gradleEnv() };
    if (!locksCover()) {
      console.log('gradle.lockfile lacks a library the app or its packages name: bun exact.mjs android --write-locks first');
      await exact(['--write-locks'], env);
    }
    await metadata(js);
    await exact(exactArgs, env);
  } finally {
    repository.stop();
  }
}

// Whether the app's Gradle locks and checksums pin every Maven library app.json and its NativeScript packages name.
function locksCover() {
  const lock = resolve(app, 'gradle.lockfile'), checksums = resolve(app, 'gradle-verification.xml');
  if (!existsSync(lock) || !existsSync(checksums)) return false;
  const pinned = new Set(readFileSync(lock, 'utf8').split('\n').map((line) => line.split('=')[0]));
  const verified = readFileSync(checksums, 'utf8');
  return [...(manifest.host?.android?.maven ?? []), ...modules.flatMap((m) => m.maven ?? [])].every((c) => {
    const [group, name, version] = c.split(':');
    return pinned.has(c) && verified.includes(`<component group="${group}" name="${name}" version="${version}">`);
  });
}

// Exact's Android build of the app, by the app's own exact.mjs; asynchronous, so the repository keeps serving.
async function exact(extra, env) {
  const cmd = [process.execPath, resolve(app, 'exact.mjs'), 'android', ...extra];
  console.log(`$ bun exact.mjs ${cmd.slice(2).join(' ')}`);
  const status = await Bun.spawn({ cmd, cwd: app, env, stdio: ['inherit', 'inherit', 'inherit'] }).exited;
  if (status !== 0) process.exit(status);
}

// Where Exact's own Android host classes (dev.exact.*) are: its canvas module's compile jar, in the app's build
// directories. Exact's build of the app leaves it there; without one yet, Exact's Gradle project makes it alone.
async function exactHostJar() {
  const { resolveApp } = await import(resolve(root, 'vendor/exact/scripts/app.mjs'));
  const { androidJavaEnv, apkDirs } = await import(resolve(root, 'vendor/exact/scripts/agent-android.mjs'));
  const dirs = apkDirs(resolveApp(app));
  const jar = resolve(dirs.canvas, 'intermediates/compile_library_classes_jar/release/bundleLibCompileToJarRelease/classes.jar');
  if (existsSync(jar)) return jar;
  const env = androidJavaEnv(process.env);
  if (!env) throw new Error('no JDK for Exact\'s Android build: bun .exact/checkout/scripts/exact.mjs setup --check names what is missing');
  const reader = resolve(root, 'vendor/exact/host/android');
  console.log(`dev.exact classes: building Exact's canvas compile jar into ${relative(process.cwd(), dirs.canvas)}`);
  run(resolve(reader, 'gradlew'), ['-p', reader, ':canvas:bundleLibCompileToJarRelease', `-PcanvasBuildDir=${dirs.canvas}`,
    '--project-cache-dir', dirs.cache, `-Pkotlin.project.persistent.dir=${dirs.kotlin}`, '--console=plain', '-q'], { env, maxBuffer: 1 << 26 });
  if (!existsSync(jar)) throw new Error(`Exact's canvas build wrote no ${jar}`);
  return jar;
}

// The app's release classpath as its gradle.lockfile pins it, each library's file checked against
// gradle-verification.xml: from Gradle's cache, a local repository of ours, or Google's Maven or Maven Central.
async function lockedClasspath() {
  const lock = resolve(app, 'gradle.lockfile'), checksums = resolve(app, 'gradle-verification.xml');
  if (!existsSync(lock) || !existsSync(checksums)) {
    throw new Error(`${app} has no gradle.lockfile, so the classpath its JS can name is unknown: build with --exact, which writes it first`);
  }
  const coordinates = readFileSync(lock, 'utf8').split('\n')
    .map((line) => line.match(/^([^#=\s]+):([^:=]+):([^:=]+)=(.*)$/))
    .filter((m) => m && m[4].split(',').includes('releaseRuntimeClasspath'))
    .map(([, group, name, version]) => ({ group, name, version }));
  const verification = readFileSync(checksums, 'utf8');
  const gradleCache = resolve(process.env.GRADLE_USER_HOME || resolve(homedir(), '.gradle'), 'caches/modules-2/files-2.1');
  const ours = [resolve(root, 'android/runtime/build/repo')];
  const cache = resolve(homedir(), '.cache/ns-exact/classpath');
  const files = [], missing = [];
  for (const c of coordinates) {
    const block = verification.match(new RegExp(`<component group="${escaped(c.group)}" name="${escaped(c.name)}" version="${escaped(c.version)}">([\\s\\S]*?)</component>`))?.[1];
    if (block === undefined) { missing.push(`${c.group}:${c.name}:${c.version} (no checksums in gradle-verification.xml)`); continue; }
    const artifacts = [...block.matchAll(/<artifact name="([^"]+)">\s*<sha256 value="([0-9a-f]{64})"/g)]
      .map(([, file, sha]) => ({ file, sha })).filter((a) => /\.(aar|jar)$/.test(a.file) && !/-(sources|javadoc)\.jar$/.test(a.file));
    for (const a of artifacts) {
      const path = groupPath(c);
      const candidates = [
        ...(existsSync(resolve(gradleCache, c.group, c.name, c.version)) ? readdirSync(resolve(gradleCache, c.group, c.name, c.version)).map((h) => resolve(gradleCache, c.group, c.name, c.version, h, a.file)) : []),
        ...ours.map((r) => resolve(r, path, a.file)),
        resolve(cache, a.sha, a.file),
      ];
      let found = candidates.find((f) => existsSync(f) && sha256(readFileSync(f)) === a.sha);
      if (!found) {
        for (const repo of ['https://dl.google.com/dl/android/maven2', 'https://repo.maven.apache.org/maven2']) {
          const response = await fetch(`${repo}/${path}/${a.file}`);
          if (!response.ok) continue;
          const bytes = Buffer.from(await response.arrayBuffer());
          if (sha256(bytes) !== a.sha) throw new Error(`${repo}/${path}/${a.file} does not match its checksum in gradle-verification.xml`);
          found = resolve(cache, a.sha, a.file);
          mkdirSync(dirname(found), { recursive: true });
          writeFileSync(found, bytes);
          break;
        }
      }
      if (found) files.push(found); else missing.push(`${c.group}:${c.name}:${c.version} (${a.file})`);
    }
  }
  if (missing.length) throw new Error(`no verified copy of ${missing.join(', ')}`);
  return files;
}

function escaped(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function groupPath(c) {
  return `${c.group.replaceAll('.', '/')}/${c.name}/${c.version}`;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// The generator reads jars; an AAR's are its classes.jar and libs/*.jar.
function classJars(files, out) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  return files.flatMap((file) => {
    if (file.endsWith('.jar')) return [file];
    const entries = run('unzip', ['-Z1', file]).split('\n').filter((e) => e === 'classes.jar' || /^libs\/[^/]+\.jar$/.test(e));
    return entries.map((entry, i) => {
      const target = resolve(out, `${basename(file, '.aar')}${i ? `-${i}` : ''}.jar`);
      writeFileSync(target, spawnSync('unzip', ['-p', file, entry], { maxBuffer: 1 << 30 }).stdout);
      return target;
    });
  });
}

// The runtime's metadata generator, built from the pinned runtimes checkout (android/metadata-generator).
function generatorClasspath() {
  const lib = resolve(root, 'android/metadata-generator/build/install/metadata-generator/lib');
  if (!existsSync(lib)) {
    const java21 = run('/usr/libexec/java_home', ['-v', '21']);
    run(resolve(root, 'android/gradlew'), ['-p', resolve(root, 'android'), ':metadata-generator:installDist', '--console=plain'], { env: { ...process.env, JAVA_HOME: java21 } });
  }
  return readdirSync(lib).filter((f) => f.endsWith('.jar')).map((f) => resolve(lib, f)).join(':');
}

async function describe(bundle) {
  const work = resolve(gen, 'metadata');
  rmSync(work, { recursive: true, force: true });
  mkdirSync(resolve(work, 'out'), { recursive: true });

  // The seed: what the bundle names, by the runtime's own harvester, and the runtime's half of the seam.
  const filter = resolve(root, '.gen/metadata-filter');
  if (!existsSync(resolve(filter, 'node_modules/@babel/traverse'))) {
    mkdirSync(filter, { recursive: true });
    for (const f of ['harvest.js', 'seed.js']) {
      writeFileSync(resolve(filter, f), run('git', ['-C', resolve(root, 'vendor/ns-runtimes'), 'show', `HEAD:platforms/android/test-app/build-tools/metadata-filter/${f}`]));
    }
    writeFileSync(resolve(filter, 'package.json'), JSON.stringify({ private: true, dependencies: { '@babel/parser': '7.28.5', '@babel/traverse': '7.28.5' } }) + '\n');
    run('bun', ['install', '--silent'], { cwd: filter });
  }
  const seed = resolve(work, 'generated-whitelist.mdg');
  run(process.execPath, [resolve(filter, 'seed.js'), bundle, '--out', seed], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (!existsSync(seed)) throw new Error('the metadata seed could not read the bundle');
  // Host is __nsxHost: JS reaches it as an object, never by a name the harvester could see.
  const entries = `${readFileSync(seed, 'utf8')}org.nativescript.exact:*\n`;
  // Development describes the whole classpath, as reloaded code may name what the built bundle does not.
  if (!development) writeFileSync(resolve(work, 'whitelist.mdg'), entries);

  const sdk = resolve(process.env.ANDROID_HOME || resolve(homedir(), 'Library/Android/sdk'), 'platforms/android-37.2/android.jar');
  if (!existsSync(sdk)) throw new Error(`no ${sdk}: install the Android SDK platform 37.2, which Exact compiles against`);
  const libraries = classJars(await lockedClasspath(), resolve(work, 'jars'));
  const host = development || /^dev\.exact[.:]/m.test(entries) ? [await exactHostJar()] : [];
  writeFileSync(resolve(work, 'mdg-java-dependencies.txt'), [sdk, ...libraries, ...host].join('\n') + '\n');
  writeFileSync(resolve(work, 'mdg-java-out.txt'), '');
  writeFileSync(resolve(work, 'mdg-output-dir.txt'), resolve(work, 'out') + '\n');
  const java = process.env.JAVA_HOME ? resolve(process.env.JAVA_HOME, 'bin/java') : 'java';
  const closure = development ? [] : ['enforceClosure=true', `proguardOut=${resolve(work, 'closure.pro')}`];
  const generated = run(java, ['-cp', generatorClasspath(), 'com.telerik.metadata.Generator', ...closure], { cwd: work, maxBuffer: 1 << 28 });
  const retained = development ? null : new Set([...readFileSync(resolve(work, 'closure.pro'), 'utf8').matchAll(/^-keep class ([^\s*]+) \{ \*; \}$/gm)].map((m) => m[1]));

  const classesOf = (jar) => run('unzip', ['-Z1', jar], { maxBuffer: 1 << 28 }).split('\n')
    .filter((e) => e.endsWith('.class')).map((e) => e.slice(0, -6).replaceAll('/', '.'));
  const platform = new Set(classesOf(sdk));
  const classpath = new Set([...platform, ...[...libraries, ...host].flatMap(classesOf)]);

  // What the bundle names that the metadata lacks is undefined in JS. The harvester also reads strings and JS
  // properties as names (android.permission.POST_NOTIFICATIONS), so a top-level class counts as missing only in a
  // package the classpath has; a nested name may be a field, so it counts only when the class exists.
  const packages = new Set([...classpath].map((c) => c.slice(0, c.lastIndexOf('.'))));
  const absent = new Set(), undescribed = new Set();
  for (const [, pkg, path] of entries.matchAll(/^([\w.$]+):([A-Za-z_$][\w$.]*)$/gm)) {
    const parts = path.split('.');
    if (!classpath.has(`${pkg}.${parts[0]}`) && packages.has(pkg)) absent.add(`${pkg}.${parts[0]}`);
    for (let n = 1; n <= parts.length; n++) {
      const name = `${pkg}.${parts.slice(0, n).join('$')}`;
      if (retained && classpath.has(name) && !retained.has(name)) undescribed.add(name);
    }
  }
  const problems = [
    ...[...absent].sort().map((c) => `${c} is not on the app's classpath (the SDK, gradle.lockfile's libraries, Exact's own classes)`),
    ...[...undescribed].sort().map((c) => `${c} is on the classpath, but the metadata generator did not describe it`),
  ];
  if (problems.length) throw new Error(`the bundle names classes JS cannot reach:\n  ${problems.join('\n  ')}`);

  // The classes R8 sees: the SDK's are not the app's to shrink or rename, and the runtime's own rules keep com.tns
  // and org.nativescript.exact.
  if (development) {
    write(resolve(app, 'modules/android/NSExactNames.kt'), `// Written by scripts/nsx-android.mjs for a development build, whose metadata describes the whole classpath: the
// runtime AAR's consumer rules read this field and keep every class, so reloaded code reaches any of them. Do not edit.
package exact.app

object NSExactNames {
    @JvmField val development: Int = 0
}
`);
  }
  const names = development ? [] : [...retained].filter((c) => !platform.has(c) && !/^(com\.tns|org\.nativescript\.exact)\./.test(c)).sort();
  const outOfReach = names.filter((c) => { const depth = c.split('.').length - 1; return depth < DEPTHS[0] || depth > DEPTHS[1]; });
  if (outOfReach.length) throw new Error(`no keep rule covers ${outOfReach.join(', ')}: the runtime's consumer rules cover package depths ${DEPTHS[0]} to ${DEPTHS[1]}`);
  if (!development) write(resolve(app, 'modules/android/NSExactNames.kt'), `// Written by scripts/nsx-android.mjs: the library classes this app's NativeScript bundle can name, each kept
// whole and by name in a shrunk build by the runtime AAR's consumer rules, which read these field names. Do not edit.
package exact.app

object NSExactNames {
${names.map((c) => `    @JvmField val \`${c.replaceAll('.', SEPARATOR)}\`: Int = 0`).join('\n')}
}
`);

  // Each stream deflated, since an APK stores its dex uncompressed, then as base64 in string constants of at most
  // 60,000 characters (a class file caps one at 65,535 bytes), a multiple of 4, so each decodes alone.
  const streams = ['treeNodeStream.dat', 'treeStringsStream.dat', 'treeValueStream.dat'].map((f) => readFileSync(resolve(work, 'out', f)));
  const constants = (bytes) => (deflateSync(bytes, { level: 9 }).toString('base64').match(/.{1,60000}/g) ?? []).map((c) => `        "${c}",`).join('\n');
  write(resolve(app, 'modules/android/NSExactMetadata.kt'), `// Written by scripts/nsx-android.mjs: the NativeScript metadata of what this app's bundle can name, the runtime's
// metadata generator's three streams. Do not edit.
package exact.app

object NSExactMetadata {
${['nodes', 'strings', 'values'].map((name, i) => `    private val ${name} = arrayOf<String>(\n${constants(streams[i])}\n    )`).join('\n\n')}

    private fun decode(parts: Array<String>): ByteArray {
        val decoder = java.util.Base64.getDecoder()
        val deflated = java.io.ByteArrayOutputStream()
        for (part in parts) deflated.write(decoder.decode(part))
        return java.util.zip.InflaterInputStream(java.io.ByteArrayInputStream(deflated.toByteArray())).use { it.readBytes() }
    }

    @JvmStatic
    fun streams(): Array<ByteArray> = arrayOf(decode(nodes), decode(strings), decode(values))
}
`);
  const bytes = streams.reduce((n, b) => n + b.length, 0);
  if (development) return { summary: `the whole classpath described for development (${classpath.size} classes, ${(bytes / 1024).toFixed(0)} KB), every class kept` };
  return { summary: `${generated.match(/retained (\d+) after closure/)?.[1] ?? retained.size} classes described (${(bytes / 1024).toFixed(0)} KB), ${names.length} library classes kept by name` };
}

// Leaves a generated file untouched when it would not change, so Exact's build does not recompile it.
function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path) || readFileSync(path, 'utf8') !== text) writeFileSync(path, text);
}
