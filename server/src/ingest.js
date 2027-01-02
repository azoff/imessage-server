// Engine events -> SQLite -> socket.io. The engine posts one event at a time
// to the internal port and acks its journal only after a 2xx, so every write
// here must be idempotent (keyed by message guid).
//
// Event types (engine/src/Engine.kt -> toEvent):
//   message, react, edit, unsend, typing, read, read-on-device, delivered,
//   rename, participants, send-failed, facetime, state
//   history: a batch from the Messages in iCloud import (engine History.kt):
//     {attachments: [...]} metadata, or {messages: [...]} message/react/rename
//     events. Stored without emitting anything: no sockets, no pushes. Clients
//     pick them up on their next sync (date_updated).
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { bodyOf, isFormatted } from "./rich.js";
import { normalizeAddress, NOTICE_NAME, STYLE_GROUP } from "./model.js";

const TAPBACKS = new Set(["love", "like", "dislike", "laugh", "emphasize", "question"]);

export class Ingest {
  constructor({ db, model, io, attachmentsDir, files, onState, typingTimeoutMs = 60_000 }) {
    this.db = db;
    this.model = model;
    this.io = io;
    this.attachmentsDir = attachmentsDir;
    this.files = files; // files.js: fetches what the engine left for after the message
    this.onState = onState;
    this.lastRenameAt = new Map(); // chat rowid -> newest imported rename's time, this process
    this.typingTimeoutMs = typingTimeoutMs;
    this.typers = new Map(); // chat guid -> Map(sender -> expiry timer), this process
    this.q = {
      insMsg: db.prepare(`INSERT INTO message
        (guid, chat_rowid, handle_rowid, is_from_me, text, subject, effect, date_created, date_updated,
         associated_guid, associated_type, associated_emoji, thread_guid, thread_part, item_type, group_action, group_title,
         date_delivered, date_read, imported, body)
        VALUES (@guid, @chat, @handle, @fromMe, @text, @subject, @effect, @ts, @now,
         @assocGuid, @assocType, @assocEmoji, @threadGuid, @threadPart, @itemType, @groupAction, @groupTitle, @delivered, @read, @imported, @body)
        ON CONFLICT(guid) DO NOTHING`),
      insAtt: db.prepare(`INSERT INTO attachment (guid, message_rowid, transfer_name, mime_type, uti, total_bytes, path, is_outgoing, mmcs)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(guid) DO NOTHING`),
      stageCloudAtt: db.prepare(`INSERT INTO cloud_attachment (guid, ck_record, name, mime_type, uti, total_bytes, is_outgoing)
        VALUES (@guid, @record, @name, @mime, @uti, @size, @outgoing)
        ON CONFLICT(guid) DO UPDATE SET ck_record = excluded.ck_record`),
      cloudAtt: db.prepare("SELECT * FROM cloud_attachment WHERE guid = ?"),
      insCloudAtt: db.prepare(`INSERT INTO attachment (guid, message_rowid, transfer_name, mime_type, uti, total_bytes, path, is_outgoing, ck_record)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?) ON CONFLICT(guid) DO NOTHING`),
      setChatReadUpTo: db.prepare("UPDATE chat SET last_read_at = MAX(COALESCE(last_read_at, 0), ?) WHERE rowid = ?"),
      setDelivered: db.prepare("UPDATE message SET date_delivered = ?, error = 0, date_updated = ? WHERE guid = ? AND date_delivered IS NULL"),
      setReadUpTo: db.prepare(`UPDATE message SET date_read = ?, date_updated = ?
        WHERE chat_rowid = ? AND is_from_me = 1 AND date_read IS NULL AND date_created <= ?`),
      setEdited: db.prepare("UPDATE message SET text = ?, body = ?, date_edited = ?, summary_info = ?, date_updated = ? WHERE guid = ?"),
      setRetracted: db.prepare("UPDATE message SET text = '', body = NULL, date_edited = ?, summary_info = ?, date_updated = ? WHERE guid = ?"),
      setError: db.prepare("UPDATE message SET error = ?, date_updated = ? WHERE guid = ?"),
      setChatName: db.prepare("UPDATE chat SET display_name = ? WHERE rowid = ?"),
      setChatRead: db.prepare("UPDATE chat SET last_read_at = ? WHERE rowid = ?"),
      upsertCall: db.prepare(`INSERT INTO facetime_call (uuid, caller, is_video, status, created, updated)
        VALUES (@uuid, @caller, @isVideo, @status, @now, @now)
        ON CONFLICT(uuid) DO UPDATE SET status = excluded.status, updated = excluded.updated`),
    };
  }

