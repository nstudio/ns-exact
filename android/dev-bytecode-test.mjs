#!/usr/bin/env bun
// Checks development bytecode (org.nativescript.exact.DevBytecode) on the Android device adb reaches (ANDROID_SERIAL
// picks one), with an APK of apps/nsdroid installed, driven over adb alone:
//
//   bun android/dev-bytecode-test.mjs reload       a development APK (nsx-android.mjs build apps/nsdroid --exact): the
//                                                  bundle is replaced in the running process, Exact's state kept, and
//                                                  bytecode that throws is reported and the next save still taken
//   bun android/dev-bytecode-test.mjs refused      a development APK whose bundle was built for production
//                                                  (nsx-android.mjs build apps/nsdroid --release --exact): it says so
//                                                  and never asks
//   bun android/dev-bytecode-test.mjs production   a production APK (EXACT_UPDATE_TRUST=production): the DevLoop alias is
//                                                  disabled, and the module never asks
//
// It serves nsx/native.hbc on this Mac's 127.0.0.1:<--port> (default 8791), reversed onto the device, as a long-polling
// development server does, and edits apps/nsdroid/modules/android/native.ts only for the length of one build, putting
// it back after.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const app = resolve(root, 'apps/nsdroid'), id = 'org.nativescript.exact.nsdroid';
const source = resolve(app, 'modules/android/native.ts');
const [mode = 'reload', ...args] = process.argv.slice(2);
if (!['reload', 'refused', 'production'].includes(mode)) {
  console.error('usage: dev-bytecode-test.mjs reload|refused|production [--port N]');
  process.exit(2);
}
const port = Number(args.includes('--port') ? args[args.indexOf('--port') + 1] : 8791);
const plan = `http://127.0.0.1:${port}/`;
const adbPath = resolve(process.env.ANDROID_HOME || resolve(homedir(), 'Library/Android/sdk'), 'platform-tools/adb');
const adb = (...a) => {
  const r = spawnSync(adbPath, a, { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`adb ${a.join(' ')}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(resolve(tmpdir(), 'nsx-devbc-'));
const served = resolve(work, 'native.hbc');
let failures = 0;
const check = (what, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures++;
};

// The app's bytecode by nsx-android.mjs js, with `edit` applied to its module's source for the build only.
function bytecode(out, edit = (text) => text) {
  const original = readFileSync(source, 'utf8'), saved = resolve(work, 'native.ts');
  copyFileSync(source, saved);
  try {
    writeFileSync(source, edit(original));
    const r = spawnSync(process.execPath, [resolve(root, 'scripts/nsx-android.mjs'), 'js', app, '--out', out, '--no-check'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`nsx-android.mjs js: ${r.stderr || r.stdout}`);
  } finally {
    copyFileSync(saved, source);
  }
}

function swap(edit) {
  const next = resolve(work, 'next.hbc');
  bytecode(next, edit);
  renameSync(next, served);
}

// The long-polling server: bytecode at once when the device's `after` is not what it serves, else held until it
// changes or for 30 s, then 204.
let version = '', asked = 0;
const waiting = new Set();
setInterval(() => {
  if (!existsSync(served)) return;
  const now = createHash('sha256').update(readFileSync(served)).digest('hex');
  if (now === version) return;
  version = now;
  for (const settle of waiting) settle();
  waiting.clear();
}, 100);
const server = Bun.serve({
  port, hostname: '127.0.0.1', idleTimeout: 0,
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/nsx/native.hbc') return new Response('not found', { status: 404 });
    asked++;
    const answer = () => new Response(readFileSync(served), { headers: { 'Content-Type': 'application/octet-stream' } });
    if (url.searchParams.get('after') !== version) return answer();
    return new Promise((settle) => {
      const held = () => settle(answer());
      waiting.add(held);
      setTimeout(() => { if (waiting.delete(held)) settle(new Response(null, { status: 204 })); }, 30_000);
    });
  },
});

// What the screen shows, as uiautomator reads Exact's accessibility nodes: each node's text and its centre.
function screen() {
  adb('shell', 'uiautomator', 'dump', '/sdcard/nsx-devbc.xml');
  const xml = adb('shell', 'cat', '/sdcard/nsx-devbc.xml');
  return [...xml.matchAll(/<node [^>]*?text="([^"]*)"[^>]*?content-desc="([^"]*)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)]
    .map(([, text, desc, x1, y1, x2, y2]) => ({ text: unescape(text || desc), x: (+x1 + +x2) >> 1, y: (+y1 + +y2) >> 1 }));
}
const unescape = (text) => text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function until(what, test, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = test();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(500);
  }
}
const shown = (pattern) => screen().find((n) => pattern.test(n.text));
const logs = () => adb('logcat', '-d', '-s', 'NSExact:*');
const pid = () => adb('shell', 'pidof', id).trim();

try {
  bytecode(served);
  console.log(`serving ${plan}nsx/native.hbc (${readFileSync(served).length} bytes)`);
  adb('reverse', `tcp:${port}`, `tcp:${port}`);
  adb('logcat', '-c');
  const started = spawnSync(adbPath, ['shell', 'am', 'start', '-W', '-S', '-n', `${id}/dev.exact.app.DevLoop`, '--es', 'x_dev_plan', plan], { encoding: 'utf8' });
  const selected = started.status === 0 && !/Error|Exception/.test(started.stdout + started.stderr);
  if (mode === 'production') {
    check('the DevLoop alias is not there', !selected, (started.stdout + started.stderr).trim().split('\n').at(-1));
    adb('shell', 'am', 'start', '-W', '-S', '-n', `${id}/dev.exact.app.MainActivity`, '--es', 'x_dev_plan', plan);
  } else if (!selected) {
    throw new Error(`am start DevLoop: ${(started.stdout + started.stderr).trim()}`);
  }

  const button = await until('the start button', () => shown(/^Start NativeScript$/), 30_000);
  if (!button) throw new Error('the app shows no "Start NativeScript"');
  adb('shell', 'input', 'tap', String(button.x), String(button.y));
  const compat = await until('facts', () => shown(/ContextCompat$/));
  check('NativeScript answers facts', !!compat, compat?.text);
  const first = pid();

  if (mode === 'reload') {
    check('follows the development server', !!(await until('following', () => /following development bytecode at /.test(logs()))));
    await sleep(1500);
    check('the embedded bytes are not reloaded', !/reloaded native\.ts/.test(logs()) && asked >= 1, `${asked} requests`);

    swap((text) => text.replace('compat: ContextCompat.class.getName(),', 'compat: `reloaded ${ContextCompat.class.getName()}`,'));
    check('logs "reloaded native.ts"', !!(await until('reload', () => /\[app\] reloaded native\.ts/.test(logs()))));
    const marked = await until('marked facts', () => shown(/^reloaded androidx\.core\.content\.ContextCompat$/));
    check('the next answer is the new code\'s', !!marked, marked?.text);
    check('the same process', pid() === first, `pid ${first}`);
    const kept = screen();
    check('Exact\'s state is kept', kept.some((n) => /^Level: 50$/.test(n.text)) && !kept.some((n) => /has not started/.test(n.text))
      && kept.some((n) => /^later: #/.test(n.text)), kept.filter((n) => /^(Level|later)/.test(n.text)).map((n) => n.text).join(' · '));

    swap((text) => `throw new Error('dev-bytecode-test: this version throws');\n${text}`);
    check('bytecode that throws is reported', !!(await until('threw', () => /development bytecode threw; the previous version keeps running: .*this version throws/.test(logs()))));
    swap((text) => text.replace('compat: ContextCompat.class.getName(),', 'compat: `again ${ContextCompat.class.getName()}`,'));
    const again = await until('the next save', () => shown(/^again androidx\.core\.content\.ContextCompat$/));
    check('a later save still reloads', !!again && pid() === first, again?.text);
  } else {
    await sleep(3000);
    const text = logs();
    if (mode === 'refused') check('logs the refusal', /\[app\] refused development bytecode: the module's bundle was built for production/.test(text));
    else check('says nothing of development bytecode', !/development bytecode/.test(text));
    check('never asks the server', asked === 0, `${asked} requests`);
    check('runs the embedded bytecode', /^androidx\.core\.content\.ContextCompat$/.test(compat?.text ?? ''));
  }
} finally {
  server.stop(true);
  spawnSync(adbPath, ['reverse', '--remove', `tcp:${port}`]);
  rmSync(work, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
