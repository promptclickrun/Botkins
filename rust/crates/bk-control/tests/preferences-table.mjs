// Writes `data/preferences.json`: the table of preferences that `control-prefs.mjs` takes, with each choice's values, as the
// JavaScript host has them, less what is about choosing a harness: here is one, Botkins' own. Run it from this crate:
// `node tests/preferences-table.mjs`. The Rust host reads the file at build time.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_ENGINE_NAMES, MAC_TOOL_NAMES, PREFERENCES, USAGE_DAYS } from "../../../../desktop/desktop/terminal/control-prefs.mjs";
import { DEFAULT_HARNESS_ENGINE, defaultSettings } from "../../../../desktop/desktop/preferences.mjs";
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
const preferences = Object.fromEntries(
  Object.entries(PREFERENCES)
    .filter(([key]) => key !== "harness" && key !== "harnessEngine")
    .map(([key, spec]) => [key, ABOUT[key] ? { ...spec, about: ABOUT[key] } : spec]),
);
const compares = Object.entries(preferences).filter(([, spec]) => /harness|legacy|\bPi\b/i.test(spec.about ?? ""));
if (compares.length) throw new Error("These still speak of several harnesses: " + compares.map(([key]) => key).join(", "));
const table = {
  preferences,
  // What a preference is that was never set (`wholeSettings`).
  defaults: { notifications: defaultSettings.notifications, access: defaultSettings.access },
  // For a command line from before, which asks what can be chosen.
  harness: { id: DEFAULT_HARNESS_ENGINE, name: HARNESS_ENGINE_NAMES[DEFAULT_HARNESS_ENGINE], about: "Botkins runs the chats itself, with every model and plan" },
  macTools: MAC_TOOLS,
  macToolNames: MAC_TOOL_NAMES,
  macLevels: MAC_LEVELS,
  usageDays: USAGE_DAYS,
  billingKinds: BILLING_KINDS,
  usageGroups: USAGE_GROUPS,
  autoSummarize: { min: AUTO_SUMMARIZE_MIN, max: AUTO_SUMMARIZE_MAX },
};
writeFileSync(join(here, "../data/preferences.json"), JSON.stringify(table, null, 1) + "\n");
