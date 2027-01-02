// imessage-engine: one registered iMessage device, headless. It hosts the
// OpenBubbles 2.0.0+236 desktop backend (the release's backend-jvm.jar uniffi
// bindings over librust_bridge.so) and drives it the way the app's own setup
// screens do. imessage-server is its only client:
//
//   server -> engine  (this file's HTTP API, :3021, the private imessage network)
//     GET  /status                         state, handles, phone step, detail
//     POST /phone/gateway {mccmnc}         the SMS gateway + the REG-REQ text to send
//     POST /phone {response}               Apple's REG-RESP text -> phone number user
//     POST /phone/skip                     sign in with the Apple ID's handles only
//     POST /login {username,password}      start the Apple ID sign-in
//     POST /login/2fa {code}               the 6-digit code
//     POST /send /react /edit /unsend /typing /read /validate
//     POST /facetime/call /facetime/answer /facetime/leave /facetime/decline
//     GET  /findmy/devices /findmy/friends, POST .../refresh
//     GET  /icloud/status /icloud/devices    Messages in iCloud (History.kt)
//     POST /rename
//     POST /icloud/join /icloud/import /icloud/attachment /attachment/fetch
//   engine -> server  POST {SERVER_EVENTS_URL} per inbound event; the journal
//                     entry is acked only after a 2xx, so nothing is lost.
//
// Never logged: the Apple ID password, 2FA codes, the relay code, serials.
// Phone numbers appear only as their last two digits; handles only as a count.
package io.github.azoff.imessage.engine

import com.localob.messaging.backend.rust.*
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.InetSocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.security.MessageDigest
import java.time.Duration
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.coroutines.cancellation.CancellationException
import kotlin.system.exitProcess

private fun env(name: String, default: String? = null): String =
    System.getenv(name)?.takeIf { it.isNotBlank() } ?: default ?: error("$name is not set")

private fun log(msg: String) = System.err.println("[engine] $msg")

/**
 * The X-Beeper-Access-Token the OpenBubbles app sends to any registration relay
 * (2.0.0+236, HwInpPage). The app's public built-in value.
 */
/** An attachment listed as bigger than this is fetched after its message instead of before. */
private const val INLINE_DOWNLOAD_MAX = 10L * 1024 * 1024

private const val APP_RELAY_TOKEN = "5c175851953ecaf5209185d897591badb6c3e712"

class Config(
    val dataDir: File = File(env("DATA_DIR", "/data/session")),
    val attachmentsDir: File = File(env("ATTACHMENTS_DIR", "/attachments")),
    /**
     * The registration relay (Beeper's registration-relay protocol) that the iPhone running
     * Validation Relay connects to: https, or http on a private network (relay-proxy). It must
     * answer the commands Validation Relay ignores (activate, sign-data) with an immediate 401,
     * as Beeper's hosted relay and relay-proxy do, or the backend waits on them and the relay
     * drops the iPhone (README, "Relay"). Only used at sign-in: the registration saves it (host
     * in session/hw_info.plist), and every later validation-data fetch uses the saved one.
     */
    val relayHost: String = env("RELAY_HOST").trimEnd('/'),
    val relayCode: String = env("RELAY_CODE"),
    val relayToken: String = env("RELAY_TOKEN", APP_RELAY_TOKEN),
    val eventsUrl: String = env("SERVER_EVENTS_URL", "http://imessage-server:1235/engine/event"),
    val token: String = env("IMESSAGE_ENGINE_TOKEN"),
    val port: Int = env("PORT", "3021").toInt(),
    /** How far back the iCloud history import reaches, in days; 0 imports everything. */
    val historyDays: Int = env("HISTORY_DAYS", "365").toInt(),
) {
    /** Written once startSession succeeds; from then on only restoreSession runs, never a new registration. */
    val signedInMarker get() = File(dataDir, "signed-in")
    /** Present while a first sign-in is under way, so a restart mid-setup simply starts it over. */
    val signingInMarker get() = File(dataDir, "signing-in")
    /** The marker's name before 0.1.0; renamed on start. */
    val legacySignedInMarker get() = File(dataDir, "nuc-signed-in")
    init {
        require(relayHost.startsWith("https://") || relayHost.startsWith("http://")) { "RELAY_HOST must be an http(s):// relay URL" }
        require(token.length >= 24) { "IMESSAGE_ENGINE_TOKEN must be 24+ characters" }
    }
}

class HttpError(val status: Int, msg: String) : Exception(msg)

fun uri(address: String): String = when {
    address.startsWith("tel:") || address.startsWith("mailto:") -> address
    address.contains("@") -> "mailto:${address.lowercase()}"
    else -> "tel:$address"
}

fun plain(address: String): String = address.removePrefix("tel:").removePrefix("mailto:")

/** BlueBubbles tapback names <-> rustpush reactions. Anything else is an emoji tapback. */
fun reactionOf(name: String): Reaction = when (name) {
    "love", "heart" -> Reaction.Heart
    "like" -> Reaction.Like
    "dislike" -> Reaction.Dislike
    "laugh" -> Reaction.Laugh
    "emphasize" -> Reaction.Emphasize
    "question" -> Reaction.Question
    else -> Reaction.Emoji(name)
}

fun reactionName(r: Reaction): String = when (r) {
    is Reaction.Heart -> "love"
    is Reaction.Like -> "like"
    is Reaction.Dislike -> "dislike"
    is Reaction.Laugh -> "laugh"
    is Reaction.Emphasize -> "emphasize"
    is Reaction.Question -> "question"
    is Reaction.Emoji -> r.v1
    else -> "love"
}

