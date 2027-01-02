// End to end: the real server process against a fake engine, driven over
// HTTP and socket.io the way the BlueBubbles client drives it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { io as connect } from "socket.io-client";

const here = path.dirname(fileURLToPath(import.meta.url));
const PW = "test-password-0123456789abcdef";
const TOKEN = "engine-token-0123456789abcdef";
const ME = "+15555550100";
const ME_EMAIL = "me@example.com";
const BOB = "+15555550123";
const CAROL = "carol@example.com";
const PORT = 21234;
const INTERNAL = 21235;
const ENGINE = 21236;
const base = `http://127.0.0.1:${PORT}`;

let proc;
let fake;
let tmp;
const engineCalls = [];
let sendCount = 0;

function fakeEngine() {
  return http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      if (req.headers["x-engine-token"] !== TOKEN) { res.writeHead(401); return res.end("{}"); }
      engineCalls.push({ path: req.url, body: json });
      const reply = (obj, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      switch (req.url) {
        case "/status": return reply({ state: "ready", handles: [`tel:${ME}`, `mailto:${ME_EMAIL}`] });
        case "/send": return reply({ guid: `SENT-${++sendCount}`, timestamp: Date.now() });
        case "/react": return reply({ guid: `REACT-${++sendCount}` });
        case "/rename": return reply({ guid: `RENAME-${engineCalls.length}` });
        case "/facetime/answer": return reply({ link: "https://facetime.apple.com/join#v=1&p=abc" });
        case "/facetime/call": return reply({ uuid: "CALL-OUT-1", link: "https://facetime.apple.com/join#v=1&p=out" });
        case "/validate": return reply({ valid: json.targets });
        case "/focus": return reply({ status: json.address === `tel:${BOB}` ? "silenced" : "unknown", shared: true });
        case "/findmy/devices": return reply({ devices: [{ id: "d1", name: "iPad" }] });
        case "/phone/gateway": return reply({ gateway: "28818773", request: "REG-REQ?v=3;t=ABC;r=1;" });
        case "/icloud/attachment": {
          const dir = path.join(tmp, "att", json.guid);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, json.name), `cloud:${json.record}`);
          return reply({ path: path.join(dir, json.name), size: 6 + json.record.length });
        }
        case "/attachment/fetch": {
          if (json.mmcs[0].url === "broken") return reply({ error: "gone" }, 500);
          const dir = path.join(tmp, "att", json.guid);
          fs.mkdirSync(dir, { recursive: true });
          return void setTimeout(() => {
            fs.writeFileSync(path.join(dir, json.name), "full video");
            reply({ path: path.join(dir, json.name), size: 10 });
          }, 150);
        }
        case "/icloud/join": return json.passcode === "123456" ? reply({ joined: true }) : reply({ error: "Apple did not accept that passcode" }, 400);
        default: return reply({ ok: true });
      }
    });
  });
}

const get = (p, pw = PW) => fetch(`${base}${p}${p.includes("?") ? "&" : "?"}guid=${encodeURIComponent(pw)}`);
const post = (p, body, method = "POST") => fetch(`${base}${p}?guid=${PW}`, {
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
});
const event = (ev) => fetch(`http://127.0.0.1:${INTERNAL}/engine/event`, {
  method: "POST", headers: { "Content-Type": "application/json", "X-Engine-Token": TOKEN }, body: JSON.stringify(ev),
});

