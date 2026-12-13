// FCM against a fake Google: client config, device registration, pushes, and
// dropping a token Google says is unregistered.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PW = "test-password-0123456789abcdef";
const TOKEN = "engine-token-0123456789abcdef";
const PORT = 22234, INTERNAL = 22235, ENGINE = 22236, GOOGLE = 22237;
const base = `http://127.0.0.1:${PORT}`;
let proc, engine, google, tmp;
const sent = [];

const post = (p, body) => fetch(`${base}${p}?guid=${PW}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const event = (ev) => fetch(`http://127.0.0.1:${INTERNAL}/engine/event`, {
  method: "POST", headers: { "Content-Type": "application/json", "X-Engine-Token": TOKEN }, body: JSON.stringify(ev) });
const until = async (pred, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error("timeout"); };

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fcm-"));
  const fb = path.join(tmp, "firebase");
  fs.mkdirSync(fb);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  fs.writeFileSync(path.join(fb, "service-account.json"), JSON.stringify({ project_id: "proj", client_email: "sa@proj.iam",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
  fs.writeFileSync(path.join(fb, "google-services.json"), JSON.stringify({ project_info: { project_id: "proj", firebase_url: "", storage_bucket: "b" },
    client: [{ client_info: { mobilesdk_app_id: "1:2:android:3" }, oauth_client: [{ client_id: "123-abc.apps" }], api_key: [{ current_key: "k" }] }] }));
  engine = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ state: "ready", handles: ["tel:+15555550100"] })); });
  google = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      if (req.url === "/token") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ access_token: "at", expires_in: 3600 })); }
      const msg = JSON.parse(body).message;
      sent.push({ auth: req.headers.authorization, url: req.url, msg });
      if (msg.token === "dead-token") { res.writeHead(404, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } })); }
      res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}");
    });
  });
  await new Promise((r) => engine.listen(ENGINE, r));
  await new Promise((r) => google.listen(GOOGLE, r));
  proc = spawn(process.execPath, [path.join(here, "..", "src", "main.js")], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env,
    BB_PASSWORD: PW, IMESSAGE_ENGINE_TOKEN: TOKEN, DATA_DIR: path.join(tmp, "data"), ATTACHMENTS_DIR: path.join(tmp, "att"), FIREBASE_DIR: fb,
    PORT: String(PORT), INTERNAL_PORT: String(INTERNAL), ENGINE_URL: `http://127.0.0.1:${ENGINE}`,
    FCM_TOKEN_URL: `http://127.0.0.1:${GOOGLE}/token`, FCM_SEND_BASE: `http://127.0.0.1:${GOOGLE}` } });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/api/v1/ping?guid=${PW}`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  await fetch(`${base}/api/v1/server/info?guid=${PW}`);
});

after(() => { proc?.kill(); engine?.close(); google?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test("an empty oauth_client is filled with the project number (the app's sender ID)", async () => {
  const { Fcm } = await import("../src/fcm.js");
  const c = Fcm.forClient({ project_info: { project_number: "267000000000", project_id: "p" },
    client: [{ client_info: { mobilesdk_app_id: "1:2:android:3" }, oauth_client: [], api_key: [{ current_key: "k" }] }] });
  assert.equal(c.client[0].oauth_client[0].client_id, "267000000000");
});

test("fcm/client serves google-services.json", async () => {
  const d = (await (await fetch(`${base}/api/v1/fcm/client?guid=${PW}`)).json()).data;
  assert.equal(d.project_info.project_id, "proj");
  assert.equal(d.client[0].oauth_client[0].client_id, "123-abc.apps");
});

test("a registered device gets a push per inbound message; a dead token is dropped", async () => {
  assert.equal((await post("/api/v1/fcm/device", { name: "Pixel", identifier: "good-token" })).status, 200);
  assert.equal((await post("/api/v1/fcm/device", { name: "Old", identifier: "dead-token" })).status, 200);
  await event({ type: "message", guid: "P-1", sender: "tel:+15555550123", participants: ["tel:+15555550123", "tel:+15555550100"], text: "ping" });
  await until(() => sent.filter((s) => s.msg.data.type === "new-message").length >= 2);
  const good = sent.find((s) => s.msg.token === "good-token");
  assert.equal(good.auth, "Bearer at");
  assert.equal(good.url, "/v1/projects/proj/messages:send");
  assert.equal(good.msg.android.priority, "high");
  assert.equal(JSON.parse(good.msg.data.data).guid, "P-1");
  sent.length = 0;
  await event({ type: "message", guid: "P-2", sender: "tel:+15555550123", participants: ["tel:+15555550123", "tel:+15555550100"], text: "again" });
  await until(() => sent.length >= 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(sent.map((s) => s.msg.token), ["good-token"]);
});

test("typing is not pushed; our own sent messages are, for our other clients", async () => {
  sent.length = 0;
  await event({ type: "typing", sender: "tel:+15555550123", participants: ["tel:+15555550123", "tel:+15555550100"], typing: true });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(sent.length, 0);
  await event({ type: "message", guid: "P-3", sender: "tel:+15555550100", fromMe: true, participants: ["tel:+15555550123", "tel:+15555550100"], text: "mine" });
  await until(() => sent.length >= 1);
  const d = JSON.parse(sent[0].msg.data.data);
  assert.equal(d.guid, "P-3");
  assert.equal(d.isFromMe, true);
});

test("big payloads are trimmed under FCM's limit", async () => {
  sent.length = 0;
  await event({ type: "message", guid: "P-4", sender: "tel:+15555550123", participants: ["tel:+15555550123", "tel:+15555550100"], text: "x".repeat(9000) });
  await until(() => sent.length >= 1);
  assert.ok(sent[0].msg.data.data.length <= 3800);
  assert.equal(JSON.parse(sent[0].msg.data.data).guid, "P-4");
});