class Engine(private val cfg: Config) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build()

    @Volatile var state = "starting"; private set
    @Volatile var detail: String? = null; private set
    @Volatile var handles: List<String> = emptyList(); private set
    @Volatile private var session: SharedPushStateHandle? = null

    // Focus status (StatusKit): contacts who share it send this account keys, and once subscribed their
    // changes arrive as push events. Address -> whether their notifications get through right now.
    private val focus = ConcurrentHashMap<String, Boolean>()
    private val focusWanted = ConcurrentHashMap<String, Long>() // uri -> last asked; the subscription covers these

    // Setup-time objects, alive only between activation and startSession.
    private var path = cfg.dataDir.path
    private var config: JoinedOsConfig? = null
    private var identity: NgmIdentity? = null
    private var conn: ApsConnection? = null
    private var phoneUser: IdsUser? = null
    @Volatile var phoneRequest: String? = null; private set
    @Volatile var phoneGateway: String? = null; private set

    private val logins = Channel<Pair<String, String>>(Channel.CONFLATED)
    private val codes = Channel<String>(Channel.CONFLATED)
    private val phoneDone = Channel<Unit>(Channel.CONFLATED)

    private lateinit var pipeline: EventPipeline
    private val connection by lazy { Connection(File(cfg.dataDir, "logs/java_rCURRENT.log"), ::log) }

    /** Messages in iCloud: keychain join and history import (History.kt). */
    val history = History(cfg.dataDir, cfg.attachmentsDir, scope, ::live, ::postEvent, ::log, cfg.historyDays)

    // FaceTime: sessions we handed a join link for, so the browser's request to join is approved.
    private val linkedSessions = ConcurrentHashMap<String, Long>()
    private var findMyPhone: FindMyPhoneClientHandle? = null
    private var findMyFriends: FindMyFriendsClientHandle? = null

    private fun set(next: String, why: String? = null) {
        state = next
        detail = why
        log("state $next${why?.let { ": $it" } ?: ""}")
        val body = JSONObject().put("type", "state").put("state", next).put("handles", JSONArray(handles))
        why?.let { body.put("detail", it) }
        scope.launch { runCatching { postEvent(body) } }
    }

    fun status(): JSONObject = JSONObject()
        .put("state", state)
        .put("handles", JSONArray(handles))
        .put("connection", connection.status())
        .apply { detail?.let { put("detail", it) } }
        .put("phone", JSONObject().apply {
            phoneRequest?.let { put("request", it) }
            phoneGateway?.let { put("gateway", it) }
            put("registered", phoneUser != null || handles.any { it.startsWith("tel:") })
        })

    private fun postEvent(body: JSONObject) {
        val req = HttpRequest.newBuilder(URI.create(cfg.eventsUrl))
            .timeout(Duration.ofSeconds(20))
            .header("Content-Type", "application/json")
            .header("X-Engine-Token", cfg.token)
            .POST(HttpRequest.BodyPublishers.ofString(body.toString()))
            .build()
        val status = http.send(req, HttpResponse.BodyHandlers.discarding()).statusCode()
        check(status in 200..299) { "server event: HTTP $status" }
    }

    // ── Session ──────────────────────────────────────────────────────────────

    suspend fun run() {
        try {
            cfg.dataDir.mkdirs()
            scope.launch { connection.watch() }
            doFirstTimeInit(path)
            PushLog.start(cfg.dataDir, scope, ::log)
            setupSoftwareKeystore(path)
            pipeline = EventPipeline(File(cfg.dataDir, "journal").path)
            pipeline.setReceiver(object : MessageReceiver {
                override fun onMessage(id: String, event: PushEvent) {
                    connection.up()
                    scope.launch { onEvent(id, event) }
                }
            })
            if (!cfg.signedInMarker.exists() && cfg.legacySignedInMarker.exists()) {
                check(cfg.legacySignedInMarker.renameTo(cfg.signedInMarker)) { "could not rename the legacy signed-in marker" }
            }
            val s = when {
                cfg.signedInMarker.exists() -> restore()
                // A registered device's files without the marker: signing in again would replace
                // this device's identity, so stop rather than guess.
                !cfg.signingInMarker.exists() && listOf("id.plist", "account.plist").any { File(cfg.dataDir, it).exists() } ->
                    error("the session dir holds a previous sign-in but no signed-in marker. If that sign-in " +
                        "finished, restore the marker; if it didn't, stop the engine and move the session dir aside")
                else -> signIn()
            }
            session = s
            handles = getHandles(s)
            log("signed in with ${handles.size} handle(s)")
            set("ready")
            history.resumeIfUnfinished()
            scope.launch(Dispatchers.IO) { watchUnreadableFaceTime() }
        } catch (e: Throwable) {
            log("session failed: $e")
            set("error", e.message ?: e.javaClass.simpleName)
        }
    }

    /** A saved session reconnects; it never falls back to signing in again (that would be a new device). */
    private suspend fun restore(): SharedPushStateHandle {
        set("restoring")
        var wait = 5_000L
        var last: Exception? = null
        repeat(6) { attempt ->
            try {
                return restoreSession(path, pipeline) ?: error("the session dir holds no saved session")
            } catch (e: Exception) {
                last = e
                log("restore attempt ${attempt + 1} failed: ${e.message}")
                delay(wait)
                wait = minOf(wait * 2, 120_000L)
            }
        }
        throw IllegalStateException("restoring the saved session failed: ${last?.message}. " +
            "To sign in from scratch (a new device), stop imessage-engine and move its session dir aside")
    }

    private fun bridge(command: String): HttpResponse<String> {
        check(command == "get-version-info" || command == "get-validation-data") { "the engine never sends $command" }
        val req = HttpRequest.newBuilder(URI.create("${cfg.relayHost}/api/v1/bridge/$command"))
            .timeout(Duration.ofSeconds(30))
            .header("Authorization", "Bearer ${cfg.relayCode}")
            .header("X-Beeper-Access-Token", cfg.relayToken)
            .POST(HttpRequest.BodyPublishers.noBody())
            .build()
        return http.send(req, HttpResponse.BodyHandlers.ofString())
    }

    /** The device config, as the app's relay-code screen builds it for an iPhone relay. */
    private suspend fun relayConfig(): JoinedOsConfig {
        val res = bridge("get-version-info")
        check(res.statusCode() != 404) { "the relay iPhone is not connected (toggle Validation Relay on it)" }
        check(res.statusCode() == 200) { "relay get-version-info: HTTP ${res.statusCode()}" }
        val versions = JSONObject(res.body()).optJSONObject("versions") ?: JSONObject()
        check(versions.optString("software_name") == "iPhone OS") { "the relay is not an iPhone" }
        return configFromRelay(cfg.relayCode, cfg.relayHost, cfg.relayToken)
    }

    private suspend fun signIn(): SharedPushStateHandle {
        cfg.signingInMarker.writeText("${System.currentTimeMillis()}\n")
        set("activating")
        val config = relayConfig().also { this.config = it }
        val identity = newNgmIdentity().also { this.identity = it }
        setIdentity(path, config, identity)
        resetAnisette(path)
        val push = setupPush(config, identity, null, path)
        push.error?.let { error("APS activation failed: $it") }
        val conn = push.connection.also { this.conn = it }

        // Phone number first, as the app does: its REG-REQ carries this push token.
        phoneRequest = "REG-REQ?v=3;t=${getToken(conn).joinToString("") { "%02X".format(it) }};r=${(1..Int.MAX_VALUE).random()};"
        set("needs-phone")
        phoneDone.receive()
        phoneRequest = null

        val anisette = makeAnisette(path, config, conn)
        set("needs-login")
        var (user, pass) = logins.receive()
        set("signing-in")
        val auth = tryAuth(path, config, conn, anisette, user, pass)
        val account = auth.account
        var login = auth.state
        var appleUser: IdsUser? = runCatching { tryIcloudLogin(path, config, account) }.getOrNull()
        var circle: CircleSession? = null
        var watcher: PushWatcher? = null
        var idms: IdmsListener? = null
        var attempts = 1

        while (login !is LoginResult.LoggedIn) {
            when (val step = login) {
                is LoginResult.NeedsDevice2Fa -> {
                    watcher = watcher ?: subscribeConn(conn)
                    idms = idms ?: makeIdms(conn)
                    val dev = send2faToDevices(account, conn)
                    circle = dev.session
                    login = dev.state
                }
                is LoginResult.NeedsSms2Fa -> {
                    val opts = get2faSmsOpts(account)
                    login = opts.newState ?: run {
                        val phone = opts.numbers.firstOrNull() ?: error("Apple offered no trusted phone number for the code")
                        log("sending the code by SMS to the trusted number ending ${phone.lastTwoDigits}")
                        send2faSms(circle, account, phone.id)
                    }
                }
                is LoginResult.Needs2FaVerification, is LoginResult.NeedsSmsVerification -> {
                    set("needs-2fa")
                    val code = codes.receive()
                    set("signing-in")
                    try {
                        val result = if (step is LoginResult.NeedsSmsVerification) {
                            verify2faSms(path, account, config, step.body, code)
                        } else {
                            verify2fa(path, circle ?: error("no 2FA session"), config, account,
                                watcher ?: subscribeConn(conn).also { watcher = it }, idms ?: makeIdms(conn).also { idms = it }, code)
                        }
                        result.user?.let { appleUser = it }
                        login = result.state
                    } catch (e: Exception) {
                        log("2FA code rejected: ${e.message}")
                        set("needs-2fa", "the code was not accepted; enter the new one")
                    }
                }
                is LoginResult.NeedsLogin -> {
                    if (attempts++ >= 3) {
                        set("needs-login", "Apple rejected the Apple ID or password")
                        val again = logins.receive()
                        user = again.first; pass = again.second
                        attempts = 1
                        set("signing-in")
                    }
                    login = tryAuth(path, config, conn, anisette, user, pass).state
                }
                is LoginResult.NeedsExtraStep -> error("Apple needs an extra step: ${step.message}")
            }
        }
        pass = ""
        val signedIn = appleUser ?: tryIcloudLogin(path, config, account) ?: error("signed in, but Apple returned no iMessage user")

        set("registering")
        val users = listOfNotNull(phoneUser, duplicateUser(signedIn))
        val reg = registerIds(path, config, conn, identity, users)
        reg.alert?.let { log("registration alert: $it") }
        val registered = reg.users ?: error("IDS registration returned no users")
        if (reg.facetimeFailure != null) {
            log("FaceTime registration failed; continuing with iMessage only")
            continueWithoutFacetime(path, registered)
        }
        val s = startSession(path, config, conn, anisette, account, registered, identity, circle, pipeline)
        cfg.signedInMarker.writeText("${System.currentTimeMillis()}\n")
        cfg.signingInMarker.delete()
        this.config = null; this.identity = null; this.conn = null; this.phoneUser = null
        return s
    }

    fun phoneGateway(mccmnc: String): JSONObject {
        if (state != "needs-phone") throw HttpError(409, "not at the phone step (state $state)")
        require(Regex("^\\d{5,6}$").matches(mccmnc)) { "MCC+MNC is 5 or 6 digits" }
        val result = java.util.concurrent.CompletableFuture<String>()
        // The backend picks Apple's carrier bundle by IMSI prefix, so it needs an IMSI that starts with
        // the MCC+MNC (the rest is never sent); GID1/GID2/ICCID are unknown here, not absent from the SIM.
        val imsi = mccmnc.padEnd(15, '0')
        val sim = SimIdentifiers(imsi, SimField.Unknown, SimField.Unknown, SimField.Unknown, "", mccmnc.substring(0, 3), mccmnc.substring(3))
        getCarrier(object : CarrierHandler {
            override fun gotGateway(gateway: String?, error: String?) {
                if (gateway != null) result.complete(gateway) else result.completeExceptionally(IllegalStateException(error ?: "no gateway"))
            }
        }, sim)
        val gw = result.get(30, java.util.concurrent.TimeUnit.SECONDS)
        phoneGateway = gw
        return JSONObject().put("gateway", gw).put("request", phoneRequest)
    }

    suspend fun phone(response: String): JSONObject {
        if (state != "needs-phone") throw HttpError(409, "not at the phone step (state $state)")
        val body = response.trim().substringAfter("REG-RESP?", "")
        require(body.isNotEmpty()) { "paste the whole text, starting REG-RESP?" }
        val parts = body.split(";").filter { it.contains("=") }.associate { it.substringBefore("=") to it.substringAfter("=") }
        val number = parts["n"] ?: throw IllegalArgumentException("the reply has no n= (number)")
        val sig = parts["s"] ?: throw IllegalArgumentException("the reply has no s= (signature)")
        val bytes = sig.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        phoneUser = authPhone(conn ?: error("no push connection"), config ?: error("no config"), number, bytes)
        log("phone number registered (ending ${number.takeLast(2)})")
        phoneDone.trySend(Unit)
        return status()
    }

    fun skipPhone(): JSONObject {
        if (state != "needs-phone") throw HttpError(409, "not at the phone step (state $state)")
        phoneDone.trySend(Unit)
        return status()
    }

    fun login(user: String, pass: String): JSONObject {
        if (state != "needs-login") throw HttpError(409, "not waiting for an Apple ID (state $state)")
        require(user.isNotBlank() && pass.isNotBlank()) { "Apple ID and password are required" }
        logins.trySend(user to pass)
        return status()
    }

    fun submit2fa(code: String): JSONObject {
        require(Regex("^\\d{6}$").matches(code)) { "the code is 6 digits" }
        if (state != "needs-2fa") throw HttpError(409, "not waiting for a code (state $state)")
        codes.trySend(code)
        return status()
    }

    private fun live(): SharedPushStateHandle = session ?: throw HttpError(503, "not signed in (state $state)")

    // ── Inbound ──────────────────────────────────────────────────────────────

    private suspend fun onEvent(id: String, event: PushEvent) {
        val body: JSONObject? = try {
            when (event) {
                is PushEvent.Message -> toEvent(event.v1)
                is PushEvent.FaceTime -> faceTimeEvent(event.v1)
                // The send already succeeded; this is the follow-up delivery to the rest of the
                // devices, and an error here doesn't mean the message failed (OpenBubbles ignores it too).
                is PushEvent.SendConfirm -> {
                    event.error?.let { log("send ${event.uuid}: follow-up delivery reported: $it") }
                    null
                }
                is PushEvent.StatusKit -> {
                    focus[plain(event.v1.user).lowercase()] = event.v1.allowed
                    null
                }
                is PushEvent.RegistrationState -> {
                    (event.v1 as? RegisterState.Failed)?.let { log("IDS registration failed: ${it.error}") }
                    null
                }
                else -> null
            }
        } catch (e: Exception) {
            log("could not convert an event: $e")
            null
        }
        if (body != null && !deliver(body)) return // unacked: the journal redelivers it
        if (event is PushEvent.Message) {
            scope.launch { runCatching { acknowledge(event.v1) }.onFailure { log("delivery receipt for ${event.v1.id}: $it") } }
        }
        pipeline.ack(id)
    }

    /**
     * Tells the sender's device the message arrived, as Apple's clients (and OpenBubbles'
     * ReceiptSender.markCertified) do: certify the delivery when the message asks for that,
     * else send a Delivered receipt to the sender's device. Without it the sender never sees
     * "Delivered", and an iPhone with Send as Text Message on resends the message as an SMS.
     */
    private suspend fun acknowledge(inst: MessageInst) {
        val s = session ?: return
        val sender = inst.sender ?: return
        if (handles.any { plain(it).equals(plain(sender), true) }) return // from my own devices
        inst.certifiedContext?.let { certifyDelivery(s, it, inst.sendDelivered); return }
        if (!inst.sendDelivered) return
        val conv = inst.conversation
        // Answer from the handle the message was sent to.
        val mine = conv?.participants?.firstOrNull { p -> handles.any { plain(it).equals(plain(p), true) } }
            ?: handles.firstOrNull() ?: return
        val receipt = newMsg(ConversationData(listOf(sender), conv?.cvName, conv?.senderGuid, null), mine, PushChatMessage.Delivered(false))
            .copy(id = inst.id, target = inst.target)
        sendMessage(s, receipt)
    }

    private suspend fun deliver(body: JSONObject): Boolean {
        var wait = 2_000L
        for (attempt in 1..8) {
            try {
                postEvent(body)
                return true
            } catch (e: Exception) {
                log("event delivery attempt $attempt failed: ${e.message}")
                delay(wait)
                wait = minOf(wait * 2, 60_000L)
            }
        }
        log("left an inbound event unacknowledged after 8 delivery attempts")
        return false
    }

    private fun base(type: String, inst: MessageInst): JSONObject {
        val c = inst.conversation
        return JSONObject()
            .put("type", type)
            .put("guid", inst.id)
            .put("sender", inst.sender ?: JSONObject.NULL)
            .put("participants", JSONArray(c?.participants ?: emptyList<String>()))
            .put("groupId", c?.senderGuid ?: JSONObject.NULL)
            .put("groupName", c?.cvName ?: JSONObject.NULL)
            .put("timestamp", inst.sentTimestamp.toLong())
            .put("fromMe", inst.sender?.let { s -> handles.any { plain(it).equals(plain(s), true) } } ?: false)
    }

    private fun textOf(parts: List<IndexedMessagePart>): String =
        parts.mapNotNull { p ->
            when (val part = p.part) {
                is MessagePart.Text -> part.v1
                is MessagePart.Mention -> part.v2
                else -> null
            }
        }.joinToString("")

    /**
     * The message as the server's segments (server/src/rich.js): one per run of text, with its formatting,
     * effect or mention, and {attachment: index} for each file. Null for plain messages.
     */
    private fun segmentsOf(parts: List<IndexedMessagePart>): JSONArray? {
        val formatted = parts.any { p ->
            when (val part = p.part) {
                is MessagePart.Mention -> true
                is MessagePart.Text -> when (val f = part.v2) {
                    is TextFormat.Effect -> true
                    is TextFormat.Flags -> f.v1.bold || f.v1.italic || f.v1.underline || f.v1.strikethrough
                }
                else -> false
            }
        }
        if (!formatted) return null
        val out = JSONArray()
        var next = 0L
        var file = 0
        var inText = false
        for (p in parts) {
            val isText = p.part is MessagePart.Text || p.part is MessagePart.Mention
            if (inText && !isText) next++
            inText = isText
            val seg = JSONObject().put("part", p.idx?.toLong() ?: next)
            when (val part = p.part) {
                is MessagePart.Text -> {
                    seg.put("text", part.v1)
                    when (val f = part.v2) {
                        is TextFormat.Effect -> seg.put("effect", f.v1.name.lowercase())
                        is TextFormat.Flags -> seg.put("styles", JSONArray(listOfNotNull(
                            "bold".takeIf { f.v1.bold }, "italic".takeIf { f.v1.italic },
                            "underline".takeIf { f.v1.underline }, "strikethrough".takeIf { f.v1.strikethrough })))
                    }
                }
                is MessagePart.Mention -> seg.put("text", part.v2).put("mention", part.v1)
                is MessagePart.Attachment -> { seg.put("attachment", file++); next++ }
                else -> continue
            }
            out.put(seg)
        }
        return out
    }

    private suspend fun toEvent(inst: MessageInst): JSONObject? = when (val m = inst.message) {
        is PushChatMessage.Message -> {
            val n = m.v1
            val atts = JSONArray()
            for (p in n.parts) {
                val a = (p.part as? MessagePart.Attachment)?.v1 ?: continue
                atts.put(saveAttachment(a))
            }
            base("message", inst)
                .put("text", textOf(n.parts))
                .put("subject", n.subject ?: JSONObject.NULL)
                .put("effect", n.effect ?: JSONObject.NULL)
                .put("replyGuid", n.replyGuid ?: JSONObject.NULL)
                .put("replyPart", n.replyPart ?: JSONObject.NULL)
                .put("attachments", atts)
                .put("parts", segmentsOf(n.parts) ?: JSONObject.NULL)
        }
        is PushChatMessage.React -> when (val r = m.v2.reaction) {
            is ReactMessageType.React -> base("react", inst)
                .put("target", m.v2.toUuid)
                .put("targetPart", 0)
                .put("reaction", reactionName(r.reaction))
                .put("enable", r.enable)
            else -> null
        }
        is PushChatMessage.Edit -> base("edit", inst).put("target", m.v1.tuuid).put("text", textOf(m.v1.newParts)).put("part", 0)
            .put("parts", segmentsOf(m.v1.newParts) ?: JSONObject.NULL)
        is PushChatMessage.Unsend -> base("unsend", inst).put("target", m.v1.tuuid).put("part", 0)
        is PushChatMessage.Typing -> base("typing", inst).put("typing", m.v1)
        is PushChatMessage.Read -> base("read", inst)
        is PushChatMessage.MessageReadOnDevice -> base("read-on-device", inst)
        is PushChatMessage.Delivered -> base("delivered", inst).put("target", inst.id)
        is PushChatMessage.RenameMessage -> base("rename", inst).put("name", m.v1.newName)
        is PushChatMessage.ChangeParticipants -> base("participants", inst).put("newParticipants", JSONArray(m.v1.newParticipants))
        // A device reporting it couldn't take a message. fromMe: one of ours (the server decides what counts).
        is PushChatMessage.Error -> base("send-failed", inst).put("target", m.v1.forUuid).put("detail", m.v1.statusStr)
        else -> null
    }

    /**
     * An inbound attachment, saved as ATTACHMENTS_DIR/<guid>/<name>; the server serves it from there.
     * iPhones send a small preview and the full file as versions of one attachment: the biggest is the
     * real one. A big one (video) would hold the message up, so it goes out with a null path and its
     * `mmcs` references, and the server asks for it (/attachment/fetch) once the message is stored.
     * The same goes for one that couldn't be downloaded.
     */
    private suspend fun saveAttachment(a: MessageAttachment): JSONObject {
        val guid = UUID.randomUUID().toString().uppercase()
        val name = File(a.name.ifBlank { "attachment" }).name
        val out = JSONObject().put("guid", guid).put("name", name).put("mime", a.mime).put("uti", a.utiType)
        var file: File? = null
        var size = 0L
        try {
            when (val t = a.aType) {
                is AttachmentType.Inline -> file = attachmentFile(guid, name).apply { writeBytes(t.v1) }
                is AttachmentType.Mmcs -> {
                    val versions = t.v1.sortedByDescending { it.size }
                    size = versions.firstOrNull()?.size?.toLong() ?: 0L
                    out.put("mmcs", JSONArray(versions.map(::mmcsJson)))
                    if (size <= INLINE_DOWNLOAD_MAX) file = downloadBest(versions, guid, name)
                }
            }
        } catch (e: Exception) {
            log("attachment download failed: ${e.message}")
        }
        return out.put("size", file?.length() ?: size).put("path", file?.path ?: JSONObject.NULL)
    }

    private fun attachmentFile(guid: String, name: String) = File(File(cfg.attachmentsDir, guid).apply { mkdirs() }, name)

    /** The first version that downloads, biggest first; the biggest gets a second try before a smaller one stands in. */
    private suspend fun downloadBest(versions: List<MmcsFile>, guid: String, name: String): File {
        val file = attachmentFile(guid, name)
        val part = File(file.path + ".part")
        var last: Exception? = null
        for ((i, v) in (versions.take(1) + versions).withIndex()) {
            try {
                downloadMmcsFile(live(), v, part.path, noProgress)
                check(part.renameTo(file)) { "couldn't move the download into place" }
                if (i > 1) log("attachment: the full version failed (${last?.message}); saved a smaller one")
                return file
            } catch (e: CancellationException) {
                part.delete()
                throw e
            } catch (e: Exception) {
                part.delete()
                last = e
            }
        }
        throw last ?: IllegalStateException("no version to download")
    }

    private fun mmcsJson(m: MmcsFile): JSONObject = JSONObject()
        .put("signature", Base64.getEncoder().encodeToString(m.signature)).put("object", m.`object`).put("url", m.url)
        .put("key", Base64.getEncoder().encodeToString(m.key)).put("size", m.size.toLong())

    /** POST /attachment/fetch {guid,name,mmcs}: a file saveAttachment left for later. */
    suspend fun fetchAttachment(b: JSONObject): JSONObject {
        val guid = b.getString("guid")
        require(Regex("^[A-Za-z0-9_-]{1,80}$").matches(guid)) { "bad attachment guid" }
        val refs = b.getJSONArray("mmcs")
        val versions = (0 until refs.length()).map { refs.getJSONObject(it) }.map {
            MmcsFile(Base64.getDecoder().decode(it.getString("signature")), it.getString("object"), it.getString("url"),
                Base64.getDecoder().decode(it.getString("key")), it.getLong("size").toULong())
        }.sortedByDescending { it.size }
        val file = downloadBest(versions, guid, File(b.optString("name").ifBlank { "attachment" }).name)
        return JSONObject().put("path", file.path).put("size", file.length())
    }

    private val noProgress = object : AttachmentProgressCallback {
        override fun onProgress(transferred: ULong, total: ULong) {}
    }

    // ── Outbound ─────────────────────────────────────────────────────────────

    private fun conversation(b: JSONObject): ConversationData {
        val participants = b.strings("participants").map(::uri)
        require(participants.isNotEmpty()) { "participants are required" }
        return ConversationData(participants, b.optString("groupName").ifBlank { null }, b.optString("groupId").ifBlank { null }, null)
    }

    private fun sender(b: JSONObject): String =
        b.optString("sender").ifBlank { null }?.let(::uri) ?: handles.firstOrNull() ?: throw HttpError(503, "no own handle")

    private suspend fun send(b: JSONObject, msg: PushChatMessage): MessageInst {
        val inst = newMsg(conversation(b), sender(b), msg)
        sendMessage(live(), inst)
        return inst
    }

    private val plainText = TextFormat.Flags(TextFlags(false, false, false, false))

    /** One of the server's text segments: a mention, or text with styles or an effect. */
    private fun textPart(seg: JSONObject): MessagePart {
        val text = seg.getString("text")
        seg.optString("mention").ifBlank { null }?.let { return MessagePart.Mention(it, text) }
        val effect = seg.optString("effect").ifBlank { null }?.let { name -> TextEffect.entries.firstOrNull { it.name.equals(name, true) } }
        if (effect != null) return MessagePart.Text(text, TextFormat.Effect(effect))
        val styles = seg.strings("styles")
        return MessagePart.Text(text, TextFormat.Flags(
            TextFlags("bold" in styles, "italic" in styles, "underline" in styles, "strikethrough" in styles)))
    }

    suspend fun sendText(b: JSONObject): JSONObject {
        val s = live()
        val files = mutableListOf<MessagePart>()
        val atts = b.optJSONArray("attachments") ?: JSONArray()
        for (k in 0 until atts.length()) {
            val a = atts.getJSONObject(k)
            val file = File(a.getString("path"))
            require(file.canonicalPath.startsWith(cfg.attachmentsDir.canonicalPath + File.separator)) { "attachment outside the attachments dir" }
            val mime = a.optString("mime").ifBlank { "application/octet-stream" }
            val uploaded = uploadMmcsAttachment(s, file.path, mime, utiFor(mime), a.optString("name").ifBlank { file.name }, noProgress)
            files += MessagePart.Attachment(uploaded)
        }
        val text = b.optString("text")
        val segments = b.optJSONArray("parts")
        val parts = if (segments != null) {
            (0 until segments.length()).map { segments.getJSONObject(it) }.map { seg ->
                IndexedMessagePart(if (seg.has("attachment")) files[seg.getInt("attachment")] else textPart(seg), seg.getLong("part").toULong(), null)
            }
        } else {
            (files + listOfNotNull(MessagePart.Text(text, plainText).takeIf { text.isNotEmpty() || files.isEmpty() }))
                .mapIndexed { i, part -> IndexedMessagePart(part, i.toULong(), null) }
        }
        val normal = NormalMessage(parts, b.optString("effect").ifBlank { null }, b.optString("replyGuid").ifBlank { null },
            b.optString("replyPart").ifBlank { null }, MessageType.IMessage, b.optString("subject").ifBlank { null },
            null, null, b.optBoolean("voice", false), null, null)
        val inst = send(b, PushChatMessage.Message(normal))
        return JSONObject().put("guid", inst.id).put("timestamp", inst.sentTimestamp.toLong())
    }

    suspend fun react(b: JSONObject): JSONObject {
        val msg = ReactMessage(b.getString("target"), b.optLong("targetPart", 0).toULong(), false,
            ReactMessageType.React(reactionOf(b.getString("reaction")), b.optBoolean("enable", true)), b.optString("targetText"), null)
        val inst = send(b, PushChatMessage.React(MessageType.IMessage, msg))
        return JSONObject().put("guid", inst.id)
    }

    suspend fun edit(b: JSONObject): JSONObject {
        val part = IndexedMessagePart(MessagePart.Text(b.optString("text"), plainText),
            b.optLong("part", 0).toULong(), null)
        val inst = send(b, PushChatMessage.Edit(EditMessage(b.getString("target"), b.optLong("part", 0).toULong(), listOf(part))))
        return JSONObject().put("guid", inst.id)
    }

    suspend fun unsend(b: JSONObject): JSONObject {
        val inst = send(b, PushChatMessage.Unsend(UnsendMessage(b.getString("target"), b.optLong("part", 0).toULong())))
        return JSONObject().put("guid", inst.id)
    }

    suspend fun rename(b: JSONObject): JSONObject {
        val name = b.optString("name").trim() // empty removes the group's name
        val inst = send(b, PushChatMessage.RenameMessage(ChatRenameMessage(name)))
        return JSONObject().put("guid", inst.id)
    }

    suspend fun typing(b: JSONObject): JSONObject {
        send(b, PushChatMessage.Typing(b.optBoolean("typing", true), null))
        return JSONObject().put("ok", true)
    }

    suspend fun read(b: JSONObject): JSONObject {
        val inst = newMsg(conversation(b), sender(b), PushChatMessage.Read(false))
        b.optString("target").ifBlank { null }?.let { inst.id = it }
        sendMessage(live(), inst)
        return JSONObject().put("ok", true)
    }

    suspend fun validate(b: JSONObject): JSONObject {
        val targets = b.strings("targets").map(::uri)
        val from = handles.firstOrNull() ?: throw HttpError(503, "no own handle")
        val valid = if (b.optBoolean("facetime")) validateTargetsFacetime(live(), targets, from) else validateTargets(live(), targets, from)
        return JSONObject().put("valid", JSONArray(valid))
    }

    // A contact's Focus: "silenced" while it holds their notifications, "none" when they get through
    // or the contact doesn't share it with us (all a client can tell apart), "unknown" before the first update.
    suspend fun focusStatus(b: JSONObject): JSONObject {
        val target = uri(b.getString("address"))
        val key = plain(target).lowercase()
        val s = live()
        val shared = runCatching { statuskitHandleStatus(s, listOf(target)) }
            .onFailure { log("focus: share lookup failed: ${it.message}") }.getOrNull()
        val sharing = shared?.values?.any { it } ?: false
        if (sharing) {
            val now = System.currentTimeMillis()
            val fresh = focusWanted.put(target, now) == null
            focusWanted.entries.removeIf { now - it.value > 24 * 3600_000L }
            if (fresh) {
                statuskitSubscribe(s, focusWanted.keys.toList())
                // a new subscription brings the latest status within moments
                repeat(15) { if (!focus.containsKey(key)) delay(200) }
            }
        }
        val allowed = focus[key]
        val status = when {
            allowed == false -> "silenced"
            allowed == true || !sharing -> "none"
            else -> "unknown"
        }
        return JSONObject().put("status", status).put("shared", sharing)
    }

    // ── FaceTime ─────────────────────────────────────────────────────────────

    private suspend fun faceTimeEvent(e: FaceTimeEvent): JSONObject? = when (e) {
        is FaceTimeEvent.Ring -> {
            val info = runCatching { ftSessions(live()).firstOrNull { it.groupId == e.guid } }.getOrNull()
            val caller = info?.members?.map { it.handle }?.firstOrNull { h -> handles.none { plain(it).equals(plain(h), true) } }
            JSONObject().put("type", "facetime").put("uuid", e.guid).put("status", "ringing")
                .put("caller", caller ?: JSONObject.NULL).put("isVideo", info?.isVideo ?: true)
        }
        is FaceTimeEvent.LetMeIn -> {
            // Our own join (the browser the client opened from a link we issued) is let in; strangers are not.
            val group = e.request.group
            if (linkedSessions.containsKey(group)) {
                runCatching { answerFtRequest(live(), e.request, true) }.onFailure { log("FaceTime: approving the join failed: ${it.message}") }
            }
            null
        }
        is FaceTimeEvent.Decline -> JSONObject().put("type", "facetime").put("uuid", e.guid).put("status", "declined")
        is FaceTimeEvent.RespondedElsewhere -> JSONObject().put("type", "facetime").put("uuid", e.guid).put("status", "ended")
        is FaceTimeEvent.Disconnected -> {
            linkedSessions.remove(e.guid)
            JSONObject().put("type", "facetime").put("uuid", e.guid).put("status", "ended")
        }
        else -> null
    }

    /**
     * OpenBubbles drops a push on Apple's relay topic it can't parse as a FaceTime allocation (one
     * without `qal`): it only logs it, and nothing rings. FaceTime calls send those, and so does Find My
     * while someone watches this device's location live (each comes with a Find My push, every 30 s).
     * Its debug log (dataDir/logs) is watched for them, and the server is told which it looked like.
     */
    private suspend fun watchUnreadableFaceTime() {
        val file = File(cfg.dataDir, "logs/java_rCURRENT.log")
        val stamp = Regex("""^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d+) \+00:00\]""")
        val relay = Regex("""Parsing QuickRelay message failed (.+)!""")
        val findMy = Regex("""Got findmy payload|FMF import error""")
        fun at(line: String) = stamp.find(line)?.let {
            runCatching { java.time.Instant.parse("${it.groupValues[1]}T${it.groupValues[2]}Z").toEpochMilli() }.getOrNull()
        }
        var offset = if (file.exists()) file.length() else 0L
        val relays = mutableListOf<Long>()
        val findMys = ArrayDeque<Long>()
        var error = ""
        var firstSeen = 0L
        var findMyQuietUntil = 0L
        while (true) {
            delay(5_000)
            runCatching {
                val size = file.length()
                if (size < offset) offset = 0 // rotated
                if (size > offset) {
                    java.io.RandomAccessFile(file, "r").use { f ->
                        f.seek(offset)
                        val bytes = ByteArray(minOf(size - offset, 4L shl 20).toInt()).also { f.readFully(it) }
                        val end = bytes.lastIndexOf('\n'.code.toByte()) + 1
                        offset += end
                        for (line in String(bytes, 0, end, Charsets.UTF_8).lineSequence()) {
                            val t = at(line) ?: continue
                            if (findMy.containsMatchIn(line)) findMys.addLast(t)
                            val m = relay.find(line) ?: continue
                            if (relays.isEmpty()) firstSeen = System.currentTimeMillis()
                            relays += t
                            error = m.groupValues[1].take(200)
                        }
                    }
                }
            }.onFailure { log("relay log watch: ${it.message}") }
            while (findMys.size > 500) findMys.removeFirst()
            // a call or a Find My session sends several over half a minute: one report for them all
            if (relays.isNotEmpty() && System.currentTimeMillis() - firstSeen > 45_000) {
                val paired = relays.count { r -> findMys.any { kotlin.math.abs(it - r) <= 3_000 } }
                val kind = if (paired * 2 >= relays.size) "findmy" else "facetime"
                val now = System.currentTimeMillis()
                log("relay: ${relays.size} unreadable push(es), $paired with Find My: $kind")
                if (kind == "facetime" || now >= findMyQuietUntil) {
                    if (kind == "findmy") findMyQuietUntil = now + 15 * 60_000 // a viewing lasts minutes: say it once
                    deliver(JSONObject().put("type", "facetime-unreadable").put("kind", kind).put("at", relays.first())
                        .put("count", relays.size).put("error", error))
                }
                relays.clear()
            }
        }
    }

    /** Incoming call: a link to the ringing session; the browser's request to join is approved when it arrives. */
    suspend fun faceTimeAnswer(b: JSONObject): JSONObject {
        val guid = b.getString("uuid")
        linkedSessions[guid] = System.currentTimeMillis()
        return JSONObject().put("link", getFtSessionLink(live(), guid))
    }

    /** Outgoing call: a new session with a link for the client, ringing the target. */
    suspend fun faceTimeCall(b: JSONObject): JSONObject {
        val s = live()
        val target = uri(b.getString("target"))
        val me = handles.firstOrNull { it.startsWith("mailto:") } ?: handles.firstOrNull() ?: throw HttpError(503, "no own handle")
        val valid = validateTargetsFacetime(s, listOf(target), me)
        if (valid.isEmpty()) throw HttpError(400, "${plain(target)} is not on FaceTime")
        val uuid = UUID.randomUUID().toString().uppercase()
        val link = createFtSessionLink(s, uuid, me, listOf(target))
        linkedSessions[uuid] = System.currentTimeMillis()
        createFacetime(s, uuid, me, listOf(target), b.optBoolean("video", true))
        return JSONObject().put("uuid", uuid).put("link", link)
    }

    suspend fun faceTimeLeave(b: JSONObject): JSONObject {
        val guid = b.getString("uuid")
        linkedSessions.remove(guid)
        runCatching { cancelFacetime(live(), guid) }
        return JSONObject().put("ok", true)
    }

    suspend fun faceTimeDecline(b: JSONObject): JSONObject {
        declineFacetime(live(), b.getString("uuid"))
        return JSONObject().put("ok", true)
    }

    // ── Find My ──────────────────────────────────────────────────────────────

    private suspend fun phoneClient(): FindMyPhoneClientHandle = findMyPhone ?: makeFindMyPhone(live()).also { findMyPhone = it }
    private suspend fun friendsClient(): FindMyFriendsClientHandle = findMyFriends ?: makeFindMyFriends(live()).also { findMyFriends = it }

    suspend fun devices(refresh: Boolean): JSONObject {
        val list = if (refresh) refreshDevices(live(), phoneClient()) else getDevices(phoneClient())
        // AirTags and other items (their keys come from iCloud Keychain, so none until it's joined).
        val items = runCatching { getBeaconItems(live()) }.onFailure { log("Find My items: ${it.message}") }.getOrDefault(emptyList())
        return JSONObject().put("devices", JSONArray(list.map(::deviceJson) + items.filter(::isAccessory).map(::beaconJson)))
    }

    // The client's cached list carries no locations until a refresh; the app refreshes when it opens the
    // tab, then polls without one every 30 s, so a plain fetch returns the last refresh.
    @Volatile private var lastFriends: List<FmFriend>? = null

    suspend fun friends(refresh: Boolean): JSONObject {
        val list = lastFriends.takeIf { !refresh } ?: refreshFollowing(live(), friendsClient()).also { lastFriends = it }
        return JSONObject().put("friends", JSONArray(list.map(::friendJson)))
    }
}

