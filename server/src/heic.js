// HEIC photos as JPEG (PNG when see-through) for clients that can't decode HEIC (the Linux
// and Windows apps, most browsers). Converted when first asked for, kept beside the original.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const inflight = new Map(); // original path -> Promise<{ file, mime }>

export const isHeic = (mime) => /^image\/hei[cf]/i.test(mime ?? "");
export const jpegName = (name) => String(name ?? "image").replace(/\.hei[cf]$/i, "") + ".jpeg";

/**
 * Whether a client needs JPEG instead of HEIC. Android, iOS and macOS read HEIC; the
 * BlueBubbles apps all send the same Dart user agent, so a desktop one asks with a custom
 * header, X-Compatibility-Heic: 1; 0 forces HEIC. Without it, browsers other than Safari get JPEG.
 */
export function needsJpeg(headers = {}) {
  const asked = headers["x-compatibility-heic"];
  if (asked !== undefined) return /^(1|true|yes|on)$/i.test(String(asked).trim());
  const ua = String(headers["user-agent"] ?? "");
  return /Mozilla/.test(ua) && !(/Safari/.test(ua) && !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|Android/.test(ua));
}

/** On a message: the fields to swap in for the desktop apps, which don't know something in it. Never in the JSON. */
export const OLD_CLIENT = Symbol("old client");

/** API data as a JPEG-only client should see it: HEIC attachments listed as JPEG. Unchanged objects are shared. */
export function forClient(data, jpeg) {
  if (!jpeg || data === null || typeof data !== "object") return data;
  if (Array.isArray(data)) {
    let changed = false;
    const out = data.map((v) => { const w = forClient(v, true); changed ||= w !== v; return w; });
    return changed ? out : data;
  }
  if (isHeic(data.mimeType) && "transferName" in data) {
    return { ...data, mimeType: "image/jpeg", transferName: jpegName(data.transferName), uti: "public.jpeg" };
  }
  let out = data[OLD_CLIENT] ? { ...data, ...data[OLD_CLIENT], [OLD_CLIENT]: undefined } : data;
  for (const [k, v] of Object.entries(data)) {
    const w = forClient(v, true);
    if (w !== v) { if (out === data) out = { ...data }; out[k] = w; }
  }
  return out;
}

async function convert(src) {
  for (const [ext, mime] of [["jpg", "image/jpeg"], ["png", "image/png"]]) {
    const done = `${src}.display.${ext}`;
    if (fs.existsSync(done)) return { file: done, mime };
  }
  const { stdout } = await run("heif-info", [src], { timeout: 30_000 });
  const ext = /alpha channel: yes/i.test(stdout) ? "png" : "jpg";
  const tmp = fs.mkdtempSync(path.join(path.dirname(src), ".heic-"));
  try {
    await run("heif-dec", ["--quiet", "-q", "90", src, path.join(tmp, `out.${ext}`)], { timeout: 120_000 });
    // A file with several images (a sticker's sizes) writes out-<id>.<ext> each: keep the biggest
    const outs = fs.readdirSync(tmp).map((f) => path.join(tmp, f)).sort((x, y) => fs.statSync(y).size - fs.statSync(x).size);
    if (!outs.length) throw new Error("heif-dec wrote nothing");
    const done = `${src}.display.${ext}`;
    fs.renameSync(outs[0], done);
    return { file: done, mime: ext === "png" ? "image/png" : "image/jpeg" };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The file to send for a HEIC original: converted (cached), or the original if conversion fails. */
export async function displayFile(src) {
  if (!inflight.has(src)) inflight.set(src, convert(src).finally(() => inflight.delete(src)));
  try {
    return await inflight.get(src);
  } catch (err) {
    console.warn(`[heic] conversion failed, sending the original: ${err.message.split("\n")[0]}`);
    return null;
  }
}
