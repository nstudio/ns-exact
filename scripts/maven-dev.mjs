#!/usr/bin/env bun
// Serves android/runtime/build/repo (what `./gradlew :runtime:publish` writes) as an HTTPS Maven repository on
// localhost, the only kind of repository an Exact package may name (`mavenRepositories`: https, no credentials), until
// org.nativescript.exact:runtime is on Maven Central. scripts/nsx-android.mjs starts it around each Exact build it runs;
// by hand:
//
//   bun scripts/maven-dev.mjs serve [--port 8743]   print the env to build with, then serve until ^C
//   bun scripts/maven-dev.mjs env [--port 8743]     only print it
//
// The certificate comes from a CA of its own in ~/.cache/ns-exact/maven-dev; nothing is added to the keychain or the
// JDK. Gradle trusts it through a truststore holding the JDK's own CAs plus this one, named in GRADLE_OPTS:
// javax.net.ssl.trustStore is one of the properties a Gradle daemon must match, so the build gets a daemon of its own
// that has it. The emulator never fetches from it: Gradle resolves the AAR on the Mac and packs it into the APK.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';

const root = resolve(import.meta.dir, '..');
export const RUNTIME_REPO = resolve(root, 'android/runtime/build/repo');
// The port packages name in their android/exact.json mavenRepositories.
export const PORT = 8743;
const dir = resolve(homedir(), '.cache/ns-exact/maven-dev');
const password = 'changeit';
const file = (name) => resolve(dir, name);

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
};

function certificates() {
  if (existsSync(file('truststore.p12')) && existsSync(file('server.pem'))) return;
  const javaHome = process.env.JAVA_HOME || run('/usr/libexec/java_home', []).trim();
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

/** What a Gradle build needs to trust the repository: GRADLE_OPTS, with any the caller already had. */
export function gradleEnv(env = process.env) {
  certificates();
  const trust = `-Djavax.net.ssl.trustStore=${file('truststore.p12')} -Djavax.net.ssl.trustStoreType=PKCS12 -Djavax.net.ssl.trustStorePassword=${password}`;
  return { GRADLE_OPTS: [env.GRADLE_OPTS, trust].filter(Boolean).join(' ') };
}

/**
 * Serves the repository on `port` and answers { url, stop }. A server already on the port that serves the same
 * repository (another build's) is used as it is, and stop leaves it running.
 */
export async function start({ port = PORT, log = () => {} } = {}) {
  certificates();
  if (!existsSync(RUNTIME_REPO)) throw new Error(`${RUNTIME_REPO} does not exist yet: cd android && ./gradlew :runtime:publish -PruntimeVersion=<version>`);
  const url = `https://localhost:${port}`;
  let server;
  try {
    server = Bun.serve({
      port,
      hostname: '127.0.0.1',
      tls: { cert: Bun.file(file('server.pem')), key: Bun.file(file('server.key')) },
      fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname);
        const target = resolve(RUNTIME_REPO, `.${path}`);
        if (!target.startsWith(RUNTIME_REPO + sep) || !existsSync(target) || !statSync(target).isFile()) {
          log(`404 ${request.method} ${path}`);
          return new Response('not found', { status: 404 });
        }
        log(`200 ${request.method} ${path}`);
        return new Response(request.method === 'HEAD' ? null : readFileSync(target), {
          headers: { 'Content-Length': String(statSync(target).size) },
        });
      },
    });
  } catch (error) {
    if (error?.code !== 'EADDRINUSE') throw error;
    const probe = await fetch(`${url}/org/nativescript/exact/runtime/maven-metadata.xml`, { tls: { rejectUnauthorized: false } }).catch(() => null);
    if (!probe?.ok) throw new Error(`port ${port} is taken by something other than this repository: free it, or stop that server`);
    return { url, stop() {} };
  }
  return { url, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  const port = Number(rest.includes('--port') ? rest[rest.indexOf('--port') + 1] : PORT);
  if (!['serve', 'env'].includes(verb) || !Number.isInteger(port)) {
    console.error('usage: maven-dev.mjs serve|env [--port N]');
    process.exit(2);
  }
  console.log(`MAVEN_DEV_URL=https://localhost:${port}`);
  console.log(`GRADLE_OPTS='${gradleEnv({}).GRADLE_OPTS}'`);
  if (verb === 'serve') {
    const { url } = await start({ port, log: console.log });
    console.log(`serving ${RUNTIME_REPO} at ${url}`);
  }
}
