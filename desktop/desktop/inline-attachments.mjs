// Bounded, in-memory text for attached files, for a provider that has no file system of its
// own and needs the content written into the turn. Nothing here touches the disk: it takes the
// bytes, and every limit holds against a hostile file (a zip bomb, a huge entry count, an
// encrypted or ZIP64 archive, bytes that are not UTF-8).
import { inflateRawSync } from "node:zlib";

export const ENTRY_OUTPUT_LIMIT = 16384;
export const MAX_ENTRIES = 200;
export const TURN_BUDGET = 64 * 1024;

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const ZIP_EXTENSIONS = new Set(["zip", "docx", "xlsx", "pptx", "odt", "ods", "odp"]);
// The parts of an office file that hold its words. A plain zip offers every text entry.
const OFFICE_PART = /^(word\/document\.xml|xl\/sharedStrings\.xml|xl\/worksheets\/sheet\d+\.xml|ppt\/slides\/slide\d+\.xml|content\.xml)$/;

export class InlineError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "InlineError";
  }
}

const strictUtf8 = (bytes, stream = false) => new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream });

/** `<` becomes the six characters `\u003c`, so inlined text can't open or close a tag in the turn. */
export const escapeInline = (text) => text.replace(/</g, "\\u003c");

const extensionOf = (name) => String(name ?? "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
const looksLikeZip = (bytes) => bytes.length >= 4 && bytes.readUInt32LE(0) === LOCAL;

function findEndOfCentralDirectory(bytes) {
  const lowest = Math.max(0, bytes.length - 22 - 0xffff);
  for (let at = bytes.length - 22; at >= lowest; at--) if (bytes.readUInt32LE(at) === EOCD) return at;
  throw new InlineError("not a zip archive");
}

/** Lists the entries of a zip held in memory, from its central directory. */
export function readZipEntries(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.length < 22) throw new InlineError("not a zip archive");
  const end = findEndOfCentralDirectory(bytes);
  const count = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  const offset = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new InlineError("ZIP64 archives are not supported");
  if (count > MAX_ENTRIES) throw new InlineError(`more than ${MAX_ENTRIES} entries`);
  if (offset + size > end) throw new InlineError("damaged central directory");
  const entries = [];
  let at = offset;
  for (let index = 0; index < count; index++) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== CENTRAL) throw new InlineError("damaged central directory");
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const uncompressed = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > end) throw new InlineError("damaged central directory");
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    if (flags & 1) throw new InlineError(`encrypted entry ${name}`);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || local === 0xffffffff) throw new InlineError("ZIP64 archives are not supported");
    for (let x = at + 46 + nameLength; x + 4 <= at + 46 + nameLength + extraLength;) {
      if (bytes.readUInt16LE(x) === 0x0001) throw new InlineError("ZIP64 archives are not supported");
      x += 4 + bytes.readUInt16LE(x + 2);
    }
    entries.push({ name, method, compressed, local });
    at = next;
  }
  return { bytes, entries };
}

/** The bytes of one entry, never more than ENTRY_OUTPUT_LIMIT once inflated. */
function entryBytes(bytes, entry) {
  const at = entry.local;
  if (at + 30 > bytes.length || bytes.readUInt32LE(at) !== LOCAL) throw new InlineError(`damaged entry ${entry.name}`);
  const start = at + 30 + bytes.readUInt16LE(at + 26) + bytes.readUInt16LE(at + 28);
  if (start + entry.compressed > bytes.length) throw new InlineError(`damaged entry ${entry.name}`);
  const raw = bytes.subarray(start, start + entry.compressed);
  if (entry.method === 0) {
    if (raw.length > ENTRY_OUTPUT_LIMIT) throw new InlineError(`entry ${entry.name} is larger than ${ENTRY_OUTPUT_LIMIT} bytes`);
    return raw;
  }
  if (entry.method !== 8) throw new InlineError(`entry ${entry.name} uses an unsupported compression`);
  try {
    return inflateRawSync(raw, { maxOutputLength: ENTRY_OUTPUT_LIMIT });
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError)
      throw new InlineError(`entry ${entry.name} is larger than ${ENTRY_OUTPUT_LIMIT} bytes`);
    throw new InlineError(`damaged entry ${entry.name}`);
  }
}

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const xmlText = (xml) => xml
  .replace(/<\/(w:p|a:p|text:p|row)>|<(w:br|w:tab)\b[^>]*\/>/g, "\n")
  .replace(/<[^>]*>/g, "")
  .replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => XML_ENTITIES[name])
  .replace(/\n{3,}/g, "\n\n")
  .trim();

function zipText(name, input) {
  const { bytes, entries } = readZipEntries(input);
  const office = extensionOf(name) !== "zip" && entries.some((entry) => OFFICE_PART.test(entry.name));
  const parts = [];
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    if (office && !OFFICE_PART.test(entry.name)) continue;
    const data = entryBytes(bytes, entry);
    let text;
    try {
      text = strictUtf8(data);
    } catch {
      if (office) throw new InlineError(`entry ${entry.name} is not UTF-8 text`);
      continue;
    }
    parts.push(office ? xmlText(text) : `--- ${entry.name} ---\n${text}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

/**
 * The text of one attached file. Zip based files (zip, docx, xlsx, pptx and the OpenDocument
 * kinds) are read entry by entry; anything else must be UTF-8 text. Reads at most `limit`
 * bytes of a text file. Throws InlineError with a reason when the file can't be inlined.
 */
const isZipFile = (name, bytes) => ZIP_EXTENSIONS.has(extensionOf(name)) || looksLikeZip(bytes);

export function attachmentText(name, input, limit = TURN_BUDGET) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (isZipFile(name, bytes)) return zipText(name, bytes);
  try {
    // A cut that lands inside a character is held back by `stream`, not reported as invalid.
    return strictUtf8(bytes.subarray(0, limit), bytes.length > limit);
  } catch {
    throw new InlineError("not UTF-8 text");
  }
}

function cutToBytes(text, budget) {
  if (Buffer.byteLength(text) <= budget) return text;
  let cut = Buffer.from(text).subarray(0, budget).toString("utf8");
  if (cut.endsWith("\uFFFD")) cut = cut.slice(0, -1);
  return cut;
}

/**
 * Inlines attached files into one turn's text within `budget` bytes of escaped text. `files`
 * is [{ name, bytes }] from oldest to newest; the newest is served first, so when the budget
 * runs out it is the older files that are cut or left out. Returns { inlined, skipped } in the
 * order given: inlined [{ name, text, truncated }] and skipped [{ name, reason }].
 */
export function inlineAttachments(files, { budget = TURN_BUDGET } = {}) {
  let left = budget;
  const results = new Array(files.length);
  for (let index = files.length - 1; index >= 0; index--) {
    const { name, bytes } = files[index];
    if (left <= 0) {
      results[index] = { skipped: { name, reason: "over the turn's inline budget" } };
      continue;
    }
    let text;
    try {
      text = escapeInline(attachmentText(name, bytes, left));
    } catch (error) {
      if (!(error instanceof InlineError)) throw error;
      results[index] = { skipped: { name, reason: error.message } };
      continue;
    }
    const kept = cutToBytes(text, left);
    const cutOnRead = !isZipFile(name, Buffer.from(bytes)) && bytes.length > left;
    left -= Buffer.byteLength(kept);
    results[index] = { inlined: { name, text: kept, truncated: cutOnRead || kept.length < text.length } };
  }
  return {
    inlined: results.flatMap((result) => (result.inlined ? [result.inlined] : [])),
    skipped: results.flatMap((result) => (result.skipped ? [result.skipped] : [])),
  };
}