let socket;
const received = [];
const waitFor = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = received.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for socket event");
};

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-"));
  fake = fakeEngine();
  await new Promise((r) => fake.listen(ENGINE, r));
  proc = spawn(process.execPath, [path.join(here, "..", "src", "main.js")], {
    env: { ...process.env, BB_PASSWORD: PW, IMESSAGE_ENGINE_TOKEN: TOKEN, DATA_DIR: path.join(tmp, "data"),
      ATTACHMENTS_DIR: path.join(tmp, "att"), PORT: String(PORT), INTERNAL_PORT: String(INTERNAL),
      ENGINE_URL: `http://127.0.0.1:${ENGINE}`, TYPING_TIMEOUT_MS: "400", CLEAR_ERRORS_DELAY_MS: "600000",
      NOTICE_TOKEN: "notice-token", READ_REPLAY_DELAY_MS: "100" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    try { if ((await get("/api/v1/ping")).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  await get("/api/v1/server/info"); // loads our handles from the fake engine
  socket = connect(base, { query: { guid: PW }, transports: ["websocket"] });
  socket.onAny((name, data) => received.push({ name, data }));
  await new Promise((r, j) => { socket.on("connect", r); socket.on("connect_error", j); });
});

after(() => {
  socket?.close();
  proc?.kill();
  fake?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("ping needs the password", async () => {
  assert.equal((await fetch(`${base}/api/v1/ping`)).status, 401);
  assert.equal((await get("/api/v1/ping", "wrong")).status, 401);
  const res = await get("/api/v1/ping");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).data, "pong");
});

test("a socket with a wrong password is refused", async () => {
  const bad = connect(base, { query: { guid: "nope" }, transports: ["websocket"], reconnection: false });
  await new Promise((resolve) => bad.on("connect_error", resolve));
  bad.close();
});

test("socket.io answers nothing, not even its handshake, without the password", async () => {
  const anon = await fetch(`${base}/socket.io/?EIO=4&transport=polling`);
  assert.notEqual(anon.status, 200);
  assert.doesNotMatch(await anon.text(), /"sid"/);
  const ok = await fetch(`${base}/socket.io/?EIO=4&transport=polling&guid=${encodeURIComponent(PW)}`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /"sid"/);
});

test("the BlueBubbles heartbeat (get-fcm-client) is acked", async () => {
  const s = connect(base, { query: { guid: PW }, transports: ["websocket"], reconnection: false });
  await new Promise((resolve, reject) => { s.on("connect", resolve); s.on("connect_error", reject); });
  const reply = await s.timeout(3000).emitWithAck("get-fcm-client", {});
  assert.ok(reply.status === 200 || reply.status === 500);
  s.close();
});

test("settings-screen endpoints answer", async () => {
  assert.equal((await (await get("/api/v1/server/update/check")).json()).data.available, false);
  assert.equal(typeof (await (await get("/api/v1/server/statistics/media")).json()).data.images, "number");
  const r = await fetch(`${base}/api/v1/contact?guid=${PW}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "[]" });
  assert.equal(r.status, 200);
});

test("focus: silenced only when the contact's Focus holds notifications", async () => {
  const focus = async (who) => (await (await get(`/api/v1/handle/${encodeURIComponent(who)}/focus`)).json()).data.status;
  assert.equal(await focus(BOB), "silenced");
  assert.equal(await focus("+15550001111"), "none");
  assert.equal(await focus("notices@server.invalid"), "none");
});

test("server/info reports ready, signed in, v2", async () => {
  const d = (await (await get("/api/v1/server/info")).json()).data;
  assert.equal(d.helper_connected, true);
  assert.equal(d.private_api, true);
  assert.equal(d.detected_icloud, ME_EMAIL);
  assert.deepEqual(d.api_versions, [1, 2]);
});

test("an inbound message is stored, synced and pushed", async () => {
  assert.equal((await event({ type: "message", guid: "IN-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`],
    text: "hi there", timestamp: 1_700_000_000_000 })).status, 200);
  const ev = await waitFor((e) => e.name === "new-message" && e.data.guid === "IN-1");
  assert.equal(ev.data.text, "hi there");
  assert.equal(ev.data.isFromMe, false);
  assert.equal(ev.data.handle.address, BOB);
  assert.equal(ev.data.chats[0].guid, `iMessage;-;${BOB}`);
  assert.equal(ev.data.chats[0].style, 45);

  // idempotent: the engine may redeliver
  await event({ type: "message", guid: "IN-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "hi there" });
  const chats = (await (await post("/api/v1/chat/query", { with: ["lastMessage", "participants"], limit: 100 })).json()).data;
  assert.equal(chats.length, 1);
  assert.equal(chats[0].lastMessage.guid, "IN-1");
  assert.equal(chats[0].participants[0].address, BOB);

  const msgs = (await (await get(`/api/v1/chat/${encodeURIComponent(`iMessage;-;${BOB}`)}/message?limit=25&sort=DESC&with=attachment,handle`)).json()).data;
  assert.equal(msgs.length, 1);
  const q = (await (await post("/api/v1/message/query", { after: 1_600_000_000_000, limit: 100, sort: "ASC" })).json());
  assert.equal(q.data[0].guid, "IN-1");
  assert.equal(q.metadata.total, 1);
});

test("incremental sync's where filters: row ids and guids, not the whole history", async () => {
  const all = (await (await post("/api/v1/message/query", { limit: 1000, sort: "ASC" })).json()).data;
  assert.ok(all.length >= 1);
  const last = all.at(-1);
  // what the app sends on every sync once it has a row marker (BlueBubbles' buildRowIdWhereArgs)
  const none = await (await post("/api/v1/message/query", { limit: 500, offset: 0, sort: "ASC",
    where: [{ statement: "message.ROWID > :startRowId", args: { startRowId: last.originalROWID } }] })).json();
  assert.equal(none.metadata.total, 0);
  await event({ type: "message", guid: "IN-NEW", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "new" });
  await waitFor((e) => e.name === "new-message" && e.data.guid === "IN-NEW");
  const one = await (await post("/api/v1/message/query", { limit: 500, sort: "ASC", where: [
    { statement: "message.ROWID > :startRowId", args: { startRowId: last.originalROWID } },
    { statement: "message.ROWID <= :endRowId", args: { endRowId: last.originalROWID + 1000 } }] })).json();
  assert.deepEqual(one.data.map((m) => m.guid), ["IN-NEW"]);
  const byGuid = await (await post("/api/v1/message/query", { limit: 500,
    where: [{ statement: "message.guid IN (:guids)", args: { guids: ["IN-NEW", all[0].guid] } }] })).json();
  assert.equal(byGuid.metadata.total, 2);
  const odd = await (await post("/api/v1/message/query", { limit: 1, where: [{ statement: "1=1; DROP TABLE message", args: {} }] })).json();
  assert.equal(odd.status, 200);  // unknown shapes are ignored, never run
});

test("server search: the app's network search finds text across all history, case-insensitively in any script", async () => {
  await event({ type: "message", guid: "S-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`],
    text: "Привет, the Tahoe CABIN is booked", timestamp: 1_500_000_000_000 });
  await event({ type: "message", guid: "S-2", sender: "mailto:dave@example.com", participants: ["mailto:dave@example.com", `tel:${ME}`],
    text: "which cabin?" });
  await waitFor((e) => e.name === "new-message" && e.data.guid === "S-2");
  // what SearchQueryHelper.runNetwork sends
  const search = async (term, ...more) => (await (await post("/api/v1/message/query", { limit: 50,
    with: ["chats", "chats.participants", "attachment", "handle"], where: [
      { statement: "message.text LIKE :term COLLATE NOCASE", args: { term: `%${term}%` } },
      { statement: "message.associated_message_guid IS NULL", args: null }, ...more] })).json()).data;
  assert.deepEqual((await search("cabin")).map((m) => m.guid), ["S-2", "S-1"]);
  assert.deepEqual((await search("привет")).map((m) => m.guid), ["S-1"]);
  assert.equal((await search("cabin"))[1].chats[0].guid, `iMessage;-;${BOB}`);
  assert.deepEqual((await search("cabin", { statement: "chat.guid = :guid", args: { guid: `iMessage;-;${BOB}` } })).map((m) => m.guid), ["S-1"]);
  assert.deepEqual((await search("cabin", { statement: "handle.id = :addr", args: { addr: "Dave@example.com" } })).map((m) => m.guid), ["S-2"]);
  assert.deepEqual(await search("cabin", { statement: "message.is_from_me = :isFromMe", args: { isFromMe: 1 } }), []);
  assert.deepEqual(await search("nothing like this"), []);
});

test("renaming a group sends it through the engine and shows the event", async () => {
  await event({ type: "message", guid: "RN-1", sender: `tel:${BOB}`, groupId: "RENAME-ME", groupName: "Old",
    participants: [`tel:${BOB}`, `mailto:${CAROL}`, `tel:${ME}`], text: "hi" });
  await waitFor((e) => e.name === "new-message" && e.data.guid === "RN-1");
  const guid = encodeURIComponent("iMessage;+;RENAME-ME");
  const res = await (await fetch(`${base}/api/v1/chat/${guid}?password=${PW}`, { method: "PUT",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ displayName: "Ski trip" }) })).json();
  assert.equal(res.status, 200);
  assert.equal(res.data.displayName, "Ski trip");
  const call = engineCalls.findLast((c) => c.path === "/rename");
  assert.equal(call.body.name, "Ski trip");
  assert.equal(call.body.groupId, "RENAME-ME");
  const ev = await waitFor((e) => e.name === "group-name-change");
  assert.equal(ev.data.groupTitle, "Ski trip");
  assert.equal(ev.data.itemType, 2);
  const solo = await fetch(`${base}/api/v1/chat/${encodeURIComponent(`iMessage;-;${BOB}`)}?password=${PW}`, { method: "PUT",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ displayName: "x" }) });
  assert.equal(solo.status, 400);
  // an empty name removes it
  const cleared = await (await fetch(`${base}/api/v1/chat/${guid}?password=${PW}`, { method: "PUT",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ displayName: "" }) })).json();
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.displayName, "");
  assert.equal(engineCalls.findLast((c) => c.path === "/rename").body.name, "");
  const ev2 = await waitFor((e) => e.name === "group-name-change" && e.data.groupTitle === null);
  assert.equal(ev2.data.itemType, 2);
  await fetch(`${base}/api/v1/chat/${guid}?password=${PW}`, { method: "PUT",  // named again: a nameless group with
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ displayName: "Ski trip" }) });  // these members is the next test's
});

test("a group message makes a group chat keyed by its group id", async () => {
  await event({ type: "message", guid: "G-1", sender: `mailto:${CAROL}`, groupId: "GROUP-UUID-1", groupName: "Trip",
    participants: [`tel:${BOB}`, `mailto:${CAROL}`, `tel:${ME}`], text: "group hi" });
  const ev = await waitFor((e) => e.name === "new-message" && e.data.guid === "G-1");
  assert.equal(ev.data.chats[0].guid, "iMessage;+;GROUP-UUID-1");
  assert.equal(ev.data.chats[0].style, 43);
  assert.equal(ev.data.chats[0].displayName, "Trip");
  assert.equal(ev.data.chats[0].participants.length, 2);
});

