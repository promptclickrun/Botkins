// What a paste into the message box turns into (plain logic: no React Native imports, so
// tests/paste-attach.test.ts runs it). `pasteInput.tsx` listens, and `Composer.tsx` hands what this
// returns to its `addFiles`, the function the photo picker uses, so a pasted picture gets the same
// limits, chips and words as one chosen from the library.
//
// What the system hands over: the package `expo-paste-input` reports a paste as text, as pictures
// (still images, GIFs and WebP, saved as temporary files) or as "unsupported". It reports no video,
// audio or document, so those cannot be pasted into the field itself; "Paste" in the attach menu
// (`expo-clipboard`) covers a picture on the clipboard, and Choose files covers the rest.

/** What `expo-paste-input`'s `onPaste` gives (its `PasteEventPayload`). */
export type PastePayload = { type: "text"; value: string } | { type: "images"; uris: string[] } | { type: "unsupported" };

/** What the composer's `addFiles` takes. */
export interface PickedFile {
  name: string;
  uri: string;
  size: number;
  kind: "image" | "file";
}

const two = (n: number) => String(n).padStart(2, "0");

/** "2026-12-09 at 22.41.07": the date and time of a pasted picture's name, in the phone's own clock. */
export function stamp(now: Date): string {
  return now.getFullYear() + "-" + two(now.getMonth() + 1) + "-" + two(now.getDate()) + " at " + two(now.getHours()) + "." + two(now.getMinutes()) + "." + two(now.getSeconds());
}

const ENDINGS = new Set(["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp"]);

/** The ending of a picture's file, from its address, or "png" when it names none we know. */
export function endingOf(uri: string): string {
  const last = decodeURIComponent(uri.split("?")[0].split("#")[0].split("/").pop() || "");
  const ending = /\.([A-Za-z0-9]{2,5})$/.exec(last)?.[1]?.toLowerCase() ?? "";
  return ENDINGS.has(ending) ? (ending === "jpeg" ? "jpg" : ending) : "png";
}

/** "Pasted image 2026-12-09 at 22.41.07.png", and "(2)", "(3)" for the next ones pasted together. */
export function pastedPictureName(uri: string, index: number, now: Date): string {
  return "Pasted image " + stamp(now) + (index > 0 ? " (" + (index + 1) + ")" : "") + "." + endingOf(uri);
}

/** A place the phone can read a file from: its own files and the system's content addresses. Not the web. */
export function isLocalAddress(uri: unknown): uri is string {
  return typeof uri === "string" && uri.length > 0 && uri.length <= 4096 && /^(file:\/\/|content:\/\/|\/)/.test(uri);
}

/**
 * The files a paste carries, ready for `addFiles`. Text and anything the system did not hand over
 * attach nothing (the text field keeps text as it always did). Pictures come in the order pasted,
 * each once. `sizeOf` reads a file's size, so a limit is checked by `addFiles` with the others.
 */
export function pastedFiles(payload: PastePayload | null | undefined, sizeOf: (uri: string) => number, now: Date = new Date()): PickedFile[] {
  if (!payload || payload.type !== "images" || !Array.isArray(payload.uris)) return [];
  const seen = new Set<string>();
  const out: PickedFile[] = [];
  for (const uri of payload.uris) {
    if (!isLocalAddress(uri) || seen.has(uri)) continue;
    seen.add(uri);
    out.push({ name: pastedPictureName(uri, out.length, now), uri, size: sizeOf(uri), kind: "image" });
  }
  return out;
}

/** A picture on the clipboard as `expo-clipboard` gives it: a data address of base64 text. */
export interface ClipboardPicture {
  data: string;
  size?: { width: number; height: number };
}

export const NO_PICTURE = "There's no picture on the clipboard.";

/**
 * What to write to a file from the clipboard's picture: its base64 text and a name, or the words
 * for why there is nothing to attach.
 */
export function clipboardPicture(picture: ClipboardPicture | null | undefined, now: Date = new Date()): { base64: string; name: string } | { error: string } {
  const data = typeof picture?.data === "string" ? picture.data : "";
  const comma = data.indexOf(",");
  const base64 = data.startsWith("data:") && comma > 0 ? data.slice(comma + 1) : data;
  if (!base64 || !/^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(base64)) return { error: NO_PICTURE };
  const kind = /^data:image\/([a-z0-9.+-]+)/i.exec(data)?.[1]?.toLowerCase();
  return { base64: base64.replace(/\s+/g, ""), name: "Pasted image " + stamp(now) + "." + (kind === "jpeg" ? "jpg" : kind && ENDINGS.has(kind) ? kind : "png") };
}

/** Whether "Paste" shows in the attach menu: the clipboard holds a picture and files may be attached. */
export function showPasteRow(hasPicture: boolean, attachBlocked: string | null): boolean {
  return hasPicture && !attachBlocked;
}
