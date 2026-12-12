// What NativeScript's Windows runtime at the pin defines beyond typings/nswinrt-helpers.d.ts, which predates part of
// it: NSWinRT.win32's signatures as { args, ret }, native callbacks and message windows
// (runtime/src/napi_engine/win32.rs), and TextEncoder and TextDecoder (text_encoding.rs), which no ES lib declares.

interface NSWinRTWin32Signature {
  args?: string[];
  ret?: string;
}

interface NSWinRTWin32Callback {
  /** The function pointer to hand native code. */
  pointer: number | bigint;
  /** Once native code can no longer call it. */
  release(): void;
}

interface NSWinRTWin32 {
  define(dll: string, signatures: Record<string, string[] | NSWinRTWin32Signature>, defaultReturnType?: string): Record<string, (...args: any[]) => any>;
  callback(ret: string, argTypes: string[], fn: (...args: any[]) => any): NSWinRTWin32Callback;
  messageWindow(listener: (...args: any[]) => void): { hwnd: number | bigint; close(): void };
}

interface TextEncoder {
  readonly encoding: string;
  encode(input?: string): Uint8Array;
  encodeInto(source: string, destination: Uint8Array): { read: number; written: number };
}
declare var TextEncoder: { prototype: TextEncoder; new (): TextEncoder };

interface TextDecoder {
  readonly encoding: string;
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;
  decode(input?: ArrayBuffer | ArrayBufferView, options?: { stream?: boolean }): string;
}
declare var TextDecoder: {
  prototype: TextDecoder;
  new (label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean }): TextDecoder;
};