test("a group that changes group id stays one chat, and sends under the newest id", async () => {
  const members = [`tel:${BOB}`, `mailto:${CAROL}`, `tel:${ME}`];
  await event({ type: "message", guid: "T-1", sender: `tel:${BOB}`, groupId: "TWIN-OLD", participants: members, text: "old id", timestamp: 1000 });
  await waitFor((e) => e.name === "new-message" && e.data.guid === "T-1");
  await event({ type: "message", guid: "T-2", sender: `mailto:${CAROL}`, groupId: "TWIN-NEW", participants: members, text: "new id", timestamp: 2000 });
  const ev = await waitFor((e) => e.name === "new-message" && e.data.guid === "T-2");
  assert.equal(ev.data.chats[0].guid, "iMessage;+;TWIN-OLD");
  assert.equal(ev.data.chats[0].groupId, "TWIN-NEW");
  // a late message under the old id joins the same chat without switching back
  await event({ type: "message", guid: "T-3", sender: `tel:${BOB}`, groupId: "TWIN-OLD", participants: members, text: "late", timestamp: 1500 });
  const late = await waitFor((e) => e.name === "new-message" && e.data.guid === "T-3");
  assert.equal(late.data.chats[0].guid, "iMessage;+;TWIN-OLD");
  assert.equal(late.data.chats[0].groupId, "TWIN-NEW");
  // a group with another member is another chat
  await event({ type: "message", guid: "T-4", sender: `tel:${BOB}`, groupId: "TWIN-OTHER", participants: [...members, "tel:+15555550177"], text: "x", timestamp: 3000 });
  const other = await waitFor((e) => e.name === "new-message" && e.data.guid === "T-4");
  assert.equal(other.data.chats[0].guid, "iMessage;+;TWIN-OTHER");
});

test("startup merges groups already split by a group id change", async () => {
  const { openDb } = await import("../src/db.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "twins-"));
  let db = openDb(path.join(dir, "t.db"));
  db.exec(`INSERT INTO handle (rowid, address) VALUES (1, '+15555550101'), (2, '+15555550102'), (3, '+15555550103');
    INSERT INTO chat (rowid, guid, identifier, group_id, style) VALUES (1, 'iMessage;+;A', 'A', 'A', 43), (2, 'iMessage;+;B', 'B', 'B', 43),
      (3, 'iMessage;+;C', 'C', 'C', 43), (4, 'iMessage;+;D', 'D', 'D', 43);
    INSERT INTO chat_handle VALUES (1, 1), (1, 2), (2, 1), (2, 2), (3, 1), (3, 2), (3, 3), (4, 1), (4, 2);
    UPDATE chat SET display_name = 'Named' WHERE rowid = 4;
    INSERT INTO message (guid, chat_rowid, is_from_me, date_created, date_updated) VALUES
      ('a1', 1, 0, 100, 100), ('a2', 1, 1, 200, 200), ('b1', 2, 0, 300, 300), ('c1', 3, 0, 400, 400), ('d1', 4, 0, 500, 500);`);
  db.close();
  db = openDb(path.join(dir, "t.db"));
  const chats = db.prepare("SELECT rowid, group_id FROM chat ORDER BY rowid").all();
  assert.deepEqual(chats.map((c) => c.rowid), [2, 3, 4]); // A merged into B (newer); C has another member; D has a name
  assert.deepEqual(db.prepare("SELECT guid FROM message WHERE chat_rowid = 2 ORDER BY guid").pluck().all(), ["a1", "a2", "b1"]);
  assert.equal(db.prepare("SELECT chat_rowid FROM chat_group_alias WHERE group_id = 'A'").pluck().get(), 2);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("sending text goes through the engine and echoes with tempGuid", async () => {
  const res = await post("/api/v1/message/text", { chatGuid: `iMessage;-;${BOB}`, tempGuid: "temp-1", message: "hello back",
    method: "private-api" });
  assert.equal(res.status, 200);
  const d = (await res.json()).data;
  assert.equal(d.tempGuid, "temp-1");
  assert.equal(d.isFromMe, true);
  const call = engineCalls.findLast((c) => c.path === "/send");
  assert.deepEqual(call.body.participants.sort(), [`tel:${BOB}`, `tel:${ME}`].sort());
  assert.equal(call.body.sender, `tel:${ME}`);
  assert.equal(call.body.text, "hello back");
  await waitFor((e) => e.name === "new-message" && e.data.tempGuid === "temp-1");
});

test("delivered and read receipts update the sent message", async () => {
  await event({ type: "delivered", target: "SENT-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`] });
  const d = await waitFor((e) => e.name === "updated-message" && e.data.guid === "SENT-1" && e.data.dateDelivered);
  assert.ok(d.data.dateDelivered);
  await event({ type: "read", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], timestamp: Date.now() + 1000 });
  await waitFor((e) => e.name === "updated-message" && e.data.guid === "SENT-1" && e.data.dateRead);
});

test("tapbacks, edits and unsends", async () => {
  await event({ type: "react", guid: "R-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], target: "SENT-1",
    targetPart: 0, reaction: "love", enable: true });
  const r = await waitFor((e) => e.name === "new-message" && e.data.guid === "R-1");
  assert.equal(r.data.associatedMessageGuid, "p:0/SENT-1");
  assert.equal(r.data.associatedMessageType, "love");

  const out = await (await post("/api/v1/message/react", { chatGuid: `iMessage;-;${BOB}`, selectedMessageGuid: "IN-1",
    selectedMessageText: "hi there", reaction: "-like", partIndex: 0 })).json();
  assert.equal(out.data.associatedMessageType, "-like");
  assert.equal(engineCalls.findLast((c) => c.path === "/react").body.enable, false);

  await event({ type: "react", guid: "R-2", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], target: "SENT-1",
    targetPart: 0, reaction: "🔥", enable: true });
  const em = await waitFor((e) => e.name === "new-message" && e.data.guid === "R-2");
  assert.equal(em.data.associatedMessageType, "2006"); // Messages' own id, drawn by the app since 2.2
  assert.equal(em.data.associatedMessageEmoji, "🔥");
  assert.equal(em.data.associatedMessageGuid, "p:0/SENT-1");
  // the desktop apps have no verb for these ("Bob null …"): a text, as Apple sends to devices without emoji tapbacks
  const old = (await (await fetch(`${base}/api/v1/message/R-2?guid=${PW}`, { headers: { "X-Compatibility-Heic": "1" } })).json()).data;
  assert.equal(old.associatedMessageType, null);
  assert.equal(old.associatedMessageGuid, null);
  assert.match(old.text, /^Reacted 🔥 to “.+”$/);
  await event({ type: "react", guid: "R-3", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], target: "SENT-1",
    targetPart: 0, reaction: "🔥", enable: false });
  const gone = await waitFor((e) => e.name === "new-message" && e.data.guid === "R-3");
  assert.equal(gone.data.associatedMessageType, "3006");

  await event({ type: "edit", guid: "E-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], target: "IN-1",
    part: 0, text: "hi there (edited)" });
  const e = await waitFor((x) => x.name === "updated-message" && x.data.guid === "IN-1" && x.data.dateEdited);
  assert.equal(e.data.text, "hi there (edited)");

  await event({ type: "unsend", guid: "U-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], target: "IN-1", part: 0 });
  const u = await waitFor((x) => x.name === "updated-message" && x.data.guid === "IN-1" && x.data.messageSummaryInfo?.[0]?.retractedParts);
  assert.deepEqual(u.data.messageSummaryInfo[0].retractedParts, [0]);
});

test("typing and read state", async () => {
  await event({ type: "typing", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], typing: true });
  const t = await waitFor((e) => e.name === "typing-indicator" && e.data.display);
  assert.deepEqual(t.data, { display: true, guid: `iMessage;-;${BOB}` });
  assert.equal((await post(`/api/v1/chat/${encodeURIComponent(`iMessage;-;${BOB}`)}/typing`)).status, 200);
  assert.equal(engineCalls.findLast((c) => c.path === "/typing").body.typing, true);
  assert.equal((await post(`/api/v1/chat/${encodeURIComponent(`iMessage;-;${BOB}`)}/read`)).status, 200);
  await waitFor((e) => e.name === "chat-read-status-changed" && e.data.read === true);
  assert.equal(engineCalls.some((c) => c.path === "/read"), false, "reading syncs our devices; no receipt unless READ_RECEIPTS=1");
  // a socket that (re)connects hears the reads it missed
  const late = connect(base, { query: { guid: PW }, transports: ["websocket"] });
  const replayed = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("no read replay")), 3000);
    late.on("chat-read-status-changed", (d) => { if (d.chatGuid === `iMessage;-;${BOB}`) { clearTimeout(t); resolve(d); } });
  });
  late.close();
  assert.equal(replayed.read, true);
});

