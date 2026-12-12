package org.nativescript.exact.evalprobe;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.util.Base64;
import android.util.Log;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Starts the app, waits for NativeScript to attach (the test taps the button that starts it), then runs each
 * {@code -e eval.<name> <base64 bytecode>} through Host.eval on the main thread, polling Host.evalPoll while one is
 * pending, and answers each as {@code eval.<name>} in the instrumentation's result.
 *
 * <p>Host is the app's class, found through the app's class loader: this APK carries no runtime of its own.
 */
public final class EvalProbe extends Instrumentation {
    private static final String TAG = "NSExactEval";
    private static final long ATTACH_MS = 60_000, PENDING_MS = 10_000;

    private Bundle arguments;

    @Override
    public void onCreate(Bundle arguments) {
        this.arguments = arguments;
        start();
    }

    @Override
    public void onStart() {
        Bundle results = new Bundle();
        try {
            Intent launch = new Intent(Intent.ACTION_MAIN)
                    .setClassName(getTargetContext().getPackageName(), "dev.exact.app.MainActivity")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getTargetContext().startActivity(launch);
            Class<?> host = getTargetContext().getClassLoader().loadClass("org.nativescript.exact.Host");
            Method get = host.getMethod("get"), eval = host.getMethod("eval", byte[].class),
                    poll = host.getMethod("evalPoll", long.class);
            long deadline = System.currentTimeMillis() + ATTACH_MS;
            while (!onMain(() -> { get.invoke(null); return "attached"; }).equals("attached")) {
                if (System.currentTimeMillis() > deadline) throw new IllegalStateException("NativeScript never attached");
                Thread.sleep(250);
            }
            List<String> names = new ArrayList<>();
            for (String key : arguments.keySet()) if (key.startsWith("eval.")) names.add(key);
            Collections.sort(names);
            for (String name : names) {
                byte[] code = Base64.decode(arguments.getString(name), Base64.DEFAULT);
                String answer = onMain(() -> (String) eval.invoke(null, (Object) code));
                Log.i(TAG, name + " -> " + answer);
                java.util.regex.Matcher pending = java.util.regex.Pattern.compile("^\\{\"pending\":(\\d+)\\}$").matcher(answer);
                if (pending.matches()) {
                    long id = Long.parseLong(pending.group(1));
                    long until = System.currentTimeMillis() + PENDING_MS;
                    String settled = null;
                    while (settled == null && System.currentTimeMillis() < until) {
                        Thread.sleep(50);
                        settled = onMain(() -> (String) poll.invoke(null, id));
                    }
                    results.putString(name + ".pending", answer);
                    answer = settled == null ? "(still pending)" : settled;
                    results.putString(name + ".again", onMain(() -> String.valueOf(poll.invoke(null, id))));
                    Log.i(TAG, name + " polled -> " + answer);
                }
                results.putString(name, answer);
            }
            finish(Activity.RESULT_OK, results);
        } catch (Throwable e) {
            Log.e(TAG, "eval probe failed", e);
            results.putString("failure", String.valueOf(e));
            finish(Activity.RESULT_CANCELED, results);
        }
    }

    private interface Call {
        String run() throws Exception;
    }

    /** {@code call} on the main thread; an exception it throws answers as its text. */
    private String onMain(Call call) {
        String[] out = new String[1];
        runOnMainSync(() -> {
            try {
                out[0] = call.run();
            } catch (Exception e) {
                Throwable cause = e instanceof java.lang.reflect.InvocationTargetException ? e.getCause() : e;
                out[0] = "threw " + cause;
            }
        });
        return out[0];
    }
}
