package org.nativescript.exact;

import android.content.Context;
import android.os.Looper;

import java.util.ArrayList;
import java.util.Map;
import java.util.TreeMap;
import java.util.function.Supplier;

/**
 * The embedder's half of ns-exact's module seam on Android: {@code globalThis.__nsxHost}, which bridge/runtime.ts
 * calls with a client number first, routed here to the {@link Client} that attached it. A client is one Exact
 * extension (a package's adapter) and its JS module; all share the one VM and the one bundle.
 *
 * <p>JS reaches this class through the metadata the AAR carries for its own classes, so its public method names and
 * signatures are the JS-facing contract with runtime.ts and must stay as they are. Main thread only.
 */
public final class Host {
    /** What one attached client does for its module's JS. */
    public interface Client {
        void log(String line);

        void changed(String topic);

        double now();

        void frames(int token, boolean start);

        void after(int token, double ms);

        void cancelAfter(int token);

        void reply(int token, int status, String body);

        void event(int view, int kind, String text);

        void act(int element, String action, String text);

        int diag(int kind, String name, double value, String text);
    }

    private static Host instance;

    private final NativeScript ns;
    private final Context application;
    // In attach order: the first is the one development bytecode's notices go to.
    private final Map<Integer, Client> clients = new TreeMap<>();
    private int nextClient = 1;
    private boolean followed;
    // Why eval is refused; null while development bytecode is followed.
    private String evalRefusal = "eval runs only once NativeScript has started";
    private Object held;
    private Context viewContext;

    private Host(NativeScript ns, Context application) {
        this.ns = ns;
        this.application = application;
    }

