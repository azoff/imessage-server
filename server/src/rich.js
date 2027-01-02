// Messages in parts: bold/italic/underline/strikethrough, text effects, mentions, several files in one.
// The app sends `parts` (POST /message/multipart) and reads `attributedBody`; the engine takes and gives
// flat segments, one per run: { part, text, styles?, effect?, mention? } or { part, attachment: index }.
import { normalizeAddress } from "./model.js";

const STYLES = { bold: "__kIMTextBoldAttributeName", italic: "__kIMTextItalicAttributeName",
  underline: "__kIMTextUnderlineAttributeName", strikethrough: "__kIMTextStrikethroughAttributeName" };
const EFFECTS = { big: 5, small: 11, shake: 9, nod: 8, explode: 12, ripple: 4, bloom: 6, jitter: 10 };
const PART = "__kIMMessagePartAttributeName", MENTION = "__kIMMentionConfirmedMention", FILE = "__kIMFileTransferGUIDAttributeName";
const OBJECT = "￼"; // stands for a file in an attributed string

export class PartsError extends Error {}

/** A part's text cut where its formatting changes. Offsets are UTF-16, as JS strings and the app count. */
function styled(text, formats, part) {
  const ranges = (Array.isArray(formats) ? formats : []).map((f) => {
    const start = Math.max(0, Math.trunc(Number(f?.start) || 0));
    const length = Math.trunc(Number(f?.length ?? text.length) || 0);
    return { start, end: Math.min(text.length, start + length), effect: Object.hasOwn(EFFECTS, f?.effect ?? "") ? f.effect : null,
      styles: (Array.isArray(f?.styles) ? f.styles : []).filter((s) => Object.hasOwn(STYLES, s)) };
  }).filter((r) => r.end > r.start);
  const cuts = [...new Set([0, text.length, ...ranges.flatMap((r) => [r.start, r.end])])].sort((a, b) => a - b);
  return cuts.slice(0, -1).map((start, i) => {
    const on = ranges.filter((r) => r.start <= start && r.end > start);
    const effect = on.findLast((r) => r.effect)?.effect ?? null;
    const styles = effect ? [] : Object.keys(STYLES).filter((s) => on.some((r) => r.styles.includes(s))); // iMessage has one or the other
    return { part, text: text.slice(start, cuts[i + 1]), ...(styles.length && { styles }), ...(effect && { effect }) };
  });
}

/** The app's parts as segments, plus the staged files they name, in order. */
export function segmentsOf(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 200) throw new PartsError("parts must be a list of 1 to 200 message parts");
  const files = [], segments = [];
  for (const [i, p] of parts.entries()) {
    const part = Number.isInteger(p?.partIndex) && p.partIndex >= 0 ? p.partIndex : i;
    if (p?.attachment) {
      segments.push({ part, attachment: files.length });
      files.push({ path: String(p.attachment), name: p.name ? String(p.name) : null });
    } else if (typeof p?.text === "string") {
      if (!p.text) continue;
      if (p.mention) segments.push({ part, text: p.text, mention: normalizeAddress(p.mention) });
      else segments.push(...styled(p.text, p.textFormatting, part));
    } else throw new PartsError("each part needs text or an attachment");
  }
  if (!segments.length) throw new PartsError("the message is empty");
  return { segments, files };
}

export const textOf = (segments) => segments.map((s) => s.text ?? "").join("");
export const isFormatted = (segments) => (segments ?? []).some((s) => s.styles?.length || s.effect || s.mention);

/** Segments as the app's attributedBody entry; `guids` are the attachments' guids, by index. */
export function bodyOf(segments, guids = []) {
  let string = "";
  const runs = [];
  for (const s of segments) {
    const attributes = { [PART]: s.part ?? 0 };
    let text = s.text;
    if (s.attachment !== undefined) {
      if (!guids[s.attachment]) continue;
      text = OBJECT;
      attributes[FILE] = guids[s.attachment];
    }
    if (!text) continue;
    for (const name of s.styles ?? []) if (Object.hasOwn(STYLES, name)) attributes[STYLES[name]] = 1;
    if (Object.hasOwn(EFFECTS, s.effect ?? "")) attributes.__kIMTextEffectAttributeName = EFFECTS[s.effect];
    if (s.mention) attributes[MENTION] = normalizeAddress(s.mention);
    runs.push({ range: [string.length, text.length], attributes });
    string += text;
  }
  return { string, runs };
}
