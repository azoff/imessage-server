import { test } from "node:test";
import assert from "node:assert/strict";
import { forClient, needsJpeg } from "../src/heic.js";

test("which clients need JPEG", () => {
  const dart = "Dart/3.13 (dart:io)";
  assert.equal(needsJpeg({ "user-agent": dart }), false); // the phone app
  assert.equal(needsJpeg({ "user-agent": dart, "x-compatibility-heic": "1" }), true);
  assert.equal(needsJpeg({ "user-agent": dart, "x-compatibility-heic": "true" }), true);
  assert.equal(needsJpeg({ "user-agent": dart, "x-compatibility-heic": "0" }), false);
  assert.equal(needsJpeg({ "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/160.0 Safari/537.36", "x-compatibility-heic": "0" }), false);
  assert.equal(needsJpeg({ "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0 Safari/537.36" }), true);
  assert.equal(needsJpeg({ "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15" }), false);
  assert.equal(needsJpeg({}), false);
});

test("forClient lists HEIC as JPEG and leaves everything else alone", () => {
  const msg = { guid: "M", attachments: [{ mimeType: "image/heic", transferName: "IMG_1.HEIC", uti: "public.heic" },
    { mimeType: "image/png", transferName: "a.png" }], chats: [{ guid: "C" }] };
  assert.equal(forClient(msg, false), msg);
  const out = forClient([msg], true)[0];
  assert.deepEqual(out.attachments[0], { mimeType: "image/jpeg", transferName: "IMG_1.jpeg", uti: "public.jpeg" });
  assert.equal(out.attachments[1], msg.attachments[1]);
  assert.equal(out.chats, msg.chats);
  assert.equal(msg.attachments[0].mimeType, "image/heic", "the original isn't changed");
  const plain = { guid: "N", attachments: [] };
  assert.equal(forClient(plain, true), plain);
});
