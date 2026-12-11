// An ExactExtension implemented by the package's android/native.ts on NativeScript. `nsx-android.mjs package` writes
// this file into the package with its class and package names filled in.
//
// NativeScript starts at the first call or view, never with the session: Exact makes the extension lazily too, and
// nothing here runs before first pixel. Every method is on the main thread, as Exact calls them.
package nsexact.deviceprobe

import android.content.Context
import android.util.Log
import android.util.SizeF
import android.view.Choreographer
import android.view.View
import dev.exact.canvas.ExactExtension
import dev.exact.canvas.ExtensionContext
import dev.exact.canvas.NativeViewSizing
import org.json.JSONObject
import org.nativescript.exact.Host
import java.util.IdentityHashMap

class DeviceProbePackage(context: ExtensionContext) : ExactExtension(context) {
    private companion object {
        const val MODULE = "@ns-exact/device-probe"
        const val TAG = "NSExact"
    }

    private var client = 0
    private var startError: String? = null
    private var nextToken = 1
    private val replies = HashMap<Int, (JSONObject) -> Unit>()
    private val emitters = HashMap<Int, (String, String) -> Unit>()
    private val views = IdentityHashMap<View, Int>()
    private val sizings = HashMap<Int, NativeViewSizing>()
    private val sizes = HashMap<Int, SizeF>()
    private val waits = HashMap<Int, () -> Unit>()
    private val tickers = HashMap<Int, Choreographer.FrameCallback>()

    private fun failure(message: String?, name: String = "OperationError") =
        JSONObject().put("error", name).put("message", message ?: name)

    /** The app's bundle, which scripts/nsx-android.mjs writes into its modules/android. */
    private fun bundle(): ByteArray = try {
        Class.forName("exact.app.NSExactBytecode").getMethod("bytes").invoke(null) as ByteArray
    } catch (e: ClassNotFoundException) {
        throw IllegalStateException("the app has no NativeScript bundle: run scripts/nsx-android.mjs build <app>", e)
    }

    /** What JS can name, which scripts/nsx-android.mjs describes beside the bundle. */
    @Suppress("UNCHECKED_CAST")
    private fun metadata(): Array<ByteArray> = try {
        Class.forName("exact.app.NSExactMetadata").getMethod("streams").invoke(null) as Array<ByteArray>
    } catch (e: ClassNotFoundException) {
        throw IllegalStateException("the app has no NativeScript metadata: run scripts/nsx-android.mjs build <app>", e)
    }

    private fun started(): Host? {
        if (client != 0) return Host.get()
        if (startError != null) return null
        val began = System.nanoTime()
        try {
            client = Host.attach(context.application, bundle(), ::metadata, MODULE, context.agent, seam)
        } catch (e: Throwable) {
            startError = e.message ?: e.javaClass.name
            Log.e(TAG, "$MODULE: NativeScript did not start: $startError")
            return null
        }
        Log.i(TAG, "$MODULE: NativeScript attached in ${(System.nanoTime() - began) / 1_000_000} ms")
        return Host.get()
    }

    override fun later(name: String, args: JSONObject, reply: (JSONObject) -> Unit) {
        val host = started() ?: return reply(failure(startError, "NotSupportedError"))
        val token = nextToken++
        replies[token] = reply
        val request = JSONObject().put("name", name).put("args", args).toString()
        try {
            host.seam("later", client, Host.quote(request), token.toString())
        } catch (e: RuntimeException) {
            replies.remove(token)?.invoke(failure(e.message))
        }
    }

    override fun view(tag: String, session: String, id: String, context: Context, props: JSONObject,
                      emit: (String, String) -> Unit): View {
        val host = started() ?: throw IllegalStateException("$MODULE: NativeScript did not start: $startError")
        val token = nextToken++
        emitters[token] = emit
        val made = try {
            host.createView(client, token, tag, props.toString(), context)
        } catch (e: RuntimeException) {
            emitters.remove(token)
            throw e
        }
        val view = made as? View ?: run {
            emitters.remove(token)
            host.seam("viewDestroy", client, token.toString())
            throw IllegalStateException("$MODULE's <$tag> answered ${made?.javaClass?.name}, not an android.view.View")
        }
        views[view] = token
        return view
    }

    override fun update(view: View, props: JSONObject) {
        val token = views[view] ?: return
        Host.get().seam("viewSetProps", client, token.toString(), Host.quote(props.toString()))
    }

    override fun sizing(view: View, events: NativeViewSizing) {
        val token = views[view] ?: return
        sizings[token] = events
        sizes.remove(token)?.let { events.intrinsicSize(it) }
    }

    override fun destroyView(view: View) {
        val token = views.remove(view) ?: return
        emitters.remove(token)
        sizings.remove(token)
        sizes.remove(token)
        Host.get().seam("viewDestroy", client, token.toString())
    }

    // What the module's JS asks of Exact (bridge/runtime.ts's __nsxHost, through Host).
    private val seam = object : Host.Client {
        override fun log(line: String) {
            Log.i(TAG, "[$MODULE] $line")
        }

        override fun changed(topic: String) {
            context.changed(topic)
        }

        override fun now(): Double = context.now()

        override fun frames(token: Int, start: Boolean) {
            val choreographer = Choreographer.getInstance()
            if (!start) {
                tickers.remove(token)?.let(choreographer::removeFrameCallback)
                return
            }
            var seq = 0
            val tick = object : Choreographer.FrameCallback {
                override fun doFrame(frameTimeNanos: Long) {
                    if (tickers[token] !== this) return
                    choreographer.postFrameCallback(this)
                    Host.get().seam("tick", client, token.toString(), context.now().toString(), (seq++).toString())
                }
            }
            tickers[token] = tick
            choreographer.postFrameCallback(tick)
        }

        override fun after(token: Int, ms: Double) {
            waits[token] = context.after(ms) {
                if (waits.remove(token) != null) Host.get().seam("fireAfter", client, token.toString())
            }
        }

        override fun cancelAfter(token: Int) {
            waits.remove(token)?.invoke()
        }

        override fun reply(token: Int, status: Int, body: String) {
            val reply = replies.remove(token) ?: return
            reply(if (status == 200) JSONObject(body) else failure(body))
        }

        override fun event(view: Int, kind: Int, text: String) {
            when (kind) {
                9 -> {
                    val (width, height) = text.split(',').map { it.toFloat() }
                    val size = SizeF(width, height)
                    sizings[view]?.intrinsicSize(size) ?: sizes.put(view, size)
                }
                else -> {
                    val name = when (kind) { 0 -> "press"; 1 -> "change"; 7 -> "load"; 8 -> "message"; else -> return }
                    emitters[view]?.invoke(name, text)
                }
            }
        }

        // Hatches (element actions) and development diagnostics are Apple-only for now.
        override fun act(element: Int, action: String, text: String) {}

        override fun diag(kind: Int, name: String, value: Double, text: String): Int = 0
    }
}
