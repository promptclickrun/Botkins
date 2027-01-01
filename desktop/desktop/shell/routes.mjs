// Which of a page's calls the shell answers itself, and which go on to the host as `window.call`.
//
// A page calls the same names as it always did (desktop/preload.cjs lists them, and is unchanged).
// The shell answers a call only when it touches nothing but the shell's own things: this app's
// windows, its files in the app's own folder, the system's dialogs and key store. Everything else
// goes on as it came, after the same check of who sent it.
//
// This file imports nothing of Electron.
import { DOCK_CALLS } from "../dock.mjs";

/**
 * Calls the shell answers. Each one is about this window, about what the app holds for it, or about
 * a dialog or a file of this computer that the call itself names.
 */
export const SHELL_CALLS = Object.freeze([
  // What the window shows, and what was sent to open in it.
  "snapshot",
  "takeTeamJoin",
  "takeOpenRecipe",
  "takeOpenSpace",
  "takePrefill",
  "previewStudioFile",
  "openApp",
  // Shortcuts and the dictation window.
  "quickChatStatus",
  "quickChatHide",
  "quickChatOpenInBotkins",
  // The dock (desktop/dock-window.mjs).
  "dockState",
  "dockFit",
  "dockOpen",
  "dockDrag",
  "dockHit",
  "dockLeave",
  "dockOpenInBotkins",
  // This computer's own system permissions (desktop/computer-access.mjs).
  "computerAccess",
  "requestComputerAccess",
  "holdDictateStatus",
  "holdDictateRequestPermission",
  "holdDictateOpenPermissionSettings",
  "holdDictatePhase",
  "holdDictateComplete",
  "holdDictatePause",
  "holdDictateKeys",
  // The window's own pictures, pages and files.
  "saveCardImage",
  "saveMessagePdf",
  "saveChatExport",
  "showEmojiPanel",
  "artifactMedia",
  "closeArtifactMedia",
  "openFilePage",
  "closeFilePage",
  "artifactCopy",
  "artifactShare",
  "exportPdf",
]);

/**
 * Calls the shell does a part of before the host answers them: it applies its own shortcuts first,
 * notes what the window shows, or takes a link that is its own. They go on as well, unless the
 * shell has answered.
 */
export const SHELL_FIRST = Object.freeze(["setPreferences", "viewing", "openLink"]);

/** Calls the dictation window may make (it shares the page's code with the others, and no more). */
export const DICTATION_CALLS = new Set([
  "snapshot",
  "voiceSettings",
  "beginDictation",
  "endDictation",
  "transcribe",
  "holdDictateComplete",
  "holdDictatePhase",
  "holdDictateStatus",
]);

/** Calls only the main window may make: a wallet's profile and shop, which Quick Chat never asks (link/methods.mjs). */
export const MAIN_ONLY = new Set(["walletProfile", "walletSaveProfile", "shopWalletStatus", "shopWalletAction"]);
/** Hold key changes and desktop enrollment belong to the main window. */
export const SETTINGS_ONLY = new Set(["holdDictatePause", "holdDictateKeys", "localDevice", "link.team.setDeviceEnrollment"]);

const shellCalls = new Set(SHELL_CALLS);

/**
 * The names of the calls a page can make: the list in desktop/preload.cjs, which is read as it is so
 * that there is one list. (The preload runs in the page and cannot be imported.) Git on Windows ends
 * its lines with \r\n unless told otherwise.
 */
export function callNamesOf(preloadSource) {
  const list = /\nfor \(const name of \[([\s\S]*?)\]\)\r?\n\s*api\[name\]/.exec(preloadSource)?.[1];
  if (!list) throw new Error("The preload's list of calls was not found.");
  return [...new Set([...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]))];
}

/** "shell" for a call the shell answers, "first" for one it takes a part of, else "host". */
export function routeOf(name) {
  if (shellCalls.has(name)) return "shell";
  if (SHELL_FIRST.includes(name)) return "first";
  return "host";
}

/**
 * Which of the app's own pages made a call, or null. The check is the old one, word for word: the
 * sender must be the page's main frame, at the address the app loaded it from.
 * @param windows  { main, quick, dictation }: each a window (or null) with `isDestroyed()` and `webContents`.
 * @param urls     { main, quick, dictation }: the address each page loads from.
 */
export function senderOf(event, windows, urls) {
  const url = event.senderFrame?.url ?? "";
  const is = (win, address) => !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && url === address;
  if (is(windows.main, urls.main)) return "main";
  if (is(windows.quick, urls.quick)) return "quick";
  if (is(windows.dictation, urls.dictation)) return "dictation";
  if (is(windows.dock, urls.dock)) return "dock";
  return null;
}

/** Whether `from` may make the call `name`. A refusal is one sentence for the page. */
export function allowed(from, name) {
  if (!from) return { ok: false, message: "Unknown window" };
  if (from === "dictation" && !DICTATION_CALLS.has(name)) return { ok: false, message: "Unknown window" };
  if (from === "dock" && !DOCK_CALLS.has(name)) return { ok: false, message: "Unknown window" };
  if (from !== "main" && MAIN_ONLY.has(name)) return { ok: false, message: "Open Wallet in the main window." };
  if (from !== "main" && SETTINGS_ONLY.has(name)) return { ok: false, message: "Open Settings in the main window." };
  return { ok: true };
}

// ── bytes ───────────────────────────────────────────────────────────────────────────────────────

const isBytes = (value) => ArrayBuffer.isView(value) || value instanceof ArrayBuffer;

/**
 * The arguments of a call as JSON: a `Uint8Array` (or any other bytes) becomes base64 text. A
 * shared object is copied once, and a loop in it ends as `null`, as it would not cross the wire at all.
 */
export function encodeBytes(value, seen = new Map(), depth = 0) {
  if (isBytes(value)) {
    const view = ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(value);
    return view.toString("base64");
  }
  if (typeof value === "bigint") return String(value);
  if (value === null || typeof value !== "object") return typeof value === "function" || typeof value === "symbol" ? null : value;
  if (depth > 64) return null;
  if (seen.has(value)) return seen.get(value);
  if (typeof value.toJSON === "function" && !Array.isArray(value)) return encodeBytes(value.toJSON(), seen, depth + 1);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, null);
    for (const item of value) out.push(encodeBytes(item, seen, depth + 1));
    seen.set(value, out);
    return out;
  }
  const out = {};
  seen.set(value, null);
  for (const [key, item] of Object.entries(value)) {
    const encoded = encodeBytes(item, seen, depth + 1);
    if (encoded !== undefined) out[key] = encoded;
  }
  seen.set(value, out);
  return out;
}

const bytesOf = (text) => (typeof text === "string" ? new Uint8Array(Buffer.from(text, "base64")) : text);

/** Answers whose bytes the page takes as a `Uint8Array`: where each one sits. */
const BYTE_ANSWERS = Object.freeze({
  speak: (answer) => {
    if (Array.isArray(answer?.parts)) for (const part of answer.parts) if (part && "audio" in part) part.audio = bytesOf(part.audio);
  },
  previewLocalVoiceModel: (answer) => {
    if (answer && "audio" in answer) answer.audio = bytesOf(answer.audio);
  },
  previewLiveVoice: (answer) => {
    if (answer && "audio" in answer) answer.audio = bytesOf(answer.audio);
  },
});

/** The host's answer to a call, as the page took it before: bytes are bytes again. */
export function decodeBytes(name, answer) {
  BYTE_ANSWERS[name]?.(answer);
  return answer;
}
