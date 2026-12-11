package org.nativescript.exact.runtimetest;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.widget.LinearLayout;

import org.nativescript.exact.NativeScript;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

public class MainActivity extends Activity {
    private static final String TAG = "NSExactTest";

    private NativeScript ns;
    private int failures;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(48, 160, 48, 48);
        setContentView(root);

        long started = System.nanoTime();
        ns = NativeScript.start(this, this::metadata);
        Log.i(TAG, "started in " + (System.nanoTime() - started) / 1_000_000 + " ms");

        check("java.lang.String", "new java.lang.String(\"x\").length()", "1");

        ns.setGlobal("ctx", this);
        ns.setGlobal("root", root);
        check("TextView", "const t = new android.widget.TextView(ctx); t.setText(\"hi\"); "
                + "t.setTextSize(48); root.addView(t); t.getText().toString()", "hi");

        check("a guest cannot end the process", "typeof __exit", "undefined");

        Log.i(TAG, "metadata: androidx " + ns.evaluate("typeof androidx === 'object' ? Object.getOwnPropertyNames(androidx).join() : typeof androidx")
                + "; com " + ns.evaluate("Object.getOwnPropertyNames(com).join()")
                + "; org " + ns.evaluate("Object.getOwnPropertyNames(org).join()"));

        check("engine", "__engineVariant + ' ' + typeof eval + ' ' + eval('6 * 7')", "HERMES function 42");

        check("microtask after evaluate", "globalThis.order = []; Promise.resolve().then(() => order.push('micro')); "
                + "order.push('sync'); order.join()", "sync");
        check("microtask drained", "order.join()", "sync,micro");

        check("JS implements a Java interface",
                "globalThis.clicked = 0; "
                        + "const b = new android.widget.Button(ctx); b.setText('JS listener'); root.addView(b); "
                        + "b.setOnClickListener(new android.view.View.OnClickListener({ onClick(v) { clicked++; } })); "
                        + "b.performClick(); b.performClick(); clicked", "2");

        check("JS extends a Java class",
                "const R = java.lang.Object.extend({ toString() { return 'extended'; } }); new R().toString()",
                "extended");

        try {
            ns.evaluate("throw new TypeError('boom')", "throws.js");
            fail("JS exception", "no exception");
        } catch (RuntimeException e) {
            pass("JS exception", e.getClass().getSimpleName() + ": " + firstLine(e.getMessage()));
        }

        try {
            String result = ns.evaluateBytecode(readAsset("bytecode.hbc"), "bytecode.js");
            expect("bytecode", result, "bytecode: 1,4,9 HERMES");
        } catch (Exception e) {
            fail("bytecode", e.toString());
        }

        bench("100k static Java calls", "(() => { let s = 0; for (let i = 0; i < 100000; i++) s += java.lang.Math.abs(-i); return s; })()");
        bench("100k instance Java calls", "(() => { const sb = new java.lang.StringBuilder(); for (let i = 0; i < 100000; i++) sb.length(); return sb.length(); })()");
        bench("1M JS loop", "(() => { let t = 0; for (let i = 0; i < 1000000; i++) t += i; return t; })()");

        // A Java callback that runs later, on the main Looper, outside any evaluate: does a microtask it queues run
        // before the next evaluate drains the queue?
        ns.evaluate("globalThis.later = 'not run'; new android.os.Handler(android.os.Looper.getMainLooper()).post("
                + "new java.lang.Runnable({ run() { later = 'ran'; Promise.resolve().then(() => later = 'ran+micro'); } }))");
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            // evaluate drains after it reads `later`, so this sees what the callback alone left behind.
            check("microtask from a Java callback", "later", "ran+micro");
            Log.i(TAG, failures == 0 ? "ALL PASS" : failures + " FAILED");
        }, 500);
    }

    private void bench(String name, String source) {
        ns.evaluate(source, name + ".js");
        long best = Long.MAX_VALUE;
        for (int i = 0; i < 5; i++) {
            long began = System.nanoTime();
            ns.evaluate(source, name + ".js");
            best = Math.min(best, System.nanoTime() - began);
        }
        Log.i(TAG, "BENCH " + name + ": " + best / 1_000 + " us");
    }

    private void check(String name, String source, String expected) {
        try {
            expect(name, ns.evaluate(source, name + ".js"), expected);
        } catch (RuntimeException e) {
            fail(name, e.toString());
        }
    }

    private void expect(String name, String actual, String expected) {
        if (expected.equals(actual)) {
            pass(name, actual);
        } else {
            fail(name, "expected '" + expected + "', got '" + actual + "'");
        }
    }

    private void pass(String name, String detail) {
        Log.i(TAG, "PASS " + name + ": " + detail);
    }

    private void fail(String name, String detail) {
        failures++;
        Log.e(TAG, "FAIL " + name + ": " + detail);
    }

    private static String firstLine(String s) {
        int nl = s == null ? -1 : s.indexOf('\n');
        return nl < 0 ? String.valueOf(s) : s.substring(0, nl);
    }

    /** The metadata this app's build generates into its assets (build.gradle.kts, GenerateMetadata). */
    private byte[][] metadata() {
        byte[][] streams = new byte[NativeScript.METADATA_FILES.length][];
        try {
            for (int i = 0; i < streams.length; i++) streams[i] = readAsset("nativescript-metadata/" + NativeScript.METADATA_FILES[i]);
        } catch (IOException e) {
            throw new IllegalStateException("no metadata in this APK's assets", e);
        }
        return streams;
    }

    private byte[] readAsset(String name) throws IOException {
        try (InputStream in = getAssets().open(name)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) out.write(buffer, 0, read);
            return out.toByteArray();
        }
    }
}
