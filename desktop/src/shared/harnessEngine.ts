// Shared UI copy and migration-notice logic for the Botkins harness engine.
// Imported by both desktop (src/Preferences.tsx, src/Settings.tsx) and mobile
// (src/features/settings/harnessChoices.ts, Harness.tsx, Settings.tsx).
// Keep pure: no React, Electron, DOM, or React Native imports.

export type HarnessEngine = "next" | "standard";

export type HarnessMigrationNotice = {
  version: number;
  fromHarness?: string;
  fromEngine?: string;
  toHarness?: string;
  toEngine?: string;
  at?: number;
};

export const DEFAULT_HARNESS_ENGINE: HarnessEngine = "next";

export const HARNESS_MIGRATION_NOTICE_TEXT =
  "Botkins now runs on Latest by default. You can switch back in Settings > Harness.";

export const HARNESS_ENGINE_CHOICES: { id: HarnessEngine; name: string }[] = [
  { id: "next", name: "Latest (Default)" },
  { id: "standard", name: "Legacy" },
];

export const CODE_MODE_HELP =
  "Lets bots use execute to combine allowed Botkins tools in a short JavaScript program and send only the result to the model. This can save tokens on multi-step tasks.";

export const CACHE_WARMING_HELP =
  "Sends a request every 5 minutes for up to an hour after a chat goes quiet. This can speed up replies, but uses tokens and may cost extra.";

export const HARNESS_ENGINE_HELP: Record<HarnessEngine, string> = {
  next: "Default. Runs the Botkins harness on the Latest engine, installed on first use. A chat's next reply uses it.",
  standard: "Runs the Botkins harness on the Legacy engine. A chat's next reply uses it.",
};

/** Whether a settings snapshot carries an active Latest-default migration notice. */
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
