// Optional diagnostic (PUSH_LOG=1): everything Apple pushes to this device, read or not, a file pair per
// UTC day in DATA_DIR/pushes, gzipped once the day is over and deleted after KEEP_DAYS:
//   DAY.push.jsonl  each push as it arrived (push-log, a hook in the backend); iMessage bodies still encrypted
//   DAY.log.jsonl   the backend's own log lines for decrypted messages, warnings and errors; of a text
//                   message (iMessage, or SMS relayed by an iPhone) only that it was decrypted, not what it says
// They hold private messages, locations and keys: owner-only files, and never log their contents.
package io.github.azoff.imessage.engine

import com.sun.jna.NativeLibrary
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardOpenOption.APPEND
import java.nio.file.StandardOpenOption.CREATE
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.zip.GZIPOutputStream

object PushLog {
    const val KEEP_DAYS = 30L
    const val MAX_BYTES = 2L shl 30 // the oldest days go first
    private const val LIB = "/opt/openbubbles/lib"
    /** librust_bridge.so of OpenBubbles v2.0.0+210: the only build the hook's addresses fit. */
    private const val BRIDGE_SHA256 = "c5abf1c9a21b7bb0a75c09d3e2916b77110610c68e6d9b220c98923515cc2bfc"
    private val STAMP = Regex("""^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d+) \+00:00] (\w+) """)
    private val TEXT_MESSAGE = Regex("""^.*?] ID got message com\.apple\.(?:madrid|private\.alloy\.sms)(?![\w.])""")
    private val FILE = Regex("""^(\d{4}-\d\d-\d\d)\.(?:push|log)\.jsonl(?:\.gz)?$""")

    /** Call after the backend has loaded and before it connects. Never throws: the engine runs without it. */
    fun start(dataDir: File, scope: CoroutineScope, log: (String) -> Unit) {
        val mode = System.getenv("PUSH_LOG")?.trim().orEmpty()
        if (mode != "1" && mode != "selftest") return
        try {
            val dir = File(dataDir, "pushes").apply { mkdirs() }
            Files.setPosixFilePermissions(dir.toPath(), PosixFilePermissions.fromString("rwx------"))
            val tail = LogTail(File(dataDir, "logs/java_rCURRENT.log"))
            scope.launch(Dispatchers.IO) {
                while (true) {
                    runCatching { copyLog(tail, dir) }.onFailure { log("push log: ${it.javaClass.simpleName}") }
                    delay(1_000)
                }
            }
            scope.launch(Dispatchers.IO) {
                while (true) {
                    runCatching { tidy(dir, LocalDate.now(ZoneOffset.UTC)) }.onFailure { log("push log cleanup: $it") }
                    delay(3_600_000)
                }
            }
            if (sha256(File("$LIB/librust_bridge.so")) != BRIDGE_SHA256) {
                return log("push log: decrypted messages only, this is not the backend build the hook was made for")
            }
            val lib = NativeLibrary.getInstance("$LIB/libpush_log.so")
            val code = lib.getFunction("push_log_install").invokeInt(arrayOf<Any>(dir.path))
            log(if (code == 0) "push log: on" else "push log: decrypted messages only, the hook could not install (code $code)")
            if (code == 0 && mode == "selftest") {
                log("push log: selftest ${if (lib.getFunction("push_log_selftest").invokeInt(emptyArray()) == 0) "passed" else "FAILED"}")
            }
        } catch (e: Throwable) {
            log("push log: off, $e")
        }
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { s ->
            val buf = ByteArray(1 shl 16)
            while (true) { val n = s.read(buf); if (n < 0) break; digest.update(buf, 0, n) }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun ownerOnly(file: File): File = file.apply {
        if (!exists()) Files.createFile(toPath(), PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
    }

    private fun copyLog(tail: LogTail, dir: File) {
        val days = mutableMapOf<String, StringBuilder>()
        tail.lines { line ->
            val m = STAMP.find(line) ?: return@lines
            val (day, time, level) = m.destructured
            if (level != "WARN" && level != "ERROR" && !line.contains("] ID got message ")) return@lines
            val rest = line.substring(m.value.length)
            val kept = TEXT_MESSAGE.find(rest)?.let { "${it.value} (not kept)" } ?: rest
            days.getOrPut(day) { StringBuilder() }.append(JSONObject()
                .put("at", Instant.parse("${day}T${time}Z").toEpochMilli()).put("level", level).put("line", kept)).append('\n')
        }
        for ((day, text) in days) Files.writeString(ownerOnly(File(dir, "$day.log.jsonl")).toPath(), text, CREATE, APPEND)
    }

    internal fun tidy(dir: File, today: LocalDate) {
        fun day(f: File) = FILE.find(f.name)?.let { LocalDate.parse(it.groupValues[1]) }
        for (f in dir.listFiles().orEmpty()) {
            if (f.name.endsWith(".tmp")) { f.delete(); continue }
            val d = day(f) ?: continue
            if (d < today.minusDays(KEEP_DAYS)) f.delete()
            // the day before yesterday and older: nothing writes to those any more
            else if (d < today.minusDays(1) && f.name.endsWith(".jsonl")) {
                val tmp = ownerOnly(File(dir, "${f.name}.tmp"))
                GZIPOutputStream(tmp.outputStream()).use { out -> f.inputStream().use { it.copyTo(out) } }
                check(tmp.renameTo(File(dir, "${f.name}.gz"))) { "could not rename ${tmp.name}" }
                f.delete()
            }
        }
        val files = dir.listFiles().orEmpty().filter { day(it) != null }.sortedBy { it.name }
        var total = files.sumOf { it.length() }
        for (f in files) {
            if (total <= MAX_BYTES || day(f)!! >= today) break
            total -= f.length()
            f.delete()
        }
    }
}
