// imessage-server: the BlueBubbles-compatible API in front of imessage-engine.
//
//   :1234  public (behind your TLS proxy): /api/v1, /api/v2, socket.io,
//          /setup. Every route needs the password.
//   :1235  internal (the imessage network only): POST /engine/event from the engine.
import express from "express";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { timingSafeEqual, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Server as SocketServer } from "socket.io";
import { openDb } from "./db.js";
import { Model, normalizeAddress } from "./model.js";
import { Engine } from "./engine.js";
import { Ingest } from "./ingest.js";
import { Scheduler } from "./scheduler.js";
import { buildApi, buildApiV2, fail } from "./api.js";
import { Files } from "./files.js";
import { Fcm, bus, JPEG_ROOM } from "./fcm.js";
import { needsJpeg } from "./heic.js";

const env = (k, d) => (process.env[k] && process.env[k].trim()) || d;
const PASSWORD = env("BB_PASSWORD", "");
const ENGINE_TOKEN = env("IMESSAGE_ENGINE_TOKEN", "");
// Other services on this host post status notices with this token; they arrive as messages from
// NOTICE_ADDRESS, a local-only chat that never touches Apple. Unset: no notices.
const NOTICE_TOKEN = env("NOTICE_TOKEN", "");
if (PASSWORD.length < 24) throw new Error("BB_PASSWORD must be set (24+ characters)");
if (ENGINE_TOKEN.length < 24) throw new Error("IMESSAGE_ENGINE_TOKEN must be set (24+ characters)");

const DATA_DIR = env("DATA_DIR", "/data");
const ATTACHMENTS_DIR = env("ATTACHMENTS_DIR", "/attachments");
const FIREBASE_DIR = env("FIREBASE_DIR", "/firebase");
const PORT = Number(env("PORT", "1234"));
const INTERNAL_PORT = Number(env("INTERNAL_PORT", "1235"));
const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version;
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });

const db = openDb(path.join(DATA_DIR, "imessage.db"));
const model = new Model(db);
const engine = new Engine(env("ENGINE_URL", "http://imessage-engine:3021"), ENGINE_TOKEN);

// ── Auth + rate limits ─────────────────────────────────────────────────────
const digest = (s) => createHash("sha256").update(String(s)).digest();
const PASSWORD_DIGEST = digest(PASSWORD);
const passwordOk = (given) => typeof given === "string" && given.length > 0 && timingSafeEqual(digest(given), PASSWORD_DIGEST);

/** Fixed-window counters per IP: `limit` hits per `windowMs`. */
function limiter(limit, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); }, windowMs).unref();
  return (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset <= now) hits.set(key, (e = { n: 0, reset: now + windowMs }));
    e.n += 1;
    return e.n <= limit;
  };
}
// Clients that know the password (a phone's full sync makes several requests per chat) get a high
// cap that only stops a runaway; everything else gets a low one. Both count per IP per minute.
const REQUESTS_PER_MINUTE = Number(env("REQUESTS_PER_MINUTE", "6000"));
const requestLimit = limiter(REQUESTS_PER_MINUTE, 60_000);
const anonLimit = limiter(120, 60_000);
const authFailLimit = limiter(10, 10 * 60_000); // wrong passwords per IP per 10 minutes
const authFailed = new Map();                   // ip -> blocked-until

const credential = (req) => req.query.guid ?? req.query.password ?? req.get("x-bb-password")
  ?? (req.get("authorization")?.startsWith("Bearer ") ? req.get("authorization").slice(7) : undefined);

function guard(req, res, next) {
  const ip = req.ip;
  if ((authFailed.get(ip) ?? 0) > Date.now()) return fail(res, 429, "Too many failed logins; try again later", "Rate Limited");
  if (!passwordOk(credential(req))) {
    if (!anonLimit(ip)) return fail(res, 429, "Too many requests", "Rate Limited");
    if (!authFailLimit(ip)) authFailed.set(ip, Date.now() + 15 * 60_000);
    return fail(res, 401, "You are not authorized to access this resource", "Unauthorized");
  }
  if (!requestLimit(ip)) return fail(res, 429, "Too many requests", "Rate Limited");
  next();
}

