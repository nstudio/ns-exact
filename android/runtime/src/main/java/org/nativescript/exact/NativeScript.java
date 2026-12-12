package org.nativescript.exact;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Looper;

import com.tns.Runtime;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.function.Supplier;

/**
 * NativeScript on a Hermes VM of its own, in this process.
 *
 * <p>Every method must be called on the main thread: the runtime binds the main Looper, and Java callbacks into JS
 * arrive there. The VM is made on the first {@link #start} and lives as long as the process.
 */
public final class NativeScript {
    private static final String ASSET_TS_HELPERS = "nativescript/internal/ts_helpers.js";

    /** The metadata generator's three streams, in the order {@link #start} takes them. */
    public static final String[] METADATA_FILES = {
            "treeNodeStream.dat", "treeStringsStream.dat", "treeValueStream.dat",
    };

    private static NativeScript instance;

    private final Runtime runtime;

    private NativeScript(Runtime runtime) {
        this.runtime = runtime;
    }

    /**
     * Starts the VM. {@code metadata} answers the three streams of {@link #METADATA_FILES}, the description of every
     * class JS can name; it is asked only when this install has not staged them yet.
     */
    public static synchronized NativeScript start(Context context, Supplier<byte[][]> metadata) {
        requireMainThread();
        if (instance != null) {
            return instance;
        }
        System.loadLibrary("nativescript_exact");

        Context app = context.getApplicationContext();
        boolean debuggable = (app.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        String stamp = buildStamp(app);

        // MetadataBuilder reads <root>/metadata/*.dat, and exits the process when that directory is missing.
        File root = new File(app.getFilesDir(), "nativescript");
        File dexDir = new File(app.getFilesDir(), "nativescript-dex");
        try {
            stageMetadata(metadata, root, stamp);
        } catch (IOException e) {
            throw new NativeScriptError("NativeScript could not stage its metadata: " + e.getMessage());
        }
        if (!dexDir.exists() && !dexDir.mkdirs()) {
            throw new NativeScriptError("Could not create " + dexDir);
        }

        long vm = nativeCreateVm();
        Runtime runtime = Runtime.attachToHostRuntime(
                new LogcatLogger(debuggable),
                app.getPackageName(),
                app.getApplicationInfo().nativeLibraryDir,
                app.getFilesDir(),
                app.getClassLoader(),
                dexDir,
                stamp,
                debuggable,
                vm,
                root.getAbsolutePath(),
                readAsset(app, ASSET_TS_HELPERS));
        instance = new NativeScript(runtime);
        return instance;
    }

    /** Runs source and returns {@code String(result)}. JS exceptions arrive as {@link NativeScriptError}. */
    public String evaluate(String source) {
        return evaluate(source, "eval.js");
    }

    public String evaluate(String source, String sourceUrl) {
        requireMainThread();
        return nativeEvaluate(runtime.getRuntimeId(), source, sourceUrl);
    }

    /** Runs Hermes bytecode (HBC, the version this library's VM reads) and returns {@code String(result)}. */
    public String evaluateBytecode(byte[] bytecode, String sourceUrl) {
        requireMainThread();
        return nativeEvaluateBytecode(runtime.getRuntimeId(), bytecode, sourceUrl);
    }

    /** {@link Host#eval}'s turn in the VM. */
    String eval(byte[] bytecode) {
        requireMainThread();
        return nativeEval(runtime.getRuntimeId(), bytecode);
    }

    /** {@link Host#evalPoll}. */
    static String evalPoll(long id) {
        return nativeEvalPoll(id);
    }

    /** Hands a Java object to JS as {@code globalThis[name]}, wrapped as NativeScript wraps any Java object. */
    public void setGlobal(String name, Object value) {
        requireMainThread();
        nativeSetGlobal(runtime.getRuntimeId(), name, value);
    }

    private static void requireMainThread() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            throw new IllegalStateException("NativeScript runs on the main thread");
        }
    }

    /** Changes whenever the app is reinstalled or updated, so staged metadata never outlives its build. */
    private static String buildStamp(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName + "-" + info.lastUpdateTime;
        } catch (PackageManager.NameNotFoundException e) {
            throw new NativeScriptError("Could not read this app's package info");
        }
    }

    private static void stageMetadata(Supplier<byte[][]> metadata, File root, String stamp) throws IOException {
        File version = new File(root, ".version");
        if (version.exists() && stamp.equals(new String(readAll(new FileInputStream(version)), StandardCharsets.UTF_8))) {
            return;
        }
        long began = System.nanoTime();
        byte[][] streams = metadata.get();
        if (streams == null || streams.length != METADATA_FILES.length) {
            throw new IOException("the app's metadata has " + (streams == null ? "no" : streams.length)
                    + " streams, not " + METADATA_FILES.length + ": build it with scripts/nsx-android.mjs build");
        }
        File target = new File(root, "metadata");
        if (!target.exists() && !target.mkdirs()) {
            throw new IOException("Could not create " + target);
        }
        for (int i = 0; i < METADATA_FILES.length; i++) {
            try (OutputStream out = new FileOutputStream(new File(target, METADATA_FILES[i]))) {
                out.write(streams[i]);
            }
        }
        try (OutputStream out = new FileOutputStream(version)) {
            out.write(stamp.getBytes(StandardCharsets.UTF_8));
        }
        android.util.Log.i("NSExact", "metadata staged in " + (System.nanoTime() - began) / 1_000_000 + " ms");
    }

    private static String readAsset(Context context, String name) {
        try {
            return new String(readAll(context.getAssets().open(name)), StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new NativeScriptError("NativeScript could not read its asset " + name);
        }
    }

    private static byte[] readAll(InputStream stream) throws IOException {
        try (InputStream in = stream) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }

    private static native long nativeCreateVm();

    private static native String nativeEvaluate(int runtimeId, String source, String sourceUrl);

    private static native String nativeEvaluateBytecode(int runtimeId, byte[] bytecode, String sourceUrl);

    private static native String nativeEval(int runtimeId, byte[] bytecode);

    private static native String nativeEvalPoll(long id);

    private static native void nativeSetGlobal(int runtimeId, String name, Object value);
}
