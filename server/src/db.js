// SQLite history: handles, chats, messages, attachments, scheduled messages.
// The engine is the only writer of iMessage traffic (through ingest.js); the
// API reads, and writes only outgoing messages and schedules.
import Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS handle (
  rowid      INTEGER PRIMARY KEY,
  address    TEXT NOT NULL UNIQUE,          -- E.164 phone or lowercased email
  service    TEXT NOT NULL DEFAULT 'iMessage'
);
CREATE TABLE IF NOT EXISTS chat (
  rowid        INTEGER PRIMARY KEY,
  guid         TEXT NOT NULL UNIQUE,        -- iMessage;-;<address> or iMessage;+;<group id>
  identifier   TEXT NOT NULL,               -- the address, or the group id
  group_id     TEXT,                        -- Apple's sender_guid for groups
  display_name TEXT,
  style        INTEGER NOT NULL,            -- 45 one-to-one, 43 group
  my_handle    TEXT,                        -- which of our handles this chat uses
  is_archived  INTEGER NOT NULL DEFAULT 0,
  last_read_at INTEGER                      -- ms; null = has unread
);
CREATE TABLE IF NOT EXISTS chat_group_alias (       -- other group ids a group chat has been sent under
  group_id   TEXT PRIMARY KEY,
  chat_rowid INTEGER NOT NULL REFERENCES chat(rowid) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS chat_handle (
  chat_rowid   INTEGER NOT NULL REFERENCES chat(rowid) ON DELETE CASCADE,
  handle_rowid INTEGER NOT NULL REFERENCES handle(rowid),
  PRIMARY KEY (chat_rowid, handle_rowid)
);
CREATE TABLE IF NOT EXISTS message (
  rowid           INTEGER PRIMARY KEY,
  guid            TEXT NOT NULL UNIQUE,
  chat_rowid      INTEGER NOT NULL REFERENCES chat(rowid) ON DELETE CASCADE,
  handle_rowid    INTEGER REFERENCES handle(rowid),  -- sender; null when from me
  is_from_me      INTEGER NOT NULL,
  text            TEXT,
  subject         TEXT,
  effect          TEXT,
  date_created    INTEGER NOT NULL,                  -- ms
  date_delivered  INTEGER,
  date_read       INTEGER,
  date_edited     INTEGER,
  date_updated    INTEGER NOT NULL,                  -- ms; drives incremental sync
  associated_guid TEXT,                              -- tapbacks: p:<part>/<target guid>
  associated_type TEXT,                              -- love, -love, emoji, ...
  associated_emoji TEXT,
  thread_guid     TEXT,                              -- reply target
  thread_part     TEXT,
  item_type       INTEGER NOT NULL DEFAULT 0,        -- 0 message, 1 participants, 2 rename
  group_action    INTEGER NOT NULL DEFAULT 0,
  group_title     TEXT,
  summary_info    TEXT,                              -- JSON messageSummaryInfo
  body            TEXT,                              -- JSON attributedBody entry; null for plain messages
  error           INTEGER NOT NULL DEFAULT 0,
  imported        INTEGER NOT NULL DEFAULT 0         -- 1: from the iCloud history import
);
CREATE INDEX IF NOT EXISTS message_chat_date ON message(chat_rowid, date_created);
CREATE INDEX IF NOT EXISTS message_updated ON message(date_updated);
CREATE INDEX IF NOT EXISTS message_created ON message(date_created);
CREATE TABLE IF NOT EXISTS attachment (
  rowid         INTEGER PRIMARY KEY,
  guid          TEXT NOT NULL UNIQUE,
  message_rowid INTEGER NOT NULL REFERENCES message(rowid) ON DELETE CASCADE,
  transfer_name TEXT NOT NULL,
  mime_type     TEXT,
  uti           TEXT,
  total_bytes   INTEGER NOT NULL DEFAULT 0,
  path          TEXT,                                -- under ATTACHMENTS_DIR; null until downloaded
  is_outgoing   INTEGER NOT NULL DEFAULT 0,
  ck_record     TEXT,                                -- Messages in iCloud record: fetched on first download
  mmcs          TEXT                                 -- JSON: Apple's references to the file's versions, for a fetch after the message
);
CREATE INDEX IF NOT EXISTS attachment_message ON attachment(message_rowid);
CREATE TABLE IF NOT EXISTS contact (               -- uploaded by the phone app, read by desktop clients
  id           INTEGER PRIMARY KEY,
  external_id  TEXT UNIQUE,                        -- "<android id>:<contact id>", from the uploader
  first_name   TEXT,
  last_name    TEXT,
  display_name TEXT,
  phones       TEXT NOT NULL DEFAULT '[]',         -- JSON [address]
  emails       TEXT NOT NULL DEFAULT '[]',
  avatar       TEXT,                               -- base64
  updated      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS server_setting (        -- small preferences, e.g. the alias new chats send from
  key   TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS cloud_attachment (      -- history import: metadata, until its message arrives
  guid        TEXT PRIMARY KEY,
  ck_record   TEXT NOT NULL,
  name        TEXT NOT NULL,
  mime_type   TEXT,
  uti         TEXT,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  is_outgoing INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS scheduled_message (
  id            INTEGER PRIMARY KEY,
  type          TEXT NOT NULL,                       -- send-message
  payload       TEXT NOT NULL,                       -- JSON {chatGuid, message, method}
  scheduled_for INTEGER NOT NULL,                    -- ms
  schedule      TEXT NOT NULL,                       -- JSON {type: once|recurring, interval, intervalType}
  status        TEXT NOT NULL DEFAULT 'pending',     -- pending, in-progress, complete, error
  error         TEXT,
  sent_at       INTEGER,
  created       INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS facetime_call (
  uuid       TEXT PRIMARY KEY,
  caller     TEXT,
  is_video   INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL,                          -- ringing, answered, declined, ended
  link       TEXT,
  created    INTEGER NOT NULL,
  updated    INTEGER NOT NULL
);
`;

export function openDb(path) {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA);
  // Columns added after 0.1.0.
  const cols = new Set(db.prepare("PRAGMA table_info(attachment)").all().map((c) => c.name));
  if (!cols.has("ck_record")) db.exec("ALTER TABLE attachment ADD COLUMN ck_record TEXT");
  if (!cols.has("mmcs")) db.exec("ALTER TABLE attachment ADD COLUMN mmcs TEXT");
  // 0.4.4 stored a second copy of each contact when the app uploaded its address book again.
  db.exec(`DELETE FROM contact WHERE external_id IS NULL AND id NOT IN (SELECT MIN(id) FROM contact WHERE external_id IS NULL
    GROUP BY COALESCE(first_name,''), COALESCE(last_name,''), COALESCE(display_name,''), phones, emails)`);
  // Names belong to groups; a one-to-one chat that picked one up (0.3.x import) loses it.
  db.exec("UPDATE chat SET display_name = NULL WHERE style = 45 AND display_name IS NOT NULL");
  const mcols = new Set(db.prepare("PRAGMA table_info(message)").all().map((c) => c.name));
  if (!mcols.has("body")) db.exec("ALTER TABLE message ADD COLUMN body TEXT"); // 0.9.6
  if (!mcols.has("imported")) {
    db.exec("ALTER TABLE message ADD COLUMN imported INTEGER NOT NULL DEFAULT 0");
    // 0.2.0 imported without marking: those rows were stored long after they were sent.
    db.exec("UPDATE message SET imported = 1 WHERE date_updated - date_created > 86400000");
  }
  mergeTwinGroups(db);
  return db;
}

/**
 * Group chats with exactly the same other members and the same name are one conversation that
 * changed group id (a member's device started a new one). Apple's apps show them as one thread;
 * so do we: messages move to the most recently active chat, which keeps its id, and the other
 * ids become its aliases. Idempotent.
 */
export function mergeTwinGroups(db) {
  const groups = db.prepare(`SELECT c.rowid, c.group_id, c.display_name, c.last_read_at,
      (SELECT group_concat(handle_rowid) FROM (SELECT handle_rowid FROM chat_handle WHERE chat_rowid = c.rowid ORDER BY 1)) members,
      (SELECT MAX(date_created) FROM message WHERE chat_rowid = c.rowid) last
    FROM chat c WHERE c.style = 43`).all();
  const sets = new Map();
  for (const g of groups) {
    if (!g.members) continue;
    const key = `${g.members}|${g.display_name ?? ""}`;
    sets.set(key, [...(sets.get(key) ?? []), g]);
  }
  const merge = db.transaction((keep, twins) => {
    for (const t of twins) {
      db.prepare("UPDATE message SET chat_rowid = ? WHERE chat_rowid = ?").run(keep.rowid, t.rowid);
      db.prepare("UPDATE chat_group_alias SET chat_rowid = ? WHERE chat_rowid = ?").run(keep.rowid, t.rowid);
      if (t.group_id) db.prepare("INSERT OR REPLACE INTO chat_group_alias (group_id, chat_rowid) VALUES (?, ?)").run(t.group_id, keep.rowid);
      db.prepare("UPDATE chat SET last_read_at = MAX(COALESCE(last_read_at, 0), ?) WHERE rowid = ?").run(t.last_read_at ?? 0, keep.rowid);
      db.prepare("DELETE FROM chat WHERE rowid = ?").run(t.rowid);
    }
  });
  let merged = 0;
  for (const set of sets.values()) {
    if (set.length < 2) continue;
    set.sort((a, b) => (b.last ?? 0) - (a.last ?? 0));
    merge(set[0], set.slice(1));
    merged += set.length - 1;
  }
  return merged;
}