test("typing ends with their message, or times out", async () => {
  const chat = `iMessage;-;${BOB}`;
  const shown = (display) => (e) => e.name === "typing-indicator" && e.data.guid === chat && e.data.display === display;
  const typing = { type: "typing", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], typing: true };

  // Apple sends no "stopped typing" with a message: the message ends it.
  received.length = 0;
  await event(typing);
  await waitFor(shown(true));
  await event({ type: "message", guid: "TYPED-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "done" });
  const msg = await waitFor((e) => e.name === "new-message" && e.data.guid === "TYPED-1");
  const off = received.findIndex(shown(false));
  assert.ok(off >= 0 && off < received.indexOf(msg), "typing clears before the message shows");

  // Leaving mid-draft: no event at all, so it times out.
  received.length = 0;
  await event(typing);
  await waitFor(shown(true));
  await waitFor(shown(false), 2000);

  // A message still clears a bubble the server has forgotten (it restarted).
  received.length = 0;
  await event({ type: "message", guid: "TYPED-2", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "again" });
  await waitFor((e) => e.name === "new-message" && e.data.guid === "TYPED-2");
  assert.ok(received.some(shown(false)));
});

test("an upload to a chat that doesn't exist leaves no file behind", async () => {
  const form = new FormData();
  form.append("chatGuid", "iMessage;-;nobody@example.com");
  form.append("attachment", new Blob([Buffer.alloc(1024)], { type: "video/mp4" }), "clip.mp4");
  const r = await fetch(`${base}/api/v1/message/attachment?guid=${PW}`, { method: "POST", body: form });
  assert.equal(r.status, 404);
  assert.deepEqual(fs.readdirSync(path.join(tmp, "att", "incoming-uploads")), []);
});

test("an audio message upload is sent as a voice message", async () => {
  const send = async (audio) => {
    const form = new FormData();
    form.append("chatGuid", `iMessage;-;${BOB}`);
    form.append("tempGuid", `voice-${audio}`);
    if (audio !== undefined) form.append("isAudioMessage", String(audio));
    form.append("attachment", new Blob([Buffer.alloc(512)], { type: "audio/mp4" }), "Recording.m4a");
    const r = await fetch(`${base}/api/v1/message/attachment?guid=${PW}`, { method: "POST", body: form });
    assert.equal(r.status, 200);
    return engineCalls.findLast((c) => c.path === "/send").body;
  };
  const voice = await send(true);
  assert.equal(voice.voice, true);
  assert.equal(voice.attachments[0].mime, "audio/mp4");
  assert.equal((await send(false)).voice, false);
  assert.equal((await send(undefined)).voice, false);
});

test("error reports only fail a message from our own devices, before delivery", async () => {
  const chat = `iMessage;-;${BOB}`;
  const send = async (text) => (await (await post("/api/v1/message/text", { chatGuid: chat, message: text, tempGuid: text })).json()).data.guid;
  const errorOf = async (guid) => (await (await get(`/api/v1/message/${guid}`)).json()).data.error;
  const report = (guid, sender, fromMe) => event({ type: "send-failed", guid: `E-${guid}-${fromMe}`, sender, fromMe,
    participants: [`tel:${BOB}`, `tel:${ME}`], target: guid, detail: "status 4" });

  // A recipient's device complaining: the message still went out.
  const a = await send("err-a");
  await report(a, `tel:${BOB}`, false);
  // One of ours, before delivery: that's a failure, and a later delivery clears it.
  const b = await send("err-b");
  await report(b, `tel:${ME}`, true);
  assert.equal(await errorOf(a), 0);
  assert.equal(await errorOf(b), 4);
  await event({ type: "delivered", guid: `D-${b}`, sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], target: b });
  await waitFor((e) => e.name === "updated-message" && e.data.guid === b && e.data.error === 0);
  // One of ours, after delivery: ignored.
  await report(b, `tel:${ME}`, true);
  assert.equal(await errorOf(b), 0);
});

test("scheduled messages are listed and sent when due", async () => {
  const created = (await (await post("/api/v1/message/schedule", { type: "send-message",
    payload: { chatGuid: `iMessage;-;${BOB}`, message: "later", method: "private-api" },
    scheduledFor: Date.now() - 1000, schedule: { type: "once" } })).json()).data;
  assert.equal(created.status, "pending");
  const list = (await (await get("/api/v1/message/schedule")).json()).data;
  assert.equal(list.length, 1);
  // the 15s ticker sends it
  await waitFor((e) => e.name === "new-message" && e.data.text === "later", 20_000);
  const after = (await (await get("/api/v1/message/schedule")).json()).data;
  assert.equal(after[0].status, "complete");
  assert.equal((await post(`/api/v1/message/schedule/${created.id}`, {}, "DELETE")).status, 200);
  assert.equal((await (await get("/api/v1/message/schedule")).json()).data.length, 0);
});

test("facetime: incoming rings, answer returns a link, outgoing call over v2", async () => {
  await event({ type: "facetime", uuid: "CALL-1", caller: `tel:${BOB}`, isVideo: true, status: "ringing" });
  const ring = await waitFor((e) => e.name === "ft-call-status-changed" && e.data.uuid === "CALL-1");
  assert.equal(ring.data.status_id, 4);
  assert.equal(ring.data.handle.address, BOB);
  const ans = (await (await post("/api/v1/facetime/answer/CALL-1")).json()).data;
  assert.match(ans.link, /^https:\/\/facetime\.apple\.com\//);
  const call = (await (await post("/api/v2/facetime/call", { addresses: [BOB], video: true })).json()).data;
  assert.equal(call.call.call_uuid, "CALL-OUT-1");
  assert.match(call.link.url, /facetime\.apple\.com/);
});

test("relay pushes the engine couldn't read: a possible FaceTime call, or Find My watching our location", async () => {
  await event({ type: "message", guid: "FT-HINT", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "call you now" });
  await event({ type: "facetime-unreadable", kind: "facetime", at: Date.now(), count: 2, error: "Serde(\"missing field `qal`\")" });
  const hint = await waitFor((e) => e.name === "new-message" && /^FaceTime: a call may have just come in/.test(e.data.text ?? ""));
  assert.equal(hint.data.handle.address, "notices@server.invalid");
  assert.match(hint.data.text, new RegExp(`Around then, .*\\${BOB}.* messaged you`));
  assert.match(hint.data.text, /2× Serde/);
  await event({ type: "facetime-unreadable", kind: "findmy", at: Date.now(), count: 4, error: "x" });
  const fm = await waitFor((e) => e.name === "new-message" && /^Find My:/.test(e.data.text ?? ""));
  assert.match(fm.data.text, /viewing your location live/);
  // again the same day: nothing more; a day later: one more
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(path.join(tmp, "data", "imessage.db"));
  const told = () => db.prepare("SELECT count(*) FROM message WHERE text LIKE 'Find My:%'").pluck().get();
  const again = () => event({ type: "facetime-unreadable", kind: "findmy", at: Date.now(), count: 2, error: "x" });
  await again();
  assert.equal(told(), 1);
  db.prepare("UPDATE server_setting SET value = ? WHERE key = 'find_my_notice_at'").run(String(Date.now() - 25 * 3600_000));
  await again();
  assert.equal(told(), 2);
  db.close();
});

test("attachments download only from the attachments dir", async () => {
  const dir = path.join(tmp, "att", "ATT-1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "photo.jpg"), "jpegbytes");
  await event({ type: "message", guid: "IN-ATT", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "",
    attachments: [{ guid: "ATT-1", name: "photo.jpg", mime: "image/jpeg", size: 9, path: path.join(dir, "photo.jpg") },
      { guid: "ATT-EVIL", name: "passwd", mime: "text/plain", size: 1, path: "/etc/passwd" }] });
  const m = await waitFor((e) => e.name === "new-message" && e.data.guid === "IN-ATT");
  assert.equal(m.data.attachments.length, 2);
  const dl = await get("/api/v1/attachment/ATT-1/download");
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), "jpegbytes");
  assert.equal((await get("/api/v1/attachment/ATT-EVIL/download")).status, 404);
});

