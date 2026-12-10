// A file or picture pasted or dropped into the message box with no file behind it (a screenshot,
// "Copy image" in a browser, an image dragged out of a web page), and the files copied in Finder or
// Explorer when the window is not handed them.
//
// The bytes are kept where the app already keeps what a message attaches: the uploads folder of the
// phone link (link/uploads.mjs), under the id of this window, so they get its checks and its clean-up
// (one file up to 25 MB, 200 MB and 200 files together, a name that is safe on any system, a page or
// script kept as plain bytes, and, after a week, removal when no chat or task names the file).
// Nothing here takes a path from the window: it sends a name, a type and the bytes, and the path is
// the one the store made.
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import { MAX_CALL } from "./link/uploads.mjs";

/** The "device" this window is in the uploads folder. A phone's id is random, so it never meets this one. */
export const WINDOW_UPLOADS = "this-computer";
export const MAX_PASTED_BYTES = 25 * 1024 * 1024;
const PART_BYTES = Math.floor(MAX_CALL / 4) * 3 - 3; // base64 of this fits one call
const NAME_IN = 300;
const TYPE_IN = 120;

const EXTENSIONS = {
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp",
  "image/tiff": "tiff", "image/heic": "heic", "image/heif": "heif", "image/avif": "avif", "image/svg+xml": "svg",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv", "video/x-msvideo": "avi",
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/wav": "wav", "audio/x-wav": "wav", "audio/webm": "webm",
  "audio/ogg": "ogg", "audio/flac": "flac", "audio/aac": "aac",
  "application/pdf": "pdf", "application/zip": "zip", "application/json": "json", "text/plain": "txt", "text/csv": "csv", "text/markdown": "md",
};
// What a browser or the system calls a picture that has no name of its own.
const NO_NAME = /^(image|blob|untitled|unknown|file|pasted)(\s*\(\d+\))?(\.[a-z0-9]{1,5})?$/i;

const two = (n) => String(n).padStart(2, "0");

/** "Pasted image 2026-12-09 at 22.41.07.png": a name for data that had none. Local time, so it matches the person's clock. */
export function pastedName(name, type, now = new Date()) {
  const given = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, NAME_IN).trim() : "";
  const kind = typeof type === "string" ? type.toLowerCase().split(";")[0].trim().slice(0, TYPE_IN) : "";
  const extension = EXTENSIONS[kind] ?? "";
  if (given && !NO_NAME.test(given)) {
    // A real name from the web page or the app. A missing ending is filled in from the type.
    return /\.[A-Za-z0-9]{1,8}$/.test(given) || !extension ? given : given + "." + extension;
  }
  const what = kind.startsWith("image/") ? "Pasted image" : kind.startsWith("video/") ? "Pasted video" : kind.startsWith("audio/") ? "Pasted audio" : "Pasted file";
  const stamp = now.getFullYear() + "-" + two(now.getMonth() + 1) + "-" + two(now.getDate()) + " at " + two(now.getHours()) + "." + two(now.getMinutes()) + "." + two(now.getSeconds());
  const own = /\.([A-Za-z0-9]{1,8})$/.exec(given)?.[1]?.toLowerCase();
  return what + " " + stamp + (extension || own ? "." + (extension || own) : "");
}

function bytesOf(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/**
 * Keeps pasted data and answers the file to attach: { name, path }.
 * @param uploads  the Uploads store of the link (link.uploads).
 * @param input    what the window sent: { name, type, bytes }. All of it is checked here.
 */
export async function savePastedFile(uploads, input, now = new Date()) {
  if (!uploads || typeof uploads.put !== "function") throw new Error("Pasting a file isn't ready yet. Try again in a moment.");
  if (!input || typeof input !== "object") throw new Error("That file can't be attached.");
  const bytes = bytesOf(input.bytes);
  if (!bytes) throw new Error("That file can't be attached.");
  if (!bytes.length) throw new Error("That file is empty, so there is nothing to attach.");
  if (bytes.length > MAX_PASTED_BYTES) throw new Error("A pasted file can be up to 25 MB. Save it as a file and attach it with the paperclip.");
  const type = typeof input.type === "string" ? input.type.slice(0, TYPE_IN) : "";
  const name = pastedName(input.name, type, now);
  let saved;
  try {
    if (bytes.length <= PART_BYTES) {
      saved = await uploads.put(WINDOW_UPLOADS, { name, type, data: bytes.toString("base64") });
    } else {
      // In parts, as a phone sends a large file: the store counts them against its limits as they arrive.
      let id;
      for (let at = 0; at < bytes.length; at += PART_BYTES) {
        const last = at + PART_BYTES >= bytes.length;
        const part = bytes.subarray(at, at + PART_BYTES).toString("base64");
        const answer = await uploads.put(WINDOW_UPLOADS, id === undefined ? { name, type, data: part, last } : { id, data: part, last });
        id = answer.id;
        if (last) saved = answer;
      }
    }
  } catch (error) {
    // The store's own sentences ("Files up to 25 MB can be sent.", "Too many files are waiting…") say what happened.
    throw new Error(String(error?.message || "That file couldn't be saved on your computer."));
  }
  return { name: saved.name, path: saved.path };
}

// ── Files copied in a file manager, read from the system clipboard ──

const decodeXml = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** The paths in lines of `file://` addresses (a text/uri-list, a public.file-url, a GNOME copy list). */
export function pathsFromFileUrls(text) {
  const out = [];
  for (const line of String(text ?? "").split(/[\r\n\0]+/)) {
    const address = line.trim();
    if (!/^file:\/\//i.test(address)) continue;
    try {
      out.push(fileURLToPath(address));
    } catch {}
  }
  return out;
}

/** The paths in macOS's NSFilenamesPboardType, a property list of strings. */
export function pathsFromPlist(xml) {
  return [...String(xml ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map((m) => decodeXml(m[1]));
}

/**
 * The absolute paths of the files copied in Finder, Explorer or a Linux file manager, up to `limit`.
 * `clip` is Electron's clipboard (availableFormats and readBuffer), `platform` is process.platform.
 * Anything that cannot be read leaves that format out.
 */
export function readClipboardFilePaths(clip, platform, limit = 10) {
  const read = (format) => {
    try {
      const buffer = clip.readBuffer(format);
      return buffer?.length ? buffer : null;
    } catch {
      return null;
    }
  };
  let found = [];
  if (platform === "darwin") {
    // The list of all copied files first, then the first one's address.
    const plist = read("NSFilenamesPboardType");
    if (plist) found = pathsFromPlist(plist.toString("utf8"));
    if (!found.length) {
      const one = read("public.file-url");
      if (one) found = pathsFromFileUrls(one.toString("utf8"));
    }
  } else if (platform === "win32") {
    const name = read("FileNameW");
    if (name) found = [name.toString("ucs2").replace(/\0+$/g, "").split("\0")[0]];
  } else {
    for (const format of ["text/uri-list", "x-special/gnome-copied-files"]) {
      const list = read(format);
      if (list) found = pathsFromFileUrls(list.toString("utf8"));
      if (found.length) break;
    }
  }
  return [...new Set(found.filter((path) => typeof path === "string" && path && path.length <= 4096 && isAbsolute(path)))].slice(0, limit);
}
