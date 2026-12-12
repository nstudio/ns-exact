package org.nativescript.exact;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;

/**
 * Development bytecode: in a development build, the bundle's Hermes bytecode replaced while the app runs, from a
 * server beside Exact's development plan, and run again in the same VM.
 *
 * <p>Followed only when all three hold: the APK is a development build of Exact (meta-data
 * {@code dev.exact.development}, Exact's own stamp); the bundle was built for development
 * ({@code exact.app.NSExactBytecode.development()}, which {@code nsx-android.mjs build} writes); and Exact follows a
 * development plan ({@code EXACT_DEV_PLAN}), which only an adb launch through the shell-permission alias selects. The
 * bytecode is {@code nsx/native.hbc} under the plan's URL.
 *
 * <p>Protocol: {@code GET <url>?after=<SHA-256 hex of the bytecode last received>}. 200 answers bytecode; 204 or 304
 * answers that nothing newer exists, which a long-polling server says only after holding the request (about 30 s).
 */
final class DevBytecode {
    private static final String TAG = "NSExact";
    private static final String PATH = "nsx/native.hbc";
    private static final int CONNECT_MS = 2_000;
    private static final int READ_MS = 60_000;
    // A server that answers at once without holding must not make the loop spin.
    private static final long QUICK_UNCHANGED_MS = 250;
    private static final long ERROR_MS = 1_000;

    private final Host host;
    private final URL url;
    private final Handler main = new Handler(Looper.getMainLooper());
    // What runs in the VM, and what the server last sent (differs from it after bytecode that threw).
    private volatile String running;
    private String seen;

    private DevBytecode(Host host, URL url, String version) {
        this.host = host;
        this.url = url;
        this.running = version;
        this.seen = version;
    }

    /**
     * Starts following development bytecode when this build may, or logs why it may not when a development plan is
     * selected. Called once, on the main thread, after {@code bundle} first ran. Answers null when it follows, else why
     * {@link Host#eval} is refused.
     */
    static String start(Host host, Context context, byte[] bundle) {
        String plan = android.system.Os.getenv("EXACT_DEV_PLAN");
        URL url = null;
        try {
            if (plan != null && (plan.startsWith("http://") || plan.startsWith("https://"))) url = new URL(new URL(plan), PATH);
        } catch (IOException e) {
            url = null;
        }
        if (url == null) {
            return "eval runs only in a development build that follows development bytecode, from the development plan "
                    + "an adb launch of the app's DevLoop alias selects";
        }
        if (!developmentApk(context)) {
            host.logFirst("refused development bytecode: this is a production Exact build (dev.exact.development is "
                    + "not true), so the module runs only the bytecode built into it");
            return "eval is refused in a production Exact build (dev.exact.development is not true)";
        }
        if (!developmentBundle()) {
            host.logFirst("refused development bytecode: the module's bundle was built for production (nsx-android.mjs "
                    + "build --release, EXACT_UPDATE_TRUST=production or --bundle), so it runs only the bytecode built "
                    + "into it");
            return "eval is refused: the module's bundle was built for production";
        }
        DevBytecode dev = new DevBytecode(host, url, sha256(bundle));
        Thread thread = new Thread(dev::poll, "nsx-dev-bytecode");
        thread.setDaemon(true);
        thread.start();
        Log.i(TAG, "following development bytecode at " + url);
        return null;
    }