fun utiFor(mime: String): String = when {
    mime == "image/jpeg" -> "public.jpeg"
    mime == "image/png" -> "public.png"
    mime == "image/heic" -> "public.heic"
    mime == "image/gif" -> "com.compuserve.gif"
    mime == "video/mp4" -> "public.mpeg-4"
    mime == "video/quicktime" -> "com.apple.quicktime-movie"
    mime == "audio/mp4" || mime == "audio/x-m4a" || mime == "audio/m4a" -> "public.mpeg-4-audio"
    mime == "application/pdf" -> "com.adobe.pdf"
    mime.startsWith("text/") -> "public.plain-text"
    else -> "public.data"
}

/** BlueBubbles' findmy device shape (database/global/findmy_device.dart). */
fun deviceJson(d: FmDevice): JSONObject = JSONObject()
    .put("id", d.id)
    .put("name", d.name)
    .put("deviceModel", d.deviceModel)
    .put("rawDeviceModel", d.rawDeviceModel)
    .put("modelDisplayName", d.modelDisplayName)
    .put("deviceDisplayName", d.deviceDisplayName)
    .put("deviceClass", d.deviceClass)
    .put("deviceColor", d.deviceColor)
    .put("deviceStatus", d.deviceStatus)
    .put("batteryLevel", d.batteryLevel)
    .put("batteryStatus", d.batteryStatus)
    .put("lowPowerMode", d.lowPowerMode)
    .put("passcodeLength", d.passcodeLength)
    .put("locationEnabled", d.locationEnabled)
    .put("locationCapable", d.locationCapable)
    .put("lostModeCapable", d.lostModeCapable)
    .put("lostModeEnabled", d.lostModeEnabled)
    .put("activationLocked", d.activationLocked)
    .put("isConsideredAccessory", d.isConsideredAccessory ?: false)
    .put("isMac", d.isMac)
    .put("thisDevice", d.thisDevice)
    .put("deviceWithYou", d.deviceWithYou)
    .put("fmlyShare", d.fmlyShare)
    .put("baUUID", d.baUuid)
    .put("deviceDiscoveryId", d.deviceDiscoveryId)
    .put("features", JSONObject(d.features))
    .put("location", d.location?.let(::locationJson) ?: JSONObject.NULL)
    .put("address", d.location?.let { l -> l.address?.let(::addressJson) ?: coordinateLabel(l.latitude, l.longitude) } ?: JSONObject.NULL)

