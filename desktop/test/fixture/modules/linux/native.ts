// The seam test's app module: bundled with bridge/runtime.ts by scripts/nsx-desktop.mjs and run by the nsx
// library behind the generated shim. Each op answers what thread it ran on, so the drive can tell the source
// thread, the host's later thread and the library's JS thread apart. __nsxThread and __nsxWorker come from
// desktop/probe.cc, through Node-API. `linux` and `glib` call libc, GLib and GIO through NativeScript's Linux
// runtime (desktop/linux/), which a library built for Linux carries.
import { bundleStamp, defineModule } from 'nativescript-exact';

declare const __nsxThread: () => number;
declare const __nsxWorker: (ms: number, done: (thread: number) => void) => void;
declare const __nsxLinux: { installMs: number; metadataBytes: number; globalsMs: number; globalsAsked: number; globalsDefined: number } | undefined;

// The C declarations these ops read, as NativeScript's Linux runtime gives them.
declare const interop: any;
declare class utsname { sysname: number[]; release: number[]; machine: number[]; }
declare function getpid(): number;
declare function uname(name: utsname): number;
declare function g_get_user_name(): string;
declare function g_get_home_dir(): string;
declare function g_get_tmp_dir(): string;
declare function g_file_set_contents(path: string, text: string, length: number, error: null): number;
declare function g_file_new_for_path(path: string): any;
declare function g_file_load_contents(file: any, cancellable: null, contents: any, length: any, etag: null, error: null): number;
declare function g_file_load_contents_async(file: any, cancellable: null, done: (source: any, result: any) => void, data: null): void;
declare function g_file_load_contents_finish(file: any, result: any, contents: any, length: any, etag: null, error: null): number;
declare function g_thread_new(name: string, fn: () => null, data: null): any;
declare function g_thread_unref(thread: any): void;
declare function g_free(memory: any): void;
declare function unlink(path: string): number;

const text = (chars: number[]) => String.fromCharCode(...chars.slice(0, chars.indexOf(0) < 0 ? chars.length : chars.indexOf(0)));
// A GIO read's bytes as a string, freed after.
const loaded = (contents: any, length: any) => {
  const read = interop.stringFromCString(contents.value);
  g_free(contents.value);
  return { read, length: Number(length.value) };
};

const work = (ms: number) => new Promise<number>((resolve) => __nsxWorker(ms, resolve));
let count = 0;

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
      case 'linux': {
        const ms = (from: number) => Math.round((session.now() - from) * 1000) / 1000;
        let began = session.now();
        const pid = getpid();
        const first = ms(began);
        began = session.now();
        getpid();
        const second = ms(began);
        const name = new utsname();
        uname(name);
        const path = `${g_get_tmp_dir()}/nsx-linux-${pid}.txt`;
        g_file_set_contents(path, `written by ${pid}`, -1, null);
        const contents = new interop.Reference(interop.types.pointer, null);
        const length = new interop.Reference(interop.types.ulong, 0);
        const ok = g_file_load_contents(g_file_new_for_path(path), null, contents, length, null, null);
        const file = ok ? loaded(contents, length) : null;
        unlink(path);
        return {
          pid,
          uname: { sysname: text(name.sysname), release: text(name.release), machine: text(name.machine) },
          user: g_get_user_name(),
          home: g_get_home_dir(),
          file,
          firstCallMs: first,
          secondCallMs: second,
          runtime: typeof __nsxLinux === 'undefined' ? null : __nsxLinux,
          // What the runtime's own global lookup needs, and this Hermes refuses; a pass-through Proxy changes nothing.
          globalProxy: (() => {
            try {
              Object.setPrototypeOf(globalThis, new Proxy(Object.getPrototypeOf(globalThis), {}));
              return 'allowed';
            } catch (e: any) {
              return `refused: ${e.message}`;
            }
          })(),
        };
      }
      case 'spin': {
        const until = Date.now() + Number(request.ms);
        while (Date.now() < until) { /* past the turn's budget */ }
        return { spun: request.ms };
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
      case 'tick':
        session.after(Number(request.ms) || 20, () => { count++; session.changed('ns'); });
        return { scheduled: 'tick', count };
      case 'glib': {
        // GIO reads on its own thread and answers on the JS thread's GLib context; g_thread_new calls back
        // from a thread of GLib's, which the runtime runs on the JS thread while that thread waits.
        const pid = getpid();
        const path = `${g_get_tmp_dir()}/nsx-glib-${pid}.txt`;
        g_file_set_contents(path, `async from ${pid}`, -1, null);
        const file = g_file_new_for_path(path);
        const began = session.now();
        const read = await new Promise<any>((resolve) => {
          g_file_load_contents_async(file, null, (_source, result) => {
            const contents = new interop.Reference(interop.types.pointer, null);
            const length = new interop.Reference(interop.types.ulong, 0);
            const ok = g_file_load_contents_finish(file, result, contents, length, null, null);
            resolve(ok ? { ...loaded(contents, length), thread: __nsxThread() } : null);
          }, null);
        });
        const readMs = Math.round(session.now() - began);
        unlink(path);
        const called = await new Promise<number>((resolve) => {
          g_thread_unref(g_thread_new('nsx-test', () => { resolve(__nsxThread()); return null; }, null));
        });
        return { read, readMs, calledBackOn: called, jsThread: __nsxThread() };
      }
      default:
        throw new Error(`native.ts answers no later op ${request.op}`);
    }
  },
}));