// ── Public app ─────────────────────────────────────────────────────────────
const app = express();
app.set("trust proxy", 1); // https-portal
app.disable("x-powered-by");
if (env("LOG_REQUESTS", "1") !== "0") {
  // Paths only: query strings can carry the password.
  app.use((req, res, next) => {
    const t = process.hrtime.bigint();
    res.on("finish", () => console.log(`[http] ${req.method} ${req.originalUrl.split("?")[0]} ${res.statusCode} ${Number(process.hrtime.bigint() - t) / 1e6 | 0}ms`));
    next();
  });
}
// Contact uploads carry a whole address book; everything else stays small.
const bigJson = express.json({ limit: "25mb" }), smallJson = express.json({ limit: "2mb" });
app.use((req, res, next) => (req.path.startsWith("/api/v1/contact") ? bigJson : smallJson)(req, res, next));
app.use(express.urlencoded({ extended: false }));
app.use(guard);

const server = http.createServer(app);
// The password is checked on the transport's own HTTP request (allowRequest), so
// nothing, not even an Engine.IO handshake, answers without it. Clients pass it as
// ?guid= (the BlueBubbles app), ?password=, X-BB-Password or a Bearer token.
const socketIp = (req) => req.headers["x-forwarded-for"]?.split(",")[0].trim() ?? req.socket.remoteAddress;
function socketAllowed(req, done) {
  const ip = socketIp(req);
  if ((authFailed.get(ip) ?? 0) > Date.now()) return done("Too many failed logins", false);
  const q = new URL(req.url, "http://x").searchParams;
  const auth = req.headers.authorization;
  const given = q.get("guid") ?? q.get("password") ?? req.headers["x-bb-password"] ?? (auth?.startsWith("Bearer ") ? auth.slice(7) : undefined);
  if (passwordOk(given ?? undefined)) return done(null, true);
  if (!authFailLimit(ip)) authFailed.set(ip, Date.now() + 15 * 60_000);
  done("Unauthorized", false);
}
const recentlyRead = db.prepare(`SELECT c.guid FROM chat c WHERE c.last_read_at >= ?
  AND c.last_read_at >= COALESCE((SELECT MAX(m.date_created) FROM message m WHERE m.chat_rowid = c.rowid AND m.is_from_me = 0), 0)`);
const io = new SocketServer(server, { cors: { origin: false }, maxHttpBufferSize: 1e6, pingInterval: 25_000, pingTimeout: 30_000,
  allowRequest: socketAllowed });
io.on("connection", (socket) => {
  if (needsJpeg(socket.handshake.headers)) socket.join(JPEG_ROOM);
  console.log(`[socket] client connected (${io.engine.clientsCount} open)`);
  // While its socket sleeps, the phone app ignores read pushes if its UI is still running, so chats
  // read elsewhere stay unread there. Replay the last day's reads to each socket that (re)connects.
  setTimeout(() => {
    if (!socket.connected) return;
    for (const { guid } of recentlyRead.all(Date.now() - 86_400_000)) socket.emit("chat-read-status-changed", { chatGuid: guid, read: true });
  }, Number(env("READ_REPLAY_DELAY_MS", "1500")));
  socket.on("disconnect", (reason) => console.log(`[socket] client disconnected: ${reason} (${io.engine.clientsCount} open)`));
  // The BlueBubbles app's heartbeat: every 30 s it emits get-fcm-client and rebuilds the
  // socket after two missed acks. Answered like BlueBubbles Server does.
  socket.on("get-fcm-client", (_payload, ack) => {
    if (typeof ack !== "function") return;
    ack(fcm.enabled
      ? { status: 200, message: "Success", data: fcm.clientConfig }
      : { status: 500, message: "Google Services file not found.", error: { type: "Server Error", message: "Google Services file not found." } });
  });
});