test("voice messages (Opus in CAF) are listed and downloaded as .m4a", async () => {
  const dir = path.join(tmp, "att", "ATT-CAF");
  fs.mkdirSync(dir, { recursive: true });
  const caf = path.join(dir, "Audio Message.caf");
  const ffmpeg = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", "pcm_s16le", "-f", "caf", caf]);
  const real = ffmpeg.status === 0;  // without ffmpeg (a dev box), conversion falls back to the original
  if (!real) fs.writeFileSync(caf, "caff");
  await event({ type: "message", guid: "IN-CAF", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "",
    attachments: [{ guid: "ATT-CAF", name: "Audio Message.caf", mime: "application/octet-stream", uti: "com.apple.coreaudio-format",
      size: fs.statSync(caf).size, path: caf }] });
  const m = await waitFor((e) => e.name === "new-message" && e.data.guid === "IN-CAF");
  assert.equal(m.data.attachments[0].mimeType, "audio/mp4");
  assert.equal(m.data.attachments[0].transferName, "Audio Message.m4a");
  const dl = await get("/api/v1/attachment/ATT-CAF/download");
  assert.equal(dl.status, 200);
  const body = Buffer.from(await dl.arrayBuffer());
  if (real) {
    assert.equal(dl.headers.get("content-type"), "audio/mp4");
    assert.equal(body.subarray(4, 8).toString(), "ftyp");
    assert.ok(fs.existsSync(`${caf}.display.m4a`), "kept for next time");
  } else assert.equal(body.toString(), "caff");
  assert.equal((await get("/api/v1/attachment/ATT-CAF/download?original=true")).headers.get("content-type"), "application/octet-stream");
});

test("HEIC photos: as-is for clients that read HEIC, JPEG for the desktop apps", async () => {
  const dir = path.join(tmp, "att", "ATT-HEIC");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "IMG_7.HEIC"), "not really heic");
  const desktop = connect(base, { query: { guid: PW }, transports: ["websocket"], reconnection: false,
    extraHeaders: { "X-Compatibility-Heic": "1" } });
  await new Promise((r) => desktop.on("connect", r));
  const deskEvent = new Promise((r) => desktop.on("new-message", (d) => d.guid === "IN-HEIC" && r(d)));
  await event({ type: "message", guid: "IN-HEIC", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "",
    attachments: [{ guid: "ATT-HEIC", name: "IMG_7.HEIC", mime: "image/heic", uti: "public.heic", size: 15, path: path.join(dir, "IMG_7.HEIC") }] });
  const m = await waitFor((e) => e.name === "new-message" && e.data.guid === "IN-HEIC");
  assert.equal(m.data.attachments[0].mimeType, "image/heic"); // the test socket is a phone: HEIC as-is
  assert.equal((await deskEvent).attachments[0].mimeType, "image/jpeg");
  desktop.close();
  const dart = { "User-Agent": "Dart/3.13 (dart:io)" }, linux = { ...dart, "X-Compatibility-Heic": "1" };
  const listed = async (headers) => (await (await fetch(`${base}/api/v1/message/IN-HEIC?with=attachment&guid=${PW}`, { headers })).json()).data.attachments[0];
  assert.equal((await listed(dart)).mimeType, "image/heic");
  const desk = await listed(linux);
  assert.equal(desk.mimeType, "image/jpeg");
  assert.equal(desk.transferName, "IMG_7.jpeg");
  assert.equal(desk.uti, "public.jpeg");
  const dl = (headers, q = "") => fetch(`${base}/api/v1/attachment/ATT-HEIC/download?guid=${PW}${q}`, { headers });
  const phone = await dl(dart);
  assert.equal(phone.headers.get("content-type"), "image/heic");
  assert.equal(await phone.text(), "not really heic");
  assert.equal((await dl(linux, "&original=true")).headers.get("content-type"), "image/heic");
  const fallback = await dl(linux); // can't be converted: the original rather than an error
  assert.equal(fallback.status, 200);
  assert.equal(await fallback.text(), "not really heic");
});

test("history import: stored quietly, idempotent, attachments fetched on first download", async () => {
  const before = received.length;
  const ts = Date.UTC(2024, 0, 2);
  const batch = { type: "history", messages: [
    { type: "message", guid: "HIST-1", history: true, sender: `tel:${BOB}`, fromMe: false, participants: [`tel:${BOB}`],
      timestamp: ts, text: "from last year", attachments: [{ guid: "at_0_HIST" }] },
    { type: "message", guid: "HIST-2", history: true, sender: `mailto:${ME_EMAIL}`, fromMe: true, participants: [`tel:${BOB}`],
      timestamp: ts + 1000, text: "reply from me", attachments: [] },
    { type: "react", guid: "HIST-3", history: true, sender: `tel:${BOB}`, fromMe: false, participants: [`tel:${BOB}`],
      timestamp: ts + 2000, target: "HIST-2", targetPart: 0, reaction: "laugh", enable: true },
  ] };
  assert.equal((await event({ type: "history", attachments: [{ guid: "at_0_HIST", record: "REC1", name: "IMG_1.HEIC",
    mime: "image/heic", uti: "public.heic", size: 1234, outgoing: false }] })).status, 200);
  assert.equal((await event(batch)).status, 200);
  assert.equal((await event(batch)).status, 200); // a retried batch changes nothing
  const caughtUp = (await (await post("/api/v1/message/query", { after: Date.now() - 60_000, limit: 1000 })).json()).data;
  assert.ok(!caughtUp.some((m) => m.guid.startsWith("HIST-")), "after compares send times: history isn't caught up");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(received.slice(before).filter((e) => e.name === "new-message").length, 0, "history must not notify");

  const q = await (await post("/api/v1/message/query", { chatGuid: `iMessage;-;${BOB}`, with: ["attachment"], sort: "ASC", limit: 50 })).json();
  const hist = q.data.filter((m) => m.guid.startsWith("HIST-"));
  assert.equal(hist.length, 3);
  assert.equal(hist[0].dateCreated, ts);
  assert.equal(hist[0].attachments[0].guid, "at_0_HIST");
  assert.equal(hist[1].isFromMe, true);
  assert.equal(hist[2].associatedMessageType, "laugh");

  const dl = await get("/api/v1/attachment/at_0_HIST/download");
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), "cloud:REC1");
  assert.equal(engineCalls.filter((c) => c.path === "/icloud/attachment").length, 1);
  await get("/api/v1/attachment/at_0_HIST/download"); // now on disk: no second fetch
  assert.equal(engineCalls.filter((c) => c.path === "/icloud/attachment").length, 1);
});

