// Owner-selected trust scopes. Automatic source judgments belong to the upkeep model.

export const SOURCE_RECORD_TYPES = Object.freeze([
  "calendar",
  "task",
  "order",
  "billing",
  "home",
  "travel",
  "issue",
]);

export const SOURCE_RECORD_TYPE_SET = new Set(SOURCE_RECORD_TYPES);

export const COVERAGE_GAP_MESSAGES = Object.freeze({
  calendar: "No calendar source that can confirm alerts",
  task: "No task source that can confirm alerts",
  order: "No order source that can confirm alerts",
  billing: "No billing source that can confirm alerts",
  home: "No smart home source that can confirm alerts",
  travel: "No travel source that can confirm alerts",
  issue: "No issue tracker source that can confirm alerts",
});

/**
 * Validates an owner override for a connection's record types.
 * - `undefined`, `null`, or `"auto"` clears the override (revert to automatic classification).
 * - An array of canonical record types (including `[]` for "not a primary record source")
 *   returns a deduplicated array in canonical order.
 */
export function normalizeRecordTypes(value) {
  if (value === undefined || value === null || value === "auto") return undefined;
  if (!Array.isArray(value)) {
    throw new Error("Choose record types from: " + SOURCE_RECORD_TYPES.join(", ") + ".");
  }
  const picked = new Set();
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error("Choose record types from: " + SOURCE_RECORD_TYPES.join(", ") + ".");
    }
    const clean = item.trim().toLowerCase();
    if (!SOURCE_RECORD_TYPE_SET.has(clean)) {
      throw new Error("Unknown record type: " + item + ". Choose from: " + SOURCE_RECORD_TYPES.join(", ") + ".");
    }
    picked.add(clean);
  }
  return SOURCE_RECORD_TYPES.filter((type) => picked.has(type));
}
