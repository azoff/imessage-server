// The BlueBubbles Server REST API (/api/v1, plus /api/v2/facetime/call), as the
// BlueBubbles Android client 2.1.6 calls it (lib/services/network/api/*.dart).
// Every route needs the password (?guid= or ?password=). Features this server
// does not have answer 404/501 with BlueBubbles' error shape, and the client
// carries on without them.
import express from "express";
import multer from "multer";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EngineError } from "./engine.js";
import { normalizeAddress, toUri, STYLE_GROUP } from "./model.js";
import { displayFile, forClient, isHeic, jpegName, needsJpeg } from "./heic.js";
import { isCaf, m4aName, playableFile } from "./audio.js";

// Clients that can't read HEIC see those photos listed as JPEG (heic.js)
export const ok = (res, data, extra = {}) =>
  res.json({ status: 200, message: "Success", data: forClient(data, needsJpeg(res.req?.headers)), ...extra });
export const fail = (res, status, message, type = "Server Error") =>
  res.status(status).json({ status, message, error: { type, message } });

const splitWith = (w) => (Array.isArray(w) ? w : String(w ?? "").split(","))
  .map((s) => s.trim().toLowerCase()).filter(Boolean);
const int = (v, d) => (v === undefined || v === null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function buildApi({ db, model, engine, scheduler, io, fcm, attachmentsDir, info, readReceipts = false }) {
  const r = express.Router();
  const upload = multer({ dest: path.join(attachmentsDir, "incoming-uploads"), limits: { fileSize: 100 * 1024 * 1024 } });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  const chatOr404 = (res, guid) => {
    const chat = model.q.chatByGuid.get(guid);
    if (!chat) fail(res, 404, "Chat does not exist!", "Not Found");
    return chat;
  };

  // ── Server ───────────────────────────────────────────────────────────────
  r.get("/ping", (req, res) => ok(res, "pong"));

  r.get("/server/info", wrap(async (req, res) => {
    const st = await engine.refreshStatus();
    const email = (st.handles ?? []).map(normalizeAddress).find((h) => h.includes("@")) ?? null;
    ok(res, {
      computer_id: "imessage-server",
      os_version: "15.1",
      server_version: "1.9.9",
      server_build_version: info.version,
      api_versions: [1, 2],
      private_api: true,
      helper_connected: st.state === "ready",
      proxy_service: "dynamic-dns",
      detected_icloud: email,
      detected_imessage: email,
      macos_time_sync: null,
      local_ipv4s: [],
      local_ipv6s: [],
      // imessage-server extras, for scripts and the setup page:
      engine_state: st.state,
      engine_detail: st.detail ?? null,
      handles: st.handles ?? [],
    });
  }));

  r.get("/server/statistics/totals", (req, res) => ok(res, {
    handles: db.prepare("SELECT COUNT(*) n FROM handle").get().n,
    messages: db.prepare("SELECT COUNT(*) n FROM message").get().n,
    chats: db.prepare("SELECT COUNT(*) n FROM chat").get().n,
    attachments: db.prepare("SELECT COUNT(*) n FROM attachment").get().n,
  }));
  r.get("/server/statistics/media", (req, res) => ok(res, {
    images: db.prepare("SELECT COUNT(*) n FROM attachment WHERE mime_type LIKE 'image/%'").get().n,
    videos: db.prepare("SELECT COUNT(*) n FROM attachment WHERE mime_type LIKE 'video/%'").get().n,
    locations: 0,
  }));
  // The app's settings screen offers server updates; this server updates through its image.
  r.get("/server/update/check", (req, res) => ok(res, { available: false, current: "1.9.9", metadata: null }));

  // Firebase: the client's push config and its device token. Without credentials the
  // client is told so ("Google Services file not found.") and keeps its socket open instead.
  r.get("/fcm/client", (req, res) =>
    fcm.enabled ? ok(res, fcm.clientConfig) : fail(res, 500, "Google Services file not found."));
  r.post("/fcm/device", (req, res) => {
    if (!fcm.enabled) return fail(res, 500, "Google Services file not found.");
    try { fcm.register(req.body.name, req.body.identifier); } catch (e) { return fail(res, 400, e.message, "Validation Error"); }
    ok(res, null);
  });

  // ── Chats ────────────────────────────────────────────────────────────────
  r.get("/chat/count", (req, res) => ok(res, { total: db.prepare("SELECT COUNT(*) n FROM chat").get().n, breakdown: {} }));

  r.post("/chat/query", (req, res) => {
    const w = splitWith(req.body.with);
    const limit = clamp(int(req.body.limit, 1000), 1, 1000);
    const offset = int(req.body.offset, 0);
    const rows = db.prepare(`SELECT c.*, (SELECT MAX(date_created) FROM message m WHERE m.chat_rowid = c.rowid) AS last_at
      FROM chat c ORDER BY last_at DESC NULLS LAST, c.rowid DESC LIMIT ? OFFSET ?`).all(limit, offset);
    const total = db.prepare("SELECT COUNT(*) n FROM chat").get().n;
    ok(res, rows.map((c) => model.chatJson(c, {
      withLastMessage: w.includes("lastmessage") || w.includes("last-message"),
      withParticipants: true,
    })), { metadata: { count: rows.length, total, offset, limit } });
  });

  r.get("/chat/:guid", (req, res) => {
    const chat = chatOr404(res, req.params.guid);
    if (!chat) return;
    const w = splitWith(req.query.with);
    ok(res, model.chatJson(chat, { withLastMessage: w.includes("lastmessage"), withParticipants: true }));
  });

  // Rename a group (BlueBubbles' "update chat"): sent to everyone like a Messages rename, shown as a group event
  r.put("/chat/:guid", wrap(async (req, res) => {
    const chat = chatOr404(res, req.params.guid);
    if (!chat) return;
    const name = String(req.body?.displayName ?? "").trim();
    if (chat.style !== STYLE_GROUP) return fail(res, 400, "Only group chats have names", "Validation Error");
    // an empty name removes it, as Messages does
    if (name === (chat.display_name ?? "")) return ok(res, model.chatJson(chat, { withParticipants: true }));
    const sent = await engine.post("/rename", { ...model.sendTarget(chat), name });
    const now = Date.now();
    db.prepare("UPDATE chat SET display_name = ? WHERE rowid = ?").run(name || null, chat.rowid);
    db.prepare(`INSERT INTO message (guid, chat_rowid, is_from_me, date_created, date_updated, item_type, group_title)
      VALUES (?, ?, 1, ?, ?, 2, ?) ON CONFLICT(guid) DO NOTHING`).run(sent.guid, chat.rowid, now, now, name || null);
    const json = model.messageJson(model.q.msgByGuid.get(sent.guid));
    io.emit("new-message", json);
    io.emit("group-name-change", json);
    ok(res, model.chatJson(model.q.chatById.get(chat.rowid), { withParticipants: true }));
  }));

  r.get("/chat/:guid/message", (req, res) => {
    const chat = chatOr404(res, req.params.guid);
    if (!chat) return;
    const { rows, metadata } = queryMessages({ ...req.query, chatGuid: chat.guid });
    ok(res, rows.map((m) => model.messageJson(m, { withChats: false })), { metadata });
  });

  r.post("/chat/new", wrap(async (req, res) => {
    const addresses = (req.body.addresses ?? []).map(normalizeAddress).filter(Boolean);
    if (!addresses.length) return fail(res, 400, "No addresses provided!", "Validation Error");
    const { chat } = model.resolveChat({ participants: [...addresses, model.defaultHandle()].filter(Boolean) });
    if (req.body.message) await sendText({ chat, text: req.body.message });
    ok(res, model.chatJson(model.q.chatByGuid.get(chat.guid), { withLastMessage: true }));
  }));

  r.post("/chat/:guid/read", wrap(async (req, res) => {
    const chat = chatOr404(res, req.params.guid);
    if (!chat) return;
    db.prepare("UPDATE chat SET last_read_at = ? WHERE rowid = ?").run(Date.now(), chat.rowid);
    io.emit("chat-read-status-changed", { chatGuid: chat.guid, read: true });
    if (!readReceipts) return ok(res, null); // syncs our own devices only; READ_RECEIPTS=1 tells the sender too
    const last = db.prepare("SELECT guid FROM message WHERE chat_rowid = ? AND is_from_me = 0 ORDER BY date_created DESC LIMIT 1").get(chat.rowid);
    if (last) await engine.post("/read", { ...model.sendTarget(chat), target: last.guid }).catch(() => {});
    ok(res, null);
  }));

  r.post("/chat/:guid/unread", (req, res) => {
    const chat = chatOr404(res, req.params.guid);
    if (!chat) return;
    db.prepare("UPDATE chat SET last_read_at = NULL WHERE rowid = ?").run(chat.rowid);
    io.emit("chat-read-status-changed", { chatGuid: chat.guid, read: false });
    ok(res, null);
  });

  const typing = (on) => wrap(async (req, res) => {
    const chat = chatOr404(res, req.params.guid);
    if (!chat) return;
    await engine.post("/typing", { ...model.sendTarget(chat), typing: on });
    ok(res, null);
  });
  r.post("/chat/:guid/typing", typing(true));
  r.delete("/chat/:guid/typing", typing(false));

  // ── Handles ──────────────────────────────────────────────────────────────
  r.get("/handle/count", (req, res) => ok(res, { total: db.prepare("SELECT COUNT(*) n FROM handle").get().n }));

  r.post("/handle/query", (req, res) => {
    const limit = clamp(int(req.body.limit, 1000), 1, 1000);
    const offset = int(req.body.offset, 0);
    const rows = req.body.address
      ? db.prepare("SELECT * FROM handle WHERE address = ?").all(normalizeAddress(req.body.address))
      : db.prepare("SELECT * FROM handle ORDER BY rowid LIMIT ? OFFSET ?").all(limit, offset);
    const total = db.prepare("SELECT COUNT(*) n FROM handle").get().n;
    ok(res, rows.map((h) => model.handleJson(h)), { metadata: { count: rows.length, total, offset, limit } });
  });

  const availability = (kind) => wrap(async (req, res) => {
    const address = normalizeAddress(req.query.address);
    if (!address) return fail(res, 400, "No address provided!", "Validation Error");
    const out = await engine.post("/validate", { targets: [toUri(address)], facetime: kind === "facetime" });
    ok(res, { available: (out.valid ?? []).length > 0 });
  });
  r.get("/handle/availability/imessage", availability("imessage"));
  r.get("/handle/availability/facetime", availability("facetime"));

  // Focus: the app shows "notifications silenced" for anything but "none", so only a known Focus says otherwise
  r.get("/handle/:address/focus", wrap(async (req, res) => {
    const address = normalizeAddress(req.params.address);
    let status = "none";
    if (address && address !== model.noticeAddress) {
      try {
        if ((await engine.post("/focus", { address: toUri(address) })).status === "silenced") status = "silenced";
      } catch (e) {
        if (!(e instanceof EngineError)) throw e;
      }
    }
    ok(res, { status });
  }));

  r.get("/handle/:address", (req, res) => {
    const h = model.q.handleByAddr.get(normalizeAddress(req.params.address));
    if (!h) return fail(res, 404, "Handle does not exist!", "Not Found");
    ok(res, model.handleJson(h));
  });

  // ── Messages ─────────────────────────────────────────────────────────────
  // The `where` forms the app sends (BlueBubbles Server takes SQL; we take these shapes only):
  // incremental sync asks for `message.ROWID > :startRowId` (and `<= :endRowId`); receipt passes for `message.guid IN (:guids)`;
  // search for `message.text LIKE :term`, without tapbacks, maybe narrowed to a chat, a sender or from me.
  // Ignoring them made every sync return the whole history, and every search the latest messages.
  const WHERE = /^\s*message\.(ROWID|guid)\s*(>=|<=|=|>|<|IN)\s*\(?\s*:(\w+)\s*\)?\s*$/i;
  const SEARCH = [
    // LIKE folds only ASCII case in SQLite; this folds every script's
    [/^\s*message\.text\s+LIKE\s+:(\w+)(\s+COLLATE\s+NOCASE)?\s*$/i, (v) => ({ clause: "fold(m.text) LIKE fold(?)", args: [String(v)] })],
    [/^\s*message\.associated_message_guid\s+IS\s+NULL\s*$/i, () => ({ clause: "m.associated_guid IS NULL", args: [] })],
    [/^\s*chat\.guid\s*=\s*:(\w+)\s*$/i, (v) => ({ clause: "m.chat_rowid = (SELECT rowid FROM chat WHERE guid = ?)", args: [String(v)] })],
    [/^\s*message\.is_from_me\s*=\s*:(\w+)\s*$/i, (v) => ({ clause: "m.is_from_me = ?", args: [truthy(v) ? 1 : 0] })],
    [/^\s*handle\.id\s*=\s*:(\w+)\s*$/i,
      (v) => ({ clause: "m.handle_rowid = (SELECT rowid FROM handle WHERE address = ?)", args: [normalizeAddress(String(v))] })],
  ];
  db.function("fold", { deterministic: true }, (s) => (s == null ? null : String(s).toLocaleLowerCase()));
  const truthy = (v) => v === true || /^(1|true)$/i.test(String(v));
  function whereStatement(w) {
    const statement = String(w?.statement ?? "");
    for (const [re, build] of SEARCH) {
      const s = re.exec(statement);
      if (!s) continue;
      const value = s[1] ? w.args?.[s[1]] : null;
      if (s[1] && value === undefined) break;
      return build(value);
    }
    const m = WHERE.exec(statement);
    const value = m ? w.args?.[m[3]] : undefined;
    if (!m || value === undefined) {
      console.warn(`[query] unsupported where statement ignored: ${statement.slice(0, 80)}`);
      return null;
    }
    const column = m[1].toUpperCase() === "ROWID" ? "m.rowid" : "m.guid";
    const op = m[2].toUpperCase();
    if (op === "IN") {
      const list = (Array.isArray(value) ? value : [value]).slice(0, 1000);
      if (!list.length) return { clause: "0", args: [] };
      return { clause: `${column} IN (${list.map(() => "?").join(",")})`, args: list.map(String) };
    }
    return { clause: `${column} ${op} ?`, args: [column === "m.rowid" ? int(value, 0) : String(value)] };
  }

  function queryMessages(p) {
    const where = [];
    const args = [];
    if (p.chatGuid) {
      where.push("m.chat_rowid = (SELECT rowid FROM chat WHERE guid = ?)");
      args.push(p.chatGuid);
    }
    // `after`/`before` are ms and compare the send time (dateCreated), as BlueBubbles Server does.
    // Catch-up clients (KB, the app's incremental sync) ask "after my last message"; imported
    // history keeps its original send times, so an import never floods them.
    if (p.after !== undefined && p.after !== null && p.after !== "") {
      where.push("m.date_created > ?");
      args.push(int(p.after, 0));
    }
    if (p.before !== undefined && p.before !== null && p.before !== "") {
      where.push("m.date_created < ?");
      args.push(int(p.before, 0));
    }
    for (const w of Array.isArray(p.where) ? p.where : []) {
      const sql = whereStatement(w);
      if (sql) { where.push(sql.clause); args.push(...sql.args); }
    }
    const sort = String(p.sort ?? "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC";
    const limit = clamp(int(p.limit, 100), 1, 1000);
    const offset = int(p.offset, 0);
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT m.* FROM message m ${clause} ORDER BY m.date_created ${sort}, m.rowid ${sort} LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) n FROM message m ${clause}`).get(...args).n;
    return { rows, metadata: { count: rows.length, total, offset, limit } };
  }

  const countMessages = (req, res, column) => {
    const where = [];
    const args = [];
    if (req.query.after) { where.push(`${column} > ?`); args.push(int(req.query.after, 0)); }
    if (req.query.before) { where.push(`${column} < ?`); args.push(int(req.query.before, 0)); }
    if (req.query.chatGuid) { where.push("chat_rowid = (SELECT rowid FROM chat WHERE guid = ?)"); args.push(req.query.chatGuid); }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    ok(res, { total: db.prepare(`SELECT COUNT(*) n FROM message ${clause}`).get(...args).n });
  };
  r.get("/message/count", (req, res) => countMessages(req, res, "date_created"));
  r.get("/message/count/updated", (req, res) => countMessages(req, res, "date_updated"));
  r.get("/message/count/me", (req, res) => ok(res, { total: db.prepare("SELECT COUNT(*) n FROM message WHERE is_from_me = 1").get().n }));

  r.post("/message/query", (req, res) => {
    // Incremental sync files each message under message.chats[0], so chats are always included.
    const { rows, metadata } = queryMessages(req.body ?? {});
    ok(res, rows.map((m) => model.messageJson(m)), { metadata });
  });

  // ── Scheduled messages (before /message/:guid so "schedule" isn't a guid) ──
  r.get("/message/schedule", (req, res) => ok(res, scheduler.list()));
  r.post("/message/schedule", (req, res) => {
    try { ok(res, scheduler.create(req.body)); } catch (e) { fail(res, 400, e.message, "Validation Error"); }
  });
  r.put("/message/schedule/:id", (req, res) => {
    try { ok(res, scheduler.update(Number(req.params.id), req.body)); } catch (e) { fail(res, e.status ?? 400, e.message); }
  });
  r.delete("/message/schedule/:id", (req, res) => {
    scheduler.remove(Number(req.params.id));
    ok(res, null);
  });

  r.get("/message/:guid", (req, res) => {
    const m = model.q.msgByGuid.get(req.params.guid);
    if (!m) return fail(res, 404, "Message does not exist!", "Not Found");
    ok(res, model.messageJson(m));
  });

  /** Sends through the engine, records the outgoing row, echoes it to every client. */
  async function sendText({ chat, text, subject, effect, replyGuid, replyPart, attachments = [], tempGuid, voice = false }) {
    if (chat.identifier === model.noticeAddress) throw new EngineError(400, "This chat only receives notices from the server");
    const target = model.sendTarget(chat);
    let reply = null;
    if (replyGuid) {
      const orig = model.q.msgByGuid.get(replyGuid);
      reply = { guid: replyGuid, part: `${replyPart ?? 0}:0:${(orig?.text ?? "").length}` };
    }
    const sent = await engine.post("/send", {
      ...target, text: text ?? "", subject: subject || null, effect: effect || null,
      replyGuid: reply?.guid ?? null, replyPart: reply?.part ?? null,
      attachments: attachments.map((a) => ({ path: a.path, name: a.name, mime: a.mime })),
      voice: !!voice,
    });
    const now = Date.now();
    db.prepare(`INSERT INTO message (guid, chat_rowid, handle_rowid, is_from_me, text, subject, effect, date_created, date_updated,
      thread_guid, thread_part) VALUES (?, ?, NULL, 1, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(guid) DO NOTHING`)
      .run(sent.guid, chat.rowid, text ?? "", subject || null, effect || null, sent.timestamp || now, now,
        reply?.guid ?? null, reply?.part ?? null);
    const m = model.q.msgByGuid.get(sent.guid);
    for (const a of attachments) {
      db.prepare(`INSERT INTO attachment (guid, message_rowid, transfer_name, mime_type, uti, total_bytes, path, is_outgoing)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1) ON CONFLICT(guid) DO NOTHING`)
        .run(a.guid, m.rowid, a.name, a.mime, a.uti ?? null, a.size, a.path);
    }
    const json = model.messageJson(m, { tempGuid });
    io.emit("new-message", json);
    return json;
  }

  r.post("/message/text", wrap(async (req, res) => {
    const b = req.body ?? {};
    const chat = chatOr404(res, b.chatGuid);
    if (!chat) return;
    ok(res, await sendText({ chat, text: b.message, subject: b.subject, effect: b.effectId, replyGuid: b.selectedMessageGuid,
      replyPart: b.partIndex, tempGuid: b.tempGuid }));
  }));

  r.post("/message/attachment", upload.single("attachment"), wrap(async (req, res) => {
    const b = req.body ?? {};
    // A refused upload would otherwise stay in incoming-uploads for good; remove it before answering.
    if (req.file && !model.q.chatByGuid.get(b.chatGuid ?? "")) fs.rmSync(req.file.path, { force: true });
    const chat = chatOr404(res, b.chatGuid);
    if (!chat) return;
    if (!req.file) return fail(res, 400, "No attachment provided!", "Validation Error");
    const guid = randomUUID().toUpperCase();
    const name = path.basename(b.name || req.file.originalname || "attachment");
    const dir = path.join(attachmentsDir, guid);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name);
    fs.renameSync(req.file.path, dest);
    const att = { guid, name, mime: req.file.mimetype || "application/octet-stream", size: req.file.size, path: dest };
    // isAudioMessage: a recording, shown as a voice message bubble (multipart fields arrive as strings)
    const voice = b.isAudioMessage === true || b.isAudioMessage === "true";
    ok(res, await sendText({ chat, text: "", subject: b.subject, effect: b.effectId, replyGuid: b.selectedMessageGuid, voice,
      replyPart: b.partIndex, attachments: [att], tempGuid: b.tempGuid }));
  }));

  r.post("/message/react", wrap(async (req, res) => {
    const b = req.body ?? {};
    const chat = chatOr404(res, b.chatGuid);
    if (!chat) return;
    let name = String(b.reaction ?? "");
    const enable = !name.startsWith("-");
    name = name.replace(/^-/, "");
    if (name === "emoji") name = b.emoji;
    const sent = await engine.post("/react", { ...model.sendTarget(chat), target: b.selectedMessageGuid,
      targetPart: int(b.partIndex, 0), targetText: b.selectedMessageText ?? "", reaction: name, enable });
    const now = Date.now();
    const type = ["love", "like", "dislike", "laugh", "emphasize", "question"].includes(name) ? name : "emoji";
    db.prepare(`INSERT INTO message (guid, chat_rowid, is_from_me, date_created, date_updated, associated_guid, associated_type,
      associated_emoji) VALUES (?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT(guid) DO NOTHING`)
      .run(sent.guid, chat.rowid, now, now, `p:${int(b.partIndex, 0)}/${b.selectedMessageGuid}`,
        enable ? type : `-${type}`, type === "emoji" ? name : null);
    const json = model.messageJson(model.q.msgByGuid.get(sent.guid), { tempGuid: b.tempGuid });
    io.emit("new-message", json);
    ok(res, json);
  }));

  r.post("/message/:guid/edit", wrap(async (req, res) => {
    const m = model.q.msgByGuid.get(req.params.guid);
    if (!m) return fail(res, 404, "Message does not exist!", "Not Found");
    const chat = model.q.chatById.get(m.chat_rowid);
    const part = int(req.body.partIndex, 0);
    await engine.post("/edit", { ...model.sendTarget(chat), target: m.guid, part, text: req.body.editedMessage ?? "" });
    const now = Date.now();
    const info = (m.summary_info ? JSON.parse(m.summary_info) : [{}])[0] ?? {};
    info.editedParts = [...new Set([...(info.editedParts ?? []), part])];
    db.prepare("UPDATE message SET text = ?, date_edited = ?, summary_info = ?, date_updated = ? WHERE rowid = ?")
      .run(req.body.editedMessage ?? "", now, JSON.stringify([info]), now, m.rowid);
    const json = model.messageJson(model.q.msgById.get(m.rowid));
    io.emit("updated-message", json);
    ok(res, json);
  }));

  r.post("/message/:guid/unsend", wrap(async (req, res) => {
    const m = model.q.msgByGuid.get(req.params.guid);
    if (!m) return fail(res, 404, "Message does not exist!", "Not Found");
    const chat = model.q.chatById.get(m.chat_rowid);
    const part = int(req.body.partIndex, 0);
    await engine.post("/unsend", { ...model.sendTarget(chat), target: m.guid, part });
    const now = Date.now();
    const info = (m.summary_info ? JSON.parse(m.summary_info) : [{}])[0] ?? {};
    info.retractedParts = [...new Set([...(info.retractedParts ?? []), part])];
    db.prepare("UPDATE message SET text = '', date_edited = ?, summary_info = ?, date_updated = ? WHERE rowid = ?")
      .run(now, JSON.stringify([info]), now, m.rowid);
    const json = model.messageJson(model.q.msgById.get(m.rowid));
    io.emit("updated-message", json);
    ok(res, json);
  }));

  // ── Attachments ──────────────────────────────────────────────────────────
  r.get("/attachment/count", (req, res) => ok(res, { total: db.prepare("SELECT COUNT(*) n FROM attachment").get().n }));
  r.get("/attachment/:guid", (req, res) => {
    const a = db.prepare("SELECT * FROM attachment WHERE guid = ?").get(req.params.guid);
    if (!a) return fail(res, 404, "Attachment does not exist!", "Not Found");
    ok(res, model.attachmentJson(a));
  });
  r.get("/attachment/:guid/download", wrap(async (req, res) => {
    let a = db.prepare("SELECT * FROM attachment WHERE guid = ?").get(req.params.guid);
    // Imported history: the file stays in iCloud until someone opens it.
    if (a && !a.path && a.ck_record) {
      const got = await engine.call("POST", "/icloud/attachment", { record: a.ck_record, guid: a.guid, name: a.transfer_name }, 600_000);
      db.prepare("UPDATE attachment SET path = ?, total_bytes = ? WHERE rowid = ?").run(got.path, got.size || a.total_bytes, a.rowid);
      a = db.prepare("SELECT * FROM attachment WHERE rowid = ?").get(a.rowid);
    }
    if (!a || !a.path) return fail(res, 404, "Attachment does not exist!", "Not Found");
    const resolved = path.resolve(a.path);
    if (!resolved.startsWith(path.resolve(attachmentsDir) + path.sep) || !fs.existsSync(resolved)) {
      return fail(res, 404, "Attachment file is missing!", "Not Found");
    }
    const original = String(req.query.original ?? "") === "true";
    const shown = original ? null
      : isCaf(a) ? await playableFile(resolved)
      : isHeic(a.mime_type) && needsJpeg(req.headers) ? await displayFile(resolved) : null;
    const name = !shown ? a.transfer_name : isCaf(a) ? m4aName(a.transfer_name) : jpegName(a.transfer_name);
    res.type(shown?.mime ?? (a.mime_type || "application/octet-stream"));
    res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(name)}"`);
    res.sendFile(shown?.file ?? resolved);
  }));

  // ── FaceTime ─────────────────────────────────────────────────────────────
  r.post("/facetime/answer/:uuid", wrap(async (req, res) => {
    const out = await engine.post("/facetime/answer", { uuid: req.params.uuid });
    db.prepare("UPDATE facetime_call SET status = 'answered', link = ?, updated = ? WHERE uuid = ?").run(out.link, Date.now(), req.params.uuid);
    ok(res, { link: out.link });
  }));
  r.post("/facetime/leave/:uuid", wrap(async (req, res) => {
    await engine.post("/facetime/leave", { uuid: req.params.uuid });
    db.prepare("UPDATE facetime_call SET status = 'ended', updated = ? WHERE uuid = ?").run(Date.now(), req.params.uuid);
    ok(res, null);
  }));
  r.post("/facetime/decline/:uuid", wrap(async (req, res) => {
    await engine.post("/facetime/decline", { uuid: req.params.uuid });
    ok(res, null);
  }));

  // ── Find My ──────────────────────────────────────────────────────────────
  // ── iCloud account (the app's Settings > Profile page) ─────────────────
  r.get("/icloud/account", wrap(async (req, res) => {
    const st = await engine.refreshStatus();
    const handles = (st.handles ?? []).map(normalizeAddress).filter(Boolean);
    const email = handles.find((h) => h.includes("@"));
    ok(res, {
      account_name: "iMessage",
      apple_id: email ?? handles[0] ?? "",
      login_status_message: st.state === "ready" ? "Connected" : "Disconnected",
      sms_forwarding_enabled: false, // SMS stays on the phone
      sms_forwarding_capable: false,
      vetted_aliases: handles.map((h) => ({ Alias: h, Status: 3 })), // 3: in use
      active_alias: model.defaultHandle(),
    });
  }));
  // The account's own contact card (name and photo) isn't something this server has.
  r.get("/icloud/contact", (req, res) => ok(res, {}));
  r.post("/icloud/account/alias", (req, res) => {
    const alias = normalizeAddress(req.body?.alias);
    if (!alias || !model.isMine(alias)) return fail(res, 400, "That alias isn't one of this account's handles", "Validation Error");
    model.q.putSetting.run("active_alias", alias);
    ok(res, { active_alias: alias });
  });

  r.get("/icloud/findmy/devices", wrap(async (req, res) => ok(res, (await engine.get("/findmy/devices")).devices)));
  r.post("/icloud/findmy/devices/refresh", wrap(async (req, res) => ok(res, (await engine.post("/findmy/devices/refresh")).devices)));
  r.get("/icloud/findmy/friends", wrap(async (req, res) => ok(res, (await engine.get("/findmy/friends")).friends)));
  r.post("/icloud/findmy/friends/refresh", wrap(async (req, res) => ok(res, (await engine.post("/findmy/friends/refresh")).friends)));

  // ── Contacts: the Android app uploads its address book (Settings > Contacts > upload, or
  // automatically), and desktop clients, which have none of their own, read it back. ──────────
  const addrList = (v) => [...new Set((Array.isArray(v) ? v : []).map((e) => String(e && typeof e === "object" ? e.address ?? "" : e ?? "").trim()).filter(Boolean))];
  const str = (v) => (v == null || v === "" ? null : String(v));
  const contactJson = (c, avatar) => {
    const out = {
      id: c.id, externalId: c.external_id, sourceType: "db",
      firstName: c.first_name, lastName: c.last_name, displayName: c.display_name,
      phoneNumbers: JSON.parse(c.phones).map((address) => ({ address, label: null })),
      emails: JSON.parse(c.emails).map((address) => ({ address, label: null })),
    };
    if (avatar) out.avatar = c.avatar ?? "";
    return out;
  };
  const cq = {
    page: db.prepare("SELECT * FROM contact ORDER BY id LIMIT ? OFFSET ?"),
    allSorted: db.prepare("SELECT * FROM contact ORDER BY id"),
    delUntagged: db.prepare("DELETE FROM contact WHERE external_id IS NULL"),
    all: db.prepare("SELECT * FROM contact"),
    byExt: db.prepare("SELECT id FROM contact WHERE external_id = ?").pluck(),
    ins: db.prepare(`INSERT INTO contact (external_id, first_name, last_name, display_name, phones, emails, avatar, updated)
      VALUES (@external_id, @first_name, @last_name, @display_name, @phones, @emails, @avatar, @updated)`),
    upd: db.prepare(`UPDATE contact SET external_id = COALESCE(@external_id, external_id), first_name = @first_name,
      last_name = @last_name, display_name = @display_name, phones = @phones, emails = @emails,
      avatar = COALESCE(@avatar, avatar), updated = @updated WHERE id = @id`),
    del: db.prepare("DELETE FROM contact WHERE id = ?"),
  };
  const contactRow = (c) => ({
    external_id: str(c.externalId), first_name: str(c.firstName), last_name: str(c.lastName),
    display_name: str(c.displayName), phones: JSON.stringify(addrList(c.phoneNumbers)),
    emails: JSON.stringify(addrList(c.emails)), avatar: str(c.avatar), updated: Date.now(),
  });
  const bodyList = (req) => (Array.isArray(req.body) ? req.body : Array.isArray(req.body?.contacts) ? req.body.contacts : []);

  // Paged only when asked: the released app reads everything in one request and stops there.
  r.get("/contact", (req, res) => {
    const avatar = String(req.query.extraProperties ?? "").includes("avatar");
    if (req.query.limit == null) return ok(res, cq.allSorted.all().map((c) => contactJson(c, avatar)));
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 1000, 1), 1000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    ok(res, cq.page.all(limit, offset).map((c) => contactJson(c, avatar)));
  });
  r.post("/contact/query", (req, res) => {
    const want = new Set((req.body?.addresses ?? []).map(normalizeAddress).filter(Boolean));
    ok(res, cq.all.all().filter((c) => [...JSON.parse(c.phones), ...JSON.parse(c.emails)]
      .some((a) => want.has(normalizeAddress(a)))).map((c) => contactJson(c, true)));
  });
  // Create; one whose externalId is already here updates it instead (a re-upload after a lost reply).
  // The released app tags nothing and uploads the whole address book each time: such an upload
  // replaces the untagged contacts rather than adding a second copy of each.
  r.post("/contact", (req, res) => {
    const n = db.transaction((list) => {
      if (list.length && list.every((c) => !c?.externalId)) cq.delUntagged.run();
      for (const c of list) {
        const row = contactRow(c);
        const id = row.external_id ? cq.byExt.get(row.external_id) : null;
        if (id) cq.upd.run({ ...row, id }); else cq.ins.run(row);
      }
      return list.length;
    })(bodyList(req));
    ok(res, { count: n });
  });
  r.put("/contact", (req, res) => {
    const n = db.transaction((list) => list.filter((c) => c.id != null && cq.upd.run({ ...contactRow(c), id: c.id }).changes).length)(bodyList(req));
    ok(res, { count: n });
  });
  r.delete("/contact", (req, res) => {
    const n = db.transaction((list) => list.filter((c) => cq.del.run(c && typeof c === "object" ? c.id : c).changes).length)(bodyList(req));
    ok(res, { count: n });
  });

  // ── Setup (imessage-server only; driven by /setup and phone-setup) ───────
  r.get("/setup/status", wrap(async (req, res) => ok(res, await engine.refreshStatus())));
  r.post("/setup/phone/gateway", wrap(async (req, res) => ok(res, await engine.post("/phone/gateway", { mccmnc: req.body.mccmnc }))));
  r.post("/setup/phone", wrap(async (req, res) => ok(res, await engine.post("/phone", { response: req.body.response }))));
  r.post("/setup/phone/skip", wrap(async (req, res) => ok(res, await engine.post("/phone/skip"))));
  r.post("/setup/login", wrap(async (req, res) =>
    ok(res, await engine.post("/login", { username: req.body.username, password: req.body.password }))));
  r.post("/setup/2fa", wrap(async (req, res) => ok(res, await engine.post("/login/2fa", { code: req.body.code }))));
  // Messages in iCloud: join the keychain with a trusted device's passcode, then import history.
  r.get("/setup/icloud", wrap(async (req, res) => ok(res, await engine.get("/icloud/status"))));
  r.get("/setup/icloud/devices", wrap(async (req, res) => ok(res, await engine.get("/icloud/devices"))));
  r.post("/setup/icloud/join", wrap(async (req, res) =>
    ok(res, await engine.post("/icloud/join", { device: Number(req.body.device), passcode: String(req.body.passcode ?? "") }))));
  r.post("/setup/icloud/import", wrap(async (req, res) =>
    ok(res, await engine.post("/icloud/import", req.body?.days === undefined ? {} : { days: Number(req.body.days) }))));

  r.use((req, res) => fail(res, 404, `Not supported by this server: ${req.method} ${req.path}`, "Not Found"));

  // eslint-disable-next-line no-unused-vars
  r.use((err, req, res, next) => {
    if (err instanceof EngineError) return fail(res, [400, 409, 503].includes(err.status) ? err.status : 500, err.message, "iMessage Error");
    console.error(`[api] ${req.method} ${req.path}: ${err.stack ?? err}`);
    fail(res, 500, err.message ?? "Internal error");
  });

  return { router: r, sendText };
}

/** POST /api/v2/facetime/call: ring one address and hand back a join link. */
export function buildApiV2({ db, model, engine }) {
  const r = express.Router();
  r.post("/facetime/call", async (req, res) => {
    const address = normalizeAddress((req.body.addresses ?? [])[0]);
    if (!address) return fail(res, 400, "No address provided!", "Validation Error");
    try {
      const out = await engine.post("/facetime/call", { target: toUri(address), video: req.body.video !== false });
      const now = Date.now();
      db.prepare(`INSERT INTO facetime_call (uuid, caller, is_video, status, link, created, updated) VALUES (?, ?, ?, 'outgoing', ?, ?, ?)
        ON CONFLICT(uuid) DO NOTHING`).run(out.uuid, address, req.body.video !== false ? 1 : 0, out.link, now, now);
      ok(res, { link: { url: out.link }, call: { call_uuid: out.uuid, status: "ringing", is_video: req.body.video !== false, address } });
    } catch (e) {
      fail(res, e.status === 400 ? 400 : 500, e.message, "FaceTime Error");
    }
  });
  r.use((req, res) => fail(res, 404, `Not supported by this server: ${req.method} ${req.path}`, "Not Found"));
  return r;
}
