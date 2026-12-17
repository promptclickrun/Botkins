import { readProfile } from "./bot-profile-files.mjs";
import { stripPreciseLocationLines } from "./continuity-guard.mjs";
import { readVoiceDigest } from "./voice-context.mjs";

const NAME_LIMIT = 80;

/**
 * The local context a live voice may use in addition to its bot and chat. Profile files
 * are read through the same no-symlink reader used by profile tools; nothing here reads
 * a home-folder file or an OS account name. A person's name is optional until the app has one in
 * its settings or an explicit `Name: …` line in USER.md.
 *
 * For the owner, returns the compiled voice digest body (`<data>/memory/<botId>/derived/voice-context.md`)
 * when a valid digest exists on disk, schedules an off-path debounced rebuild if missing or stale without
 * blocking, and falls back to IDENTITY.md and USER.md when no valid digest exists.
 *
 * Read PERSONALITY.md directly so swaps take effect even with an older digest. A member gets
 * the bot's identity and personality only, never the owner's data or digest.
 */
export function liveContextFor(workspace, { chatId, botId, memberId } = {}) {
  const state = workspace?.state;
  const chat = state?.chats?.find((item) => item.id === chatId);
  const bot = state?.bots?.find((item) => item.id === botId);
  if (!chat || !bot || (chat.botId !== botId && !(chat.botIds ?? []).includes(botId))) return {};
  const settings = state.settings ?? {};
  const profile = (file) => {
    try {
      return readProfile(workspace, botId, file).trim();
    } catch {
      return "";
    }
  };
  const identity = stripPreciseLocationLines(profile("IDENTITY.md"));
  const personality = stripPreciseLocationLines(profile("PERSONALITY.md"));
  const style = personality ? { personality } : {};
  if (memberId) return { ...style, ...(identity && { identity }) };
  const userSource = stripPreciseLocationLines(profile("USER.md"));
  // The desktop currently has no separate account-name setting. A future chosen name may use
  // settings.userName; otherwise only an explicit `Name: …` line in the person's USER.md counts.
  const fromFile = /^\s*Name\s*:\s*(.{1,80}?)\s*$/im.exec(userSource)?.[1]?.trim();
  const userName = typeof settings.userName === "string" && settings.userName.trim() ? settings.userName.trim() : fromFile;
  const digest = typeof workspace.voiceContext?.read === "function" ? workspace.voiceContext.read(botId) : readVoiceDigest(workspace, botId);
  if (typeof workspace.voiceContext?.checkDriftAndSchedule === "function") {
    workspace.voiceContext.checkDriftAndSchedule(botId, digest);
  }
  if (digest?.body) {
    return {
      ...style,
      ...(userName && { userName: userName.trim().slice(0, NAME_LIMIT) }),
      digest: stripPreciseLocationLines(digest.body),
    };
  }
  return {
    ...style,
    ...(userName && { userName: userName.trim().slice(0, NAME_LIMIT) }),
    ...(identity && { identity }),
    ...(userSource && { user: userSource }),
  };
}