    /**
     * Starts NativeScript on first use, with {@code metadata} as {@link NativeScript#start} takes it, runs
     * {@code bundle} once (its runtime.ts reads {@code __nsxHost} as it loads), then attaches {@code client} to the
     * bundle's definition of {@code module}. Returns the client number.
     */
    public static synchronized int attach(Context context, byte[] bundle, Supplier<byte[][]> metadata, String module,
                                          boolean agent, Client client) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            throw new IllegalStateException("ns-exact attaches on the main thread");
        }
        if (instance == null) {
            NativeScript ns = NativeScript.start(context, metadata);
            Host host = new Host(ns, context.getApplicationContext());
            ns.setGlobal("__nsxHost", host);
            ns.evaluateBytecode(bundle, "native.bundle.js");
            instance = host;
        }
        int id = instance.nextClient++;
        instance.clients.put(id, client);
        try {
            instance.ns.evaluate("__nsx.attach(" + id + ", " + quote(module) + ", " + agent + ")", "attach.js");
        } catch (RuntimeException e) {
            instance.clients.remove(id);
            throw e;
        }
        if (!instance.followed) {
            instance.followed = true;
            instance.evalRefusal = DevBytecode.start(instance, context.getApplicationContext(), bundle);
        }
        return id;
    }

    /**
     * Runs Hermes bytecode (compile it with the pinned hermesc and -emit-async-break-check) in the module's VM as one
     * turn, microtasks drained, for a development tool such as ns-edge's companion. Answers JSON:
     * {@code {"value":…}}, the completion value as JSON.stringify gives it (undefined is null); {@code {"error":"…"}},
     * the message and stack; or {@code {"pending":<n>}} for a thenable that has not settled within the turn, which
     * {@link #evalPoll} then answers. Only while development bytecode is followed ({@link DevBytecode}: a development
     * APK, a development bundle and a development plan); otherwise {@code {"error":…}}. Main thread only.
     */
    public static synchronized String eval(byte[] bytecode) {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("eval runs on the main thread");
        if (instance == null) return error("NativeScript is not running: no module has attached yet");
        if (instance.evalRefusal != null) return error(instance.evalRefusal);
        return instance.ns.eval(bytecode);
    }

    /**
     * A pending eval's {@code {"value":…}} or {@code {"error":"…"}}, once; null while it is pending;
     * {@code {"error":…}} for an id it does not know. At most the 64 latest pending evals are kept. Main thread only.
     */
    public static synchronized String evalPoll(long id) {
        if (Looper.myLooper() != Looper.getMainLooper()) throw new IllegalStateException("evalPoll runs on the main thread");
        if (instance == null) return error("no such eval: " + id);
        return NativeScript.evalPoll(id);
    }

    private static String error(String message) {
        return "{\"error\":" + quote(message) + "}";
    }

    public static Host get() {
        if (instance == null) throw new IllegalStateException("no ns-exact client has attached");
        return instance;
    }

    public NativeScript nativeScript() {
        return ns;
    }

    /** {@code __nsx.<method>(client, ...args)}, each argument already a JS expression; returns String(result). */
    public String seam(String method, int client, String... args) {
        StringBuilder call = new StringBuilder("__nsx.").append(method).append('(').append(client);
        for (String arg : args) call.append(", ").append(arg);
        return ns.evaluate(call.append(')').toString(), method + ".js");
    }

    /**
     * Makes view {@code view} with JS's factory for {@code tag}, under {@code context} (what {@code viewContext()}
     * answers in JS while the factory runs), and returns the Java object the factory answered.
     */
    public Object createView(int client, int view, String tag, String propsJson, Context context) {
        viewContext = context;
        held = null;
        try {
            ns.evaluate("__nsxHost.hold(__nsx.viewCreate(" + client + ", " + view + ", " + quote(tag) + ", "
                    + quote(propsJson) + "))", "viewCreate.js");
            return held;
        } finally {
            held = null;
            viewContext = null;
        }
    }

    public void detach(int client) {
        try {
            seam("detach", client);
        } finally {
            clients.remove(client);
        }
    }

    /**
     * Runs development bytecode in the VM the bundle runs in, then tells each client, so answers that watch
     * {@code nsx:reload} ask again. A JS exception arrives as {@link NativeScriptError}, before any client hears.
     */
    void reload(byte[] bytecode) {
        ns.evaluateBytecode(bytecode, "native.hbc");
        for (Client c : new ArrayList<>(clients.values())) {
            c.log("reloaded native.ts");
            c.changed("nsx:reload");
        }
    }

    /** A line in the first attached client's log. */
    void logFirst(String line) {
        Client first = clients.isEmpty() ? null : clients.values().iterator().next();
        if (first != null) first.log(line);
        else android.util.Log.i("NSExact", line);
    }

    /** A JS string literal for {@code text}. */
    public static String quote(String text) {
        return org.json.JSONObject.quote(text);
    }

    // What JS calls.

    public void hold(Object value) {
        held = value;
    }

    public Context viewContext() {
        return viewContext;
    }

    public Context appContext() {
        return application;
    }

    public void log(int client, String line) {
        Client c = clients.get(client);
        if (c != null) c.log(line);
        else android.util.Log.i("NSExact", line);
    }

    public void changed(int client, String topic) {
        Client c = clients.get(client);
        if (c != null) c.changed(topic);
    }

    public double now(int client) {
        Client c = clients.get(client);
        return c != null ? c.now() : android.os.SystemClock.uptimeMillis();
    }

    public void frames(int client, int token, boolean start) {
        Client c = clients.get(client);
        if (c != null) c.frames(token, start);
    }

    public void after(int client, int token, double ms) {
        Client c = clients.get(client);
        if (c != null) c.after(token, ms);
    }

    public void cancelAfter(int client, int token) {
        Client c = clients.get(client);
        if (c != null) c.cancelAfter(token);
    }

    public void reply(int client, int token, int status, String body) {
        Client c = clients.get(client);
        if (c != null) c.reply(token, status, body);
    }

    public void event(int client, int view, int kind, String text) {
        Client c = clients.get(client);
        if (c != null) c.event(view, kind, text);
    }

    public void act(int client, int element, String action, String text) {
        Client c = clients.get(client);
        if (c != null) c.act(element, action, text);
    }

    public int diag(int client, int kind, String name, double value, String text) {
        Client c = clients.get(client);
        return c != null ? c.diag(kind, name, value, text) : 0;
    }
}
