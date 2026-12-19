// The first launch's words for each device source (design B). No React Native imports.
import type { DeviceSource } from "@/link/types";

/**
 * Each row's words: `off` before it is allowed, `read` and `interact` for the level chosen and then
 * saved (`read` falls back to `off`). Apple Home's `legacy` is control by name on older computers.
 */
export const ROW_WORDS: Record<DeviceSource, { off: string; read?: string; interact?: string; legacy?: string }> = {
  calendar: { off: "Read events", interact: "Add and change events" },
  reminders: { off: "Read lists and notes", interact: "Manage reminders" },
  contacts: { off: "Look up people", interact: "Add and edit contacts" },
  alarms: { off: "List Botkins alarms", interact: "Set and cancel alarms" },
  location: { off: "While the app is open" },
  photos: { off: "View shared photos", interact: "View and save photos" },
  health: { off: "Read shared data", interact: "Read and log data" },
  music: { off: "Search your library", interact: "Play and edit playlists" },
  mail: { off: "Draft emails you send" },
  messages: { off: "Draft texts you send" },
  homekit: { off: "Rooms, accessories and scenes", read: "See rooms and live values", interact: "Control accessories and run scenes", legacy: "Control accessories by name" },
};

export const ACCESS_TITLE = "What can your bots use?";
export const ACCESS_SUBTITLE = "Choose what to share on this phone. Everything is optional.";
export const ACCESS_FOOT = "Change access later in Tools › Device access.";
export const ACCESS_FOOT_IOS = " AI sharing is a separate choice. Sharing your screen always requires a new request.";

/** The words for a level, as offered in the chooser and shown once saved. */
export function levelWords(source: DeviceSource, level: "read" | "interact", homeV2 = true): string {
  const words = ROW_WORDS[source];
  if (source === "homekit" && !homeV2) return words.legacy!;
  return level === "read" ? words.read ?? words.off : words.interact ?? "Read and change";
}
