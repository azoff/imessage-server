// Chats, handles and messages in the shapes the BlueBubbles client parses
// (database/io/{chat,message,handle,attachment}.dart, app 2.2.0).
import { createHash } from "node:crypto";
import { isCaf, m4aName, M4A } from "./audio.js";
import { OLD_CLIENT } from "./heic.js";

// Emoji tapbacks go out under Messages' own type ids, which the app draws since 2.2. Older ones read any but the six
// classic types as "<name> null …": the desktop apps (heic.js) get a text instead, as Apple sends to devices
// without emoji tapbacks: "Reacted 🔥 to “…”".
const EMOJI_TAPBACKS = { emoji: "2006", "-emoji": "3006" };
const quote = (s) => { const t = s.replace(/\ufffc/g, "").replace(/\s+/g, " ").trim(); return t && `“${t.length > 80 ? t.slice(0, 79) + "…" : t}”`; };

/** tel:/mailto: URIs and loose numbers to E.164 / lowercased email. */
export function normalizeAddress(raw) {
  let a = String(raw ?? "").trim();
  a = a.replace(/^(tel:|mailto:)/i, "");
  if (a.includes("@")) return a.toLowerCase();
  // Not a phone number (a group id, a business id): keep it whole rather than strip it to digits.
  if (/[a-z]/i.test(a)) return a;
  const digits = a.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) return digits;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return digits || a;
}

/** The engine's form of an address: tel:/mailto: URIs, as rustpush expects. */
export function toUri(address) {
  return address.includes("@") ? `mailto:${address}` : `tel:${address}`;
}

export const STYLE_DM = 45;
export const STYLE_GROUP = 43;

/** Who status notices come from: a reserved address (.invalid never resolves), so the chat stays local. */
export const NOTICE_ADDRESS = "notices@server.invalid";
export const NOTICE_NAME = "Server notices";

