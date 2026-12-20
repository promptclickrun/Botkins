// A public screen clip on a bug report ("feedback-clips-v1"). The computer and the relay both use this
// file: the computer strips the clip and signs it, and the relay checks it again before storing it.
//
// Only one shape is accepted: an ISO MP4 with a single H.264 ("avc1") video track, no sound or other
// tracks, no external data references, no fragments, no metadata boxes (udta, meta, uuid, free, skip),
// creation and modification times of zero, within CLIP_LIMITS. The phone re-encodes its replay into this
// shape; `stripClip` removes the metadata boxes and times an encoder may still write, and `inspectClip`
// says whether the bytes are that shape and how long and large the video is.
//
// No Node or Cloudflare imports: it runs in the Worker, in Node and in the desktop app.

export const CLIP_LIMITS = Object.freeze({
  maxBytes: 12 * 1024 * 1024,
  minSeconds: 0.5,
  maxSeconds: 30,
  maxWidth: 1920,
  maxHeight: 1920,
  maxPixels: 1920 * 1080,
  maxSamples: 30 * 120,
});
export const CLIP_CODECS = Object.freeze(["avc1"]);
/** What the person agreed to, word for word in the signed request: this clip, public, on this report. */
export const CLIP_CONSENT_SCOPE = "public-clip-v1";
export const FEEDBACK_V2_PREFIX = "botkins-feedback-v2:";
export const FEEDBACK_WITHDRAW_PREFIX = "botkins-feedback-withdraw-v2:";

/**
 * What a computer signs for a report with a clip: the exact report (by its SHA-256), the clip's SHA-256
 * and length, the submission id and the person's consent to publish this clip.
 */
export const feedbackV2Challenge = ({ time, submission, reportSha256, clipSha256, clipBytes, consentId, consentAt }) =>
  FEEDBACK_V2_PREFIX + [time, submission, reportSha256, clipSha256, clipBytes, consentId, consentAt, CLIP_CONSENT_SCOPE].join(":");
/** What a computer signs to cancel a submission before it is published, or to remove its clip after. */
export const feedbackWithdrawChallenge = (time, submission) => FEEDBACK_WITHDRAW_PREFIX + time + ":" + submission;

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;

const BRANDS = new Set(["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1"]);
// Boxes that hold only names, times, places, tags or padding: stripClip removes them, inspectClip refuses them.
const DROP = new Set(["udta", "meta", "uuid", "free", "skip", "wide", "pdin", "XMP_"]);
// Containers and the boxes each may hold. Anything else is refused.
const ALLOWED = {
  top: new Set(["ftyp", "moov", "mdat"]),
  moov: new Set(["mvhd", "trak", "iods"]),
  trak: new Set(["tkhd", "edts", "mdia"]),
  edts: new Set(["elst"]),
  mdia: new Set(["mdhd", "hdlr", "minf"]),
  minf: new Set(["vmhd", "dinf", "stbl"]),
  dinf: new Set(["dref"]),
  stbl: new Set(["stsd", "stts", "stss", "ctts", "stsc", "stsz", "stz2", "stco", "co64", "sdtp", "sgpd", "sbgp", "cslg", "stps"]),
};
const CONTAINERS = new Set(["moov", "trak", "edts", "mdia", "minf", "dinf", "stbl"]);

class ClipError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const u32 = (b, at) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
const u16 = (b, at) => (b[at] << 8) + b[at + 1];
const u64 = (b, at) => u32(b, at) * 0x1_0000_0000 + u32(b, at + 4);
const fourcc = (b, at) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** The boxes in bytes[start, end): { type, start, header, end }. A box that runs past `end` is malformed. */
function boxes(b, start, end) {
  const out = [];
  let at = start;
  while (at < end) {
    if (end - at < 8) throw new ClipError("malformed");
    let size = u32(b, at);
    const type = fourcc(b, at + 4);
    let header = 8;
    if (size === 1) {
      if (end - at < 16) throw new ClipError("malformed");
      size = u64(b, at + 8);
      header = 16;
    } else if (size === 0) size = end - at;
    if (size < header || at + size > end || !Number.isSafeInteger(size)) throw new ClipError("malformed");
    out.push({ type, start: at, header, end: at + size });
    at += size;
  }
  return out;
}

/** Every box of the tree, depth first, with its parent's name. Containers are walked; leaves are not. */
function tree(b) {
  const all = [];
  const walk = (parent, start, end, depth) => {
    if (depth > 8) throw new ClipError("malformed");
    for (const box of boxes(b, start, end)) {
      all.push({ ...box, parent });
      if (CONTAINERS.has(box.type)) walk(box.type, box.start + box.header, box.end, depth + 1);
    }
  };
  walk("top", 0, b.length, 0);
  return all;
}