/**
 * An AirTag or other Find My accessory, as the app's Items tab reads it: a device with
 * isConsideredAccessory. Items shared with this account are marked as family-shared.
 */
fun beaconJson(b: FmBeacon): JSONObject {
    val share = b.shared
    val naming = b.naming
    val report = b.lastReport
    val name = listOf(naming.emoji, naming.name).filter { it.isNotBlank() }.joinToString(" ").ifBlank { b.model }
        .ifBlank { "Unnamed item" }
    return JSONObject()
        .put("id", b.id)
        .put("name", name)
        .put("deviceModel", b.model)
        .put("deviceDisplayName", b.model)
        .put("modelDisplayName", b.model)
        .put("batteryLevel", b.batteryLevel?.let { it / 100.0 })
        .put("isConsideredAccessory", true)
        .put("fmlyShare", share != null)
        .put("location", report?.let {
            JSONObject().put("latitude", it.latitude.toDouble()).put("longitude", it.longitude.toDouble())
                .put("horizontalAccuracy", it.horizontalAccuracy.toInt()).put("timeStamp", reportTimeMs(it.timestamp))
                .put("positionType", "crowdsourced")
        } ?: JSONObject.NULL)
        .put("address", report?.let { coordinateLabel(it.latitude.toDouble(), it.longitude.toDouble()) } ?: JSONObject.NULL)
}

