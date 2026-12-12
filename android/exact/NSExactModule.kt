// The app's own exact.app.Module and exact.app.Modules, implemented by its modules/android/native.ts on NativeScript.
// scripts/nsx-android.mjs writes this file into the app's modules/android with the view tags app.json "modules" lists.
//
// Exact makes the module with each session, before first pixel, so NativeScript starts only at the module's first
// call, later or view. The VM lives on the main thread: `call`, which Exact makes on the session's thread, runs there
// while the session waits. The main thread itself waits for the session's thread at times (after the first frame,
// Back, an accessibility action), so a call made then cannot run until one of them gives up: it is refused instead.
package exact.app

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.SizeF
import android.view.Choreographer
import android.view.View
import dev.exact.canvas.ExactModule
import dev.exact.canvas.ExactReply
import dev.exact.canvas.NativeModule
import dev.exact.canvas.NativeModules
import dev.exact.canvas.NativeViewSizing
import org.json.JSONObject
import org.json.JSONTokener
import org.nativescript.exact.Host
import java.util.IdentityHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class Module : ExactModule() {
    internal companion object {
        const val TAG = "NSExact"
        val TAGS = listOf<String>(__TAGS__)

        // Longer than any turn Exact's data source budgets for a call; past it the session stops waiting, and the
        // call's answer, when it comes, is dropped.
        const val CALL_WAIT_MS = 2_000L

        // Longer than Exact's own timed waits on the main thread (a touch's 5 ms, the cold draw's 14 ms), so a main
        // thread parked this long is waiting for the calling thread.
        const val PARKED_MS = 50L
        private const val POLL_MS = 2L
        private const val RETRIES = 3
        private const val RELOAD = "nsx:reload"

        @Volatile var current: Module? = null
    }

    private val main = Handler(Looper.getMainLooper())
    private var client = 0
    private var startError: String? = null
    private var nextToken = 1
    private val replies = HashMap<Int, ExactReply>()
    private val emitters = HashMap<Int, (String, String) -> Unit>()
    private val views = IdentityHashMap<View, Int>()
    private val sizings = HashMap<Int, NativeViewSizing>()
    private val sizes = HashMap<Int, SizeF>()
    private val waits = HashSet<Int>()
    private val tickers = HashMap<Int, Choreographer.FrameCallback>()
    private val refusals = AtomicInteger()

    init {
        current = this
    }

    private fun bundle(): ByteArray = try {
        Class.forName("exact.app.NSExactBytecode").getMethod("bytes").invoke(null) as ByteArray
    } catch (e: ClassNotFoundException) {
        throw IllegalStateException("the app has no NativeScript bundle: run scripts/nsx-android.mjs build <app>", e)
    }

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
            client = Host.attach(context.application, bundle(), ::metadata, "app", context.agent, seam)
        } catch (e: Throwable) {
            startError = e.message ?: e.javaClass.name
            Log.e(TAG, "app: NativeScript did not start: $startError")
            return null
        }
        Log.i(TAG, "app: NativeScript attached in ${(System.nanoTime() - began) / 1_000_000} ms")
        return Host.get()
    }

    private fun running(): Host = started() ?: throw IllegalStateException("NativeScript did not start: $startError")

    override fun call(request: JSONObject): JSONObject {
        val mainThread = Looper.getMainLooper().thread
        if (Thread.currentThread() === mainThread) return callHere(request)
        val done = CountDownLatch(1)
        // Whoever takes it first decides: the main thread runs the call, or the caller gives it up and it never runs.
        val taken = AtomicBoolean()
        var answer: JSONObject? = null
        var failure: Throwable? = null
        main.post {
            if (!taken.compareAndSet(false, true)) return@post
            try { answer = callHere(request) } catch (e: Throwable) { failure = e } finally { done.countDown() }
        }
        val began = System.nanoTime()
        var parkedSince = 0L
        while (!done.await(POLL_MS, TimeUnit.MILLISECONDS)) {
            val now = System.nanoTime()
            parkedSince = if (!parked(mainThread)) 0L else if (parkedSince == 0L) now else parkedSince
            if (parkedSince != 0L && now - parkedSince >= PARKED_MS * 1_000_000 && taken.compareAndSet(false, true)) {
                // Exact fails a resource whose answer threw and never asks it again by itself: answers that watch
                // nsx:reload are asked again once the main thread is free, a few times at most until a call runs.
                if (refusals.incrementAndGet() <= RETRIES) main.post { if (client != 0) context.changed(RELOAD) }
                throw IllegalStateException(
                    "native.call can't run now: Android's main thread, where NativeScript runs, is waiting for the " +
                        "thread making this call (Exact's first frame, Back, an accessibility action). An answer " +
                        "that watches nsx:reload is asked again; one asked for then can await native.later instead, " +
                        "which never makes Exact's thread wait"
                )
            }
            if (now - began >= CALL_WAIT_MS * 1_000_000) {
                taken.set(true)
                throw IllegalStateException("native.call waited $CALL_WAIT_MS ms for the main thread")
            }
        }
        refusals.set(0)
        failure?.let { throw it }
        return answer!!
    }

    private fun parked(thread: Thread) = when (thread.state) {
        Thread.State.WAITING, Thread.State.TIMED_WAITING, Thread.State.BLOCKED -> true
        else -> false
    }

    private fun callHere(request: JSONObject): JSONObject {
        val text = running().seam("call", client, Host.quote(request.toString()))
        return when (val value = JSONTokener(text).nextValue()) {
            is JSONObject -> value
            else -> JSONObject().put("exact:answer", value)
        }
    }

    override fun later(request: JSONObject, reply: ExactReply) {
        val host = started() ?: return reply.fail("NativeScript did not start: $startError")
        val token = nextToken++
        replies[token] = reply
        try {
            host.seam("later", client, Host.quote(request.toString()), token.toString())
        } catch (e: RuntimeException) {
            replies.remove(token)?.fail(e.message ?: e.javaClass.name)
        }
    }

    override fun destroy() {
        tickers.values.forEach(Choreographer.getInstance()::removeFrameCallback)
        tickers.clear()
        waits.clear()
        if (client != 0) Host.get().detach(client)
        client = 0
        if (current === this) current = null
    }

    internal fun createView(tag: String, context: Context, props: JSONObject): View {
        val host = running()
        val token = nextToken++
        val made = host.createView(client, token, tag, props.toString(), context)
        val view = made as? View ?: run {
            host.seam("viewDestroy", client, token.toString())
            throw IllegalStateException("<$tag> answered ${made?.javaClass?.name}, not an android.view.View")
        }
        views[view] = token
        return view
    }

    internal fun updateView(view: View, props: JSONObject) {
        val token = views[view] ?: return
        Host.get().seam("viewSetProps", client, token.toString(), Host.quote(props.toString()))
    }

    internal fun bindEvents(view: View, emit: (String, String) -> Unit) {
        views[view]?.let { emitters[it] = emit }
    }

    internal fun bindSizing(view: View, events: NativeViewSizing) {
        val token = views[view] ?: return
        sizings[token] = events
        sizes.remove(token)?.let { events.intrinsicSize(it) }
    }

    internal fun destroyView(view: View) {
        val token = views.remove(view) ?: return
        emitters.remove(token)
        sizings.remove(token)
        sizes.remove(token)
        if (client != 0) Host.get().seam("viewDestroy", client, token.toString())
    }

    // What the module's JS asks of Exact (bridge/runtime.ts's __nsxHost, through Host).
    private val seam = object : Host.Client {
        override fun log(line: String) {
            Log.i(TAG, "[app] $line")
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

        // ExactModuleContext.after cannot be cancelled, so a cancelled wait is only forgotten.
        override fun after(token: Int, ms: Double) {
            waits.add(token)
            context.after(ms) {
                main.post { if (waits.remove(token) && client != 0) Host.get().seam("fireAfter", client, token.toString()) }
            }
        }

        override fun cancelAfter(token: Int) {
            waits.remove(token)
        }

        override fun reply(token: Int, status: Int, body: String) {
            val reply = replies.remove(token) ?: return
            if (status != 200) return reply.fail(body)
            when (val value = JSONTokener(body).nextValue()) {
                is JSONObject -> reply.send(value)
                else -> reply.send(JSONObject().put("exact:answer", value))
            }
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

/** The views modules/android/native.ts makes, under the tags app.json "modules" lists. */
class Modules : NativeModules {
    override val modules: Map<String, NativeModule> = Module.TAGS.associateWith(::NSExactView)
}

private class NSExactView(private val tag: String) : NativeModule {
    private fun module() = Module.current ?: throw IllegalStateException("exact.app.Module is not running")

    override fun create(context: Context, props: JSONObject): View = module().createView(tag, context, props)

    override fun update(view: View, props: JSONObject) = module().updateView(view, props)

    override fun events(view: View, emit: (String, String) -> Unit) = module().bindEvents(view, emit)

    override fun sizing(view: View, events: NativeViewSizing) = module().bindSizing(view, events)

    override fun destroy(view: View) {
        Module.current?.destroyView(view)
    }
}