  emitMessage(event, rowGuid) {
    const m = this.model.q.msgByGuid.get(rowGuid);
    if (m) this.io.emit(event, this.model.messageJson(m));
  }

  apply(ev) {
    switch (ev.type) {
      case "state": return this.onState(ev);
      case "message": return this.message(ev);
      case "react": return this.react(ev);
      case "edit": return this.edit(ev);
      case "unsend": return this.unsend(ev);
      case "typing": return this.typing(ev);
      case "read": return this.read(ev);
      case "read-on-device": return this.readOnDevice(ev);
      case "delivered": return this.delivered(ev);
      case "rename": return this.rename(ev);
      case "participants": return this.participants(ev);
      case "send-failed": return this.sendFailed(ev);
      case "facetime": return this.facetime(ev);
      case "facetime-unreadable": return this.facetimeUnreadable(ev);
      case "history": return this.history(ev);
      default: return; // unknown types are acked and dropped
    }
  }

  insertMessage(ev, extra = {}) {
    const { chat } = this.model.resolveChat(ev);
    const fromMe = ev.fromMe ?? this.model.isMine(ev.sender);
    const handle = fromMe ? null : this.model.handle(ev.sender).rowid;
    const now = Date.now();
    const info = this.q.insMsg.run({
      guid: ev.guid, chat: chat.rowid, handle, fromMe: fromMe ? 1 : 0,
      text: ev.text ?? null, subject: ev.subject || null, effect: ev.effect || null,
      ts: ev.timestamp || now, now,
      assocGuid: null, assocType: null, assocEmoji: null,
      threadGuid: ev.replyGuid || null, threadPart: ev.replyGuid ? (ev.replyPart ?? "0:0:0") : null,
      itemType: 0, groupAction: 0, groupTitle: null, delivered: fromMe ? null : now, read: null, imported: 0, body: this.body(ev),
      ...extra,
    });
    return { chat, inserted: info.changes > 0 };
  }

  /** attributedBody for a message with formatting or mentions; plain ones need none. */
  body(ev) {
    return isFormatted(ev.parts) ? JSON.stringify(bodyOf(ev.parts, (ev.attachments ?? []).map((a) => a.guid))) : null;
  }

  message(ev) {
    const { chat, inserted } = this.insertMessage(ev);
    if (!inserted) return;
    const m = this.model.q.msgByGuid.get(ev.guid);
    for (const a of ev.attachments ?? []) {
      this.q.insAtt.run(a.guid, m.rowid, a.name || "attachment", a.mime || null, a.uti || null, a.size || 0, a.path || null,
        m.is_from_me, a.mmcs ? JSON.stringify(a.mmcs) : null);
    }
    if (!m.is_from_me) this.setTyping(chat.guid, ev.sender, false, true);
    this.emitMessage("new-message", ev.guid);
    for (const a of ev.attachments ?? []) if (!a.path && a.mmcs) this.files?.prefetch(a.guid);
  }

  /** A status notice from another service on this host: an incoming message in a local-only chat. */
  notice(text) {
    const sender = this.model.noticeAddress;
    this.message({ type: "message", guid: `notice-${randomUUID()}`, sender, participants: [sender], text,
      timestamp: Date.now(), fromMe: false });
    this.db.prepare("UPDATE chat SET display_name = ? WHERE guid = ? AND COALESCE(display_name, '') = ''")
      .run(NOTICE_NAME, `iMessage;-;${sender}`);
  }

  reactFields(ev) {
    const name = ev.reaction;
    const type = TAPBACKS.has(name) ? name : "emoji";
    return {
      text: null,
      assocGuid: `p:${ev.targetPart ?? 0}/${ev.target}`,
      assocType: ev.enable === false ? `-${type}` : type,
      assocEmoji: type === "emoji" ? name : null,
    };
  }

  react(ev) {
    const { inserted } = this.insertMessage(ev, this.reactFields(ev));
    if (inserted) this.emitMessage("new-message", ev.guid);
  }