/**
 * The app lists a device by its address label and says "No location found" without one. Apple
 * sends no street address for most devices, and geocoding would mean sending locations to a third
 * party, so the label is the coordinates; the map pin is exact either way.
 */
fun coordinateLabel(lat: Double, lon: Double): JSONObject =
    JSONObject().put("label", "%.4f, %.4f".format(lat, lon)).put("formattedAddressLines", JSONArray())

/** getBeaconItems also returns the offline-finding beacons of iPhones, Macs, AirPods and the like,
 *  which the device list already has; the Items tab is for AirTags and other accessories. */
private val DEVICE_BEACON = Regex("^(iPhone|iPad|iPod|Mac|iMac|Watch|AppleTV|AudioAccessory|AirPods|Beats)", RegexOption.IGNORE_CASE)
fun isAccessory(b: FmBeacon): Boolean = !DEVICE_BEACON.containsMatchIn(b.model)

/** Report times come as Unix ms, Unix seconds or Apple seconds (since 2001), depending on the source. */
fun reportTimeMs(t: Long): Long = when {
    t > 1_000_000_000_000L -> t
    t > 1_200_000_000L -> t * 1000
    t > 0 -> (t + 978_307_200L) * 1000
    else -> 0
}

/** BlueBubbles' findmy friend shape (database/global/findmy_friend.dart). It names a friend by the
 *  handle's contact when it has a chat with them, otherwise by title, so title is the address. */
