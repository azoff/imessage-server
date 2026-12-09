// Engine events -> SQLite -> socket.io. The engine posts one event at a time
// to the internal port and acks its journal only after a 2xx, so every write
// here must be idempotent (keyed by message guid).
//
// Event types (engine/src/Engine.kt -> toEvent):
//   message, react, edit, unsend, typing, read, read-on-device, delivered,
//   rename, participants, send-failed, facetime, state
import { normalizeAddress } from "./model.js";

const TAPBACKS = new Set(["love", "like", "dislike", "laugh", "emphasize", "question"]);

export class Ingest {
  constructor({ db, model, io, attachmentsDir, onState }) {
    this.db = db;
    this.model = model;
    this.io = io;
    this.attachmentsDir = attachmentsDir;
    this.onState = onState;
    this.q = {
      insMsg: db.prepare(`INSERT INTO message
        (guid, chat_rowid, handle_rowid, is_from_me, text, subject, effect, date_created, date_updated,
         associated_guid, associated_type, associated_emoji, thread_guid, thread_part, item_type, group_action, group_title,
         date_delivered)
        VALUES (@guid, @chat, @handle, @fromMe, @text, @subject, @effect, @ts, @now,
         @assocGuid, @assocType, @assocEmoji, @threadGuid, @threadPart, @itemType, @groupAction, @groupTitle, @delivered)
        ON CONFLICT(guid) DO NOTHING`),
      insAtt: db.prepare(`INSERT INTO attachment (guid, message_rowid, transfer_name, mime_type, uti, total_bytes, path, is_outgoing)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(guid) DO NOTHING`),
      setDelivered: db.prepare("UPDATE message SET date_delivered = ?, date_updated = ? WHERE guid = ? AND date_delivered IS NULL"),
      setReadUpTo: db.prepare(`UPDATE message SET date_read = ?, date_updated = ?
        WHERE chat_rowid = ? AND is_from_me = 1 AND date_read IS NULL AND date_created <= ?`),
      setEdited: db.prepare("UPDATE message SET text = ?, date_edited = ?, summary_info = ?, date_updated = ? WHERE guid = ?"),
      setRetracted: db.prepare("UPDATE message SET text = '', date_edited = ?, summary_info = ?, date_updated = ? WHERE guid = ?"),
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
      itemType: 0, groupAction: 0, groupTitle: null, delivered: fromMe ? null : now,
      ...extra,
    });
    return { chat, inserted: info.changes > 0 };
  }

  message(ev) {
    const { inserted } = this.insertMessage(ev);
    if (!inserted) return;
    const m = this.model.q.msgByGuid.get(ev.guid);
    for (const a of ev.attachments ?? []) {
      this.q.insAtt.run(a.guid, m.rowid, a.name || "attachment", a.mime || null, a.uti || null, a.size || 0, a.path || null,
        m.is_from_me);
    }
    this.emitMessage("new-message", ev.guid);
  }

  react(ev) {
    const name = ev.reaction;
    const type = TAPBACKS.has(name) ? name : "emoji";
    const { inserted } = this.insertMessage(ev, {
      text: null,
      assocGuid: `p:${ev.targetPart ?? 0}/${ev.target}`,
      assocType: ev.enable === false ? `-${type}` : type,
      assocEmoji: type === "emoji" ? name : null,
    });
    if (inserted) this.emitMessage("new-message", ev.guid);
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
    this.q.setEdited.run(ev.text ?? "", ev.timestamp || now, JSON.stringify([info]), now, ev.target);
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
    this.io.emit("typing-indicator", { display: !!ev.typing, guid: chat.guid });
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

  sendFailed(ev) {
    if (this.q.setError.run(ev.code || 4, Date.now(), ev.target).changes > 0) this.emitMessage("updated-message", ev.target);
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