    private static boolean developmentApk(Context context) {
        try {
            ApplicationInfo info = context.getPackageManager()
                    .getApplicationInfo(context.getPackageName(), PackageManager.GET_META_DATA);
            Bundle meta = info.metaData;
            return meta != null && meta.getBoolean("dev.exact.development", false);
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private static boolean developmentBundle() {
        try {
            Object answer = Class.forName("exact.app.NSExactBytecode").getMethod("development").invoke(null);
            return Boolean.TRUE.equals(answer);
        } catch (ReflectiveOperationException | RuntimeException e) {
            return false;
        }
    }

    private void poll() {
        while (!Thread.currentThread().isInterrupted()) {
            long began = System.nanoTime();
            long wait;
            try {
                byte[] bytes = fetch(new URL(url + (url.getQuery() == null ? "?" : "&") + "after=" + seen));
                String version = bytes == null ? null : sha256(bytes);
                boolean changed = version != null && !version.equals(seen);
                if (changed) {
                    seen = version;
                    if (!version.equals(running)) run(bytes, version);
                }
                wait = !changed && (System.nanoTime() - began) / 1_000_000 < QUICK_UNCHANGED_MS ? QUICK_UNCHANGED_MS : 0;
            } catch (IOException | RuntimeException e) {
                wait = ERROR_MS;
            }
            if (wait > 0) {
                try {
                    Thread.sleep(wait);
                } catch (InterruptedException e) {
                    return;
                }
            }
        }
    }

    /** Runs {@code bytes} on the main thread and waits for it; bytecode that throws leaves the previous running. */
    private void run(byte[] bytes, String version) {
        FutureTask<Void> task = new FutureTask<>(() -> {
            try {
                host.reload(bytes);
                running = version;
            } catch (RuntimeException e) {
                host.logFirst("development bytecode threw; the previous version keeps running: " + e.getMessage());
            }
        }, null);
        main.post(task);
        try {
            task.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (ExecutionException e) {
            Log.e(TAG, "development bytecode did not run", e.getCause());
        }
    }

    /** The body of a 200, or null for 204 and 304; any other status is an IOException. */
    private static byte[] fetch(URL target) throws IOException {
        if ("https".equals(target.getProtocol())) {
            HttpURLConnection connection = (HttpURLConnection) target.openConnection();
            connection.setConnectTimeout(CONNECT_MS);
            connection.setReadTimeout(READ_MS);
            try {
                int status = connection.getResponseCode();
                if (status == 204 || status == 304) return null;
                if (status != 200) throw new IOException("HTTP " + status);
                try (InputStream in = connection.getInputStream()) {
                    return readAll(in, -1);
                }
            } finally {
                connection.disconnect();
            }
        }
        // http: over a socket of its own, since Android's cleartext policy (targetSdk 28+) refuses HttpURLConnection
        // to http: and governs only the platform's HTTP stacks.
        int port = target.getPort() < 0 ? 80 : target.getPort();
        String file = target.getFile().isEmpty() ? "/" : target.getFile();
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(target.getHost(), port), CONNECT_MS);
            socket.setSoTimeout(READ_MS);
            OutputStream out = socket.getOutputStream();
            out.write(("GET " + file + " HTTP/1.1\r\nHost: " + target.getHost() + ":" + port
                    + "\r\nAccept: application/octet-stream\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            InputStream in = new BufferedInputStream(socket.getInputStream());
            String[] statusLine = line(in).split(" ", 3);
            if (statusLine.length < 2 || !statusLine[0].startsWith("HTTP/1.")) throw new IOException("not HTTP");
            int status = Integer.parseInt(statusLine[1]);
            long length = -1;
            boolean chunked = false;
            for (String header = line(in); !header.isEmpty(); header = line(in)) {
                int colon = header.indexOf(':');
                if (colon < 0) continue;
                String name = header.substring(0, colon).trim(), value = header.substring(colon + 1).trim();
                if (name.equalsIgnoreCase("Content-Length")) length = Long.parseLong(value);
                else if (name.equalsIgnoreCase("Transfer-Encoding")) chunked = value.toLowerCase().contains("chunked");
            }
            if (status == 204 || status == 304) return null;
            if (status != 200) throw new IOException("HTTP " + status);
            if (!chunked) return readAll(in, length);
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            for (long size = chunkSize(in); size > 0; size = chunkSize(in)) {
                body.write(readAll(in, size));
                line(in);
            }
            return body.toByteArray();
        }
    }

    private static long chunkSize(InputStream in) throws IOException {
        String size = line(in);
        int extension = size.indexOf(';');
        return Long.parseLong((extension < 0 ? size : size.substring(0, extension)).trim(), 16);
    }

    /** One CRLF-ended line, without its end. */
    private static String line(InputStream in) throws IOException {
        ByteArrayOutputStream text = new ByteArrayOutputStream();
        for (int c = in.read(); c != '\n'; c = in.read()) {
            if (c < 0) throw new IOException("the response ended early");
            if (c != '\r') text.write(c);
            if (text.size() > 16 * 1024) throw new IOException("a header line is too long");
        }
        return text.toString("ISO-8859-1");
    }

    /** {@code length} bytes, or to the end when it is negative. */
    private static byte[] readAll(InputStream in, long length) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream(length > 0 ? (int) Math.min(length, 1 << 26) : 1 << 16);
        byte[] buffer = new byte[64 * 1024];
        long left = length;
        while (length < 0 || left > 0) {
            int read = in.read(buffer, 0, length < 0 ? buffer.length : (int) Math.min(buffer.length, left));
            if (read < 0) {
                if (length < 0) break;
                throw new IOException("the response ended early");
            }
            out.write(buffer, 0, read);
            left -= read;
        }
        return out.toByteArray();
    }

    static String sha256(byte[] bytes) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder hex = new StringBuilder(64);
            for (byte b : digest) hex.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
            return hex.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