fun friendJson(f: FmFriend): JSONObject {
    val handle = (f.invitationAcceptedHandles + f.invitationFromHandles).firstOrNull()?.let(::plain)
    val l = f.lastLocation
    val a = l?.address
    return JSONObject()
        .put("id", f.id)
        .put("handle", handle ?: JSONObject.NULL)
        .put("title", handle ?: JSONObject.NULL)
        .put("subtitle", a?.let(::shortAddress) ?: JSONObject.NULL)
        .put("coordinates", l?.let { JSONArray().put(it.latitude).put(it.longitude) } ?: JSONObject.NULL)
        .put("long_address", a?.formattedAddressLines?.joinToString(", ") ?: JSONObject.NULL)
        .put("short_address", a?.let(::shortAddress) ?: JSONObject.NULL)
        .put("last_updated", l?.timestamp ?: 0)
        .put("status", if (f.shallowOrLiveSecureLocationsCapable) "shallow" else "legacy")
        .put("is_locating_in_progress", f.locateInProgress)
        .put("location", l?.let(::locationJson) ?: JSONObject.NULL)
}

fun shortAddress(a: FmAddress): String? =
    listOfNotNull(a.locality, a.stateCode ?: a.administrativeArea).joinToString(", ").ifBlank { null }

fun addressJson(a: FmAddress): JSONObject = JSONObject()
    .put("streetAddress", a.streetAddress)
    .put("streetName", a.streetName)
    .put("locality", a.locality)
    .put("administrativeArea", a.administrativeArea)
    .put("stateCode", a.stateCode)
    .put("country", a.country)
    .put("countryCode", a.countryCode)
    .put("formattedAddressLines", JSONArray(a.formattedAddressLines ?: emptyList<String>()))
    .put("mapItemFullAddress", a.formattedAddressLines?.joinToString(", "))

