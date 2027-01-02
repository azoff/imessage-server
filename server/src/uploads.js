// Files on their way into a message: staged ones a multipart message will name, and big ones sent in slices.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const DAY = 24 * 3600_000;
const TOKEN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_CHUNKS = 100;
// For uploads that only say "bytes"
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", heic: "image/heic", heif: "image/heif",
  webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/x-m4v", m4a: "audio/mp4", mp3: "audio/mpeg",
  caf: "audio/x-caf", pdf: "application/pdf", vcf: "text/vcard", txt: "text/plain" };

export const mimeOf = (given, name) => given && given !== "application/octet-stream" ? given
  : MIME[path.extname(name ?? "").slice(1).toLowerCase()] ?? "application/octet-stream";
const safeName = (name) => { const n = path.basename(String(name || "")); return !n || n === "." || n === ".." ? "attachment" : n; };

export class Uploads {
  constructor(attachmentsDir) {
    this.attachmentsDir = attachmentsDir;
    this.dir = path.join(attachmentsDir, "incoming-uploads");
    fs.mkdirSync(this.dir, { recursive: true });
    this.purge();
    setInterval(() => this.purge(), 3600_000).unref();
  }

  /** Uploads nothing claimed within a day. */
  purge(before = Date.now() - DAY) {
    for (const name of fs.readdirSync(this.dir)) {
      const file = path.join(this.dir, name);
      try { if (fs.statSync(file).mtimeMs < before) fs.rmSync(file, { recursive: true, force: true }); } catch { /* claimed meanwhile */ }
    }
  }

  /** A finished upload as a message's attachment: ATTACHMENTS_DIR/<guid>/<name>. */
  attach(file, name, mime) {
    const guid = randomUUID().toUpperCase();
    const safe = safeName(name);
    const dest = path.join(this.attachmentsDir, guid, safe);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(file, dest);
    return { guid, name: safe, mime: mimeOf(mime, safe), size: fs.statSync(dest).size, path: dest };
  }

  /** Keeps a file for a multipart message; returns the path its part names it by. */
  stage(file, name) {
    const token = randomUUID(), safe = safeName(name);
    fs.mkdirSync(path.join(this.dir, token));
    fs.renameSync(file, path.join(this.dir, token, safe));
    return `${token}/${safe}`;
  }

  /** The staged file behind a part's path, or null. Nothing outside the staging folder can be named. */
  staged(ref) {
    const [token, name, ...rest] = String(ref).split("/");
    if (!TOKEN.test(token) || !name || rest.length || safeName(name) !== name) return null;
    const file = path.join(this.dir, token, name);
    return fs.existsSync(file) ? { file, name } : null;
  }

  claim({ file, name }, as) {
    const out = this.attach(file, as || name);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    return out;
  }

  sliceDir(id) { return path.join(this.dir, `slices-${createHash("sha256").update(String(id)).digest("hex").slice(0, 32)}`); }

  /** One slice of a big file. A resent slice replaces the stored one. */
  addSlice(id, index, total, file) {
    if (!Number.isInteger(total) || total < 1 || total > MAX_CHUNKS || !Number.isInteger(index) || index < 0 || index >= total) return false;
    const dir = this.sliceDir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(file, path.join(dir, String(index)));
    return true;
  }

  /** The slices joined into one file, or null when some are missing. */
  async join(id, total) {
    const dir = this.sliceDir(id);
    const slices = Array.from({ length: total }, (_, i) => path.join(dir, String(i)));
    if (!slices.every((f) => fs.existsSync(f))) return null;
    const whole = path.join(this.dir, randomUUID());
    for (const f of slices) await pipeline(fs.createReadStream(f), fs.createWriteStream(whole, { flags: "a" }));
    fs.rmSync(dir, { recursive: true, force: true });
    return whole;
  }
}
