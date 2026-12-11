// The seam test's app module: bundled with bridge/runtime.ts by scripts/nsx-desktop.mjs and run by the nsx
// library behind the generated shim. Each op answers what thread it ran on, so the drive can tell the source
// thread, the host's later thread and the library's JS thread apart. __nsxThread and __nsxWorker come from
// desktop/probe.cc, through Node-API.
import { bundleStamp, defineModule } from 'nativescript-exact';

declare const __nsxThread: () => number;
declare const __nsxWorker: (ms: number, done: (thread: number) => void) => void;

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
      default:
        throw new Error(`native.ts answers no later op ${request.op}`);
    }
  },
}));