fun locationJson(l: FmLocation): JSONObject = JSONObject()
    .put("latitude", l.latitude)
    .put("longitude", l.longitude)
    .put("altitude", l.altitude)
    .put("floorLevel", l.floorLevel)
    .put("horizontalAccuracy", l.horizontalAccuracy)
    .put("verticalAccuracy", l.verticalAccuracy)
    .put("positionType", l.positionType)
    .put("isOld", l.isOld)
    .put("isInaccurate", l.isInaccurate)
    .put("locationFinished", l.locationFinished)
    .put("timeStamp", l.timestamp)

// ── HTTP ─────────────────────────────────────────────────────────────────────

private fun JSONObject.strings(key: String): List<String> =
    optJSONArray(key)?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList()

private fun HttpExchange.reply(status: Int, body: JSONObject) {
    val bytes = body.toString().toByteArray()
    responseHeaders.add("Content-Type", "application/json")
    sendResponseHeaders(status, bytes.size.toLong())
    responseBody.use { it.write(bytes) }
}

private fun HttpExchange.json(): JSONObject = JSONObject(requestBody.readBytes().decodeToString().ifBlank { "{}" })

private fun sameToken(a: String?, b: String): Boolean {
    if (a == null) return false
    val d = MessageDigest.getInstance("SHA-256")
    return MessageDigest.isEqual(d.digest(a.toByteArray()), MessageDigest.getInstance("SHA-256").digest(b.toByteArray()))
}

