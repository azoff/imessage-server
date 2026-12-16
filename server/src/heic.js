// HEIC photos as JPEG (PNG when see-through), as BlueBubbles Server sends them:
// the Linux and Windows apps can't decode HEIC. Converted once, kept beside the original.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const inflight = new Map(); // original path -> Promise<{ file, mime }>

export const isHeic = (mime) => /^image\/hei[cf]/i.test(mime ?? "");

/** What apps are told a HEIC attachment is: a JPEG of the same name. */
export function displayed(a) {
  if (!isHeic(a.mime_type)) return { mimeType: a.mime_type, transferName: a.transfer_name, uti: a.uti };
  return { mimeType: "image/jpeg", transferName: String(a.transfer_name ?? "image").replace(/\.hei[cf]$/i, "") + ".jpeg", uti: "public.jpeg" };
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
