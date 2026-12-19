// iPhone voice messages are Opus in a CAF file, which only Apple's players open. Every client gets
// them as AAC in .m4a, converted when first asked for and kept beside the original.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const inflight = new Map();

export const isCaf = (a) => a?.uti === "com.apple.coreaudio-format" || /^audio\/(x-)?caf$/i.test(a?.mime_type ?? "")
  || /\.caf$/i.test(a?.transfer_name ?? "");
export const m4aName = (name) => String(name ?? "Audio Message").replace(/\.caf$/i, "") + ".m4a";
export const M4A = { mimeType: "audio/mp4", uti: "public.mpeg-4-audio" };

async function convert(src) {
  const done = `${src}.display.m4a`;
  if (fs.existsSync(done)) return { file: done, mime: M4A.mimeType };
  const tmp = `${done}.${process.pid}.tmp`;
  try {
    await run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", src, "-vn", "-c:a", "aac", "-b:a", "96k", "-f", "mp4", tmp],
      { timeout: 120_000 });
    fs.renameSync(tmp, done);
    return { file: done, mime: M4A.mimeType };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The file to send for a CAF original: converted (cached), or the original if conversion fails. */
export async function playableFile(src) {
  if (!inflight.has(src)) inflight.set(src, convert(src).finally(() => inflight.delete(src)));
  try {
    return await inflight.get(src);
  } catch (err) {
    console.warn(`[audio] conversion failed, sending the original: ${err.message.split("\n")[0]}`);
    return null;
  }
}
