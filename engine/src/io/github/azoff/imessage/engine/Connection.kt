// The push connection to Apple, as the backend's own log tells it: the bindings expose no
// connection state. The backend reconnects by itself, forever, at most 30 seconds apart, and
// logs every failed try as an error. A drop that heals is routine; only one that doesn't is
// worth reporting, so the launcher keeps those lines off stderr (Dockerfile; they stay in the
// log file) and the health check fails once an outage has lasted DOWN_AFTER_MS.
package io.github.azoff.imessage.engine

import kotlinx.coroutines.delay
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.file.Files
import java.nio.file.attribute.BasicFileAttributes

/** New complete lines of a log that gets renamed and recreated: the old file is read to its end first. */
class LogTail(private val file: File) {
    private var open: RandomAccessFile? = null
    private var key: Any? = null
    private val partial = ByteArrayOutputStream()

    init {
        // on start, only what comes next
        if (file.exists()) reopen()?.let { it.seek(it.length()) }
    }

    private fun currentKey(): Any? =
        runCatching { Files.readAttributes(file.toPath(), BasicFileAttributes::class.java).fileKey() }.getOrNull()

    private fun reopen(): RandomAccessFile? {
        open?.close()
        partial.reset()
        key = currentKey()
        open = if (key == null) null else RandomAccessFile(file, "r")
        return open
    }

    fun lines(each: (String) -> Unit) {
        val replaced = currentKey().let { it != null && it != key }
        open?.let { drain(it, each) }
        if (replaced) reopen()?.let { drain(it, each) }
    }

    private fun drain(f: RandomAccessFile, each: (String) -> Unit) {
        if (f.length() < f.filePointer) f.seek(0) // truncated
        val buf = ByteArray(1 shl 16)
        while (true) {
            val n = f.read(buf)
            if (n <= 0) return
            var from = 0
            for (i in 0 until n) if (buf[i] == '\n'.code.toByte()) {
                partial.write(buf, from, i - from)
                each(partial.toString(Charsets.UTF_8))
                partial.reset()
                from = i + 1
            }
            partial.write(buf, from, n - from)
        }
    }
}

class Connection(logFile: File, private val log: (String) -> Unit, private val now: () -> Long = System::currentTimeMillis) {
    private val tail = LogTail(logFile)
    private var downSince = 0L
    private var lastError = ""
    private var reported = false

    suspend fun watch() {
        while (true) {
            runCatching { poll() }.onFailure { log("connection watch: ${it.message}") }
            delay(5_000)
        }
    }

    @Synchronized fun poll() {
        tail.lines { line ->
            val failed = FAILED.find(line)
            if (failed != null) {
                if (downSince == 0L) {
                    downSince = now()
                    log("lost the connection to Apple; reconnecting")
                }
                lastError = failed.groupValues[1].take(200)
            } else if (CONNECTED.containsMatchIn(line)) up()
        }
        if (!reported && isDown()) {
            reported = true
            log("still not connected to Apple after ${(now() - downSince) / 1000}s: $lastError")
        }
    }

    /** Connected again: the backend said so, or a push just arrived. */
    @Synchronized fun up() {
        if (downSince == 0L) return
        log("reconnected to Apple after ${(now() - downSince) / 1000}s")
        downSince = 0L
        reported = false
    }

    private fun isDown() = downSince != 0L && now() - downSince >= DOWN_AFTER_MS

    @Synchronized fun status(): JSONObject = JSONObject().put("down", isDown()).apply {
        if (downSince != 0L) put("since", downSince).put("error", lastError)
    }

    companion object {
        /** The health check then takes three tries, 30 seconds apart, so a report comes about 5 minutes in. */
        const val DOWN_AFTER_MS = 4 * 60_000L
        // log lines read: [time] LEVEL [/path/rustpush/src/aps.rs:line] text. Keep in step with the launcher's filter.
        private val FAILED = Regex("""^\[[^]]+] ERROR \[[^]]*/aps\.rs:\d+] """ +
            """((?:failed to connect|Send timed out, forcing reload|Failed to read message from APS|Failed to write to socket).*)""")
        private val CONNECTED = Regex("""^\[[^]]+] DEBUG \[[^]]*/util\.rs:\d+] Resource APS: (?:generated|refreshed|done)$""")
    }
}
