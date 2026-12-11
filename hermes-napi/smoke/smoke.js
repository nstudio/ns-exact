globalThis.bcAdd = nativeAdd(3, 4);
try {
  nativeThrow();
} catch (e) {
  globalThis.bcCaught = e.name + ':' + e.message + ':' + e.code;
}
globalThis.points = [new Point(3, 4), new Point(1, 1)];
globalThis.bcPointLen = points[0].length2();
function where() {
  return new Error('x').stack;
}
globalThis.bcStack = where();
globalThis.bcAwaited = -1;
async function run() {
  const v = await nativePromise();
  globalThis.bcAwaited = v;
  return v;
}
globalThis.bcJsPromise = run();
