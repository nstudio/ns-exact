// What the nsx library (desktop/nsx_desktop.cc) defines for every module on a painted host, whatever runtime it
// carries. Apple and Android modules have none of these: they take time from session.after.
declare function setTimeout<A extends unknown[]>(callback: (...args: A) => void, ms?: number, ...args: A): number;
declare function setInterval<A extends unknown[]>(callback: (...args: A) => void, ms?: number, ...args: A): number;
declare function clearTimeout(id: number | undefined): void;
declare function clearInterval(id: number | undefined): void;
