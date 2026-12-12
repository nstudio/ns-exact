// The seam test's app module on Windows: the seam's ops, as modules/linux/native.ts answers them, and `windows` and
// `winrt`, which call Win32 and the Windows Runtime through NativeScript's Windows runtime (desktop/windows), attached
// to the library's Node-API env, declared by the typings its build generates. __nsxThread, __nsxWorker and
// __nsxCrashFilter come from desktop/probe.cc.
import { bundleStamp, defineModule } from 'nativescript-exact';
import { reloaded } from '../linux/reload';
import { timers } from '../linux/timers';

declare const __nsxThread: () => number;
declare const __nsxWorker: (ms: number, done: (thread: number) => void) => void;
declare const __nsxCrashFilter: () => { replaced: boolean; forwarded: number; verdict: number };
declare const __nsxWindows: Record<string, number> | undefined;

const work = (ms: number) => new Promise<number>((resolve) => __nsxWorker(ms, resolve));
let count = 0;

const kernel32 = () => NSWinRT.win32.define('kernel32.dll', {
  GetComputerNameW: { args: ['pointer', 'pointer'], ret: 'bool' },
  GetTickCount64: { args: [], ret: 'u64' },
  GetCurrentThreadId: { args: [], ret: 'u32' },
  GetWindowsDirectoryW: { args: ['pointer', 'u32'], ret: 'u32' },
});
const wide = (chars: Uint16Array, length: number) => String.fromCharCode(...chars.subarray(0, length));

defineModule((session) => ({
  call(request) {
    switch (request.op) {
      case 'probe':
        return {
          from: 'native.ts',
          jsThread: __nsxThread(),
          // Hermes prints a function compiled ahead of time as `[bytecode]`.
          compiled: String(function probe() { return 1; }).includes('[bytecode]'),
          built: bundleStamp().built,
        };
      case 'count':
        return { count };
      case 'reload':
        return { ...reloaded(), jsThread: __nsxThread() };
      case 'spin': {
        const until = Date.now() + Number(request.ms);
        while (Date.now() < until) { /* past the turn's budget */ }
        return { spun: request.ms };
      }
      case 'windows': {
        const ms = (from: number) => Math.round((session.now() - from) * 1000) / 1000;
        const globals = { Windows: typeof Windows, win32: typeof NSWinRT?.win32?.define, toPromise: typeof NSWinRT?.toPromise };
        // The VM runs with eval off: the runtime compiled its own JavaScript without the Function constructor.
        const evalRefused = (() => { try { new Function('return 1'); return false; } catch { return true; } })();

        let began = session.now();
        const k32 = kernel32();
        const tick = k32.GetTickCount64();
        const firstWin32Ms = ms(began);
        began = session.now();
        k32.GetTickCount64();
        const secondWin32Ms = ms(began);
        const name = new Uint16Array(16), size = new Uint32Array([name.length]);
        const named = k32.GetComputerNameW(name, size);
        // RTL_OSVERSIONINFOW: its size, then major, minor and build, as DWORDs.
        const version = new Uint32Array(69);
        version[0] = version.byteLength;
        const status = NSWinRT.win32.define('ntdll.dll', { RtlGetVersion: { args: ['pointer'], ret: 'i32' } }).RtlGetVersion(version);
        const beeped = NSWinRT.win32.define('user32.dll', { MessageBeep: { args: ['u32'], ret: 'bool' } }).MessageBeep(0xffffffff);

        began = session.now();
        const info = Windows.System.Profile.AnalyticsInfo.VersionInfo;
        const family = info.DeviceFamily;
        const firstWinRTMs = ms(began);
        began = session.now();
        const packed = BigInt(info.DeviceFamilyVersion);
        const secondWinRTMs = ms(began);
        const device = new Windows.Security.ExchangeActiveSyncProvisioning.EasClientDeviceInformation();
        return {
          globals,
          evalRefused,
          attach: typeof __nsxWindows === 'undefined' ? null : { ...__nsxWindows, fromSource: __nsxWindows.fromSource },
          // The runtime's unhandled-exception filter replaced the probe's, which still decides.
          crashFilter: __nsxCrashFilter(),
          jsThread: __nsxThread(),
          win32: {
            thread: k32.GetCurrentThreadId(),
            tick,
            computerName: named ? wide(name, size[0]) : null,
            version: status === 0 ? `${version[1]}.${version[2]}.${version[3]}` : `RtlGetVersion ${status}`,
            beeped,
          },
          winrt: {
            family,
            version: [48n, 32n, 16n, 0n].map((shift) => Number((packed >> shift) & 0xffffn)).join('.'),
            friendlyName: device.FriendlyName,
            operatingSystem: device.OperatingSystem,
          },
          ms: { firstWin32: firstWin32Ms, secondWin32: secondWin32Ms, firstWinRT: firstWinRTMs, secondWinRT: secondWinRTMs },
        };
      }
      default:
        throw new Error(`native.ts answers no op ${request.op}`);
    }
  },
  async later(request) {
    switch (request.op) {
      case 'work': {
        const began = session.now();
        const worker = await work(Number(request.ms) || 50);
        return { worked: Math.round(session.now() - began), workerThread: worker, jsThread: __nsxThread() };
      }
      case 'bump':
        // Announced after the reply, from a worker's completion: nothing polls for it.
        work(Number(request.ms) || 30).then(() => { count++; session.changed('ns'); });
        return { scheduled: 'bump', count };
      case 'timers':
        return timers();
      case 'tick':
        session.after(Number(request.ms) || 20, () => { count++; session.changed('ns'); });
        return { scheduled: 'tick', count };
      case 'winrt': {
        // WinRT completes the operation on a thread of its own; the runtime hands its Completed delegate to the
        // JS thread's DispatcherQueue, which the library's loop dispatches.
        const dir = new Uint16Array(260);
        const path = wide(dir, kernel32().GetWindowsDirectoryW(dir, dir.length));
        const began = session.now();
        const folder = await NSWinRT.toPromise(Windows.Storage.StorageFolder.GetFolderFromPathAsync(path));
        return { asked: path, path: folder.Path, name: folder.DisplayName, ms: Math.round((session.now() - began) * 1000) / 1000, settledOn: __nsxThread() };
      }
      default:
        throw new Error(`native.ts answers no later op ${request.op}`);
    }
  },
}));
