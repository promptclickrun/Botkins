// What every image adapter shares: one kind of error with plain words, requests with a deadline and
// the turn's Stop, the provider's own message with anything secret taken out, a check that what
// came back is a picture (by its bytes, never by what the server said) and under a size cap, and
// each provider's sizes for the five shapes a bot can ask for.
//
// Nothing here logs. A key is passed in only to be sent, and to be taken out of any text that
// leaves this module.

/** Why a generation failed, as the item in the chat says it (src/shared/imageGen.ts). */
export const FAILURE_KINDS = ["refused", "setup", "provider", "timeout", "stopped", "interrupted", "invalid"];

/** Fixed words for each kind; the provider's own short message goes with them as `detail`. */
export const WORDS = {
  refused: "The provider refused this image for its content. Try a different prompt.",
  setup: "Image making isn't set up on this computer.",
  provider: "The image provider failed.",
  timeout: "The image provider took too long.",
  stopped: "Stopped.",
  interrupted: "The image wasn't finished.",
  invalid: "The image provider sent something that isn't a picture.",
};

export class ImageError extends Error {
  /**
   * @param kind    one of FAILURE_KINDS
   * @param message fixed plain words (the bot reads them; the item shows its own title for `kind`)
   * @param detail  the provider's own short message, already cleaned
   */
  constructor(kind, message = WORDS[kind] ?? WORDS.provider, detail) {
    super(message);
    this.kind = FAILURE_KINDS.includes(kind) ? kind : "provider";
    if (detail) this.detail = detail;
  }
}

/** The most bytes one picture may have. */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
/** The most bytes a JSON answer may have (base64 pictures inside it, four at most). */
export const MAX_ANSWER_BYTES = 4 * 36 * 1024 * 1024;
/** How long one request may take. Providers say a picture can take minutes (Gemini: "300 seconds or higher"). */
export const REQUEST_MS = 6 * 60_000;
const DETAIL_MAX = 300;

/**
 * A provider's own words, safe to show: one line, at most 300 characters, with the key and
 * anything shaped like a key, a token or a signed address taken out.
 */
export function cleanDetail(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) if (typeof secret === "string" && secret.length >= 4) out = out.split(secret).join("•••");
  out = out
    .replace(/\b(sk|rk|pk|fal|key|xai|gsk|AIza)[-_A-Za-z0-9]{12,}/g, "•••")
    .replace(/\b(Bearer|Key|Basic)\s+[-._~+/A-Za-z0-9]+=*/gi, "$1 •••")
    .replace(/([?&](?:key|api[-_]?key|token|sig|signature|access_token|X-Amz-[A-Za-z-]+)=)[^&\s"']+/gi, "$1•••")
    .replace(/eyJ[-_A-Za-z0-9]{10,}\.[-_A-Za-z0-9]{10,}\.[-_A-Za-z0-9]*/g, "•••")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return out.length > DETAIL_MAX ? out.slice(0, DETAIL_MAX - 1) + "…" : out;
}

/**
 * Picture kinds by their first bytes, with their pixel size where the header says it. SVG is never
 * a picture here: it can carry script.
 */
export function sniff(bytes) {
  const b = bytes;
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const ok = b.length >= 24 && b.toString("ascii", 12, 16) === "IHDR";
    return { mime: "image/png", ext: "png", ...(ok && { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }) };
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg", ...jpegSize(b) };
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return { mime: "image/webp", ext: "webp", ...webpSize(b) };
  if (b.toString("ascii", 0, 4) === "GIF8") return { mime: "image/gif", ext: "gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  return null;
}

function jpegSize(b) {
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return {};
    const marker = b[at + 1];
    const length = b.readUInt16BE(at + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    at += 2 + length;
  }
  return {};
}

function webpSize(b) {
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8 " && b.length >= 30) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === "VP8L" && b.length >= 25) {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X" && b.length >= 30) return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  return {};
}

/** A picture's bytes, checked: it is a picture, and under the cap. Throws an ImageError("invalid") otherwise. */
export function checkPicture(bytes, max = MAX_IMAGE_BYTES) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new ImageError("invalid", WORDS.invalid, "The answer held no picture.");
  if (bytes.length > max) throw new ImageError("invalid", WORDS.invalid, "The picture is larger than " + Math.round(max / 1024 / 1024) + " MB.");
  const kind = sniff(bytes);
  if (!kind) throw new ImageError("invalid", WORDS.invalid, "The answer isn't a PNG, JPEG, WebP or GIF picture.");
  return kind;
}

/** Base64 (or a data: address) as bytes, refusing more than `max` before decoding it. */
export function fromBase64(text, max = MAX_IMAGE_BYTES) {
  const raw = String(text ?? "").replace(/^data:[^,]*,/, "");
  if (!raw) throw new ImageError("invalid", WORDS.invalid, "The answer held no picture.");
  if (raw.length > Math.ceil(max / 3) * 4 + 8) throw new ImageError("invalid", WORDS.invalid, "The picture is larger than " + Math.round(max / 1024 / 1024) + " MB.");
  return Buffer.from(raw, "base64");
}

/**
 * Runs `work(signal)` with a deadline and the caller's signal. A stop becomes "stopped", the
 * deadline "timeout", a network failure "provider".
 */
