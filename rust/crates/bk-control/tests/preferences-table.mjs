// Writes `data/preferences.json`: the table of preferences that `control-prefs.mjs` takes, with each choice's values, as the
// JavaScript host has them, less what is about choosing a harness (here is one, Botkins' own) and with the dock and the
// Home screen, which that host never had. Run it from this crate:
// `node tests/preferences-table.mjs`. The Rust host reads the file at build time.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAC_TOOL_NAMES, PREFERENCES, USAGE_DAYS } from "../../../../desktop/desktop/terminal/control-prefs.mjs";
import { DOCK_PLACES, DOCK_STYLES } from "../../../../desktop/desktop/dock.mjs";
import { defaultSettings } from "../../../../desktop/desktop/preferences.mjs";
import { AUTO_SUMMARIZE_MAX, AUTO_SUMMARIZE_MIN } from "../../../../desktop/desktop/summaries.mjs";
import { MAC_LEVELS, MAC_TOOLS } from "../../../../desktop/desktop/mactools.mjs";
import { BILLING_KINDS, USAGE_GROUPS } from "../../../../desktop/desktop/usage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
// The words of the ones that compare harnesses, for a computer with one.
const ABOUT = {
  codeMode: "Let bots use the execute tool to combine allowed tool calls in a JavaScript program (off by default)",
  cacheWarming: "Keep chats warm with a model request every 5 minutes for up to an hour (uses tokens)",
  modelMeter: "The model meter, a line about context, tokens and API price after each tool round: auto (on for frontier models, the default), on or off",
  toolLoading: "How tools load on a turn: auto (the default: on demand behind tool_search), always (all allowed tools up front) or deferred (on-demand tools behind tool_search)",
};
const DOCK = {
  "dock.enabled": { type: "boolean", about: "Show the dock over other apps (the desktop app on a Mac or Windows)" },
  "dock.style": { type: "choice", values: DOCK_STYLES, about: "The dock's shape: droplet (one drop of glass), composer (your primary bot on a message box) or roster (every bot)" },
  "dock.place": { type: "choice", values: DOCK_PLACES, about: "Where the dock sits: top, left, right, bottom-left or bottom-right. Choosing one moves it to the middle of that edge" },
};
const HOME = {
  "appearance.homeScreen": { type: "choice", values: ["primary", "faces", "bots"], about: "What Home shows in the app's window: primary (your primary bot's Main chat), faces (your bots' faces) or bots (the Bots list)" },
};
const preferences = Object.fromEntries(
  Object.entries(PREFERENCES)
    .filter(([key]) => key !== "harness" && key !== "harnessEngine")
    .map(([key, spec]) => [key, ABOUT[key] ? { ...spec, about: ABOUT[key] } : spec])
    .flatMap((entry) => (entry[0] === "sidebar.order" ? [...Object.entries(DOCK), entry] : entry[0] === "appearance.avatarAnimations" ? [entry, ...Object.entries(HOME)] : [entry])),
);
const compares = Object.entries(preferences).filter(([, spec]) => /harness|legacy|\bPi\b/i.test(spec.about ?? ""));
if (compares.length) throw new Error("These still speak of several harnesses: " + compares.map(([key]) => key).join(", "));
const table = {
  preferences,
  // What a preference is that was never set (`wholeSettings`).
  defaults: { notifications: defaultSettings.notifications, access: defaultSettings.access },
  macTools: MAC_TOOLS,
  macToolNames: MAC_TOOL_NAMES,
  macLevels: MAC_LEVELS,
  usageDays: USAGE_DAYS,
  billingKinds: BILLING_KINDS,
  usageGroups: USAGE_GROUPS,
  autoSummarize: { min: AUTO_SUMMARIZE_MIN, max: AUTO_SUMMARIZE_MAX },
};
writeFileSync(join(here, "../data/preferences.json"), JSON.stringify(table, null, 1) + "\n");
