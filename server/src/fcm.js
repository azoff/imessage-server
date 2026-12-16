// Firebase Cloud Messaging: how the BlueBubbles client hears about messages
// while it is closed. The client asks GET /fcm/client for the project's
// google-services.json, registers its token with POST /fcm/device, and its
// FirebaseMessagingService hands every data message {type, data} to the same
// handler as the socket event of that name.
//
// Credentials live in FIREBASE_DIR (README, "iMessage server"):
//   google-services.json   the Android app's config, served to the client
//   service-account.json   a service account allowed to send (FCM HTTP v1)
// Without them the server runs socket-only, as before.
import fs from "node:fs";
import path from "node:path";
import { createSign } from "node:crypto";
import { forClient } from "./heic.js";

/** Events worth waking the phone for. Typing and our own echoes are not. */
const PUSHED = new Set(["new-message", "updated-message", "chat-read-status-changed", "ft-call-status-changed",
  "group-name-change", "participant-added", "participant-removed", "participant-left"]);
const MAX_DATA = 3800; // FCM's data payload limit is 4096 bytes
// Overridable for tests only.
const TOKEN_URL = process.env.FCM_TOKEN_URL || "https://oauth2.googleapis.com/token";
const SEND_BASE = process.env.FCM_SEND_BASE || "https://fcm.googleapis.com";

export class Fcm {
  constructor({ db, dir, log = console }) {
    this.db = db;
    this.log = log;
    this.clientConfig = null;
    this.account = null;
    this.token = null;
    db.exec(`CREATE TABLE IF NOT EXISTS fcm_device (
      identifier TEXT PRIMARY KEY, name TEXT, last_seen INTEGER NOT NULL)`);
    try {
      this.clientConfig = Fcm.forClient(JSON.parse(fs.readFileSync(path.join(dir, "google-services.json"), "utf8")));
      this.account = JSON.parse(fs.readFileSync(path.join(dir, "service-account.json"), "utf8"));
      if (!this.account.client_email || !this.account.private_key) throw new Error("service-account.json lacks client_email/private_key");
      this.projectId = this.account.project_id ?? this.clientConfig.project_info?.project_id;
      log.log(`[fcm] enabled for project ${this.projectId}`);
    } catch (e) {
      this.clientConfig = this.account = null;
      log.log(`[fcm] disabled (${e.code === "ENOENT" ? "no credentials in " + dir : e.message}); clients stay on their socket`);
    }
  }

  get enabled() { return !!this.account; }

  /**
   * The BlueBubbles app reads client[0].oauth_client[0].client_id and keeps the part
   * before the first "-" as its FCM sender ID (the project number). Projects made
   * since Google dropped the Android OAuth client ship an empty oauth_client, which
   * the app can't parse, so stand in the project number.
   */
  static forClient(config) {
    const c = structuredClone(config);
    const client = c.client?.[0];
    if (!client) throw new Error("google-services.json has no client");
    if (!client.oauth_client?.length) {
      const number = c.project_info?.project_number;
      if (!number) throw new Error("google-services.json has neither oauth_client nor project_number");
      client.oauth_client = [{ client_id: String(number), client_type: 3 }];
    }
    return c;
  }

  register(name, identifier) {
    if (!identifier) throw new Error("identifier (the FCM token) is required");
    this.db.prepare(`INSERT INTO fcm_device (identifier, name, last_seen) VALUES (?, ?, ?)
      ON CONFLICT(identifier) DO UPDATE SET name = excluded.name, last_seen = excluded.last_seen`).run(identifier, name ?? null, Date.now());
  }

  /** An OAuth access token for FCM, from a JWT signed with the service account's key; cached until near expiry. */
  async accessToken() {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
      iss: this.account.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
    })}`;
    const sig = createSign("RSA-SHA256").update(unsigned).sign(this.account.private_key, "base64url");
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`token: ${json.error_description ?? json.error ?? res.status}`);
    this.token = { value: json.access_token, expires: Date.now() + json.expires_in * 1000 };
    return this.token.value;
  }

  /** The payload, shrunk to fit FCM's limit: participants and attachment details go first, then text is cut. */
  static fit(data) {
    let s = JSON.stringify(data);
    if (s.length <= MAX_DATA || typeof data !== "object" || data === null) return s;
    const d = structuredClone(data);
    for (const c of d.chats ?? []) delete c.participants;
    delete d.messageSummaryInfo;
    if (Array.isArray(d.attachments)) d.attachments = d.attachments.map((a) => ({ guid: a.guid, mimeType: a.mimeType, transferName: a.transferName }));
    s = JSON.stringify(d);
    if (s.length > MAX_DATA && typeof d.text === "string") {
      d.text = d.text.slice(0, Math.max(0, d.text.length - (s.length - MAX_DATA) - 16)) + "…";
      s = JSON.stringify(d);
    }
    return s;
  }

  async push(type, data) {
    if (!this.enabled || !PUSHED.has(type)) return;
    const devices = this.db.prepare("SELECT identifier FROM fcm_device").all();
    if (!devices.length) return;
    let token;
    try { token = await this.accessToken(); } catch (e) { return this.log.error(`[fcm] ${e.message}`); }
    const payload = Fcm.fit(data);
    await Promise.all(devices.map(async ({ identifier }) => {
      const res = await fetch(`${SEND_BASE}/v1/projects/${this.projectId}/messages:send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: { token: identifier, data: { type, data: payload }, android: { priority: "high" } } }),
      }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: { message: e.message } }) }));
      if (res.ok) return;
      const err = (await res.json().catch(() => ({}))).error ?? {};
      if (res.status === 404 || err.status === "NOT_FOUND" || /UNREGISTERED/.test(JSON.stringify(err))) {
        this.db.prepare("DELETE FROM fcm_device WHERE identifier = ?").run(identifier);
        this.log.log("[fcm] dropped a device whose token is no longer registered");
      } else {
        this.log.error(`[fcm] send failed: HTTP ${res.status} ${err.message ?? ""}`);
      }
    }));
  }
}

/** socket.io + FCM behind one emit(), so every event reaches open sockets and sleeping phones alike. */
// Sockets of clients that can't read HEIC (main.js puts them here)
export const JPEG_ROOM = "jpeg";

export function bus(io, fcm) {
  return {
    emit(event, data) {
      io.except(JPEG_ROOM).emit(event, data);
      io.to(JPEG_ROOM).emit(event, forClient(data, true));
      fcm.push(event, data).catch((e) => console.error(`[fcm] ${e.message}`));
    },
  };
}
