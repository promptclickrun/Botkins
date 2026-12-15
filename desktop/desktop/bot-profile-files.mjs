// A bot's personal working directory stays the same when a chat opens a project.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { stripPreciseLocationLines } from "./continuity-guard.mjs";

// TOOLS.md holds this computer's and the person's devices' local notes (speaker and camera names, host quirks), kept
// apart from skills, which are shared. PROACTIVE_PREFERENCES.md is what the bot tells its people about on its own
// (desktop/proactive-preferences.mjs).
export const profileFiles = ["AGENTS.md", "USER.md", "IDENTITY.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md"];
/** Profile files placed in the static system prompt (cold-restarting sessions on edit). */
export const PROMPT_PROFILE_FILES = ["AGENTS.md", "USER.md", "IDENTITY.md"];
/** Profile files delivered as cache-warm live parts (marking sessions stale on edit, never restarting them). */
export const LIVE_PROFILE_FILES = ["TOOLS.md", "PROACTIVE_PREFERENCES.md"];
/** What each file is for, in the words profile_write and the apps use. */
export const PROFILE_PURPOSE = {
  "AGENTS.md": "your operating instructions and working habits",
  "USER.md": "who the person is (name, time zone, location, role) and how they want you to communicate",
  "IDENTITY.md": "your own role and voice",
  "TOOLS.md": "notes about this computer and the person's devices: device, speaker and camera names, hosts and their quirks",
  "PROACTIVE_PREFERENCES.md": "what you tell the person about on your own and what you never bring up (Tell me about, Never tell me about, how and when)",
};
export const maxBytes = 64 * 1024;
const promptChars = 8000;

function profilePath(ws, botId, file, create = false) {
  ws.bot(botId);
  if (!/^[\w-]{1,80}$/.test(botId) || !profileFiles.includes(file)) throw new Error("Choose a bot profile file: " + profileFiles.join(", "));
  const base = join(realpathSync(ws.dir), "files");
  const folder = join(base, botId);
  for (const dir of [base, folder]) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir) throw new Error("The bot profile folder must be inside its own workspace.");
  }
  return join(folder, file);
}

export function readProfile(ws, botId, file) {
  let fd;
  try {
    const path = profilePath(ws, botId, file);
    if (!lstatSync(path).isFile()) throw new Error("Use a regular profile file.");
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error("Use a regular profile file up to 64 KiB.");
    const bytes = Buffer.alloc(stat.size);
    let count = 0;
    while (count < bytes.length) {
      const n = readSync(fd, bytes, count, bytes.length - count, null);
      if (!n) break;
      count += n;
    }
    return bytes.toString("utf8", 0, count);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeProfile(ws, botId, { file, text, expectedText }) {
  if (typeof text !== "string" || Buffer.byteLength(text) > maxBytes) throw new Error("Use Markdown text up to 64 KiB.");
  // Even unconditional writes must reject links, non-regular files and oversized targets.
  const current = readProfile(ws, botId, file);
  if (expectedText !== undefined && current !== expectedText) throw new Error(PROFILE_CONFLICT);
  const path = profilePath(ws, botId, file, true);
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  if (PROMPT_PROFILE_FILES.includes(file)) {
    ws.releaseBotSessions(botId, { busy: true });
  } else {
    ws.sessionPrompts?.staleWhere?.((r) => r.botId === botId);
  }
  if (file === "IDENTITY.md" || file === "USER.md" || file === "PROACTIVE_PREFERENCES.md") {
    ws.voiceContext?.schedule(botId);
  }
  return { saved: file };
}

/** The link names this when the apps may read and edit a bot's profile files (`botProfile`, `setBotProfile`). The owner's alone. */
export const BOT_PROFILE_FILES = "bot-profile-files-v1";
/** The plain words a save shows when the file changed since it was opened. */
export const PROFILE_CONFLICT = "This file changed since you opened it. Reload it to see the new text, then make your change again.";

/** Each profile file as the apps show it: `{ files: [{ file, purpose, text, error? }], maxBytes }`. */
export function botProfileView(ws, botId) {
  ws.bot(botId);
  return {
    maxBytes,
    files: profileFiles.map((file) => {
      try {
        return { file, purpose: PROFILE_PURPOSE[file], text: readProfile(ws, botId, file) };
      } catch (error) {
        return { file, purpose: PROFILE_PURPOSE[file], text: "", error: String(error?.message ?? error) };
      }
    }),
  };
}

/** One profile file saved from an app, only over the text it was shown (`previous`). Answers the file as it now is. */
export function setBotProfileFile(ws, botId, file, previous, text) {
  if (typeof previous !== "string") throw new Error("Give the text the file had when you opened it.");
  if (!profileFiles.includes(file)) throw new Error("Choose a bot profile file: " + profileFiles.join(", "));
  writeProfile(ws, botId, { file, text, expectedText: previous });
  ws.save?.();
  return { file, text: readProfile(ws, botId, file) };
}

/** The bot's static system-prompt profile files. TOOLS.md and PROACTIVE_PREFERENCES.md are delivered as live parts. */
export function profileContext(ws, botId, { skip = [], files = PROMPT_PROFILE_FILES } = {}) {
  const parts = [];
  for (const file of files) {
    if (skip.includes(file)) continue;
    try {
      const text = stripPreciseLocationLines(readProfile(ws, botId, file).trim());
      if (!text) continue;
      const truncated = text.length > promptChars;
      const shown = truncated
        ? text.slice(0, promptChars) + "\n[Truncated at " + promptChars + " chars of " + text.length + "; call profile_read({\"file\":\"" + file + "\"}) for the rest.]"
        : text;
      parts.push(`<bot_profile_file name="${file}">\n${shown}\n</bot_profile_file>`);
    } catch {
      // An invalid optional document must not prevent a bot from starting a turn.
      parts.push(`<bot_profile_file name="${file}" status="unreadable">\n${file} could not be read.\n</bot_profile_file>`);
    }
  }
  return parts.length ? "\n\n## Bot profile\n" + parts.join("\n\n") : "";
}
