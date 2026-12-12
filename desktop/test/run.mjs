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
// - On Linux, where the library carries NativeScript's Linux runtime (desktop/linux/), modules/linux/native.ts calls
//   libc, GLib and GIO by name, and a GIO async read and a GLib thread's callback are answered on the JS thread.
// - On Windows, modules/windows/native.ts also calls Win32 and the Windows Runtime through NativeScript's Windows
//   runtime: names and versions read both ways, on the JS thread, and an async WinRT operation settled there.
//
// usage: bun desktop/test/run.mjs [<dir>] [--target linux|windows] [--release]   (a directory a run made is reused, its app built again)
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const built = timed('package', () => run('bun', [join(root, 'scripts/nsx.mjs'), 'build', app, '--target', target, '--probe',
  ...(argv.includes('--release') ? ['--release'] : [])], root));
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
  'clock until state resources.counter.text == "count 2" within 3000', 'tree'];
const out = timed('drive', () => run('bun', ['exact.mjs', 'agent', target, '--reset-storage', '--json', ...ops], app))
  .trim().split('\n').map((l) => JSON.parse(l));
const text = (tree, id) => (tree?.nodes ?? []).find((n) => n.props?.testId === id)?.props?.text ?? '';
const answers = Object.fromEntries(STEPS.map((id, i) => [id, text(out[2 + i * 3 + 2], 'last')]));
const parsed = (t) => { try { return JSON.parse(t); } catch { return null; } };
for (const [id, t] of Object.entries(answers)) console.log(`     ${id}: ${t}`);
console.log(`     counter before: ${text(out[1], 'counter')}, after: ${text(out.at(-1), 'counter')}`);

const probe = parsed(answers.probe), count = parsed(answers.count), work = parsed(answers.work), pkg = parsed(answers.package), timers = parsed(answers.timers);
check('nothing started the runtime before the first call', text(out[1], 'counter') === 'not started' && probe?.shim?.runningBefore === false, answers.probe);
check('the first call started it, its cost logged', probe?.shim?.logs?.some((l) => l.startsWith('NativeScript start: vm')), JSON.stringify(probe?.shim?.logs));
check('the module ran from bytecode', probe?.compiled === true && probe?.from === 'native.ts', answers.probe);
check('a sync call ran on the library\'s JS thread while the source thread waited, within the budget',
  probe && probe.jsThread !== probe.shim.callThread && count?.shim?.ms < 100, `${answers.probe} ${answers.count}`);
check('a call past the 100 ms budget is stopped and refused', answers.spin.startsWith('refused: TimeoutError'), answers.spin);
check('a later settled from a worker thread through a Node-API thread-safe function, re-entering the JS thread, replied from it',
  work && work.workerThread !== work.jsThread && work.shim.replyThread === work.jsThread && work.shim.laterThread !== work.jsThread, answers.work);
check('an announced topic asked the watching answer again (changes())', text(out.at(-1), 'counter') === 'count 2', text(out.at(-1), 'counter'));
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
const started = probe?.shim?.logs?.find((l) => l.startsWith('NativeScript start: vm'));
console.log(JSON.stringify({ timings, probeMs: probe?.shim?.ms, countMs: count?.shim?.ms, workMs: work?.shim?.ms, started,
  ...(target === 'windows' ? { windowsAttachMs: win?.attach, windowsMs: win?.ms, windowsCallMs: win?.shim?.ms, winrtMs: winrt?.ms } : {}),
  ...(linux?.runtime ? { linuxCallMs: linux.shim?.ms, glibMs: glib?.shim?.ms, glibReadMs: glib?.readMs,
    linux: { firstCallMs: linux.firstCallMs, secondCallMs: linux.secondCallMs, ...linux.runtime } } : {}) }));
process.exit(failed ? 1 : 0);