  /** A history import batch: stored quietly, idempotent by guid, so a rerun or a retried batch changes nothing. */
  history(ev) {
    if (ev.resetImported) this.resetImported();
    if (ev.pruneBefore) this.prune(ev.pruneBefore);
    for (const a of ev.attachments ?? []) {
      if (!a.guid || !a.record) continue;
      this.q.stageCloudAtt.run({ guid: a.guid, record: a.record, name: a.name || "attachment", mime: a.mime || null,
        uti: a.uti || null, size: a.size || 0, outgoing: a.outgoing ? 1 : 0 });
    }
    for (const m of ev.messages ?? []) {
      if (!m.guid) continue;
      const fromMe = !!m.fromMe;
      const dates = { delivered: m.deliveredAt || (fromMe ? null : m.timestamp), read: m.readAt || null, imported: 1 };
      let extra;
      if (m.type === "message") extra = dates;
      else if (m.type === "react") extra = { ...dates, ...this.reactFields(m) };
      else if (m.type === "rename") extra = { ...dates, text: null, itemType: 2, groupTitle: m.name || null };
      else continue;
      if (m.type === "rename" && this.model.resolveChat(m).chat.style !== STYLE_GROUP) continue; // only groups have names
      const { chat, inserted } = this.insertMessage(m, extra);
      this.q.setChatReadUpTo.run(m.timestamp || 0, chat.rowid);
      // The newest rename names the group (pages come in no particular order).
      if (m.type === "rename" && m.name && inserted && m.timestamp >= (this.lastRenameAt.get(chat.rowid) ?? 0)) {
        this.lastRenameAt.set(chat.rowid, m.timestamp);
        this.q.setChatName.run(m.name, chat.rowid);
      }
      if (!inserted || m.type !== "message") continue;
      const row = this.model.q.msgByGuid.get(m.guid);
      for (const { guid } of m.attachments ?? []) {
        const a = this.q.cloudAtt.get(guid);
        if (a) this.q.insCloudAtt.run(a.guid, row.rowid, a.name, a.mime_type, a.uti, a.total_bytes, a.is_outgoing, a.ck_record);
      }
    }
  }

  edit(ev) {
    const m = this.model.q.msgByGuid.get(ev.target);
    if (!m) return;
    const now = Date.now();
    const prev = m.summary_info ? JSON.parse(m.summary_info) : [{}];
    const info = prev[0] ?? {};
    const part = String(ev.part ?? 0);
    info.editedParts = [...new Set([...(info.editedParts ?? []), Number(part)])];
    info.editedContent = info.editedContent ?? {};
    info.editedContent[part] = [...(info.editedContent[part] ?? []), { text: { values: [{ text: m.text ?? "" }] }, date: m.date_edited ?? m.date_created }];
    this.q.setEdited.run(ev.text ?? "", this.body(ev), ev.timestamp || now, JSON.stringify([info]), now, ev.target);
    this.emitMessage("updated-message", ev.target);
  }

  unsend(ev) {
    const m = this.model.q.msgByGuid.get(ev.target);
    if (!m) return;
    const now = Date.now();
    const prev = m.summary_info ? JSON.parse(m.summary_info) : [{}];
    const info = prev[0] ?? {};
    info.retractedParts = [...new Set([...(info.retractedParts ?? []), Number(ev.part ?? 0)])];
    this.q.setRetracted.run(ev.timestamp || now, JSON.stringify([info]), now, ev.target);
    this.emitMessage("updated-message", ev.target);
  }

  typing(ev) {
    if (this.model.isMine(ev.sender)) return;
    const { chat } = this.model.resolveChat(ev);
    this.setTyping(chat.guid, ev.sender, !!ev.typing, true);
  }

