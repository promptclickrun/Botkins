// Shared UI copy and migration-notice logic for the Botkins harness engine.
// Imported by both desktop (src/Preferences.tsx, src/Settings.tsx) and mobile
// (src/features/settings/harnessChoices.ts, Harness.tsx, Settings.tsx).
// Keep pure: no React, Electron, DOM, or React Native imports.

/**
 * The engine under `settings.harness === "botkins"`: "botkins" is the default Botkins harness
 * (a customized OpenCode V2 build), "legacy" the earlier built-in Pi-based one.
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

export const DEFAULT_HARNESS_ENGINE: HarnessEngine = "botkins";

const FROM_WIRE: Record<OlderHarnessEngine, HarnessEngine> = { next: "botkins", standard: "legacy" };
const TO_WIRE: Record<HarnessEngine, OlderHarnessEngine> = { botkins: "next", legacy: "standard" };

/** The engine a reported value means, old names included, or undefined for anything else. */
export function harnessEngineOf(value: unknown): HarnessEngine | undefined {
  if (value === "botkins" || value === "legacy") return value;
  if (isOlderHarnessEngineValue(value)) return FROM_WIRE[value];
  return undefined;
}

/** Older hosts and the original Link protocol use these names. */
export function isOlderHarnessEngineValue(value: unknown): value is OlderHarnessEngine {
  return value === "next" || value === "standard";
}

/**
 * Mirror the host's vocabulary. Only old names are accepted by older hosts.
 */
export function harnessEngineForHost(engine: HarnessEngine, reported: unknown): HarnessEngineValue {
  return isOlderHarnessEngineValue(reported) ? TO_WIRE[engine] : engine;
}

export const HARNESS_MIGRATION_NOTICE_TEXT =
  "The Botkins harness is now the default. You can switch back in Settings > Harness.";

export const HARNESS_ENGINE_CHOICES: { id: HarnessEngine; name: string }[] = [
  { id: "botkins", name: "Botkins" },
  { id: "legacy", name: "Botkins legacy" },
];

/** The engine's name as Settings shows it, old names included, or undefined for anything else. */
export function harnessEngineName(value: unknown): string | undefined {
  const engine = harnessEngineOf(value);
  return HARNESS_ENGINE_CHOICES.find((choice) => choice.id === engine)?.name;
}

export const CODE_MODE_HELP =
  "Lets bots use execute to combine allowed Botkins tools in a short JavaScript program and send only the result to the model. This can save tokens on multi-step tasks.";

export const CACHE_WARMING_HELP =
  "Sends a request every 5 minutes for up to an hour after a chat goes quiet. This can speed up replies, but uses tokens and may cost extra.";

export const HARNESS_ENGINE_HELP: Record<HarnessEngine, string> = {
  botkins: "Default. Runs the Botkins harness, installed on first use. A chat's next reply uses it.",
  legacy: "Runs the Botkins legacy harness, the earlier Pi-based engine. A chat's next reply uses it.",
};

/** Whether a settings snapshot carries an active Botkins-default migration notice. */
export function hasHarnessMigrationNotice(
  settings?: { harnessMigrationNotice?: HarnessMigrationNotice | null } | null,
): boolean {
  const notice = settings?.harnessMigrationNotice;
  return !!notice && typeof notice === "object" && typeof notice.version === "number" && notice.version > 0;
}

/** The migration notice text when active, or null when absent/dismissed. */
export function harnessMigrationNoticeText(
  settings?: { harnessMigrationNotice?: HarnessMigrationNotice | null } | null,
): string | null {
  return hasHarnessMigrationNotice(settings) ? HARNESS_MIGRATION_NOTICE_TEXT : null;
}
