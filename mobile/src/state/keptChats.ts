// What a person left unsent in a chat, and where they were in it, on this phone's disk. Android can throw
// the whole app away and make it again (memory, a display it can't adapt to): the draft, the files on it,
// the caret, the open page, the opened logs and the reading place are then still there (Face spec page 21).
// Kept by computer, person and conversation, in the cache folder. Never in Link state.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { Directory, File, Paths } from "expo-file-system";
import { fileNameOf } from "./bootCacheLogic";
import { useApp } from "./store";
import { hostOfId } from "./unified";

const folder = (serverId: string) => new Directory(Paths.cache, "botkins-chat-drafts", fileNameOf(serverId));

/** Each chat's file, once its person was known. A reconnect can lose who that is for a moment, and a message sent then has to leave the disk too. */
const files = new Map<string, { file: File; serverId: string; member: boolean }>();

/** A chat's file. Null: nothing is kept (a demo). Undefined: whose draft it is isn't known yet. */
function fileFor(chatId: string): File | null | undefined {
  const { pairing, parts, hostedDemo, unified, unifiedHosts } = useApp.getState();
  if (hostedDemo) return null;
  if (!pairing) return undefined;
  const host = hostOfId(chatId, pairing.serverId) ?? pairing.serverId;
  const you = parts.meta?.you;
  const joined = unified ? unifiedHosts.find((item) => item.id === host) : undefined;
  const here = unified ? !!joined : host === pairing.serverId;
  const memberId = unified ? joined?.memberId : you?.kind === "member" ? you.memberId : undefined;
  // A member whose name hasn't arrived yet, or a computer that isn't listed yet, is nobody to keep a draft for.
  const person = here ? memberId ?? ((unified ? joined?.member : pairing.member) ? undefined : "owner") : undefined;
  const before = files.get(chatId);
  if (!person) return before?.serverId === pairing.serverId && before.member === !!pairing.member ? before.file : undefined;
  const file = new File(folder(host), bytesToHex(sha256(utf8ToBytes(JSON.stringify([person, chatId])))) + ".json");
  files.set(chatId, { file, serverId: pairing.serverId, member: !!pairing.member });
  return file;
}

const asks = new Map<string, () => void>();
let stop: (() => void) | undefined;
/** Runs once it is known whose draft this chat holds. */
export function whenPersonKnown(chatId: string, run: () => void) {
  asks.set(chatId, run);
  stop ??= useApp.subscribe(() => {
    for (const [id, ready] of [...asks]) if (fileFor(id) !== undefined && asks.delete(id)) ready();
    if (asks.size) return;
    stop?.();
    stop = undefined;
  });
}

const WAIT_MS = 300;
const waiting = new Map<string, { file: File; value: unknown; timer: ReturnType<typeof setTimeout> }>();

function write(file: File, value: unknown) {
  try {
    if (value === undefined) {
      if (file.exists) file.delete();
      return;
    }
    file.parentDirectory.create({ intermediates: true, idempotent: true });
    const next = new File(file.parentDirectory, file.name + ".tmp");
    next.writeSync(JSON.stringify(value));
    next.moveSync(file, { overwrite: true });
  } catch (error) {
    console.warn("Could not keep the draft on this phone", error);
  }
}

/** Saved a moment later, or `now` when something was taken out: a sent message never comes back as a draft. */
export function saveKept(chatId: string, value: unknown, now = value === undefined) {
  const before = waiting.get(chatId);
  if (before) clearTimeout(before.timer);
  waiting.delete(chatId);
  const file = fileFor(chatId);
  if (!file) return;
  if (now) return write(file, value);
  waiting.set(chatId, { file, value, timer: setTimeout(() => {
    waiting.delete(chatId);
    write(file, value);
  }, WAIT_MS) });
}

/** The app is leaving the foreground, or its computer changes: write what waits now. */
export function flushKept() {
  for (const { file, value, timer } of waiting.values()) {
    clearTimeout(timer);
    write(file, value);
  }
  waiting.clear();
}

/** The phone starts on another computer: write what waits, and forget whose files these were. */
export function resetKept() {
  flushKept();
  files.clear();
  asks.clear();
  stop?.();
  stop = undefined;
}

/** What the disk has for a chat. "unknown": ask again when the person is known. */
export function readKept<T>(chatId: string): T | undefined | "unknown" {
  try {
    const file = fileFor(chatId);
    if (file === undefined) return "unknown";
    return file?.exists ? (JSON.parse(file.textSync()) as T) : undefined;
  } catch {
    return undefined;
  }
}

export function forgetKeptChats(serverId: string) {
  for (const [chatId, { timer, file }] of waiting) if (file.parentDirectory.uri === folder(serverId).uri) {
    clearTimeout(timer);
    waiting.delete(chatId);
  }
  for (const [chatId, { file }] of files) if (file.parentDirectory.uri === folder(serverId).uri) files.delete(chatId);
  try {
    const dir = folder(serverId);
    if (dir.exists) dir.delete();
  } catch (error) {
    console.warn("Could not clear local drafts", error);
  }
}