test("a file the engine left for later is fetched once, after its message", async () => {
  const fetches = (guid) => engineCalls.filter((c) => c.path === "/attachment/fetch" && c.body.guid === guid);
  const send = (guid, att, url) => event({ type: "message", guid, sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "",
    attachments: [{ guid: att, name: "IMG_9.MOV", mime: "video/quicktime", size: 20971519, path: null, mmcs: [{ url, size: 20971519 }] }] });
  assert.equal((await send("IN-BIG", "ATT-BIG", "big")).status, 200);
  const m = await waitFor((e) => e.name === "new-message" && e.data.guid === "IN-BIG");
  assert.equal(m.data.attachments[0].totalBytes, 20971519);
  assert.equal(m.data.attachments[0].mmcs, undefined, "keys stay on the server");
  const dl = await get("/api/v1/attachment/ATT-BIG/download"); // joins the fetch already running
  assert.equal(await dl.text(), "full video");
  assert.equal(dl.headers.get("content-type"), "video/quicktime");
  assert.equal((await (await get("/api/v1/attachment/ATT-BIG")).json()).data.totalBytes, 10);
  await get("/api/v1/attachment/ATT-BIG/download");
  assert.equal(fetches("ATT-BIG").length, 1);

  await send("IN-GONE", "ATT-GONE", "broken"); // a failed one is tried again when opened
  await waitFor((e) => e.name === "new-message" && e.data.guid === "IN-GONE");
  assert.ok((await get("/api/v1/attachment/ATT-GONE/download")).status >= 500);
  assert.ok((await get("/api/v1/attachment/ATT-GONE/download")).status >= 500);
  assert.ok(fetches("ATT-GONE").length >= 2);
});

test("history: a group stays a group, even with one other member, and a group id is never an address", async () => {
  const GID = "5C9A6E2B-1D3F-4A7B-9E8C-0F1A2B3C4D5E";
  await event({ type: "history", messages: [{ type: "message", guid: "GRP-1", sender: `tel:${BOB}`, fromMe: false,
    participants: [`tel:${BOB}`, `tel:${ME}`], groupId: GID, groupName: "Two of us", group: true, timestamp: Date.now() - 5000,
    text: "small group", attachments: [] }] });
  const chat = await (await get(`/api/v1/chat/${encodeURIComponent(`iMessage;+;${GID}`)}`)).json();
  assert.equal(chat.data.style, 43);
  assert.equal(chat.data.displayName, "Two of us");
  const { normalizeAddress } = await import("../src/model.js");
  assert.equal(normalizeAddress(GID), GID);
  assert.equal(normalizeAddress("tel:(555) 555-0123"), "+15555550123");
});

test("contacts: the phone's upload is what a desktop client reads back", async () => {
  const dev = "abc123";
  const book = [
    { externalId: `${dev}:1`, displayName: "Ann Example", firstName: "Ann", lastName: "Example", phoneNumbers: ["+15550001111"], emails: [] },
    { externalId: `${dev}:2`, displayName: "Bo Example", firstName: "Bo", lastName: null, phoneNumbers: [], emails: ["bo@example.com"] },
  ];
  assert.equal((await post("/api/v1/contact", book)).status, 200);
  let all = (await (await get("/api/v1/contact?limit=1000&offset=0&extraProperties=avatar")).json()).data;
  assert.equal(all.length, 2);
  const ann = all.find((c) => c.externalId === `${dev}:1`);
  assert.deepEqual(ann.phoneNumbers, [{ address: "+15550001111", label: null }]);
  assert.equal(ann.sourceType, "db");
  // The app's v2 sync: update one, delete the other.
  assert.equal((await post("/api/v1/contact", [{ ...book[0], id: ann.id, displayName: "Ann E." }], "PUT")).status, 200);
  const bo = all.find((c) => c.externalId === `${dev}:2`);
  assert.equal((await post("/api/v1/contact", [{ id: bo.id }], "DELETE")).status, 200);
  all = (await (await get("/api/v1/contact")).json()).data;
  assert.deepEqual(all.map((c) => c.displayName), ["Ann E."]);
  const hit = (await (await post("/api/v1/contact/query", { addresses: ["+1 (555) 000-1111"] })).json()).data;
  assert.equal(hit.length, 1);
  // Re-uploading the same externalId updates rather than duplicates.
  await post("/api/v1/contact", [book[0]]);
  assert.equal((await (await get("/api/v1/contact")).json()).data.length, 1);
});

test("contacts: the released app's untagged upload replaces, and an unpaged read returns everything", async () => {
  const book = Array.from({ length: 1205 }, (_, i) => ({ displayName: `Person ${i}`, firstName: "Person", lastName: String(i),
    phoneNumbers: [`(555) 01${String(i).padStart(2, "0")}-${String(i).padStart(4, "0")}`], emails: [] }));
  assert.equal((await post("/api/v1/contact", book)).status, 200);
  assert.equal((await post("/api/v1/contact", book)).status, 200); // uploaded again
  const all = (await (await get("/api/v1/contact?extraProperties=avatar")).json()).data;
  assert.equal(all.filter((c) => c.firstName === "Person").length, 1205);
  const page = (await (await get("/api/v1/contact?limit=1000&offset=0")).json()).data;
  assert.equal(page.length, 1000);
});

test("one-to-one chats send from our phone number, even one first seen addressed to our email", async () => {
  const DAVE = "+15555550177";
  await event({ type: "history", messages: [{ type: "message", guid: "DAVE-OLD", history: true, sender: `mailto:${ME_EMAIL}`,
    fromMe: true, participants: [`tel:${DAVE}`], chatIdentifier: DAVE, text: "old", timestamp: Date.now() - 60_000 }] });
  await event({ type: "message", guid: "DAVE-IN", sender: `tel:${DAVE}`, participants: [`tel:${DAVE}`, `mailto:${ME_EMAIL}`], text: "hey" });
  const chat = (await (await get(`/api/v1/chat/iMessage;-;${DAVE}`)).json()).data;
  assert.equal(chat.lastAddressedHandle, ME);
  assert.equal((await post("/api/v1/message/text", { chatGuid: `iMessage;-;${DAVE}`, tempGuid: "temp-dave", message: "yo",
    method: "private-api" })).status, 200);
  const call = engineCalls.findLast((c) => c.path === "/send");
  assert.equal(call.body.sender, `tel:${ME}`);
  assert.deepEqual(call.body.participants.sort(), [`tel:${DAVE}`, `tel:${ME}`].sort());
});

test("profile: account info lists our handles; the alias picks the handle one-to-one chats send from", async () => {
  const acct = (await (await get("/api/v1/icloud/account")).json()).data;
  assert.equal(acct.login_status_message, "Connected");
  assert.ok(acct.vetted_aliases.length >= 1 && acct.vetted_aliases.every((a) => a.Status === 3));
  assert.ok(acct.vetted_aliases.some((a) => a.Alias === acct.active_alias));
  const contact = await get("/api/v1/icloud/contact");
  assert.equal(contact.status, 200);
  const bad = await post("/api/v1/icloud/account/alias", { alias: "someone-else@example.com" });
  assert.equal(bad.status, 400);
  const pick = acct.vetted_aliases[acct.vetted_aliases.length - 1].Alias;
  assert.equal((await post("/api/v1/icloud/account/alias", { alias: pick })).status, 200);
  assert.equal((await (await get("/api/v1/icloud/account")).json()).data.active_alias, pick);
  await post("/api/v1/icloud/account/alias", { alias: acct.active_alias }); // put it back for later tests
});

