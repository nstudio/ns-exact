// `interop` as desktop/linux/ installs it (vendor/linux-runtime napi/src/interop.rs, through embed::install), for
// `nsx check --target linux`: the C declarations in the generated typings name these types. The runtime's npm typings
// (npm/typings/linux-runtime.d.ts) also declare globals an embedded runtime does not install (DBus, __nsBundle,
// nativescript), so they are not used.
declare namespace interop {
  interface Type<T> {
    readonly name?: string;
    readonly __type?: T;
  }

  const types: {
    void: Type<void>;
    bool: Type<boolean>;
    int8: Type<number>;
    uint8: Type<number>;
    int16: Type<number>;
    uint16: Type<number>;
    int32: Type<number>;
    uint32: Type<number>;
    // A value past 2^53 reads as a bigint; the generated typings call every C integer a number.
    int64: Type<number>;
    uint64: Type<number>;
    long: Type<number>;
    ulong: Type<number>;
    float: Type<number>;
    double: Type<number>;
    longdouble: Type<number>;
    unichar: Type<string>;
    UTF8CString: Type<string | null>;
    pointer: Type<Pointer | null>;
  };

  class Pointer {
    constructor(address: number | bigint | string);
    add(offset: number): Pointer;
    subtract(offset: number): Pointer;
    toNumber(): number;
    toBigInt(): bigint;
    toHexString(): string;
    toString(): string;
    equals(other: Pointer | number | bigint | null): boolean;
  }

  class Reference<T = any> {
    /** Storage for one value of `type`, holding `value` when given. */
    constructor(type: Type<T> | StructType<T>, value?: T | null);
    /** A view of `type` at `pointer`'s address. */
    constructor(type: Type<T> | StructType<T>, pointer: Pointer);
    /** A value whose C type is settled the first time it is passed. */
    constructor(value?: T);
    value: T;
  }

  /** A JavaScript function, where C takes a function pointer of this signature. */
  type FunctionReference<T> = T;

  /** A C struct or union, by name: `new utsname()`, or initialised from fields or copied from a Pointer. */
  interface StructType<T> extends Type<T> {
    new (init?: Partial<T> | Pointer): T;
  }

  /** `size` bytes, freed when the returned Pointer is garbage collected. */
  function alloc(size: number): Pointer;
  /** Frees memory C allocated with `malloc`; does nothing for memory the garbage collector owns. */
  function free(ptr: Pointer): void;
  /** A Pointer to the same memory, freed with `free` (libc `free` by default) once the returned Pointer is collected. */
  function adopt(ptr: Pointer, free?: Function): Pointer;
  function sizeof(type: Type<any> | StructType<any> | Pointer | Function | string): number;
  /** The address behind a Reference, struct, function or buffer. */
  function handleof(value: unknown): Pointer | null;
  /** The NUL-terminated string at `ptr`, or its first `length` bytes. */
  function stringFromCString(ptr: Pointer | number | bigint | string | null, length?: number): string | null;
  /** A view of `length` bytes of native memory, without copying; `free` (e.g. `g_free`) runs when it is collected. */
  function bufferFromData(data: Pointer, length: number, free?: Function): ArrayBuffer;
  /** A C function pointer that calls `func`, kept until `release(func)`. */
  function callback(func: Function, signature: { returns: Type<any>; args: Type<any>[] }): Pointer;
  /** A NUL-terminated copy of `value`, freed with the returned Pointer. */
  function cstring(value: string): Pointer;
  /** Frees the C function pointers made for `func`; returns how many. */
  function release(func: Function): number;
}
