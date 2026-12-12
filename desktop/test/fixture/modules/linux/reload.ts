// What the reload check (desktop/test/run.mjs) reads: run.mjs builds a second bundle with `mark` rewritten and puts it
// at NSX_DEV_PATH while the app runs. `loads` counts the bundles evaluated in this VM.
export const mark = 'built';

(globalThis as any).__nsxLoads = ((globalThis as any).__nsxLoads ?? 0) + 1;

export const reloaded = () => ({ mark, loads: (globalThis as any).__nsxLoads as number });