/** Offsets of the creation and modification times in mvhd, tkhd and mdhd (version 0: 4 bytes, 1: 8). */
function timeFields(b, box) {
  const body = box.start + box.header;
  if (box.end - body < 4) throw new ClipError("malformed");
  const version = b[body];
  const width = version === 1 ? 8 : 4;
  if (box.end - body < 4 + 2 * width) throw new ClipError("malformed");
  return [{ at: body + 4, width }, { at: body + 4 + width, width }];
}

/**
 * The clip without its metadata: metadata boxes removed (and the chunk offsets that point past them
 * moved back), and creation and modification times set to zero. Returns new bytes; the input is kept.
 * Bytes that are not a clip come back unchanged, for inspectClip to refuse.
 */
export function stripClip(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  let all;
  try {
    all = tree(b);
  } catch {
    return b.slice();
  }
  // Only boxes not already inside a dropped one.
  const dropped = [];
  for (const box of all) {
    if (!DROP.has(box.type)) continue;
    if (dropped.some((outer) => box.start >= outer.start && box.end <= outer.end)) continue;
    dropped.push(box);
  }
  const removedBefore = (offset) => dropped.reduce((sum, box) => (box.end <= offset ? sum + (box.end - box.start) : sum), 0);
  const out = b.slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (const box of all) {
    if (dropped.some((outer) => box.start >= outer.start && box.end <= outer.end)) continue;
    if (box.type === "mvhd" || box.type === "tkhd" || box.type === "mdhd") {
      for (const field of timeFields(out, box)) out.fill(0, field.at, field.at + field.width);
    }
    // Chunk offsets are from the file's start: moved back by what was removed before them.
    if (box.type === "stco" || box.type === "co64") {
      const body = box.start + box.header;
      const count = u32(out, body + 4);
      const width = box.type === "stco" ? 4 : 8;
      if (body + 8 + count * width > box.end) return b.slice();
      for (let n = 0; n < count; n++) {
        const at = body + 8 + n * width;
        const offset = width === 4 ? u32(out, at) : u64(out, at);
        const moved = offset - removedBefore(offset);
        if (width === 4) view.setUint32(at, moved);
        else {
          view.setUint32(at, Math.floor(moved / 0x1_0000_0000));
          view.setUint32(at + 4, moved >>> 0);
        }
      }
    }
  }
  if (!dropped.length) return out;
  // Remove the dropped ranges, then shrink every container that held one.
  const keep = [];
  let at = 0;
  for (const box of [...dropped].sort((x, y) => x.start - y.start)) {
    keep.push(out.subarray(at, box.start));
    at = box.end;
  }
  keep.push(out.subarray(at));
  const result = new Uint8Array(keep.reduce((sum, part) => sum + part.length, 0));
  let write = 0;
  for (const part of keep) {
    result.set(part, write);
    write += part.length;
  }
  const resultView = new DataView(result.buffer);
  for (const box of all) {
    if (!CONTAINERS.has(box.type) || dropped.some((outer) => box.start >= outer.start && box.end <= outer.end)) continue;
    const inside = dropped.reduce((sum, d) => (d.start >= box.start && d.end <= box.end ? sum + (d.end - d.start) : sum), 0);
    if (!inside) continue;
    const start = box.start - removedBefore(box.start + 1);
    if (box.header === 16) {
      const size = box.end - box.start - inside;
      resultView.setUint32(start + 8, Math.floor(size / 0x1_0000_0000));
      resultView.setUint32(start + 12, size >>> 0);
    } else resultView.setUint32(start, box.end - box.start - inside);
  }
  return result;
}

/**
 * Whether `bytes` is an accepted clip. `{ ok: true, seconds, width, height, codec, samples }`, or
 * `{ ok: false, reason }` with reason one of: too_large, malformed, not_mp4, fragmented, tracks, audio,
 * codec, external_data, metadata, too_short, too_long, dimensions, samples.
 */
export function inspectClip(input, limits = CLIP_LIMITS) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (b.length > limits.maxBytes) return { ok: false, reason: "too_large" };
  try {
    return { ok: true, ...check(b, limits) };
  } catch (error) {
    if (error instanceof ClipError) return { ok: false, reason: error.reason };
    return { ok: false, reason: "malformed" };
  }
}

