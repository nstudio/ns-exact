// The seam test: NativeScript on Exact's Rust native slot through the package scripts/nsx-desktop.mjs generates,
// driven headless through the Linux host the way vendor/exact/packages/fixtures/vault/test/linux.mjs drives
// @fixture/vault. On a Mac the Linux host is built for the Mac's own target and links the library's macOS framework.
// With --target windows (on Windows, from a Visual Studio x64 developer prompt) it is Exact's Windows host, driven
// headless the same way, with nsx.dll beside the executable in dist-windows/.
//
// - An app `exact new` made gets fixture/ (app.contract, app.ts, modules/linux/native.ts) and depends on package/,
//   a NativeScript package with a Linux implementation in TypeScript.
// - `nsx.mjs build --target linux --probe` writes and installs the shim package; `exact.mjs linux` builds the host.
//   On Windows `nsx.mjs build --target windows --probe` builds the host too, and places nsx.dll.
// - The drive checks: no runtime before the first call; a sync call inside the budget, and one past it refused; a
//   later settled from a worker thread through Node-API, back on the library's JS thread; bytecode, not source; an
//   announced topic asking the watching answer again; a package reached through the same shim; setTimeout and
//   setInterval on the library's JS thread (fixture/modules/linux/timers.ts).
// - The reload: `nsx.mjs js --out` builds a second bundle (fixture/modules/linux/reload.ts with `mark` rewritten), and
//   the drive runs with NSX_DEV_PATH naming where it goes. A development build answers from its own bundle, then,
//   once the file appears while it runs, from the new one in the same VM on the same JS thread, its log saying so and
//   Exact's state as it was. With --release the file is there from the start and refused: the bundle built in answers.
//   A second, shorter drive takes the same bundle by URL: EXACT_DEV_PLAN names a dev loop here, whose
//   nsx/native.hbc?after= this script long-polls answers, the second bundle once the first reload has answered.
// - nsx_eval: snippets compiled with `nsx.mjs js --eval`, run through the probe shim as a companion would: a value, a
//   throw, a promise settled later and answered by nsx_eval_poll once, and on Linux a C function the bundle never
//   named. A release build refuses each.
// - On Linux, where the library carries NativeScript's Linux runtime (desktop/linux/), modules/linux/native.ts calls
//   libc, GLib and GIO by name, and a GIO async read and a GLib thread's callback are answered on the JS thread.
// - On Windows, modules/windows/native.ts also calls Win32 and the Windows Runtime through NativeScript's Windows
//   runtime: names and versions read both ways, on the JS thread, and an async WinRT operation settled there.
//
// usage: bun desktop/test/run.mjs [<dir>] [--target linux|windows] [--release]   (a directory a run made is reused, its app built again)
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

const here = import.meta.dir, root = resolve(here, '../..'), exact = join(root, 'vendor/exact');
const argv = process.argv.slice(2);
const target = argv.includes('--target') ? argv[argv.indexOf('--target') + 1] : 'linux';
if (!['linux', 'windows'].includes(target)) throw new Error(`unknown target ${target}: linux, windows`);
const dirArg = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--target');
const dir = resolve(dirArg ?? join(root, '.gen/desktop-test'));
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};
const timings = {};
const timed = (name, fn) => { const t = performance.now(); const r = fn(); timings[name] = Math.round(performance.now() - t); return r; };