test("history: a group with no other known member isn't the self-chat; renames never name a one-to-one chat", async () => {
  const GID = "11111111-2222-4333-8444-555555555555";
  await event({ type: "history", messages: [
    { type: "rename", guid: "REN-1", fromMe: true, sender: `tel:${ME}`, participants: [], groupId: GID, group: true,
      chatIdentifier: GID, timestamp: Date.now() - 9000, name: "Tracy Bday " },
    { type: "message", guid: "ORPH-1", fromMe: true, sender: `tel:${ME}`, participants: [], groupId: GID, group: true,
      chatIdentifier: GID, timestamp: Date.now() - 8000, text: "cake?", attachments: [] },
    { type: "message", guid: "SELF-OLD", fromMe: true, sender: `mailto:${ME_EMAIL}`, participants: [`mailto:${ME_EMAIL}`],
      chatIdentifier: ME, timestamp: Date.now() - 7000, text: "note to self", attachments: [] },
    { type: "rename", guid: "REN-DM", fromMe: false, sender: `tel:${BOB}`, participants: [`tel:${BOB}`],
      chatIdentifier: BOB, timestamp: Date.now() - 6000, name: "not a group" },
  ] });
  const grp = (await (await get(`/api/v1/chat/${encodeURIComponent(`iMessage;+;${GID}`)}`)).json()).data;
  assert.equal(grp.style, 43);
  assert.equal(grp.displayName, "Tracy Bday ");
  const self = (await (await get(`/api/v1/chat/${encodeURIComponent(`iMessage;-;${ME}`)}`)).json()).data;
  assert.equal(self.displayName, "");
  const selfMsgs = (await (await get(`/api/v1/chat/${encodeURIComponent(`iMessage;-;${ME}`)}/message?limit=50`)).json()).data;
  assert.ok(selfMsgs.some((m) => m.guid === "SELF-OLD"), "self history goes to the self-chat its record names");
  assert.ok(!selfMsgs.some((m) => m.guid === "ORPH-1"), "a group's message never lands in the self-chat");
  const bob = (await (await get(`/api/v1/chat/${encodeURIComponent(`iMessage;-;${BOB}`)}`)).json()).data;
  assert.equal(bob.displayName, "");
});

