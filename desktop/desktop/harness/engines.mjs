// Both built-in harnesses share the "botkins" provider and its conversation IDs.
// The engine selection is separate from the provider (including standalone Pi).
export const DEFAULT_HARNESS_ENGINE = "botkins";
export const LEGACY_HARNESS_ENGINE = "legacy";
export const HARNESS_ENGINE_VALUES = [DEFAULT_HARNESS_ENGINE, LEGACY_HARNESS_ENGINE];

/** Read old workspaces, session ownership and older clients. Never default invalid writes. */
export function normalizeHarnessEngine(value) {
  if (value === "next" || value === DEFAULT_HARNESS_ENGINE) return DEFAULT_HARNESS_ENGINE;
  if (value === "standard" || value === LEGACY_HARNESS_ENGINE) return LEGACY_HARNESS_ENGINE;
  return undefined;
}

/** Older snapshots can carry the selection on a row or on its model. Never infer
 * an engine from a model ID, session reference, task title, or the current preference. */
export function migrateHarnessRow(row) {
  if (!row || typeof row !== "object") return;
  for (const record of [row, row.model]) {
    if (!record || typeof record !== "object") continue;
    for (const field of ["harnessEngine", "harness"]) {
      const id = normalizeHarnessEngine(record[field]);
      if (id && id !== record[field]) record[field] = id;
    }
  }
}