fun serve(engine: Engine, cfg: Config): HttpServer {
    val server = HttpServer.create(InetSocketAddress(cfg.port), 0)
    server.executor = Executors.newFixedThreadPool(8)
    fun route(path: String, method: String, handler: suspend (JSONObject) -> JSONObject) = server.createContext(path) { ex ->
        try {
            when {
                ex.requestURI.path != path -> ex.reply(404, JSONObject().put("error", "not found"))
                !sameToken(ex.requestHeaders.getFirst("X-Engine-Token"), cfg.token) -> ex.reply(401, JSONObject().put("error", "unauthorized"))
                ex.requestMethod != method -> ex.reply(405, JSONObject().put("error", "method not allowed"))
                else -> ex.reply(200, runBlocking { handler(if (method == "POST") ex.json() else JSONObject()) })
            }
        } catch (e: HttpError) {
            ex.reply(e.status, JSONObject().put("error", e.message))
        } catch (e: IllegalArgumentException) {
            ex.reply(400, JSONObject().put("error", e.message))
        } catch (e: Exception) {
            log("$path failed: ${e.javaClass.simpleName}: ${e.message}")
            ex.reply(502, JSONObject().put("error", e.message ?: e.javaClass.simpleName))
        } finally {
            ex.close()
        }
    }
    route("/status", "GET") { engine.status() }
    route("/phone/gateway", "POST") { engine.phoneGateway(it.optString("mccmnc").trim()) }
    route("/phone", "POST") { engine.phone(it.optString("response")) }
    route("/phone/skip", "POST") { engine.skipPhone() }
    route("/login", "POST") { engine.login(it.optString("username").trim(), it.optString("password")) }
    route("/login/2fa", "POST") { engine.submit2fa(it.optString("code").trim()) }
    route("/send", "POST") { engine.sendText(it) }
    route("/react", "POST") { engine.react(it) }
    route("/edit", "POST") { engine.edit(it) }
    route("/unsend", "POST") { engine.unsend(it) }
    route("/typing", "POST") { engine.typing(it) }
    route("/rename", "POST") { engine.rename(it) }
    route("/read", "POST") { engine.read(it) }
    route("/validate", "POST") { engine.validate(it) }
    route("/focus", "POST") { engine.focusStatus(it) }
    route("/facetime/call", "POST") { engine.faceTimeCall(it) }
    route("/facetime/answer", "POST") { engine.faceTimeAnswer(it) }
    route("/facetime/leave", "POST") { engine.faceTimeLeave(it) }
    route("/facetime/decline", "POST") { engine.faceTimeDecline(it) }
    route("/findmy/devices", "GET") { engine.devices(false) }
    route("/findmy/devices/refresh", "POST") { engine.devices(true) }
    route("/findmy/friends", "GET") { engine.friends(false) }
    route("/findmy/friends/refresh", "POST") { engine.friends(true) }
    route("/icloud/status", "GET") { engine.history.status() }
    route("/icloud/devices", "GET") { engine.history.devices() }
    route("/icloud/join", "POST") { engine.history.join(it.optInt("device", -1), it.optString("passcode")) }
    route("/icloud/import", "POST") { engine.history.start(if (it.has("days")) it.getInt("days") else null) }
    route("/attachment/fetch", "POST") { engine.fetchAttachment(it) }
    route("/icloud/attachment", "POST") { engine.history.attachment(it) }
    server.start()
    return server
}

/** `--healthcheck`: the compose probe (the image has no curl). What it prints becomes the health log. */
fun healthcheck(port: Int): Nothing {
    val problem = runCatching {
        val req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:$port/status"))
            .header("X-Engine-Token", System.getenv("IMESSAGE_ENGINE_TOKEN") ?: "").timeout(Duration.ofSeconds(4)).build()
        val res = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
        val connection = if (res.statusCode() == 200) JSONObject(res.body()).optJSONObject("connection") else null
        when {
            res.statusCode() != 200 -> "status: HTTP ${res.statusCode()}"
            connection?.optBoolean("down") == true -> "can't reconnect to Apple, still trying: ${connection.optString("error")}"
            else -> null
        }
    }.getOrElse { "no answer: ${it.javaClass.simpleName}" }
    problem?.let { println(it) }
    exitProcess(if (problem == null) 0 else 1)
}

fun main(args: Array<String>) {
    if (args.contains("--healthcheck")) healthcheck(System.getenv("PORT")?.toIntOrNull() ?: 3021)
    val cfg = Config()
    val engine = Engine(cfg)
    serve(engine, cfg)
    log("listening on :${cfg.port}")
    runBlocking { engine.run() }
    Thread.currentThread().join()
}
