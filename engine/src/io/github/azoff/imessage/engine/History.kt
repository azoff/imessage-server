// Message history from Messages in iCloud. It's end-to-end encrypted: the
// device first joins the account's iCloud Keychain circle ("clique") with one
// trusted device's escrow bottle and that device's passcode, then pages through
// the account's CloudKit chat, attachment and message zones, as the OpenBubbles
// app's iCloud sync does (backend sync/CloudSync, app sync/CliqueJoin).
//
//   GET  /icloud/status                 joined?, import progress
//   GET  /icloud/devices                the trusted devices whose passcode can join
//   POST /icloud/join {device,passcode} join the keychain circle
//   POST /icloud/import {days?}         start (or resume) the import of the last `days` days
//                                       (HISTORY_DAYS, default 365; 0 = everything)
//   POST /icloud/attachment {record,guid,name}  fetch one attachment's file
//
// The import posts {type:"history", ...} batches to the server, which stores
// them without notifying anyone. Its cursors live in the session dir, so a
// restart resumes and a rerun only fetches what changed. Attachments arrive as
// metadata; their files are fetched the first time a client opens them.
//
// Never logged: the passcode, this device's keychain code, message content.
package io.github.azoff.imessage.engine

import com.localob.messaging.backend.rust.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom
import java.util.Base64

private const val APPLE_EPOCH_MS = 978_307_200_000L
private const val PAGE_COMPLETE = 3
private const val FLAG_FROM_ME = 4L
private const val BATCH = 200
private val UUID_RE = Regex("[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}")

/** Apple's CloudKit message times are nanoseconds since 2001-01-01; old records use seconds. */
fun appleTimeToMs(t: Long): Long = when {
    t <= 0 -> 0
    t < 10_000_000_000L -> APPLE_EPOCH_MS + t * 1000
    else -> APPLE_EPOCH_MS + t / 1_000_000
}

/** BlueBubbles' tapback names for Apple's associated message types 2000-2006 (3000-3006 remove them). */
fun tapbackName(type: Int): String? = when (type % 1000) {
    0 -> "love"; 1 -> "like"; 2 -> "dislike"; 3 -> "laugh"; 4 -> "emphasize"; 5 -> "question"; 6 -> "emoji"
    else -> null
}

/** p:<part>/<guid> or bp:<guid> -> (guid, part). */
fun associatedTarget(raw: String): Pair<String, Int> {
    val m = Regex("^p:(\\d+)/(.+)$").find(raw)
    if (m != null) return m.groupValues[2] to m.groupValues[1].toInt()
    return raw.removePrefix("bp:") to 0
}