  /**
   * Apple sends "stopped typing" only when someone clears their draft. Their
   * message ends it without one, and so does leaving mid-draft: Apple's own
   * devices time the bubble out. BlueBubbles clients show it until told
   * otherwise, so we do both here. A chat shows typing while anyone in it is.
   * `explicit` (an event from Apple, or their message) always tells the
   * clients, so a bubble left over from before a restart still clears; a
   * timeout only tells them when that changes what they show.
   */
  setTyping(chatGuid, sender, on, explicit) {
    const who = normalizeAddress(sender);
    const before = this.typers.get(chatGuid)?.size > 0;
    let typers = this.typers.get(chatGuid);
    if (typers?.has(who)) clearTimeout(typers.get(who));
    if (on) {
      if (!typers) this.typers.set(chatGuid, (typers = new Map()));
      const timer = setTimeout(() => this.setTyping(chatGuid, sender, false, false), this.typingTimeoutMs);
      timer.unref?.();
      typers.set(who, timer);
    } else if (typers) {
      typers.delete(who);
      if (typers.size === 0) this.typers.delete(chatGuid);
    }
    const after = this.typers.get(chatGuid)?.size > 0;
    if (explicit || after !== before) this.io.emit("typing-indicator", { display: after, guid: chatGuid });
  }

  /** Someone read our messages in this chat. */
  read(ev) {
    if (this.model.isMine(ev.sender)) return this.readOnDevice(ev);
    const { chat } = this.model.resolveChat(ev);
    const ts = ev.timestamp || Date.now();
    const now = Date.now();
    if (this.q.setReadUpTo.run(ts, now, chat.rowid, ts).changes > 0) {
      const last = this.db.prepare("SELECT guid FROM message WHERE chat_rowid = ? AND is_from_me = 1 ORDER BY date_created DESC LIMIT 1").get(chat.rowid);
      if (last) this.emitMessage("updated-message", last.guid);
    }
  }

  /** We read this chat on another device. */
  readOnDevice(ev) {
    const { chat } = this.model.resolveChat(ev);
    this.q.setChatRead.run(Date.now(), chat.rowid);
    this.io.emit("chat-read-status-changed", { chatGuid: chat.guid, read: true });
  }

  delivered(ev) {
    const now = Date.now();
    if (this.q.setDelivered.run(ev.timestamp || now, now, ev.target).changes > 0) this.emitMessage("updated-message", ev.target);
  }

  rename(ev) {
    const { chat } = this.model.resolveChat(ev);
    if (chat.style !== STYLE_GROUP) return; // only groups have names
    this.q.setChatName.run(ev.name || null, chat.rowid);
    const { inserted } = this.insertMessage(ev, { text: null, itemType: 2, groupTitle: ev.name || null });
    if (inserted) {
      this.emitMessage("new-message", ev.guid);
      this.io.emit("group-name-change", this.model.messageJson(this.model.q.msgByGuid.get(ev.guid)));
    }
  }

  participants(ev) {
    const { chat } = this.model.resolveChat(ev);
    const next = new Set((ev.newParticipants ?? []).map(normalizeAddress).filter((a) => !this.model.isMine(a)));
    const current = this.model.q.chatParticipants.all(chat.rowid);
    for (const h of current) if (!next.has(h.address)) this.model.q.unlinkHandle.run(chat.rowid, h.rowid);
    for (const a of next) this.model.q.linkHandle.run(chat.rowid, this.model.handle(a).rowid);
    const { inserted } = this.insertMessage(ev, { text: null, itemType: 1, groupAction: 0 });
    if (inserted) this.emitMessage("new-message", ev.guid);
  }

  /**
   * A device reported it couldn't take one of our messages. Recipients' devices
   * send these all the time (a stale key, an old iPad) while the message still
   * arrives, so, like OpenBubbles, it only counts when it comes from one of our
   * own devices and the message hasn't been delivered.
   */
  sendFailed(ev) {
    const m = this.model.q.msgByGuid.get(ev.target);
    if (!m || !m.is_from_me) return;
    const ours = ev.fromMe ?? (ev.sender ? this.model.isMine(ev.sender) : true);
    if (!ours || m.date_delivered) return;
    if (this.q.setError.run(ev.code || 4, Date.now(), ev.target).changes > 0) this.emitMessage("updated-message", ev.target);
  }

  /**
   * Before 0.5.4 every error report marked a message failed (error 4), so many
   * delivered messages show a red mark. Clears those marks once, telling the
   * clients. Returns how many it cleared.
   */
  clearOldSendErrors() {
    if (this.model.q.getSetting.get("cleared_send_errors_0_5_4")) return 0;
    const guids = this.db.prepare("SELECT guid FROM message WHERE is_from_me = 1 AND error = 4").pluck().all();
    const now = Date.now();
    for (const guid of guids) {
      this.q.setError.run(0, now, guid);
      this.emitMessage("updated-message", guid);
    }
    this.model.q.putSetting.run("cleared_send_errors_0_5_4", String(now));
    return guids.length;
  }