export class Model {
  constructor(db) {
    this.db = db;
    this.myHandles = []; // normalized; set from the engine's status
    this.noticeAddress = NOTICE_ADDRESS;
    this.q = {
      getSetting: db.prepare("SELECT value FROM server_setting WHERE key = ?").pluck(),
      putSetting: db.prepare("INSERT INTO server_setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
      handleByAddr: db.prepare("SELECT * FROM handle WHERE address = ?"),
      handleById: db.prepare("SELECT * FROM handle WHERE rowid = ?"),
      insHandle: db.prepare("INSERT INTO handle (address) VALUES (?) ON CONFLICT(address) DO NOTHING"),
      chatByGuid: db.prepare("SELECT * FROM chat WHERE guid = ?"),
      chatByGroupIdOnly: db.prepare("SELECT * FROM chat WHERE group_id = ?"),
      chatByGroupAlias: db.prepare("SELECT c.* FROM chat c JOIN chat_group_alias a ON a.chat_rowid = c.rowid WHERE a.group_id = ?"),
      groupsWithMember: db.prepare(`SELECT c.*, (SELECT MAX(date_created) FROM message WHERE chat_rowid = c.rowid) last
        FROM chat c JOIN chat_handle ch ON ch.chat_rowid = c.rowid WHERE c.style = 43 AND ch.handle_rowid = ?`),
      addGroupAlias: db.prepare("INSERT OR REPLACE INTO chat_group_alias (group_id, chat_rowid) VALUES (?, ?)"),
      setGroupId: db.prepare("UPDATE chat SET group_id = ?, my_handle = COALESCE(?, my_handle) WHERE rowid = ?"),
      chatById: db.prepare("SELECT * FROM chat WHERE rowid = ?"),
      chatParticipants: db.prepare(
        "SELECT h.* FROM handle h JOIN chat_handle ch ON ch.handle_rowid = h.rowid WHERE ch.chat_rowid = ? ORDER BY h.address"),
      insChat: db.prepare(
        "INSERT INTO chat (guid, identifier, group_id, display_name, style, my_handle) VALUES (?, ?, ?, ?, ?, ?)"),
      linkHandle: db.prepare("INSERT OR IGNORE INTO chat_handle (chat_rowid, handle_rowid) VALUES (?, ?)"),
      unlinkHandle: db.prepare("DELETE FROM chat_handle WHERE chat_rowid = ? AND handle_rowid = ?"),
      msgByGuid: db.prepare("SELECT * FROM message WHERE guid = ?"),
      msgById: db.prepare("SELECT * FROM message WHERE rowid = ?"),
      attsForMsg: db.prepare("SELECT * FROM attachment WHERE message_rowid = ? ORDER BY rowid"),
      lastMsg: db.prepare("SELECT * FROM message WHERE chat_rowid = ? ORDER BY date_created DESC LIMIT 1"),
    };
  }

  /**
   * The handle one-to-one chats send from: the alias chosen in the app's profile page, else our
   * phone number, else the first handle.
   */
  defaultHandle() {
    const chosen = this.q.getSetting.get("active_alias");
    if (chosen && this.isMine(chosen)) return normalizeAddress(chosen);
    return this.myHandles.find((a) => !a.includes("@")) ?? this.myHandles[0] ?? null;
  }

  /**
   * The handle a chat sends from. One-to-one chats always use the default: the handle a chat was
   * first seen with is arbitrary (whichever of ours the other side, or iCloud's lastAddressedHandle,
   * named), and iCloud names the email for nearly every chat. A group keeps the handle its members
   * know us by, since sending from another would look like a different member.
   */
  sendingHandle(chat) {
    if (chat.style === STYLE_GROUP && chat.my_handle && this.isMine(chat.my_handle)) return chat.my_handle;
    return this.defaultHandle();
  }

  isMine(address) {
    return this.myHandles.includes(normalizeAddress(address));
  }

  handle(address) {
    const a = normalizeAddress(address);
    this.q.insHandle.run(a);
    return this.q.handleByAddr.get(a);
  }

  /**
   * The chat a message belongs to, created on first sight. One-to-one chats are
   * keyed by the other address; groups by Apple's group id (sender_guid), or,
   * without one, by a hash of the other participants.
   */
  resolveChat({ participants = [], groupId = null, groupName = null, sender = null, group = false, chatIdentifier = null,
    timestamp = null }) {
    const all = [...new Set(participants.map(normalizeAddress).filter(Boolean))];
    const others = all.filter((a) => !this.isMine(a));
    const mine = all.find((a) => this.isMine(a)) ?? (sender && this.isMine(sender) ? normalizeAddress(sender) : null)
      ?? this.defaultHandle();
    // A known group stays that group even if it has shrunk to one other member. A message marked as a
    // group's (history) stays in that group even when no other member is known: never the self-chat.
    let known = groupId ? this.chatByGroupId(groupId) : null;
    // A one-to-one message carries a group id too: only a group message looks for its twin.
    if (groupId && !known && (others.length > 1 || group)) known = this.twinGroup(others, groupName);
    if (known && groupId) this.followGroupId(known, groupId, mine, timestamp);
    if (known || others.length > 1 || (group && (others.length > 0 || groupId))) {
      const id = groupId || "chat" + createHash("sha256").update(others.sort().join(",")).digest("hex").slice(0, 16);
      let chat = known || this.q.chatByGuid.get(`iMessage;+;${id}`);
      if (!chat) {
        const info = this.q.insChat.run(`iMessage;+;${id}`, id, groupId, groupName, STYLE_GROUP, mine);
        chat = this.q.chatById.get(info.lastInsertRowid);
      }
      for (const a of others) this.q.linkHandle.run(chat.rowid, this.handle(a).rowid);
      return { chat };
    }
    // One-to-one; a chat with only our own handles is the self-chat, keyed by that handle (the one
    // the chat's own identifier names, when it's ours).
    const hint = chatIdentifier && this.isMine(chatIdentifier) ? normalizeAddress(chatIdentifier) : null;
    const other = others[0] ?? hint ?? mine;
    if (!other) throw new Error("message with no participants");
    const guid = `iMessage;-;${other}`;
    let chat = this.q.chatByGuid.get(guid);
    if (!chat) {
      const info = this.q.insChat.run(guid, other, null, null, STYLE_DM, mine);
      chat = this.q.chatById.get(info.lastInsertRowid);
      this.q.linkHandle.run(chat.rowid, this.handle(other).rowid);
    }
    return { chat };
  }

  chatByGroupId(groupId) {
    return this.q.chatByGroupIdOnly.get(groupId) ?? this.q.chatByGroupAlias.get(groupId) ?? null;
  }

  /** The group chat with exactly these other members and this name (Apple sends a named group's name with each message). */
  twinGroup(others, groupName) {
    const want = new Set(others.map((a) => this.handle(a).rowid));
    const [first] = want;
    const candidates = this.q.groupsWithMember.all(first)
      .filter((c) => (c.display_name ?? null) === (groupName || null))
      .filter((c) => {
        const have = this.q.chatParticipants.all(c.rowid).map((h) => h.rowid);
        return have.length === want.size && have.every((r) => want.has(r));
      })
      .sort((a, b) => (b.last ?? 0) - (a.last ?? 0));
    return candidates[0] ?? null;
  }

  /**
   * A group message under another of the chat's group ids: remember the id, and when the message
   * is the newest, send under it from now on (with the handle it addressed us by), as the
   * members' devices now do.
   */
  followGroupId(chat, groupId, mine, timestamp) {
    if (chat.group_id === groupId) return;
    this.q.addGroupAlias.run(groupId, chat.rowid);
    const last = this.q.lastMsg.get(chat.rowid)?.date_created ?? 0;
    if (timestamp != null && timestamp < last) return;
    if (chat.group_id) this.q.addGroupAlias.run(chat.group_id, chat.rowid);
    this.q.setGroupId.run(groupId, mine && this.isMine(mine) ? mine : null, chat.rowid);
    Object.assign(chat, this.q.chatById.get(chat.rowid));
  }

  /** Participants to address a send to, including our own sending handle (rustpush wants the whole conversation). */
  sendTarget(chat) {
    const others = this.q.chatParticipants.all(chat.rowid).map((h) => h.address);
    const me = this.sendingHandle(chat);
    if (!me) throw new Error("no own handle yet: the engine is not signed in");
    const participants = [...new Set([...others, me])].map(toUri);
    return { participants, sender: toUri(me), groupId: chat.group_id, groupName: chat.display_name };
  }

  // ── Serializers ──────────────────────────────────────────────────────────

  handleJson(h) {
    if (!h) return null;
    return {
      originalROWID: h.rowid,
      address: h.address,
      service: h.service,
      country: h.address.startsWith("+1") ? "us" : null,
      uncanonicalizedId: null,
    };
  }

  chatJson(chat, { withLastMessage = false, withParticipants = true } = {}) {
    const json = {
      originalROWID: chat.rowid,
      guid: chat.guid,
      chatIdentifier: chat.identifier,
      style: chat.style,
      displayName: chat.style === STYLE_GROUP || chat.identifier === NOTICE_ADDRESS ? (chat.display_name ?? "") : "", // names are for groups (and the notices chat)
      isArchived: !!chat.is_archived,
      isFiltered: false,
      groupId: chat.group_id ?? "",
      lastAddressedHandle: this.sendingHandle(chat),
      properties: null,
    };
    if (withParticipants) json.participants = this.q.chatParticipants.all(chat.rowid).map((h) => this.handleJson(h));
    if (withLastMessage) {
      const m = this.q.lastMsg.get(chat.rowid);
      json.lastMessage = m ? this.messageJson(m, { withChats: false }) : null;
    }
    return json;
  }

  attachmentJson(a) {
    return {
      originalROWID: a.rowid,
      guid: a.guid,
      // voice messages are listed as the .m4a their download is
      ...(isCaf(a) ? { ...M4A, transferName: m4aName(a.transfer_name) }
        : { uti: a.uti ?? "public.data", mimeType: a.mime_type, transferName: a.transfer_name }),
      totalBytes: a.total_bytes,
      isOutgoing: !!a.is_outgoing,
      hideAttachment: false,
      isSticker: false,
      height: 0,
      width: 0,
      hasLivePhoto: false,
      metadata: null,
    };
  }

  emojiTapbackText(m) {
    const target = this.q.msgByGuid.get(String(m.associated_guid ?? "").replace(/^(p:\d+\/|bp:)/, ""));
    const atts = target ? this.q.attsForMsg.all(target.rowid) : [];
    const what = quote(target?.text ?? "") || (!atts.length ? "a message"
      : atts.every((a) => /^image\//.test(a.mime_type ?? "")) ? "an image" : "an attachment");
    const emoji = m.associated_emoji || "an emoji";
    const text = m.associated_type === "emoji" ? `Reacted ${emoji} to ${what}` : `Removed ${m.associated_emoji ? "a " + emoji : "a reaction"} from ${what}`;
    return { text, associatedMessageGuid: null, associatedMessageType: null, associatedMessageEmoji: null };
  }

  messageJson(m, { withChats = true, withHandle = true, withAttachments = true, tempGuid } = {}) {
    const handle = m.handle_rowid ? this.q.handleById.get(m.handle_rowid) : null;
    const atts = withAttachments ? this.q.attsForMsg.all(m.rowid) : [];
    const json = {
      originalROWID: m.rowid,
      guid: m.guid,
      text: m.text,
      subject: m.subject,
      handleId: handle ? handle.rowid : 0,
      otherHandle: 0,
      isFromMe: !!m.is_from_me,
      dateCreated: m.date_created,
      dateDelivered: m.date_delivered,
      dateRead: m.date_read,
      dateEdited: m.date_edited,
      dateRetracted: null,
      isDelivered: !!m.date_delivered || !!m.is_from_me,
      isArchived: false,
      itemType: m.item_type,
      groupTitle: m.group_title,
      groupActionType: m.group_action,
      balloonBundleId: null,
      associatedMessageGuid: m.associated_guid,
      associatedMessagePart: null,
      associatedMessageType: m.associated_type,
      associatedMessageEmoji: m.associated_emoji,
      expressiveSendStyleId: m.effect,
      threadOriginatorGuid: m.thread_guid,
      threadOriginatorPart: m.thread_part,
      hasAttachments: atts.length > 0,
      attachments: atts.map((a) => this.attachmentJson(a)),
      messageSummaryInfo: m.summary_info ? JSON.parse(m.summary_info) : null,
      attributedBody: m.body ? [JSON.parse(m.body)] : null,
      payloadData: null,
      error: m.error,
      wasDeliveredQuietly: false,
      didNotifyRecipient: false,
      hasDdResults: false,
    };
    if (Object.hasOwn(EMOJI_TAPBACKS, m.associated_type ?? "")) {
      json.associatedMessageType = EMOJI_TAPBACKS[m.associated_type];
      json[OLD_CLIENT] = this.emojiTapbackText(m);
    }
    if (withHandle) json.handle = this.handleJson(handle);
    if (withChats) json.chats = [this.chatJson(this.q.chatById.get(m.chat_rowid), { withParticipants: true })];
    if (tempGuid) json.tempGuid = tempGuid;
    return json;
  }
}