export async function bounded(work, { signal, timeoutMs = REQUEST_MS, secrets = [] } = {}) {
  if (signal?.aborted) throw new ImageError("stopped");
  const inner = new AbortController();
  let why = null;
  const stop = () => {
    why = "stopped";
    inner.abort();
  };
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => {
    why = "timeout";
    inner.abort();
  }, timeoutMs);
  timer.unref?.();
  try {
    return await work(inner.signal);
  } catch (error) {
    if (error instanceof ImageError) throw error;
    if (why === "stopped" || signal?.aborted) throw new ImageError("stopped");
    if (why === "timeout") throw new ImageError("timeout");
    throw new ImageError("provider", "Couldn't reach the image provider.", cleanDetail(error?.cause?.code ?? error?.message ?? error, secrets));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/** Reads a response body, refusing one larger than `max`. */
export async function readBody(response, max = MAX_ANSWER_BYTES) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new ImageError("invalid", WORDS.invalid, "The answer is too large.");
  if (!response.body?.getReader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > max) throw new ImageError("invalid", WORDS.invalid, "The answer is too large.");
    return bytes;
  }
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new ImageError("invalid", WORDS.invalid, "The answer is too large.");
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

/** The body as JSON, or null when it isn't JSON. */
export function asJson(bytes) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * One HTTP request with the deadline and Stop: { status, json, text }. Errors in the transport
 * become ImageErrors; the caller judges the status.
 */
export async function send(fetcher, url, init, { signal, timeoutMs, secrets = [], max = MAX_ANSWER_BYTES } = {}) {
  return bounded(
    async (inner) => {
      // A request that carries a key never follows a redirect to another place.
      const response = await fetcher(url, { ...init, signal: inner, redirect: init?.redirect ?? "error" });
      const bytes = await readBody(response, max);
      const text = bytes.toString("utf8");
      return { status: response.status, headers: response.headers, json: asJson(bytes), text, bytes };
    },
    { signal, timeoutMs, secrets },
  );
}

/** The message a provider's error body carries, in its common shapes. */
export function messageOf(json, text) {
  const error = json?.error;
  const detail = json?.detail;
  return (
    (typeof error === "string" && error) ||
    error?.message ||
    (Array.isArray(detail) ? detail.map((d) => d?.msg).filter(Boolean).join("; ") : typeof detail === "string" ? detail : "") ||
    json?.message ||
    (typeof text === "string" && text.length < 400 && !/^\s*</.test(text) ? text : "") ||
    ""
  );
}

/**
 * A failed HTTP answer as an ImageError. `refused(json, text)` says the provider turned the prompt
 * or the picture down for its content; that is told apart from the service failing.
 */
export function failure(status, json, text, { secrets = [], refused = () => false, name = "The image provider" } = {}) {
  const detail = cleanDetail(messageOf(json, text) || "HTTP " + status, secrets);
  if (refused(json, text)) return new ImageError("refused", WORDS.refused, detail);
  if (status === 401 || status === 403) return new ImageError("setup", name + " turned down the key. Check it in Settings › Advanced › Image generation.", detail);
  if (status === 404) return new ImageError("setup", name + " doesn't have that model, or the address is wrong.", detail);
  if (status === 408 || status === 504) return new ImageError("timeout", WORDS.timeout, detail);
  if (status === 429) return new ImageError("provider", name + " is busy, or the account is out of quota. Try again later.", detail);
  return new ImageError("provider", WORDS.provider, detail);
}

/** True for text that reads as a content refusal. Used only where a provider has no code for it. */
export const SOUNDS_REFUSED = /\b(safety|content (?:policy|filter|management)|moderation|blocked|prohibited|not allowed|violat|inappropriate|nsfw)\b/i;

// ── Sizes ──────────────────────────────────────────────────────────────────────────────────────

/** The five shapes as width:height. */
export const ASPECT_PARTS = { "1:1": [1, 1], "3:2": [3, 2], "2:3": [2, 3], "16:9": [16, 9], "9:16": [9, 16] };

/**
 * OpenAI's GPT Image sizes: the three every GPT Image model takes, and the custom sizes newer ones
 * take (multiples of 16, 655,360 to 8,294,400 pixels, at most 3:1; platform.openai.com image
 * generation guide, 2026-12-09).
 */
export const OPENAI_SIZES = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536", "16:9": "1536x864", "9:16": "864x1536" };
/** The three sizes every server that speaks the Images API takes. 16:9 and 9:16 fall back to the nearest. */
export const CLASSIC_SIZES = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536", "16:9": "1536x1024", "9:16": "1024x1536" };
/** Pixel sizes for diffusion servers and APIs that take a width and a height (multiples of 64, about a megapixel). */
export const PIXEL_SIZES = { "1:1": [1024, 1024], "3:2": [1216, 832], "2:3": [832, 1216], "16:9": [1344, 768], "9:16": [768, 1344] };

/** The aspect, or "1:1" when it isn't one of the five. */
export const aspectOr = (aspect) => (Object.hasOwn(ASPECT_PARTS, aspect) ? aspect : "1:1");

/** An input picture as a data: address. */
export const dataUrl = (image) => "data:" + image.mime + ";base64," + image.bytes.toString("base64");

/**
 * A picture a provider left at an address (fal's results, a server that answers with `url`): read
 * with no key, https only (http only for this computer or the private network when `local`), and
 * checked like any other picture.
 */
export async function download(fetcher, address, { signal, timeoutMs, local = false } = {}) {
  let url;
  try {
    url = new URL(String(address));
  } catch {
    throw new ImageError("invalid", WORDS.invalid, "The picture's address isn't a web address.");
  }
  if (url.protocol === "data:") return fromBase64(String(address));
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new ImageError("invalid", WORDS.invalid, "The picture's address isn't https.");
  const answer = await send(fetcher, url.href, { method: "GET", redirect: "follow" }, { signal, timeoutMs, max: MAX_IMAGE_BYTES });
  if (answer.status < 200 || answer.status > 299) throw new ImageError("provider", "Couldn't download the picture.", "HTTP " + answer.status);
  return answer.bytes;
}
