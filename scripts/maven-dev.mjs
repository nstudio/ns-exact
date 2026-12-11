#!/usr/bin/env bun
// Serves android/runtime/build/repo (what `./gradlew :runtime:publish` writes) and .gen/maven (each app's metadata
// library, which scripts/nsx-android.mjs writes) as one HTTPS Maven repository on localhost, which is the only kind of repository an Exact package may name (`mavenRepositories`: https, no
// credentials). The certificate comes from a CA of its own in ~/.cache/ns-exact/maven-dev; nothing is added to the
// keychain or the JDK. Gradle trusts it through a truststore holding the JDK's own CAs plus this one, named in
// GRADLE_OPTS: javax.net.ssl.trustStore is one of the properties a Gradle daemon must match, so the build gets a
// daemon of its own that has it.
//
//   bun scripts/maven-dev.mjs serve [--port 8743]   print the env to build with, then serve until ^C
//   bun scripts/maven-dev.mjs env [--port 8743]     only print it
//
// The emulator never fetches from it: Gradle resolves the AAR on the Mac and packs it into the APK.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';

const root = resolve(import.meta.dir, '..');
const repos = [resolve(root, 'android/runtime/build/repo'), resolve(root, '.gen/maven')];
const dir = resolve(homedir(), '.cache/ns-exact/maven-dev');
const [verb, ...rest] = process.argv.slice(2);
const port = Number(rest.includes('--port') ? rest[rest.indexOf('--port') + 1] : 8743);
if (!['serve', 'env'].includes(verb) || !Number.isInteger(port)) {
  console.error('usage: maven-dev.mjs serve|env [--port N]');
  process.exit(2);
}

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
};
const javaHome = process.env.JAVA_HOME || run('/usr/libexec/java_home', []).trim();
const password = 'changeit';
const file = (name) => resolve(dir, name);

function certificates() {
  if (existsSync(file('truststore.p12')) && existsSync(file('server.pem'))) return;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=ns-exact maven-dev CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign',
    '-keyout', file('ca.key'), '-out', file('ca.pem')]);
  run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', file('server.key'), '-out', file('server.csr')]);
  writeFileSync(file('server.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
  run('openssl', ['x509', '-req', '-in', file('server.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'), '-CAcreateserial',
    '-days', '825', '-extfile', file('server.ext'), '-out', file('server.pem')]);
  // The JDK's CAs as well, or Google's Maven and Maven Central would stop being trusted in the same build.
  run(resolve(javaHome, 'bin/keytool'), ['-importkeystore', '-srckeystore', resolve(javaHome, 'lib/security/cacerts'),
    '-srcstorepass', password, '-destkeystore', file('truststore.p12'), '-deststoretype', 'PKCS12', '-deststorepass', password, '-noprompt']);
  run(resolve(javaHome, 'bin/keytool'), ['-importcert', '-alias', 'ns-exact-maven-dev', '-file', file('ca.pem'),
    '-keystore', file('truststore.p12'), '-storetype', 'PKCS12', '-storepass', password, '-noprompt']);
}

certificates();
const url = `https://localhost:${port}`;
const gradleOpts = `-Djavax.net.ssl.trustStore=${file('truststore.p12')} -Djavax.net.ssl.trustStoreType=PKCS12 -Djavax.net.ssl.trustStorePassword=${password}`;
console.log(`MAVEN_DEV_URL=${url}`);
console.log(`GRADLE_OPTS='${gradleOpts}'`);
if (verb === 'env') process.exit(0);

if (!existsSync(repos[0])) console.error(`${repos[0]} does not exist yet: cd android && ./gradlew :runtime:publish`);
Bun.serve({
  port,
  hostname: '127.0.0.1',
  tls: { cert: Bun.file(file('server.pem')), key: Bun.file(file('server.key')) },
  fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const target = repos.map((repo) => resolve(repo, `.${path}`))
      .find((t, i) => t.startsWith(repos[i] + sep) && existsSync(t) && statSync(t).isFile());
    if (!target) {
      console.log(`404 ${request.method} ${path}`);
      return new Response('not found', { status: 404 });
    }
    console.log(`200 ${request.method} ${path}`);
    return new Response(request.method === 'HEAD' ? null : readFileSync(target), {
      headers: { 'Content-Length': String(statSync(target).size) },
    });
  },
});
console.log(`serving ${repos.join(' and ')} at ${url}`);
