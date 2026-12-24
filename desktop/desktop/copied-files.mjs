// Files copied in a file manager, read from the system clipboard. It is apart from pasted-files.mjs,
// which keeps a file's bytes with the phone link's uploads: the app's shell (desktop/shell/main.mjs)
// only reads the clipboard.
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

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
