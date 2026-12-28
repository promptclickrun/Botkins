import type { Preferences } from "./types";

type Patch = Parameters<typeof window.botkins.setPreferences>[0];

// Never retain the original patch, a callback over a snapshot, or a user-entered string.
const fields = {
  appearance: {
    theme: "Mode", colorTheme: "Theme", darkColorTheme: "Dark theme", contrast: "Contrast",
    textSize: "Text size", backdrop: "Backdrop", thinkingStyle: "Thinking style",
    avatarAnimations: "Avatar animations", homeScreen: "Home screen", agentMessages: "Bot replies", bubble: "Message color", agentBubble: "Bot message color",
  },
  chatDisplay: { realtimeReactions: "Real-time emoji reactions", usageLine: "Show usage under replies", usageLineShows: "Usage shows" },
  notifications: { replies: "Finished replies", routines: "Routine results", requests: "Questions and approvals", reminders: "Reminders", goalLetters: "Goal Briefing Letters" },
  quietHours: { enabled: "Quiet hours", from: "Quiet hours start", to: "Quiet hours end" },
  general: { readAloud: "Read replies aloud", showRoutineChats: "Show routine chats" },
};
type Area = keyof typeof fields;
type Value = string | number | boolean | null;
export type PreferenceChange = { host: string; area: Area; key: string; label: string; before: Value; after: Value };

function current(settings: Preferences, area: Area, key: string) {
  const source = area === "general" ? settings : area === "quietHours" ? settings.notifications?.quietHours : settings[area];
  if (key === "homeScreen" && source && !Object.hasOwn(source, key)) return "primary"; // As it is until somebody chooses.
  return source && Object.hasOwn(source, key) ? Reflect.get(source, key) as unknown : undefined;
}

function value(key: string, input: unknown): input is Value {
  if (key === "contrast") return typeof input === "number" && Number.isInteger(input) && input >= 0 && input <= 100;
  if (key === "darkColorTheme" && input === null) return true;
  if (key === "colorTheme" || key === "darkColorTheme") return typeof input === "string" && /^(?:ink|paper|botkins|honey|fern|tidepool|bluebell|fig)$/.test(input);
  if (key === "from" || key === "to") return typeof input === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input);
  if (key === "bubble" || key === "agentBubble") return typeof input === "string" && /^(?:theme|#[0-9a-f]{6})$/i.test(input);
  const options: Record<string, string[]> = {
    theme: ["system", "light", "dark"], textSize: ["small", "default", "large", "larger"],
    backdrop: ["clean", "mesh", "botkins", "grid"], thinkingStyle: ["bands", "peek", "crew", "juggle", "melt"],
    agentMessages: ["canvas", "bubbles"], homeScreen: ["primary", "faces", "bots"], usageLineShows: ["cost", "tokens"],
  };
  return options[key] ? typeof input === "string" && options[key].includes(input) : typeof input === "boolean";
}

export function preferenceChange(host: string, settings: Preferences, patch: Patch): PreferenceChange | undefined {
  if (Object.keys(patch).length !== 1) return;
  const area: Area = patch.appearance ? "appearance" : patch.chatDisplay ? "chatDisplay" :
    patch.notifications?.quietHours ? "quietHours" : patch.notifications ? "notifications" : "general";
  if (area === "quietHours" && Object.keys(patch.notifications!).length !== 1) return;
  const leaf = area === "general" ? patch : area === "quietHours" ? patch.notifications?.quietHours : patch[area];
  if (!leaf || Object.keys(leaf).length !== 1) return;
  const [[key, after]] = Object.entries(leaf);
  const label = Object.entries(fields[area]).find(([name]) => name === key)?.[1];
  if (!label) return;
  const before = current(settings, area, key);
  if (!value(key, before) || !value(key, after) || before === after) return;
  return { host, area, key, label, before, after };
}

export function undoPatch(change: PreferenceChange, host: string, settings: Preferences): Patch | undefined {
  const { area, key, before, after } = change;
  if (host !== change.host || !Object.hasOwn(fields[area], key) || current(settings, area, key) !== after) return;
  const leaf = { [key]: before };
  if (area === "quietHours") return { notifications: { quietHours: leaf } };
  return area === "general" ? leaf : { [area]: leaf };
}
