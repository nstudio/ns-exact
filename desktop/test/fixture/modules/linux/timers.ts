// The seam test's `timers` op, shared by the Linux and Windows modules: the library's setTimeout and its kin, each
// observation recorded for desktop/test/run.mjs to judge. __nsxThread comes from desktop/probe.cc.
declare const __nsxThread: () => number;

export async function timers() {
  const order: string[] = [];
  const threads = new Set<number>();
  const mark = (name: string) => { order.push(name); threads.add(__nsxThread()); };
  const typeError = (() => {
    try {
      (setTimeout as any)('1 + 1', 0);
      return false;
    } catch (e) {
      return e instanceof TypeError;
    }
  })();

  const began = Date.now();
  let intervalRuns = 0, chainEnded = 0;
  const receiver = { setTimeout };
  await new Promise<void>((done) => {
    setTimeout(() => mark('20 ms'), 20);
    setTimeout(() => { mark('0 ms, first'); Promise.resolve().then(() => mark('its microtask')); }, 0);
    setTimeout(() => mark('0 ms, second'), 0);
    setTimeout(() => { throw new Error('thrown by a timer, as the seam test means'); }, 1);
    setTimeout(function (this: unknown, a: number, b: string) { mark(`args ${a} ${b}, this ${(this as any)?.clearInterval === clearInterval ? 'global' : typeof this}`); }, 2, 1, 'two');
    receiver.setTimeout(function (this: unknown) { mark(`this ${this === receiver ? 'receiver' : 'other'}`); }, 2);
    clearTimeout(setTimeout(() => mark('cleared'), 5));
    const interval = setInterval(() => {
      intervalRuns++;
      if (intervalRuns === 3) clearInterval(interval);
    }, 5);
    setTimeout(() => setTimeout(() => mark('nested'), 0), 25);
    // Ten levels of setTimeout(0): from the fifth, each waits 4 ms.
    const chained = Date.now();
    const chain = (left: number) => (left ? setTimeout(() => chain(left - 1), 0) : (chainEnded = Date.now() - chained));
    chain(10);
    setTimeout(done, 80);
  });
  return { order, intervalRuns, chainMs: chainEnded, waitedMs: Date.now() - began, threads: [...threads], typeError };
}