mkdirSync(dir, { recursive: true });
const app = join(dir, 'nsfixture');
if (!existsSync(join(app, 'app.json'))) run('bun', [join(exact, 'scripts/exact.mjs'), 'new', app], exact);
cpSync(join(here, 'fixture'), app, { recursive: true });
rmSync(join(app, 'app.test.contract'), { force: true });
const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'));
manifest.dependencies = { ...manifest.dependencies, '@ns-exact/seam-package': `file:${join(here, 'package')}` };
writeFileSync(join(app, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
const release = argv.includes('--release');
const built = timed('package', () => run('bun', [join(root, 'scripts/nsx.mjs'), 'build', app, '--target', target, '--probe',
  ...(release ? ['--release'] : [])], root));
// The second bundle, from the same sources with reload.ts's mark rewritten.
const reloadTs = join(app, 'modules/linux/reload.ts'), next = join(dir, 'next.hbc'), devPath = join(dir, 'dev.hbc'), swapped = join(dir, 'swapped');
const reloadSource = readFileSync(reloadTs, 'utf8');
try {
  writeFileSync(reloadTs, reloadSource.replace("mark = 'built'", "mark = 'reloaded'"));
  timed('next', () => run('bun', [join(root, 'scripts/nsx.mjs'), 'js', app, '--target', target, '--no-check', '--out', next], root));
} finally {
  writeFileSync(reloadTs, reloadSource);
}
// nsx_eval's snippets, each compiled alone.
const evalDir = join(dir, 'eval');
mkdirSync(evalDir, { recursive: true });
const SNIPPETS = {
  value: '({ loads: globalThis.__nsxLoads, sum: 40 + 2, thread: __nsxThread() })',
  error: "throw new Error('thrown by eval')",
  pending: "new Promise((resolve) => setTimeout(() => resolve({ later: __nsxThread() }), 30))",
  ...(target === 'linux' && process.platform === 'linux' ? { native: '(async () => ({ parent: getppid() }))()' } : {}),
};
timed('evals', () => {
  for (const [name, code] of Object.entries(SNIPPETS)) {
    writeFileSync(join(evalDir, `${name}.js`), `${code}\n`);
    run('bun', [join(root, 'scripts/nsx.mjs'), 'js', app, '--target', target, '--no-check', '--eval', join(evalDir, `${name}.js`), '--out', join(evalDir, `${name}.hbc`)], root);
  }
});
const swap = () => {
  cpSync(next, `${devPath}.tmp`);
  renameSync(`${devPath}.tmp`, devPath);
  writeFileSync(swapped, '');
};
rmSync(devPath, { force: true });
rmSync(swapped, { force: true });
if (release) swap();
const binary = target === 'windows'
  ? built.match(/^Windows: (.+\.exe), nsx\.dll beside it$/m)?.[1]
  : timed('linux', () => run('bun', ['exact.mjs', 'linux'], app).trim().split('\n').at(-2));

let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n     ${detail}`}`);
};
check('the build carries the library beside the executable', ['nsx.framework/Versions/A/nsx', 'libnsx.so', 'nsx.dll'].some((f) => existsSync(join(binary ?? '', '..', f))), binary);

const STEPS = ['probe', 'count', 'spin', 'work', 'bump', 'tick', 'timers', 'package', ...(target === 'windows' ? ['windows', 'winrt'] : []),
  ...(target === 'linux' && process.platform === 'linux' ? ['linux', 'glib'] : []), ...Object.keys(SNIPPETS).map((name) => `eval-${name}`)];
const ops = ['clock settle', 'tree', ...STEPS.flatMap((id) => [`tap ${id}`, 'clock settle', 'tree']),
  'clock until state resources.counter.text == "count 2" within 3000', 'tree',
  'tap reload', 'clock settle', 'tree', `clock +20000 real until ${swapped}`, 'clock +500 real', 'tree', 'tap reload', 'clock settle', 'tree'];