test("history window: imported messages older than pruneBefore go, live ones and newer ones stay", async () => {
  const old = Date.UTC(2020, 0, 1);
  await event({ type: "history", messages: [{ type: "message", guid: "OLD-1", sender: `tel:${CAROL}`, fromMe: false,
    participants: [`mailto:${CAROL}`], timestamp: old, text: "ancient", attachments: [] }] });
  await event({ type: "message", guid: "LIVE-OLDTS", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`],
    timestamp: old, text: "live but backdated" });
  assert.equal((await event({ type: "history", pruneBefore: Date.UTC(2023, 0, 1) })).status, 200);
  const q = async (guid) => (await get(`/api/v1/message/${guid}`)).status;
  assert.equal(await q("OLD-1"), 404);
  assert.equal(await q("LIVE-OLDTS"), 200);
  assert.equal(await q("HIST-1"), 200);
  assert.equal((await get(`/api/v1/chat/${encodeURIComponent(`iMessage;-;${CAROL}`)}`)).status, 404, "the emptied chat goes too");
});

test("iCloud setup: a rejected passcode comes back as a 400 with Apple's message", async () => {
  const bad = await post("/api/v1/setup/icloud/join", { device: 0, passcode: "000000" });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error.message, /passcode/);
  assert.equal((await post("/api/v1/setup/icloud/join", { device: 0, passcode: "123456" })).status, 200);
});

test("setup endpoints proxy to the engine", async () => {
  const gw = (await (await post("/api/v1/setup/phone/gateway", { mccmnc: "310260" })).json()).data;
  assert.equal(gw.gateway, "28818773");
  assert.equal((await get("/setup")).status, 200);
  assert.equal((await fetch(`${base}/setup`)).status, 401);
});

test("a full sync's burst of authenticated requests isn't rate limited", async () => {
  const res = await Promise.all(Array.from({ length: 700 }, () => get("/api/v1/ping")));
  assert.ok(res.every((r) => r.status === 200), `got ${[...new Set(res.map((r) => r.status))]}`);
});

const notice = (body, token = "notice-token") => fetch(`http://127.0.0.1:${INTERNAL}/notice`, {
  method: "POST", headers: { "Content-Type": "application/json", "X-Notice-Token": token }, body: JSON.stringify(body),
});

test("a notice arrives as an incoming message in a local chat that can't be sent to", async () => {
  assert.equal((await notice({ text: "x" }, "wrong")).status, 401);
  assert.equal((await notice({ text: " " })).status, 400);
  assert.equal((await notice({ text: "Grocery sync: Keep is down" })).status, 200);
  const hit = await waitFor((e) => e.name === "new-message" && e.data.text === "Grocery sync: Keep is down");
  assert.equal(hit.data.isFromMe, false);
  const guid = "iMessage;-;notices@server.invalid";
  const chat = (await (await get(`/api/v1/chat/${encodeURIComponent(guid)}`)).json()).data;
  assert.equal(chat.displayName, "Server notices");
  const sent = await post("/api/v1/message/text", { chatGuid: guid, message: "hi", tempGuid: "t-notice" });
  assert.equal(sent.status, 400);
});

const DM = `iMessage;-;${BOB}`;
const upload = (p, field, bytes, name, fields = {}) => {
  const form = new FormData();
  form.append(field, new Blob([bytes]), name);
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  return fetch(`${base}${p}?guid=${PW}`, { method: "POST", body: form });
};
const lastSend = () => engineCalls.findLast((c) => c.path === "/send").body;

test("formatted text and mentions go out as runs and come back as attributedBody", async () => {
  const text = "1/ Abbalé 🔥";
  const res = await post("/api/v1/message/multipart", { chatGuid: DM, tempGuid: "temp-f", parts: [
    { text, mention: null, partIndex: 0, textFormatting: [{ start: 3, length: 6, styles: ["bold", "italic", "nope"] }, { start: 10, length: 2, effect: "shake" }] },
    { text: "Bob", mention: BOB, partIndex: 0 },
  ] });
  assert.equal(res.status, 200);
  const { data } = await res.json();
  assert.equal(data.tempGuid, "temp-f");
  assert.equal(data.text, `${text}Bob`);
  assert.deepEqual(lastSend().parts, [
    { part: 0, text: "1/ " }, { part: 0, text: "Abbalé", styles: ["bold", "italic"] }, { part: 0, text: " " },
    { part: 0, text: "🔥", effect: "shake" }, { part: 0, text: "Bob", mention: BOB }]);
  const [body] = data.attributedBody;
  assert.equal(body.string, `${text}Bob`);
  const at = (i) => body.runs[i];
  assert.deepEqual(at(1).range, [3, 6]);
  assert.equal(at(1).attributes.__kIMTextBoldAttributeName, 1);
  assert.equal(at(1).attributes.__kIMTextItalicAttributeName, 1);
  assert.deepEqual(at(3).range, [10, 2]);
  assert.equal(at(3).attributes.__kIMTextEffectAttributeName, 9);
  assert.equal(at(4).attributes.__kIMMentionConfirmedMention, BOB);
  assert.ok(body.runs.every((r) => r.attributes.__kIMMessagePartAttributeName === 0));
  assert.deepEqual((await (await get(`/api/v1/message/${data.guid}`)).json()).data.attributedBody, data.attributedBody);

  // plain text sent this way stays a plain message
  const plain = (await (await post("/api/v1/message/multipart", { chatGuid: DM, parts: [{ text: "hi", partIndex: 0 }] })).json()).data;
  assert.equal(plain.attributedBody, null);
  assert.equal(lastSend().parts, undefined);
  // an edit replaces the formatting
  const edited = (await (await post(`/api/v1/message/${data.guid}/edit`, { editedMessage: "plain now", partIndex: 0 })).json()).data;
  assert.equal(edited.attributedBody, null);

  for (const parts of [undefined, [], [{}], [{ text: "" }], [{ attachment: "../../data/imessage.db" }]]) {
    assert.equal((await post("/api/v1/message/multipart", { chatGuid: DM, parts })).status, 400);
  }
  assert.equal((await post("/api/v1/message/multipart", { chatGuid: "nope", parts: [{ text: "x" }] })).status, 404);
});

test("inbound formatting reaches the app", async () => {
  await event({ type: "message", guid: "FMT-1", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "see this",
    timestamp: Date.now(), attachments: [{ guid: "FMT-A", name: "a.jpg", mime: "image/jpeg", size: 1, path: path.join(tmp, "att", "x") }],
    parts: [{ part: 0, attachment: 0 }, { part: 1, text: "see ", styles: [] }, { part: 1, text: "this", styles: ["underline"] }] });
  const { data } = await waitFor((e) => e.name === "new-message" && e.data.guid === "FMT-1");
  assert.equal(data.text, "see this");
  const [b] = data.attributedBody;
  assert.equal(b.string, "\ufffcsee this");
  assert.equal(b.runs[0].attributes.__kIMFileTransferGUIDAttributeName, "FMT-A");
  assert.deepEqual(b.runs[2], { range: [5, 4], attributes: { __kIMMessagePartAttributeName: 1, __kIMTextUnderlineAttributeName: 1 } });
  await event({ type: "message", guid: "FMT-2", sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], text: "plain", timestamp: Date.now(), parts: null });
  assert.equal((await waitFor((e) => e.name === "new-message" && e.data.guid === "FMT-2")).data.attributedBody, null);
});

test("several files go out as one message", async () => {
  const paths = [];
  for (const [name, bytes] of [["one.jpg", "first"], ["two.mov", "second!"]]) {
    const r = await upload("/api/v1/attachment/upload", "attachment", bytes, name);
    assert.equal(r.status, 200);
    paths.push((await r.json()).data.path);
  }
  const parts = paths.map((attachment, partIndex) => ({ partIndex, attachment, name: path.basename(attachment) }));
  const { data } = await (await post("/api/v1/message/multipart", { chatGuid: DM, tempGuid: "temp-m", parts })).json();
  assert.deepEqual(data.attachments.map((a) => [a.transferName, a.mimeType, a.totalBytes]), [["one.jpg", "image/jpeg", 5], ["two.mov", "video/quicktime", 7]]);
  const sent = lastSend();
  assert.deepEqual(sent.parts, [{ part: 0, attachment: 0 }, { part: 1, attachment: 1 }]);
  assert.deepEqual(sent.attachments.map((a) => fs.readFileSync(a.path, "utf8")), ["first", "second!"]);
  // the app matches each sent file to its own by part
  assert.deepEqual(data.attributedBody[0].runs.map((r) => [r.attributes.__kIMMessagePartAttributeName, r.attributes.__kIMFileTransferGUIDAttributeName]),
    data.attachments.map((a, i) => [i, a.guid]));
  assert.equal(await (await get(`/api/v1/attachment/${data.attachments[1].guid}/download`)).text(), "second!");
  // a staged file goes into one message only
  assert.equal((await post("/api/v1/message/multipart", { chatGuid: DM, parts })).status, 400);
});

test("a big file arrives in slices", async () => {
  const slice = (i, bytes, extra = {}) => upload("/api/v1/message/attachment/chunk", "chunk", bytes, "clip.mp4",
    { attachmentGuid: "temp-big", chatGuid: DM, name: "clip.mp4", totalChunks: 3, chunkIndex: i, ...extra });
  const before = engineCalls.filter((c) => c.path === "/send").length;
  assert.equal((await slice(0, "aaa")).status, 200);
  assert.equal((await slice(2, "c", { isComplete: true })).status, 400); // 1 is missing
  assert.equal((await slice(1, "xxx")).status, 200);
  assert.equal((await slice(1, "bbb")).status, 200); // resent
  assert.equal((await slice(7, "z")).status, 400);
  assert.equal(engineCalls.filter((c) => c.path === "/send").length, before);
  const { data } = await (await slice(2, "c", { isComplete: true })).json();
  assert.equal(data.tempGuid, "temp-big");
  assert.equal(data.attachments[0].mimeType, "video/mp4");
  assert.equal(fs.readFileSync(lastSend().attachments[0].path, "utf8"), "aaabbbc");
  assert.deepEqual(fs.readdirSync(path.join(tmp, "att", "incoming-uploads")), []); // nothing left behind
});

test("the app's catch-up asks for receipts, edits and unsends by their own dates", async () => {
  const t = Date.now() - 1000;
  const ids = {};
  for (const k of ["delivered", "edited", "unsent"]) ids[k] = (await (await post("/api/v1/message/text", { chatGuid: DM, message: k })).json()).data.guid;
  await event({ type: "delivered", guid: ids.delivered, sender: `tel:${BOB}`, participants: [`tel:${BOB}`, `tel:${ME}`], target: ids.delivered, timestamp: Date.now() });
  await post(`/api/v1/message/${ids.edited}/edit`, { editedMessage: "changed", partIndex: 0 });
  await post(`/api/v1/message/${ids.unsent}/unsend`, { partIndex: 0 });
  const ask = async (dateField, after = t) => (await (await post("/api/v1/message/query",
    { dateField, after, before: Date.now() + 1000, limit: 1000, sort: "ASC" })).json()).data.map((m) => m.guid).filter((g) => Object.values(ids).includes(g));
  assert.deepEqual(await ask("updated"), [ids.delivered]);
  assert.deepEqual(await ask("edited"), [ids.edited]);
  assert.deepEqual(await ask("retracted"), [ids.unsent]);
  assert.deepEqual(await ask("edited", Date.now() + 500), []);
  assert.deepEqual(await ask(undefined), Object.values(ids));
});

test("what needs a Mac says so instead of failing", async () => {
  const v2 = async (p) => { const r = await get(`/api/v2${p}`); assert.equal(r.status, 200); return r.json(); };
  assert.equal((await v2("/server/subscription")).data.tier, null);
  assert.deepEqual((await v2("/sticker?limit=100&offset=0")).data, []);
  assert.equal((await v2("/genmoji/status")).data.available, false);
  assert.deepEqual((await v2("/genmoji/library")).data, []);
  assert.equal((await (await get(`/api/v1/chat/${encodeURIComponent(DM)}/share/contact/status`)).json()).data, false);
});

test("repeated wrong passwords get rate limited", async () => {
  let last;
  for (let i = 0; i < 12; i++) last = await get("/api/v1/ping", "wrong-" + i);
  assert.equal(last.status, 429);
});