class History(
    private val dataDir: File,
    private val attachmentsDir: File,
    private val scope: CoroutineScope,
    private val session: () -> SharedPushStateHandle,
    private val postOnce: (JSONObject) -> Unit,
    private val log: (String) -> Unit,
    private val defaultDays: Int,
) {
    /** Delivers one batch, retrying for about five minutes so a server restart doesn't stop the import. */
    private fun post(body: JSONObject) {
        var wait = 2_000L
        for (attempt in 1..10) {
            try {
                return postOnce(body)
            } catch (e: Exception) {
                if (attempt == 10) throw e
                log("history batch delivery failed (attempt $attempt): ${e.message}")
                Thread.sleep(wait)
                wait = minOf(wait * 2, 60_000L)
            }
        }
    }

    private val stateFile get() = File(dataDir, "icloud-import.json")
    private val chatsFile get() = File(dataDir, "icloud-chats.json")
    private val codeFile get() = File(dataDir, "keychain-code")

    @Volatile private var bottles: List<ViableBottle> = emptyList()
    @Volatile private var job: Job? = null
    @Volatile private var phase = "idle"
    @Volatile private var error: String? = null
    @Volatile private var counts = freshCounts()
    private fun freshCounts() = mutableMapOf("chats" to 0, "attachments" to 0, "messages" to 0, "skipped" to 0, "older" to 0)
    /** Why records were skipped: event (group photo, location share, ...), sticker (stickers and app updates on
     *  a message), empty (no text or attachment), tapback (an unsupported one), no-chat, error. */
    @Volatile private var skips = mutableMapOf<String, Int>()
    /** Messages without a chat record, by the shape of the id that keyed them (digits as 9, letters as a). */
    @Volatile private var unmatched = mutableMapOf<String, Int>()
    private fun shape(s: String) = s.replace(Regex("[0-9]"), "9").replace(Regex("[a-z]"), "a").replace(Regex("[A-Z]"), "A").take(48)
    private fun skip(reason: String): JSONObject? {
        skips[reason] = (skips[reason] ?: 0) + 1
        counts["skipped"] = counts.getValue("skipped") + 1
        return null
    }

    private fun saved(): JSONObject = runCatching { JSONObject(stateFile.readText()) }.getOrDefault(JSONObject())
    private fun save(st: JSONObject) {
        val tmp = File(dataDir, "icloud-import.json.tmp")
        tmp.writeText(st.toString())
        check(tmp.renameTo(stateFile)) { "could not save the import cursor" }
    }

    private suspend fun joined(): Boolean = runCatching { isInClique(session()) }.getOrDefault(false)

    suspend fun status(): JSONObject {
        val st = saved()
        return JSONObject()
            .put("joined", joined())
            .put("running", job?.isActive == true)
            .put("phase", if (job?.isActive == true) phase else if (st.optBoolean("complete")) "complete" else phase)
            .put("counts", JSONObject(counts.toMap()))
            .put("skipped", JSONObject(skips.toMap()))
            .put("unmatchedChatIds", JSONObject(unmatched.entries.sortedByDescending { it.value }.take(15).associate { it.key to it.value }))
            .put("days", st.optInt("days", defaultDays))
            .put("lastRun", st.optLong("finishedAt").takeIf { it > 0 } ?: JSONObject.NULL)
            .put("error", error ?: JSONObject.NULL)
    }

    suspend fun devices(): JSONObject {
        if (joined()) return JSONObject().put("joined", true).put("devices", JSONArray())
        bottles.forEach { runCatching { it.destroy() } }
        bottles = getBottles(session())
        val list = bottles.mapIndexed { i, b ->
            JSONObject().put("id", i).put("name", b.deviceName).put("model", b.modelClass)
                .put("passcodeLength", b.numericLength.toLong())
        }
        log("iCloud Keychain: ${list.size} trusted device(s) can approve this one")
        return JSONObject().put("joined", false).put("devices", JSONArray(list))
    }

    /** This device's own escrow code: generated once, kept in the session dir, as the app keeps it in its prefs. */
    private fun deviceCode(): String {
        if (codeFile.exists()) return codeFile.readText().trim()
        val code = SecureRandom().nextInt(1_000_000).toString().padStart(6, '0')
        codeFile.writeText(code)
        runCatching { Files.setPosixFilePermissions(codeFile.toPath(), PosixFilePermissions.fromString("rw-------")) }
        return code
    }

    suspend fun join(device: Int, passcode: String): JSONObject {
        if (joined()) return status()
        val bottle = bottles.getOrNull(device) ?: throw HttpError(409, "list the devices first")
        require(passcode.isNotEmpty()) { "the passcode is required" }
        try {
            joinCliqueWithBottle(session(), bottle.escrow, passcode, deviceCode())
        } catch (e: Exception) {
            log("iCloud Keychain join failed: ${e.javaClass.simpleName}")
            throw HttpError(400, "Apple didn't accept that passcode for ${bottle.deviceName}. Use the device's current " +
                "passcode; each wrong try counts against Apple's limit for this device.")
        }
        log("joined iCloud Keychain")
        bottles.forEach { runCatching { it.destroy() } }
        bottles = emptyList()
        return status()
    }

    /** After a restart, an import that was under way carries on from its cursors. */
    fun resumeIfUnfinished() {
        val st = saved()
        if (st.has("chatToken") && !st.optBoolean("complete")) {
            log("resuming the unfinished history import")
            start(null)
        }
    }

    fun start(days: Int?): JSONObject {
        if (job?.isActive == true) return JSONObject().put("running", true)
        require(days == null || days >= 0) { "days is 0 (everything) or more" }
        error = null
        counts = freshCounts()
        skips = mutableMapOf()
        unmatched = mutableMapOf()
        job = scope.launch {
            try {
                if (!joined()) error("join iCloud Keychain first")
                run(days)
            } catch (e: Exception) {
                error = e.message ?: e.javaClass.simpleName
                phase = "failed"
                log("history import failed: $error")
            }
        }
        return JSONObject().put("running", true)
    }

    /** Apple rate-limits CloudKit; back off and retry like the app does (6 tries, 10 s rising to 30 s). */
    private suspend fun <T> cloud(what: String, call: suspend () -> T): T {
        var wait = 10_000L
        var last: Exception? = null
        repeat(6) { attempt ->
            try {
                return call()
            } catch (e: Exception) {
                last = e
                log("$what failed (attempt ${attempt + 1}): ${e.message}")
                delay(wait)
                wait = minOf(wait * 2, 30_000L)
            }
        }
        throw IllegalStateException("$what: ${last?.message}")
    }

    private fun token(st: JSONObject, key: String): ByteArray? =
        st.optString(key).ifEmpty { null }?.let { Base64.getDecoder().decode(it) }

    private suspend fun run(requestedDays: Int?) {
        val days = requestedDays ?: saved().optInt("days", defaultDays)
        val st = saved().put("complete", false).put("days", days)
        // Format 2: before it, group messages were filed under one-to-one chats (the chat index lacked
        // group UUIDs). Re-key the index, have the server drop what was imported, and refetch messages.
        if (st.optInt("format", 1) < 2) {
            log("history import: re-indexing chats and re-importing messages (format 2)")
            st.remove("chatToken"); st.remove("messageToken")
            chatsFile.delete()
            post(JSONObject().put("type", "history").put("resetImported", true))
            st.put("format", 2)
        }
        // Format 3: chats without a usable record became the self-chat or were dropped, and a rename could
        // name a one-to-one chat. Refetch messages (the chat index stands) after the server drops imports.
        if (st.optInt("format", 1) < 3) {
            log("history import: re-importing messages (format 3)")
            st.remove("messageToken")
            if (st.optInt("format", 1) == 2) post(JSONObject().put("type", "history").put("resetImported", true))
            st.put("format", 3)
        }
        // Formats 4 and 5: messages whose chat id matches no record fall back to their own group id, and
        // any non-address id stands for a group. Only previously skipped messages change, and inserts are
        // idempotent, so nothing is dropped first.
        if (st.optInt("format", 1) < 5) {
            log("history import: re-reading messages for ones without a chat record (format 5)")
            st.remove("messageToken")
            st.put("format", 5)
        }
        save(st)
        val chats = loadChats()
        val cutoff = if (days > 0) System.currentTimeMillis() - days * 86_400_000L else 0L
        // The server drops imported messages that have fallen outside the window.
        if (cutoff > 0) post(JSONObject().put("type", "history").put("pruneBefore", cutoff))

        phase = "chats"
        pages("chats", { syncCloudChats(session(), it) }, { p -> p.token to p.state }, st, "chatToken") { p ->
            p.items.forEach { (_, v) ->
                val c: Any? = v
                if (c is CloudChat) {
                    // Messages name their chat by identifier (one-to-one, chatNNN) or, for groups, by the
                    // group's UUID, so the chat is findable under each.
                    val j = chatJson(c)
                    for (key in listOf(c.chatIdentifier, c.groupId, c.originalGroupId)) if (key.isNotBlank()) chats[key] = j
                    counts["chats"] = counts.getValue("chats") + 1
                }
            }
            saveChats(chats)
        }

        phase = "attachments"
        pages("attachments", { syncCloudAttachments(session(), it) }, { p -> p.token to p.state }, st, "attachmentToken") { p ->
            val batch = JSONArray()
            p.items.forEach { (record, v) ->
                val a: Any? = v
                if (a is CloudAttachment && (cutoff == 0L || a.meta.createdDate <= 0 || appleTimeToMs(a.meta.createdDate) >= cutoff)) {
                    val m = a.meta
                    batch.put(JSONObject().put("guid", m.guid).put("record", record)
                        .put("name", File(m.transferName ?: m.filename ?: "attachment").name)
                        .put("mime", m.mimeType ?: JSONObject.NULL).put("uti", m.uti ?: JSONObject.NULL)
                        .put("size", m.totalBytes).put("outgoing", m.isOutgoing))
                }
            }
            for (chunk in batch.chunks()) post(JSONObject().put("type", "history").put("attachments", chunk))
            counts["attachments"] = counts.getValue("attachments") + batch.length()
        }

        phase = "messages"
        pages("messages", { syncCloudMessages(session(), it) }, { p -> p.token to p.state }, st, "messageToken") { p ->
            val batch = JSONArray()
            p.items.forEach { (_, v) ->
                val m: Any? = v
                if (m is CloudMessage) {
                    if (cutoff > 0 && appleTimeToMs(m.time) < cutoff) {
                        counts["older"] = counts.getValue("older") + 1
                    } else {
                        val ev = try { messageEvent(m, chats) } catch (e: Exception) { skip("error") }
                        if (ev != null) batch.put(ev)
                    }
                }
            }
            for (chunk in batch.chunks()) post(JSONObject().put("type", "history").put("messages", chunk))
            counts["messages"] = counts.getValue("messages") + batch.length()
        }

        save(st.put("complete", true).put("finishedAt", System.currentTimeMillis()))
        phase = "complete"
        log("history import complete: ${counts["chats"]} chat(s), ${counts["messages"]} message(s), " +
            "${counts["attachments"]} attachment(s), ${counts["skipped"]} skipped $skips, ${counts["older"]} older than $days day(s)")
    }

    /** Pages one zone from its saved cursor to the end, saving the cursor after each page is delivered. */
    private suspend fun <P> pages(
        what: String, fetch: suspend (ByteArray?) -> P, meta: (P) -> Pair<ByteArray, Int>,
        st: JSONObject, key: String, apply: (P) -> Unit,
    ) {
        var tok = token(st, key)
        while (true) {
            val page = cloud("fetching a page of $what") { fetch(tok) }
            apply(page)
            val (next, state) = meta(page)
            val same = tok != null && next.contentEquals(tok)
            tok = next
            save(st.put(key, Base64.getEncoder().encodeToString(next)))
            if (state == PAGE_COMPLETE || same) return
        }
    }

    private fun JSONArray.chunks(): List<JSONArray> =
        (0 until length() step BATCH).map { s -> JSONArray().also { c -> for (i in s until minOf(s + BATCH, length())) c.put(get(i)) } }

    // ── Records -> server events ────────────────────────────────────────────

    private fun chatJson(c: CloudChat): JSONObject = JSONObject()
        .put("participants", JSONArray(c.participants.map { it.uri }))
        .put("groupId", c.groupId.ifBlank { null } ?: JSONObject.NULL)
        .put("name", c.displayName?.ifBlank { null } ?: JSONObject.NULL)
        .put("group", c.style == 43L)
        .put("me", c.lastAddressedHandle.ifBlank { null } ?: JSONObject.NULL)

    private fun loadChats(): MutableMap<String, JSONObject> {
        val out = mutableMapOf<String, JSONObject>()
        runCatching { JSONObject(chatsFile.readText()) }.getOrNull()?.let { j -> j.keys().forEach { out[it] = j.getJSONObject(it) } }
        return out
    }

    private fun saveChats(chats: Map<String, JSONObject>) {
        val tmp = File(dataDir, "icloud-chats.json.tmp")
        tmp.writeText(JSONObject(chats).toString())
        check(tmp.renameTo(chatsFile)) { "could not save the chat index" }
    }

    /** One CloudKit message as the event the live path would have produced, or null to skip it. */
    private fun messageEvent(m: CloudMessage, chats: Map<String, JSONObject>): JSONObject? {
        // chatId is "<service>;<-|+>;<chat identifier>", the chat record's chatIdentifier.
        val ident0 = m.chatId.split(";").getOrNull(2)?.ifBlank { null } ?: m.chatId
        val isAddress = { s: String -> s.contains("@") || Regex("^\\+?[0-9]{3,15}$").matches(s) }
        // A message also names its group in proto4: the fallback when its chat id matches no record.
        val ownGroup = (m.message as? CloudMessageBody.Message)?.proto4?.groupId?.ifBlank { null }
        val byId = chats[ident0] ?: chats[m.chatId]
        val ident = when {
            byId != null || isAddress(ident0) -> ident0
            ownGroup != null -> ownGroup
            else -> ident0
        }
        val chat = byId ?: chats[ident]
        val fromMe = m.flags and FLAG_FROM_ME != 0L
        val looksLikeAddress = isAddress(ident)
        val members = chat?.optJSONArray("participants")?.takeIf { it.length() > 0 }
        // A group whose chat record is gone (or lists nobody) is still that group: keyed by its id, with
        // the members its messages reveal. It never becomes a one-to-one chat or the self-chat.
        val orphanGroup = members == null && !looksLikeAddress
        if (orphanGroup && ident.isBlank()) {
            unmatched["(no chat id)"] = (unmatched["(no chat id)"] ?: 0) + 1
            return skip("no-chat")
        }
        if (orphanGroup) { val k = "orphan group id " + shape(ident); unmatched[k] = (unmatched[k] ?: 0) + 1 }
        val participants = members ?: when {
            orphanGroup -> if (fromMe || m.sender.isBlank()) JSONArray() else JSONArray().put(m.sender)
            else -> JSONArray().put(ident)
        }
        val groupId = chat?.optString("groupId")?.ifBlank { null } ?: if (orphanGroup) ident else null
        val ts = appleTimeToMs(m.time)
        val base = JSONObject()
            .put("guid", m.guid)
            .put("history", true)
            .put("sender", if (fromMe) (chat?.optString("me")?.ifBlank { null } ?: m.destinationCallerId) else m.sender)
            .put("fromMe", fromMe)
            .put("participants", participants)
            .put("groupId", groupId ?: JSONObject.NULL)
            .put("groupName", chat?.opt("name") ?: JSONObject.NULL)
            .put("group", orphanGroup || chat?.optBoolean("group") == true)
            .put("chatIdentifier", ident) // the self-chat is keyed by the handle its record names
            .put("timestamp", ts)
        return when (val body = m.message) {
            is CloudMessageBody.Message -> {
                val p = body.proto
                p.dateDelivered?.let { base.put("deliveredAt", appleTimeToMs(it.toLong())) }
                p.dateRead?.let { base.put("readAt", appleTimeToMs(it.toLong())) }
                val assocType = p.associatedMessageType?.toInt() ?: 0
                val assoc = p.associatedMessageGuid
                if (assoc != null && assocType in 2000..3999) {
                    val name = tapbackName(assocType) ?: return skip("tapback")
                    val (target, part) = associatedTarget(assoc)
                    return base.put("type", "react").put("target", target).put("targetPart", part)
                        .put("reaction", if (name == "emoji") body.proto4?.associatedMessageEmoji ?: return skip("tapback") else name)
                        .put("enable", assocType < 3000)
                }
                if (assoc != null && assocType != 0) return skip("sticker") // stickers and app updates on another message
                val rich = p.attributedBody?.let { runCatching { decodeAttributedBody(it) }.getOrNull() }
                val text = (p.text ?: rich?.text ?: "").replace("￼", "").trim()
                val atts = JSONArray()
                rich?.runs?.mapNotNull { it.attachmentGuid }?.distinct()?.forEach { atts.put(JSONObject().put("guid", it)) }
                if (text.isEmpty() && atts.length() == 0 && p.subject.isNullOrEmpty()) return skip("empty")
                val reply = body.proto2?.reply?.let { r -> UUID_RE.findAll(r).lastOrNull()?.value }
                base.put("type", "message").put("text", text).put("subject", p.subject ?: JSONObject.NULL)
                    .put("effect", p.effect ?: JSONObject.NULL).put("replyGuid", reply ?: JSONObject.NULL)
                    .put("attachments", atts)
            }
            is CloudMessageBody.TitleChange -> base.put("type", "rename").put("name", body.proto.groupTitle ?: "")
            else -> skip("event")
        }
    }

    // ── Attachment files, on demand ─────────────────────────────────────────

    suspend fun attachment(b: JSONObject): JSONObject {
        val guid = b.getString("guid")
        require(UUID_RE.matches(guid) || Regex("^[A-Za-z0-9_-]{1,80}$").matches(guid)) { "bad attachment guid" }
        val name = File(b.optString("name").ifBlank { "attachment" }).name
        val file = File(File(attachmentsDir, guid).apply { mkdirs() }, name)
        if (!file.exists()) {
            cloud("downloading an attachment") { downloadCloudAttachments(session(), mapOf(b.getString("record") to file.path)) }
        }
        check(file.exists()) { "iCloud returned no file for that attachment" }
        return JSONObject().put("path", file.path).put("size", file.length())
    }
}
