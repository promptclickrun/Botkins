// The phone's plain logic for Settings › Harness, kept apart from the screen so it can be tested.
import type { HarnessStatus, Preferences } from "@/link/types";
import {
  CACHE_WARMING_HELP,
  CODE_MODE_HELP,
  DEFAULT_HARNESS_ENGINE,
  HARNESS_ENGINE_CHOICES,
  HARNESS_ENGINE_HELP,
  HARNESS_MIGRATION_NOTICE_TEXT,
  harnessEngineForHost,
  harnessEngineName,
  harnessEngineOf,
  harnessMigrationNoticeText,
  hasHarnessMigrationNotice,
  type HarnessEngine,
  type HarnessEngineValue,
  type HarnessMigrationNotice,
} from "../../../../desktop/src/shared/harnessEngine";
import { isKnownHarness, OMP_MIGRATED_NOTICE, visibleHarnessPrograms } from "../../../../desktop/src/shared/harness";

export {
  CACHE_WARMING_HELP,
  CODE_MODE_HELP,
  DEFAULT_HARNESS_ENGINE,
  HARNESS_ENGINE_CHOICES,
  HARNESS_ENGINE_HELP,
  HARNESS_MIGRATION_NOTICE_TEXT,
  harnessEngineForHost,
  harnessEngineName,
  harnessEngineOf,
  harnessMigrationNoticeText,
  hasHarnessMigrationNotice,
  isKnownHarness,
  OMP_MIGRATED_NOTICE,
  visibleHarnessPrograms,
  type HarnessEngine,
  type HarnessEngineValue,
  type HarnessMigrationNotice,
};

export const HARNESS_ENGINE_OPTIONS = HARNESS_ENGINE_CHOICES.map((choice) => ({
  value: choice.id,
  label: choice.name,
}));
export type Harness = NonNullable<Preferences["harness"]>;

// The same choices, names and words as Settings › Advanced › Runtime on the computer: Botkins on its
// own, then the rest under "Other harnesses" in this order.
export const HARNESSES: { value: Harness; title: string; subtitle: string }[] = [
  { value: "botkins", title: "Botkins", subtitle: "The default, for every model and plan. Copilot Auto uses the Copilot SDK." },
  { value: "provider", title: "Provider default", subtitle: "Each model uses its provider's own command-line tools." },
  { value: "copilot", title: "Copilot", subtitle: "Every model on the Copilot SDK, with shared tools and skills." },
  { value: "pi", title: "Pi", subtitle: "Every model on its own plan. Copilot Auto uses the Copilot SDK." },
];
/** The harness Settings shows first, outside the "Other harnesses" section. */
export const FEATURED_HARNESS: Harness = "botkins";
export const harnessName = (value: Preferences["harness"] | string | undefined) => {
  const normalized = value === "omp" ? FEATURED_HARNESS : value;
  return HARNESSES.find((harness) => harness.value === normalized)?.title;
};

/**
 * Settings › Runtime's line for the harness: the engine's name ("Botkins" or "Botkins legacy") when the
 * Botkins harness is in use, old engine names from an older computer included; else the harness's name.
 */
export function harnessSummary(settings: Pick<Preferences, "harness" | "harnessEngine"> | undefined) {
  if (!settings) return undefined;
  const botkins = !settings.harness || settings.harness === FEATURED_HARNESS || (settings.harness as string) === "omp";
  return (botkins && harnessEngineName(settings.harnessEngine)) || harnessName(settings.harness);
}

/**
 * The choices this computer has. A program harness is one only on a computer that knows it
 * (harnesses() names it), or one already set to it. Retired program harnesses from older hosts are hidden.
 */
export function harnessChoices(current: Preferences["harness"] | string | undefined, programs: HarnessStatus[] | HarnessStatus | undefined) {
  const list = visibleHarnessPrograms(Array.isArray(programs) ? programs : programs ? [programs] : []);
  const known = new Set(list.map((program) => program.id));
  const active = isKnownHarness(current) ? current : FEATURED_HARNESS;
  return HARNESSES.filter((harness) => harness.value === "botkins" || harness.value === "copilot" || harness.value === "provider" || known.has(harness.value) || active === harness.value);
}

/**
 * What a program row offers: an install the computer runs when it is missing and the computer can
 * install from a phone with a command; else its guide; else nothing.
 */
export function programAction(program: HarnessStatus | undefined, capable: boolean): "install" | "guide" | null {
  if (!program || program.installed) return null;
  return capable && program.install?.command ? "install" : program.install?.url ? "guide" : null;
}
export const piAction = programAction;