  /** Drops every imported message (and chats left empty), before an import starts over. */
  resetImported() {
    const gone = this.db.prepare("DELETE FROM message WHERE imported = 1").run().changes;
    const chats = this.db.prepare("DELETE FROM chat WHERE NOT EXISTS (SELECT 1 FROM message m WHERE m.chat_rowid = chat.rowid)").run().changes;
    console.log(`[ingest] history reset: removed ${gone} imported message(s) and ${chats} empty chat(s)`);
  }

  /** Drops imported messages sent before `before` (ms), their attachment files, and chats left empty. */
  prune(before) {
    const files = this.db.prepare(`SELECT a.path FROM attachment a JOIN message m ON m.rowid = a.message_rowid
      WHERE m.imported = 1 AND m.date_created < ? AND a.path IS NOT NULL`).all(before);
    const gone = this.db.prepare("DELETE FROM message WHERE imported = 1 AND date_created < ?").run(before).changes;
    const chats = this.db.prepare("DELETE FROM chat WHERE NOT EXISTS (SELECT 1 FROM message m WHERE m.chat_rowid = chat.rowid)").run().changes;
    for (const { path: p } of files) {
      if (p && p.startsWith(this.attachmentsDir + "/")) fs.rmSync(path.dirname(p), { recursive: true, force: true });
    }
    if (gone || chats) console.log(`[ingest] history window: removed ${gone} older message(s) and ${chats} empty chat(s)`);
  }

  /**
   * A relay push the engine couldn't read. With Find My pushes beside it: someone is watching this
   * device's location live (Apple sends the request as our own account, so it doesn't say who). Said once a day at most.
   * Otherwise it may have been a FaceTime call that didn't ring: name who messaged just before.
   */
  facetimeUnreadable(ev) {
    if (ev.kind === "findmy") {
      const last = Number(this.model.q.getSetting.get("find_my_notice_at")) || 0;
      if (Date.now() - last < 24 * 3600_000) return;
      this.model.q.putSetting.run("find_my_notice_at", String(Date.now()));
      return this.notice("Find My: someone is viewing your location live. Apple sends the request as your own account, so it doesn't say who.");
    }
    const name = (address) => {
      const c = this.db.prepare("SELECT first_name, last_name, display_name FROM contact WHERE phones LIKE ? OR emails LIKE ? LIMIT 1")
        .get(`%"${address}"%`, `%"${address}"%`);
      return (c && (c.display_name || [c.first_name, c.last_name].filter(Boolean).join(" "))) || address;
    };
    const list = (xs) => xs.length < 3 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;
    const at = Number(ev.at) || Date.now();
    const recent = this.db.prepare(`SELECT h.address FROM message m JOIN handle h ON h.rowid = m.handle_rowid
      WHERE m.is_from_me = 0 AND m.date_created BETWEEN ? AND ? AND h.address != ?
      GROUP BY h.address ORDER BY MAX(m.date_created) DESC LIMIT 3`).all(at - 5 * 60_000, at + 60_000, this.model.noticeAddress).map((r) => r.address);
    const who = recent.length ? `Around then, ${list(recent.map(name))} messaged you.` : "No one messaged you around then.";
    this.notice(`FaceTime: a call may have just come in, but it couldn't be read, so nothing rang. ${who}\n(${ev.count ?? 1}× ${ev.error ?? "unreadable relay push"})`);
  }

  facetime(ev) {
    const now = Date.now();
    this.q.upsertCall.run({ uuid: ev.uuid, caller: ev.caller ? normalizeAddress(ev.caller) : null, isVideo: ev.isVideo ? 1 : 0,
      status: ev.status, now });
    // action_handler.dart handleFaceTimeStatusChange: status_id 4 rings, 6 hides the call.
    // (The legacy incoming-facetime event only adds a duplicate notification, so it is not sent.)
    const address = ev.caller ? normalizeAddress(ev.caller) : null;
    this.io.emit("ft-call-status-changed", {
      uuid: ev.uuid, status_id: ev.status === "ringing" ? 4 : ev.status === "answered" ? 1 : 6,
      status: ev.status, handle: address ? { address } : null, address, is_audio: !ev.isVideo,
    });
  }
}
