package org.nativescript.exact;

/** A JS exception, or a failure to start NativeScript. */
public class NativeScriptError extends RuntimeException {
    public NativeScriptError(String message) {
        super(message);
    }
}
