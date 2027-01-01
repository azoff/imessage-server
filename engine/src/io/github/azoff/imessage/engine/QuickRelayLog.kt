// Optional diagnostic (QUICKRELAY_LOG=1): quickrelay-log saves the QuickRelay messages the backend
// can't read, as private files in DATA_DIR/quickrelay. They may hold location data or keys: never log them.
package io.github.azoff.imessage.engine

import com.sun.jna.NativeLibrary
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest

private const val LIB = "/opt/openbubbles/lib"
/** librust_bridge.so of OpenBubbles v2.0.0+210: the only build the hook's addresses fit. */
private const val BRIDGE_SHA256 = "c5abf1c9a21b7bb0a75c09d3e2916b77110610c68e6d9b220c98923515cc2bfc"

/** Call after the backend has loaded and before its session starts. Never throws: the engine runs without it. */
fun installQuickRelayLog(dataDir: File, log: (String) -> Unit) {
    val mode = System.getenv("QUICKRELAY_LOG")?.trim().orEmpty()
    if (mode != "1" && mode != "selftest") return
    try {
        val digest = MessageDigest.getInstance("SHA-256")
        File("$LIB/librust_bridge.so").inputStream().use { s ->
            val buf = ByteArray(1 shl 16)
            while (true) { val n = s.read(buf); if (n < 0) break; digest.update(buf, 0, n) }
        }
        if (digest.digest().joinToString("") { "%02x".format(it) } != BRIDGE_SHA256) {
            return log("quickrelay log: off, this is not the backend build it was made for")
        }
        val dir = File(dataDir, "quickrelay").apply { mkdirs() }
        Files.setPosixFilePermissions(dir.toPath(), PosixFilePermissions.fromString("rwx------"))
        val lib = NativeLibrary.getInstance("$LIB/libquickrelay_log.so")
        val code = lib.getFunction("quickrelay_install").invokeInt(arrayOf<Any>(dir.path))
        log(if (code == 0) "quickrelay log: on" else "quickrelay log: off, could not install (code $code)")
        if (code == 0 && mode == "selftest") {
            log("quickrelay log: selftest ${if (lib.getFunction("quickrelay_selftest").invokeInt(emptyArray()) == 0) "passed" else "FAILED"}")
        }
    } catch (e: Throwable) {
        log("quickrelay log: off, $e")
    }
}
