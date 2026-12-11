// Pure harness helpers shared by the desktop app (src/Preferences.tsx) and the phone app
// (mobile/src/features/settings/harnessChoices.ts, Harness.tsx).
// Keep pure: no React, Electron, DOM or native APIs, and no imports from outside src/shared/.

export const KNOWN_HARNESS_IDS = ["botkins", "provider", "copilot", "pi"] as const;
export type HarnessId = (typeof KNOWN_HARNESS_IDS)[number];

/** One-line Settings notice shown for workspaces migrated away from retired OMP. */
export const OMP_MIGRATED_NOTICE = "OMP is no longer offered. Your bots now run on Botkins.";

export function isKnownHarness(value: string | undefined | null): value is HarnessId {
  return typeof value === "string" && (KNOWN_HARNESS_IDS as readonly string[]).includes(value);
}

/** Hides retired program harnesses (such as "omp" reported by an older host) from UI pickers and install lists. */
export function visibleHarnessPrograms<T extends { id: string }>(programs: readonly T[] | undefined | null): T[] {
  return (programs ?? []).filter((program) => program.id !== "omp");
}