// The scheduler sends through the API's sendText, and the API serves the scheduler's routes.
const fcm = new Fcm({ db, dir: FIREBASE_DIR });
const events = bus(io, fcm); // every event: open sockets + sleeping phones
const files = new Files({ db, engine });
const late = {};
const scheduler = new Scheduler({ db, model, sendText: (args) => late.sendText(args) });
const { router, sendText } = buildApi({ db, model, engine, files, scheduler, io: events, fcm, attachmentsDir: ATTACHMENTS_DIR, info: { version: VERSION },
  readReceipts: env("READ_RECEIPTS", "0") === "1" });
late.sendText = sendText;
app.use("/api/v1", router);
app.use("/api/v2", buildApiV2({ db, model, engine }));
app.get("/setup", (req, res) => res.sendFile(path.join(here, "setup.html")));
app.use((req, res) => fail(res, 404, "Not found", "Not Found"));

// ── Internal app (engine -> server) ────────────────────────────────────────
const ENGINE_DIGEST = digest(ENGINE_TOKEN);
let ingest;
const internal = express();
internal.use(express.json({ limit: "5mb" }));
internal.get("/healthz", (req, res) => res.json({ ok: true, engine: engine.status.state }));
internal.post("/engine/event", (req, res) => {
  const given = req.get("x-engine-token");
  if (!given || !timingSafeEqual(digest(given), ENGINE_DIGEST)) return res.status(401).json({ error: "unauthorized" });
  try {
    db.transaction(() => ingest.apply(req.body))();
    res.json({ ok: true });
  } catch (e) {
    console.error(`[ingest] ${req.body?.type ?? "?"}: ${e.stack ?? e}`);
    res.status(500).json({ error: e.message }); // the engine keeps it in its journal and retries
  }
});

const NOTICE_DIGEST = NOTICE_TOKEN ? digest(NOTICE_TOKEN) : null;
internal.post("/notice", (req, res) => {
  const given = req.get("x-notice-token");
  if (!NOTICE_DIGEST || !given || !timingSafeEqual(digest(given), NOTICE_DIGEST)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  const text = String(req.body?.text ?? "").trim();
  if (!text) return res.status(400).json({ error: "text is required" });
  db.transaction(() => ingest.notice(text))();
  res.json({ ok: true });
});

function applyState(st) {
  engine.status = { ...engine.status, ...st };
  if (Array.isArray(st.handles)) model.myHandles = st.handles.map(normalizeAddress);
  console.log(`[engine] state ${st.state}${st.detail ? `: ${st.detail}` : ""} (${model.myHandles.length} handle(s))`);
}
ingest = new Ingest({ db, model, io: events, attachmentsDir: ATTACHMENTS_DIR, files, onState: applyState,
  typingTimeoutMs: Number(env("TYPING_TIMEOUT_MS", "60000")) });
// Once, and late enough that the clients have reconnected to hear it.
setTimeout(() => {
  const n = ingest.clearOldSendErrors();
  if (n) console.log(`[ingest] cleared ${n} stale send error mark(s)`);
}, Number(env("CLEAR_ERRORS_DELAY_MS", "45000"))).unref();

// Pick up the handles on boot (and whenever the engine restarts without telling us).
async function pollStatus() {
  const st = await engine.refreshStatus();
  if (Array.isArray(st.handles) && st.handles.length) model.myHandles = st.handles.map(normalizeAddress);
}
setInterval(pollStatus, 60_000).unref();
pollStatus();

server.listen(PORT, () => console.log(`[server] ${VERSION} listening on :${PORT} (api), :${INTERNAL_PORT} (engine events)`));
http.createServer(internal).listen(INTERNAL_PORT);
scheduler.start();
