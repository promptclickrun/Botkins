// The first launch's words for each device source (design B). No React Native imports.
import type { DeviceSource } from "@/link/types";

/** Each row's short line before it is allowed, and the line for its interact level once allowed. */
export const ROW_WORDS: Record<DeviceSource, { off: string; interact?: string }> = {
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
  homekit: { off: "Control accessories" },
};

export const ACCESS_TITLE = "What can your bots use?";
export const ACCESS_SUBTITLE = "Choose what to share on this phone. Everything is optional.";
export const ACCESS_FOOT = "Change access later in Tools › Device access.";
export const ACCESS_FOOT_IOS = " AI sharing is a separate choice. Sharing your screen always requires a new request.";
