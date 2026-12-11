#!/usr/bin/env bun
// The Android half of nsx.mjs: builds the app's own modules/android/native.ts, if it has one, and the android/native.ts
// of each NativeScript package it uses into the one bundle the app's APK carries, for the runtime AAR
// (org.nativescript.exact:runtime) the packages pull in.
//   bun scripts/nsx-android.mjs check <app dir> [--json]   type-check them against the Android SDK typings
//   bun scripts/nsx-android.mjs build <app dir> [--no-check]
//                                     the bundle, as Hermes bytecode in the app's modules/android/NSExactBytecode.kt;
//                                     the app module's adapter, modules/android/NSExactModule.kt; and the app's
//                                     metadata library (below)
//   bun scripts/nsx-android.mjs package <package dir>
//                                     write the package's Kotlin adapter, android/NSExactExtension.kt
//
// The bundle is Kotlin, not an APK asset: an app's assets/ ship on every platform and a signed update may replace
// them, and this is code, which only a new APK may change.
//
// The metadata library: what JS can name is described per app, from the classes its bundle reaches on the app's
// release classpath (the SDK, its gradle.lockfile's libraries, Exact's own host classes), by the runtime's metadata
// generator, which also writes the R8 rules that keep those classes and their names in an obfuscated build. Both
// ship as org.nativescript.exact.app:<app id>:0.0.0-<hash>, an AAR in .gen/maven that scripts/maven-dev.mjs serves:
// an AAR is the only way into an Exact APK that carries R8 rules without a patch to Exact, its assets sit outside
// the asset root Exact's updates replace, and it is Android's alone. A build names the new version in app.json
// host.android.maven and pins it in gradle.lockfile and gradle-verification.xml itself.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, relative, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const [verb, dirArg, ...rest] = process.argv.slice(2);
if (!['check', 'build', 'package'].includes(verb) || !dirArg) {
  console.error('usage: nsx-android.mjs check|build <app dir> [--json] [--no-check] | package <package dir>');
  process.exit(2);
}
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
function hermesc() {
  const support = readFileSync(resolve(root, 'vendor/exact/vendor/ibex/crates/hermes-lean-sys/build_support.rs'), 'utf8');
  const tag = support.match(/RELEASE_TAG: &str = "([^"]+)"/)?.[1];
  const pin = (triple) => [...support.matchAll(/target: "([^"]+)",\s*asset: "[^"]+",\s*sha256: "([0-9a-f]{64})"/g)].find((m) => m[1] === triple)?.[2];
  const cargo = process.env.CARGO_HOME || resolve(homedir(), '.cargo');
  const host = resolve(cargo, 'hermes-lean-sys', tag, pin(process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin'));
  const receipt = resolve(host, 'hermes-input-receipt.json');
  if (!existsSync(receipt)) throw new Error(`no Hermes for this Mac at ${host}; build any Exact app for the Mac, or run bun scripts/exact.mjs setup in vendor/exact`);
  const android = resolve(homedir(), '.cache/ns-exact/hermes', tag, 'aarch64-linux-android/hermes-input-receipt.json');
  if (existsSync(android) && readJson(android).bytecode?.version !== readJson(receipt).bytecode?.version) {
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
    return { name, file: resolve(source, 'native.ts') };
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

const started = performance.now();
const entry = resolve(gen, 'entry.ts');
writeFileSync(entry, [
  "import { __register } from 'nativescript-exact';",
  ...modules.map((m, i) => m.name === 'app' ? `import ${JSON.stringify(m.file)};` : `import p${i} from ${JSON.stringify(m.file)};\n__register(${JSON.stringify(m.name)}, p${i});`),
].join('\n') + '\n');
const built = await Bun.build({
  entrypoints: [entry],
  target: 'browser',
  format: 'iife',
  minify: false,
  plugins: [{ name: 'nsx-android', setup(b) {
    b.onResolve({ filter: /^nativescript-exact$/ }, () => ({ path: runtime }));
  } }],
});
if (!built.success) { for (const log of built.logs) console.error(String(log)); throw new Error('bundle failed'); }
const js = resolve(gen, 'native.bundle.js'), hbc = resolve(gen, 'native.hbc');
writeFileSync(js, await built.outputs[0].text());
run(hermesc(), ['-O', '-emit-async-break-check', '-Xes6-block-scoping', '-emit-binary', '-out', hbc, js, '-w']);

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
}
`);
console.log(`${modules.map((m) => m.name).join(', ')} -> ${relative(process.cwd(), kotlin)} (${statSync(hbc).size} bytes of bytecode) in ${Math.round(performance.now() - started)} ms`);

// The app module's adapter, with the Android tags of app.json "modules" (a tag, or { tag, hosts } naming android).
const manifest = readJson(resolve(app, 'app.json'));
const adapter = resolve(app, 'modules/android/NSExactModule.kt');
if (existsSync(ownModule)) {
  const tags = (manifest.modules ?? []).flatMap((m) => typeof m === 'string' ? [m] : !m.hosts || m.hosts.includes('android') ? [m.tag] : []);
  writeFileSync(adapter, readFileSync(resolve(root, 'android/exact/NSExactModule.kt'), 'utf8')
    .replace('__TAGS__', tags.map((t) => JSON.stringify(t)).join(', ')));
} else {
  rmSync(adapter, { force: true });
}

const metadataStarted = performance.now();
const library = await metadataLibrary(js);
console.log(`metadata: ${library.summary} -> ${library.coordinate} in ${Math.round(performance.now() - metadataStarted)} ms`);
pinLibrary(library);

// Where Exact's own Android host classes (dev.exact.*) are: its canvas module's compile jar, which every Exact
// Android build of this app leaves in the app's build directories.
async function exactHostJar() {
  const { resolveApp } = await import(resolve(root, 'vendor/exact/scripts/app.mjs'));
  const { apkDirs } = await import(resolve(root, 'vendor/exact/scripts/agent-android.mjs'));
  const jar = resolve(apkDirs(resolveApp(app)).canvas, 'intermediates/compile_library_classes_jar/release/bundleLibCompileToJarRelease/classes.jar');
  if (!existsSync(jar)) throw new Error(`the bundle names dev.exact classes, which are described from ${jar}: build the app once with bun exact.mjs android`);
  return jar;
}

// The app's release classpath as its gradle.lockfile pins it, each library's file checked against
// gradle-verification.xml: from Gradle's cache, a local repository of ours, or Google's Maven or Maven Central.
async function lockedClasspath(skipGroup) {
  const lock = resolve(app, 'gradle.lockfile'), checksums = resolve(app, 'gradle-verification.xml');
  if (!existsSync(lock) || !existsSync(checksums)) {
    throw new Error(`${app} has no gradle.lockfile: run bun exact.mjs android --write-locks, then build again, so the classpath its JS can name is known`);
  }
  const coordinates = readFileSync(lock, 'utf8').split('\n')
    .map((line) => line.match(/^([^#=\s]+):([^:=]+):([^:=]+)=(.*)$/))
    .filter((m) => m && m[4].split(',').includes('releaseRuntimeClasspath') && m[1] !== skipGroup)
    .map(([, group, name, version]) => ({ group, name, version }));
  const verification = readFileSync(checksums, 'utf8');
  const gradleCache = resolve(process.env.GRADLE_USER_HOME || resolve(homedir(), '.gradle'), 'caches/modules-2/files-2.1');
  const ours = [resolve(root, 'android/runtime/build/repo'), resolve(root, '.gen/maven')];
  const cache = resolve(homedir(), '.cache/ns-exact/classpath');
  const files = [], missing = [];
  for (const c of coordinates) {
    const block = verification.match(new RegExp(`<component group="${escaped(c.group)}" name="${escaped(c.name)}" version="${escaped(c.version)}">([\\s\\S]*?)</component>`))?.[1] ?? '';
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

async function metadataLibrary(bundle) {
  const group = 'org.nativescript.exact.app', name = manifest.app?.id ?? manifest.id;
  if (!/^[A-Za-z0-9_.-]+$/.test(name ?? '')) throw new Error('app.json names no app id for the metadata library');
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
  writeFileSync(resolve(work, 'whitelist.mdg'), entries);

  const sdk = resolve(process.env.ANDROID_HOME || resolve(homedir(), 'Library/Android/sdk'), 'platforms/android-37.2/android.jar');
  if (!existsSync(sdk)) throw new Error(`no ${sdk}: install the Android SDK platform 37.2, which Exact compiles against`);
  const libraries = classJars(await lockedClasspath(group), resolve(work, 'jars'));
  const host = /^dev\.exact[.:]/m.test(entries) ? [await exactHostJar()] : [];
  writeFileSync(resolve(work, 'mdg-java-dependencies.txt'), [sdk, ...libraries, ...host].join('\n') + '\n');
  writeFileSync(resolve(work, 'mdg-java-out.txt'), '');
  writeFileSync(resolve(work, 'mdg-output-dir.txt'), resolve(work, 'out') + '\n');
  const java = process.env.JAVA_HOME ? resolve(process.env.JAVA_HOME, 'bin/java') : 'java';
  const generated = run(java, ['-cp', generatorClasspath(), 'com.telerik.metadata.Generator', 'enforceClosure=true', `proguardOut=${resolve(work, 'closure.pro')}`], { cwd: work, maxBuffer: 1 << 28 });
  const retained = generated.match(/retained (\d+) after closure/)?.[1];

  // Keep rules for the retained classes R8 sees: the SDK's are not the app's to shrink or rename. Names are kept
  // too, so the build obfuscates everything else; the runtime's own rules keep com.tns and org.nativescript.exact.
  const platform = new Set(run('unzip', ['-Z1', sdk], { maxBuffer: 1 << 28 }).split('\n')
    .filter((e) => e.endsWith('.class')).map((e) => e.slice(0, -6).replaceAll('/', '.')));
  const keeps = [...readFileSync(resolve(work, 'closure.pro'), 'utf8').matchAll(/^-keep class (\S+) \{ \*; \}$/gm)]
    .map((m) => m[1]).filter((c) => !platform.has(c) && !/^(com\.tns|org\.nativescript\.exact)\./.test(c) && !c.includes('*'));
  const rules = [
    '# Written by scripts/nsx-android.mjs: the classes this app\'s NativeScript bundle can name, which the runtime',
    '# finds by name through the metadata beside these rules. Do not edit.',
    '-keepattributes InnerClasses,EnclosingMethod',
    ...keeps.map((c) => `-keep class ${c} { *; }`),
  ].join('\n') + '\n';

  // The AAR, byte for byte the same for the same metadata and rules, versioned by its content.
  const aar = resolve(work, 'aar');
  mkdirSync(resolve(aar, 'assets/nativescript-metadata'), { recursive: true });
  mkdirSync(resolve(aar, 'META-INF/com/android/build/gradle'), { recursive: true });
  const dat = ['treeNodeStream.dat', 'treeStringsStream.dat', 'treeValueStream.dat'];
  for (const f of dat) writeFileSync(resolve(aar, 'assets/nativescript-metadata', f), readFileSync(resolve(work, 'out', f)));
  writeFileSync(resolve(aar, 'AndroidManifest.xml'), `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="org.nativescript.exact.app.metadata" />\n`);
  writeFileSync(resolve(aar, 'proguard.txt'), rules);
  writeFileSync(resolve(aar, 'R.txt'), '');
  writeFileSync(resolve(aar, 'META-INF/com/android/build/gradle/aar-metadata.properties'), 'aarFormatVersion=1.0\naarMetadataVersion=1.0\nminCompileSdk=1\n');
  const empty = resolve(work, 'empty');
  mkdirSync(resolve(empty, 'META-INF'), { recursive: true });
  writeFileSync(resolve(empty, 'META-INF/MANIFEST.MF'), 'Manifest-Version: 1.0\n');
  const contents = ['AndroidManifest.xml', 'R.txt', 'proguard.txt', 'META-INF/com/android/build/gradle/aar-metadata.properties', ...dat.map((f) => `assets/nativescript-metadata/${f}`)];
  const stamp = new Date('1980-02-01T00:00:00Z');
  for (const f of [...contents.map((c) => resolve(aar, c)), resolve(empty, 'META-INF/MANIFEST.MF')]) utimesSync(f, stamp, stamp);
  run('zip', ['-X', '-q', resolve(aar, 'classes.jar'), 'META-INF/MANIFEST.MF'], { cwd: empty });
  utimesSync(resolve(aar, 'classes.jar'), stamp, stamp);
  const version = `0.0.0-${sha256(Buffer.concat([...contents, 'classes.jar'].map((c) => readFileSync(resolve(aar, c))))).slice(0, 16)}`;
  const coordinate = { group, name, version };
  const repo = resolve(root, '.gen/maven', groupPath(coordinate));
  rmSync(dirname(repo), { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  const aarFile = resolve(repo, `${name}-${version}.aar`), pomFile = resolve(repo, `${name}-${version}.pom`);
  rmSync(aarFile, { force: true });
  run('zip', ['-X', '-q', '-D', aarFile, 'classes.jar', ...contents], { cwd: aar });
  writeFileSync(pomFile, `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${group}</groupId>
  <artifactId>${name}</artifactId>
  <version>${version}</version>
  <packaging>aar</packaging>
</project>
`);
  const bytes = dat.reduce((n, f) => n + statSync(resolve(work, 'out', f)).size, 0);
  return {
    ...coordinate,
    coordinate: `${group}:${name}:${version}`,
    artifacts: [aarFile, pomFile].map((f) => ({ file: basename(f), sha: sha256(readFileSync(f)) })),
    summary: `${retained ?? '?'} classes described (${(bytes / 1024).toFixed(0)} KB, ${(statSync(aarFile).size / 1024).toFixed(0)} KB packed), ${keeps.length} kept from R8`,
  };
}

// Names the library in app.json and pins it in the app's Gradle locks, as --write-locks would.
function pinLibrary(lib) {
  const url = process.env.NSX_MAVEN_URL ?? 'https://localhost:8743';
  const android = (manifest.host ??= {}).android ??= {};
  const before = JSON.stringify(manifest);
  android.maven = [...(android.maven ?? []).filter((c) => !c.startsWith(`${lib.group}:${lib.name}:`)), lib.coordinate];
  const repos = android.mavenRepositories ??= [];
  if (!repos.some((r) => r.groups?.includes(lib.group))) {
    const same = repos.find((r) => r.url === url);
    if (same) same.groups.push(lib.group); else repos.push({ url, groups: [lib.group] });
  }
  if (JSON.stringify(manifest) !== before) {
    writeFileSync(resolve(app, 'app.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(`app.json host.android.maven: ${lib.coordinate}`);
  }

  const lock = resolve(app, 'gradle.lockfile'), checksums = resolve(app, 'gradle-verification.xml');
  if (!existsSync(lock) || !existsSync(checksums)) return;
  const lines = readFileSync(lock, 'utf8').split('\n');
  const prefix = `${lib.group}:${lib.name}:`;
  const runtime = lines.find((l) => l.startsWith('org.nativescript.exact:runtime:'));
  const configurations = runtime?.split('=')[1] ?? 'releaseRuntimeClasspath';
  const kept = lines.filter((l) => !l.startsWith(prefix));
  const header = kept.filter((l) => l.startsWith('#')), body = kept.filter((l) => l && !l.startsWith('#') && !l.startsWith('empty='));
  const empty = kept.filter((l) => l.startsWith('empty='));
  body.push(`${lib.coordinate}=${configurations}`);
  body.sort();
  writeFileSync(lock, [...header, ...body, ...empty, ''].join('\n'));

  let xml = readFileSync(checksums, 'utf8');
  xml = xml.replace(new RegExp(`\\n      <component group="${escaped(lib.group)}" name="${escaped(lib.name)}" version="[^"]+">[\\s\\S]*?</component>`, 'g'), '');
  const block = `      <component group="${lib.group}" name="${lib.name}" version="${lib.version}">\n` +
    lib.artifacts.map((a) => `         <artifact name="${a.file}">\n            <sha256 value="${a.sha}" origin="Generated by Gradle"/>\n         </artifact>\n`).join('') +
    '      </component>\n';
  const next = [...xml.matchAll(/^      <component group="([^"]+)" name="([^"]+)"/gm)]
    .find((m) => m[1] > lib.group || (m[1] === lib.group && m[2] > lib.name));
  xml = next ? xml.slice(0, next.index) + block + xml.slice(next.index) : xml.replace('   </components>', `${block}   </components>`);
  writeFileSync(checksums, xml);
}
