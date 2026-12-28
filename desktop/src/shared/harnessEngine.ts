// What a computer reports about its harness, and the words of Settings › Tools and context, shared by
// the desktop app (src/Preferences.tsx) and the phone app (src/features/settings/ToolsAndContext.tsx).
// Keep pure: no React, Electron, DOM, or React Native imports.

/**
 * The engine under `settings.harness === "botkins"`: "botkins" is the default Botkins harness
 * (the native Rust loop), "legacy" the earlier built-in Pi-based one.
 */
export type HarnessEngine = "botkins" | "legacy";
/** The names an older computer still sends and accepts: "next" is now "botkins", "standard" is now "legacy". */
export type OlderHarnessEngine = "next" | "standard";
/** Whatever a computer may report in `settings.harnessEngine`, old names included. */
export type HarnessEngineValue = HarnessEngine | OlderHarnessEngine;

export type HarnessMigrationNotice = {
  version: number;
  fromHarness?: string;
  fromEngine?: string;
  toHarness?: string;
  toEngine?: string;
  at?: number;
};

export const CODE_MODE_HELP =
  "Native bots combine several tool calls in one short program that can filter results before sending them to the model. A single file or shell action still runs directly. Plan and sources-only chats are excluded.";

export const CACHE_WARMING_HELP =
  "Asks the model every 5 minutes for an hour after a chat goes quiet. Uses tokens and may cost extra.";