// Ops answer one line each, in order: once the first reload's tree is out, the second bundle goes where the
// development build reads it.
const firstReload = ops.indexOf('tap reload') + 2;
const drive = async (name, ops, env, swap) => {
  const began = performance.now();
  const child = Bun.spawn(['bun', 'exact.mjs', 'agent', target, '--reset-storage', '--json', ...ops], {
    cwd: app, env: { ...process.env, NSX_PROBE_EVAL_DIR: evalDir, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const stderr = new Response(child.stderr).text();
  const lines = [];
  let partial = '';
  for await (const chunk of child.stdout) {
    partial += new TextDecoder().decode(chunk);
    const parts = partial.split('\n');
    partial = parts.pop();
    for (const line of parts.filter(Boolean)) {
      lines.push(JSON.parse(line));
      if (lines.length === ops.indexOf('tap reload') + 3) swap();
    }
  }
  if (partial.trim()) lines.push(JSON.parse(partial));
  const status = await child.exited;
  timings[name] = Math.round(performance.now() - began);
  if (status !== 0) throw new Error(`exact.mjs agent ${target} (exit ${status}):\n${await stderr}`);
  return lines;
};
const out = await drive('drive', ops, { NSX_DEV_PATH: devPath }, () => release || swap());

// A dev loop's nsx/native.hbc: held until there is bytecode other than `after`, else 204 after a while.
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const served = { bytes: null, asked: [], waiting: [], marker: join(dir, 'served') };
rmSync(served.marker, { force: true });
const loop = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, async fetch(request) {
  const url = new URL(request.url);
  if (url.pathname !== '/app/nsx/native.hbc') return new Response('not the dev loop', { status: 404 });
  const after = url.searchParams.get('after') ?? '';
  served.asked.push(after);
  const answer = () => {
    if (!served.bytes || sha(served.bytes) === after) return null;
    writeFileSync(served.marker, '');
    return new Response(served.bytes, { headers: { 'content-type': 'application/octet-stream' } });
  };
  const now = answer();
  if (now) return now;
  await new Promise((wake) => { const t = setTimeout(wake, 5000); served.waiting.push(() => { clearTimeout(t); wake(); }); });
  return answer() ?? new Response(null, { status: 204 });
} });
const urlOps = ['clock settle', 'tap probe', 'clock settle', 'tree', 'tap reload', 'clock settle', 'tree',
  `clock +20000 real until ${served.marker}`, 'clock +500 real', 'tree', 'tap reload', 'clock settle', 'tree'];
const viaUrl = await drive('url', urlOps, { EXACT_DEV_PLAN: `http://127.0.0.1:${loop.port}/app/` }, () => {
  served.bytes = readFileSync(next);
  for (const wake of served.waiting.splice(0)) wake();
  if (release) writeFileSync(served.marker, '');
});
loop.stop(true);
const text = (tree, id) => (tree?.nodes ?? []).find((n) => n.props?.testId === id)?.props?.text ?? '';
const answers = Object.fromEntries(STEPS.map((id, i) => [id, text(out[2 + i * 3 + 2], 'last')]));
const parsed = (t) => { try { return JSON.parse(t); } catch { return null; } };
for (const [id, t] of Object.entries(answers)) console.log(`     ${id}: ${t}`);
const counted = out[ops.indexOf('tap reload') - 1], beforeSwap = out[firstReload], afterSwap = out[firstReload + 3], reloadedTree = out.at(-1);
console.log(`     counter before: ${text(out[1], 'counter')}, after: ${text(counted, 'counter')}`);
const reloadFirst = text(beforeSwap, 'last'), reloadSecond = text(reloadedTree, 'last');
console.log(`     reload before: ${reloadFirst}\n     reload after: ${reloadSecond}`);

const probe = parsed(answers.probe), count = parsed(answers.count), work = parsed(answers.work), pkg = parsed(answers.package), timers = parsed(answers.timers);
check('nothing started the runtime before the first call', text(out[1], 'counter') === 'not started' && probe?.shim?.runningBefore === false, answers.probe);
check('the first call started it, its cost logged', probe?.shim?.logs?.some((l) => l.startsWith('NativeScript start: vm')), JSON.stringify(probe?.shim?.logs));
check('the module ran from bytecode', probe?.compiled === true && probe?.from === 'native.ts', answers.probe);
check('a sync call ran on the library\'s JS thread while the source thread waited, within the budget',
  probe && probe.jsThread !== probe.shim.callThread && count?.shim?.ms < 100, `${answers.probe} ${answers.count}`);
check('a call past the 100 ms budget is stopped and refused', answers.spin.startsWith('refused: TimeoutError'), answers.spin);
check('a later settled from a worker thread through a Node-API thread-safe function, re-entering the JS thread, replied from it',
  work && work.workerThread !== work.jsThread && work.shim.replyThread === work.jsThread && work.shim.laterThread !== work.jsThread, answers.work);
check('an announced topic asked the watching answer again (changes())', text(counted, 'counter') === 'count 2', text(counted, 'counter'));
check('a package\'s Linux implementation answered through the same shim, on the same JS thread',
  pkg?.echoed === 'from app.ts' && pkg?.jsThread === probe?.jsThread, answers.package);
const before = (a, b) => timers?.order?.includes(a) && timers.order.indexOf(a) < timers.order.indexOf(b);
check('setTimeout and setInterval ran on the JS thread: in due order, microtasks between callbacks, arguments and this given, cleared ones not run',
  timers?.threads?.length === 1 && timers.threads[0] === probe?.jsThread &&
  timers.order.slice(0, 3).join() === '0 ms, first,its microtask,0 ms, second' && before('0 ms, second', 'args 1 two, this global') &&
  before('args 1 two, this global', 'this receiver') && before('this receiver', '20 ms') && before('20 ms', 'nested') &&
  !timers.order.includes('cleared') && timers.intervalRuns === 3 && timers.typeError === true, answers.timers);
check('nested timers past the fourth level wait at least 4 ms each', timers?.chainMs >= 20, answers.timers);
const win = parsed(answers.windows), winrt = parsed(answers.winrt);
if (target === 'windows') {
  check('NativeScript\'s Windows runtime attached before the module ran, in a VM that refuses eval',
    win?.globals?.Windows !== 'undefined' && win?.globals?.win32 === 'function' && win?.globals?.toPromise === 'function' && win?.evalRefused === true,
    JSON.stringify({ globals: win?.globals, evalRefused: win?.evalRefused }));
  check('Win32 through NSWinRT.win32 answered on the library\'s JS thread',
    win?.win32?.thread === probe?.jsThread && win?.win32?.computerName?.length > 0 && win?.win32?.tick > 0, answers.windows);
  check('the Windows Runtime answered: a desktop, at the version RtlGetVersion reports',
    win?.winrt?.family === 'Windows.Desktop' && win?.winrt?.version?.startsWith(`${win?.win32?.version}.`) && win?.winrt?.friendlyName?.length > 0, answers.windows);
  check('an async WinRT operation completed elsewhere settled on the JS thread through its message queue',
    winrt?.path?.toLowerCase() === winrt?.asked?.toLowerCase() && winrt?.shim?.replyThread === probe?.jsThread, answers.winrt);
  check('the runtime\'s own JavaScript ran from the bytecode its build compiled, none of it compiled from source',
    win?.attach?.fromSource === 0, JSON.stringify(win?.attach));
  check('the runtime\'s unhandled-exception filter handed an exception to the one installed before it, whose verdict stood',
    win?.crashFilter?.replaced === true && win?.crashFilter?.forwarded === 1 && win?.crashFilter?.verdict === -1, JSON.stringify(win?.crashFilter));
}
const linux = parsed(answers.linux), glib = parsed(answers.glib);
if (target === 'linux' && process.platform === 'linux') {
  check('NativeScript\'s Linux runtime attached before the module ran, defining the globals the bundle names',
    linux?.runtime?.installMs > 0 && linux?.runtime?.globalsDefined > 0, answers.linux);
  check('libc, GLib and a GIO file read answered by name from the module',
    linux?.pid > 0 && linux?.uname?.sysname === 'Linux' && linux?.user === userInfo().username && linux?.home === homedir() &&
    linux?.file?.read === `written by ${linux?.pid}`, answers.linux);
  check('a GIO async read and a GLib thread\'s callback were answered on the JS thread',
    glib?.read?.read === `async from ${linux?.pid}` && glib?.read?.thread === probe?.jsThread && glib?.calledBackOn === probe?.jsThread,
    answers.glib);
}
const first = parsed(reloadFirst), second = parsed(reloadSecond);
check('the bundle built in answered first, evaluated once', first?.mark === 'built' && first?.loads === 1 && first?.jsThread === probe?.jsThread, reloadFirst);
const evals = Object.fromEntries(Object.keys(SNIPPETS).map((name) => [name, parsed(answers[`eval-${name}`])]));
const urlFirst = parsed(text(viaUrl[6], 'last')), urlSecond = parsed(text(viaUrl.at(-1), 'last')), urlProbe = parsed(text(viaUrl[3], 'last'));
console.log(`     url reload before: ${text(viaUrl[6], 'last')}\n     url reload after: ${text(viaUrl.at(-1), 'last')}\n     url asked after: ${served.asked.map((a) => a.slice(0, 8) || '-').join(' ')}`);
if (!release) {
  check('bytecode put at NSX_DEV_PATH while the app ran was evaluated in the same VM on the same JS thread, and said so',
    second?.mark === 'reloaded' && second?.loads === 2 && second?.jsThread === probe?.jsThread && second?.shim?.logs?.includes('reloaded native.ts'), reloadSecond);
  check('Exact\'s state was kept across the reload: its last answer and counter as they were',
    text(afterSwap, 'last') === reloadFirst && text(afterSwap, 'counter') === text(counted, 'counter'), JSON.stringify({ last: text(afterSwap, 'last'), counter: text(afterSwap, 'counter') }));
  check('bytecode long-polled from nsx/native.hbc beside EXACT_DEV_PLAN was evaluated in the same VM, and said so; the next ask named its SHA-256',
    urlFirst?.mark === 'built' && urlSecond?.mark === 'reloaded' && urlSecond?.loads === 2 && urlSecond?.jsThread === urlProbe?.jsThread &&
    urlSecond?.shim?.logs?.includes('reloaded native.ts') && served.asked.at(-1) === sha(readFileSync(next)), JSON.stringify({ urlFirst, urlSecond, asked: served.asked }));
  check('nsx_eval answered a value with JSON.stringify, run on the JS thread',
    evals.value?.first?.value?.sum === 42 && evals.value.first.value.loads === 1 && evals.value.first.value.thread === probe?.jsThread, answers['eval-value']);
  check('nsx_eval answered a throw as an error with its stack', /thrown by eval[\s\S]*\bat /.test(evals.error?.first?.error ?? ''), answers['eval-error']);
  check('a promise nsx_eval left pending was answered once by nsx_eval_poll, settled on the JS thread',
    typeof evals.pending?.first?.pending === 'number' && evals.pending.settled?.value?.later === probe?.jsThread &&
    evals.pending.again?.error === `no such eval: ${evals.pending.first.pending}`, answers['eval-pending']);
  if (evals.native !== undefined) {
    check('nsx_eval reached a C function the bundle never named', evals.native?.first?.value?.parent > 0, answers['eval-native']);
  }
} else {
  check('a release build refused the bytecode at NSX_DEV_PATH and ran only its own',
    second?.mark === 'built' && second?.loads === 1 && probe?.shim?.logs?.some((l) => l.startsWith('refused development bytecode from NSX_DEV_PATH')),
    JSON.stringify({ second, logs: probe?.shim?.logs }));
  check('a release build asked no dev loop for bytecode beside EXACT_DEV_PLAN, refused it, and ran only its own',
    urlSecond?.mark === 'built' && urlSecond?.loads === 1 && served.asked.length === 0 &&
    urlProbe?.shim?.logs?.some((l) => l.startsWith('refused development bytecode from EXACT_DEV_PLAN')), JSON.stringify({ urlSecond, asked: served.asked, logs: urlProbe?.shim?.logs }));
  check('a release build refused nsx_eval',
    Object.values(evals).every((e) => e?.first?.error?.startsWith('nsx_eval is refused: this nsx library is a release build')), JSON.stringify(evals));
}
const started = probe?.shim?.logs?.find((l) => l.startsWith('NativeScript start: vm'));
console.log(JSON.stringify({ timings, probeMs: probe?.shim?.ms, countMs: count?.shim?.ms, workMs: work?.shim?.ms, started,
  ...(target === 'windows' ? { windowsAttachMs: win?.attach, windowsMs: win?.ms, windowsCallMs: win?.shim?.ms, winrtMs: winrt?.ms } : {}),
  ...(linux?.runtime ? { linuxCallMs: linux.shim?.ms, glibMs: glib?.shim?.ms, glibReadMs: glib?.readMs,
    linux: { firstCallMs: linux.firstCallMs, secondCallMs: linux.secondCallMs, ...linux.runtime } } : {}) }));
process.exit(failed ? 1 : 0);