function check(b, limits) {
  if (b.length < 16 || fourcc(b, 4) !== "ftyp") throw new ClipError("not_mp4");
  const all = tree(b);
  const top = all.filter((box) => box.parent === "top");
  if (top[0]?.type !== "ftyp") throw new ClipError("not_mp4");
  const ftyp = top[0];
  const major = fourcc(b, ftyp.start + ftyp.header);
  if (!BRANDS.has(major)) throw new ClipError("not_mp4");
  for (const box of all) {
    if (box.type === "moof" || box.type === "mvex" || box.type === "sidx" || box.type === "mfra") throw new ClipError("fragmented");
    if (DROP.has(box.type)) throw new ClipError("metadata");
    if (box.type === "trak" || box.type === "stsd" || box.type === "hdlr") continue;
    const allowed = ALLOWED[box.parent];
    if (allowed && !allowed.has(box.type)) throw new ClipError(box.parent === "top" ? "malformed" : box.type === "smhd" ? "audio" : "malformed");
  }
  const count = (type, parent) => all.filter((box) => box.type === type && (!parent || box.parent === parent)).length;
  if (count("moov", "top") !== 1 || count("mdat", "top") !== 1 || count("mvhd") !== 1) throw new ClipError("malformed");
  if (count("trak") !== 1) throw new ClipError("tracks");
  for (const name of ["tkhd", "mdhd", "hdlr", "stsd", "stsz", "stsc", "stts"]) if (count(name) !== 1) throw new ClipError("malformed");
  if (count("stco") + count("co64") !== 1) throw new ClipError("malformed");
  const one = (type) => all.find((box) => box.type === type);
  const body = (box) => box.start + box.header;

  // Times are zero: stripped.
  for (const type of ["mvhd", "tkhd", "mdhd"]) {
    for (const field of timeFields(b, one(type))) {
      for (let n = 0; n < field.width; n++) if (b[field.at + n] !== 0) throw new ClipError("metadata");
    }
  }
  // The one track is video.
  const hdlr = one("hdlr");
  if (hdlr.end - body(hdlr) < 12) throw new ClipError("malformed");
  const handler = fourcc(b, body(hdlr) + 8);
  if (handler === "soun") throw new ClipError("audio");
  if (handler !== "vide") throw new ClipError("tracks");
  if (count("vmhd") !== 1) throw new ClipError("malformed");
  // Every data reference is this file itself.
  const dref = one("dref");
  if (dref) {
    const entries = boxes(b, body(dref) + 8, dref.end);
    if (entries.length !== u32(b, body(dref) + 4)) throw new ClipError("malformed");
    for (const entry of entries) if (entry.type !== "url " || (u32(b, entry.start + entry.header) & 1) !== 1) throw new ClipError("external_data");
  }
  // One H.264 sample description.
  const stsd = one("stsd");
  if (u32(b, body(stsd) + 4) !== 1) throw new ClipError("codec");
  const [entry] = boxes(b, body(stsd) + 8, stsd.end);
  if (!entry || !CLIP_CODECS.includes(entry.type)) throw new ClipError("codec");
  // VisualSampleEntry: 6 reserved, 2 index, 16 predefined, then width and height, then 50 more bytes.
  const visual = entry.start + entry.header;
  if (entry.end - visual < 78) throw new ClipError("malformed");
  const width = u16(b, visual + 24);
  const height = u16(b, visual + 26);
  const children = boxes(b, visual + 78, entry.end);
  if (!children.some((child) => child.type === "avcC")) throw new ClipError("codec");
  for (const child of children) if (DROP.has(child.type)) throw new ClipError("metadata");
  if (!width || !height || width > limits.maxWidth || height > limits.maxHeight || width * height > limits.maxPixels) throw new ClipError("dimensions");
  // Duration from the movie header.
  const mvhd = one("mvhd");
  const v1 = b[body(mvhd)] === 1;
  const timescale = u32(b, body(mvhd) + (v1 ? 20 : 12));
  const duration = v1 ? u64(b, body(mvhd) + 24) : u32(b, body(mvhd) + 16);
  if (!timescale) throw new ClipError("malformed");
  const seconds = duration / timescale;
  if (seconds < limits.minSeconds) throw new ClipError("too_short");
  if (seconds > limits.maxSeconds) throw new ClipError("too_long");
  // Samples: a bounded count whose chunks lie inside the one mdat.
  const stsz = one("stsz");
  const samples = u32(b, body(stsz) + 8);
  if (!samples || samples > limits.maxSamples) throw new ClipError("samples");
  const mdat = top.find((box) => box.type === "mdat");
  const chunks = one("stco") ?? one("co64");
  const width64 = chunks.type === "co64" ? 8 : 4;
  const chunkCount = u32(b, body(chunks) + 4);
  if (!chunkCount || body(chunks) + 8 + chunkCount * width64 > chunks.end) throw new ClipError("malformed");
  for (let n = 0; n < chunkCount; n++) {
    const at = body(chunks) + 8 + n * width64;
    const offset = width64 === 4 ? u32(b, at) : u64(b, at);
    if (offset < mdat.start + mdat.header || offset >= mdat.end) throw new ClipError("malformed");
  }
  return { seconds: Math.round(seconds * 100) / 100, width, height, codec: entry.type, samples };
}
