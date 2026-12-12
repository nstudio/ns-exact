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
// - On Linux, where the library carries NativeScript's Linux runtime (desktop/linux/), modules/linux/native.ts calls
//   libc, GLib and GIO by name, and a GIO async read and a GLib thread's callback are answered on the JS thread.
// - On Windows, modules/windows/native.ts also calls Win32 and the Windows Runtime through NativeScript's Windows
//   runtime: names and versions read both ways, on the JS thread, and an async WinRT operation settled there.
//
// usage: bun desktop/test/run.mjs [<dir>] [--target linux|windows] [--release]   (a directory a run made is reused, its app built again)
import { spawnSync } from 'node:child_process';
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
  ...(target === 'linux' && process.platform === 'linux' ? ['linux', 'glib'] : [])];
const ops = ['clock settle', 'tree', ...STEPS.flatMap((id) => [`tap ${id}`, 'clock settle', 'tree']),
  'clock until state resources.counter.text == "count 2" within 3000', 'tree',
  'tap reload', 'clock settle', 'tree', `clock +20000 real until ${swapped}`, 'clock +500 real', 'tree', 'tap reload', 'clock settle', 'tree'];
// Ops answer one line each, in order: once the first reload's tree is out, the second bundle goes to NSX_DEV_PATH.
const firstReload = ops.indexOf('tap reload') + 2;
const out = await (async () => {
  const began = performance.now();
  const child = Bun.spawn(['bun', 'exact.mjs', 'agent', target, '--reset-storage', '--json', ...ops], {
    cwd: app, env: { ...process.env, NSX_DEV_PATH: devPath }, stdout: 'pipe', stderr: 'pipe' });
  const stderr = new Response(child.stderr).text();
  const lines = [];
  let partial = '';
  for await (const chunk of child.stdout) {
    partial += new TextDecoder().decode(chunk);
    const parts = partial.split('\n');
    partial = parts.pop();
    for (const line of parts.filter(Boolean)) {
      lines.push(JSON.parse(line));
      if (lines.length === firstReload + 1 && !release) swap();
    }
  }
  if (partial.trim()) lines.push(JSON.parse(partial));
  const status = await child.exited;
  timings.drive = Math.round(performance.now() - began);
  if (status !== 0) throw new Error(`exact.mjs agent ${target} (exit ${status}):\n${await stderr}`);
  return lines;
})();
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
if (!release) {
  check('bytecode put at NSX_DEV_PATH while the app ran was evaluated in the same VM on the same JS thread, and said so',
    second?.mark === 'reloaded' && second?.loads === 2 && second?.jsThread === probe?.jsThread && second?.shim?.logs?.includes('reloaded native.ts'), reloadSecond);
  check('Exact\'s state was kept across the reload: its last answer and counter as they were',
    text(afterSwap, 'last') === reloadFirst && text(afterSwap, 'counter') === text(counted, 'counter'), JSON.stringify({ last: text(afterSwap, 'last'), counter: text(afterSwap, 'counter') }));
} else {
  check('a release build refused the bytecode at NSX_DEV_PATH and ran only its own',
    second?.mark === 'built' && second?.loads === 1 && probe?.shim?.logs?.some((l) => l.startsWith('refused development bytecode from NSX_DEV_PATH')),
    JSON.stringify({ second, logs: probe?.shim?.logs }));
}
const started = probe?.shim?.logs?.find((l) => l.startsWith('NativeScript start: vm'));
console.log(JSON.stringify({ timings, probeMs: probe?.shim?.ms, countMs: count?.shim?.ms, workMs: work?.shim?.ms, started,
  ...(target === 'windows' ? { windowsAttachMs: win?.attach, windowsMs: win?.ms, windowsCallMs: win?.shim?.ms, winrtMs: winrt?.ms } : {}),
  ...(linux?.runtime ? { linuxCallMs: linux.shim?.ms, glibMs: glib?.shim?.ms, glibReadMs: glib?.readMs,
    linux: { firstCallMs: linux.firstCallMs, secondCallMs: linux.secondCallMs, ...linux.runtime } } : {}) }));
process.exit(failed ? 1 : 0);
