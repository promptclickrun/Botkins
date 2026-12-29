// A dry decision is not a completed task or a chargeable request.
// The report rejects missing probes, mixed clocks and model-side execution.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import spec from "./first-action.json" with { type: "json" };
import { finite, group, quantile } from "./metrics.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const allowed = ["other", "context-limit", "output-limit"];
const choices = ["target", "invalid", "unoffered", "no-call", "unrecognized"];
const arm = (r) => (r.area === "phone" ? r.mode + "/" + r.variant : r.harness);

export const firstKey = (r) => JSON.stringify([r.harness, r.area, r.key, r.mode, r.variant]);

export function firstProgress(rows) {
  const keys = new Map();
  const days = new Set();
  for (const h of spec.harnesses) {
    spec.read.forEach((_, i) => keys.set(JSON.stringify([h, "repository", "read-" + (i + 1), null, null]), false));
    spec.controls.forEach((_, i) => keys.set(JSON.stringify([h, "repository", "control-" + (i + 1), null, null]), true));
  }
  for (const mode of spec.phone.modes)
    for (const variant of spec.phone.arms)
      for (const task of spec.phone.tasks) keys.set(JSON.stringify(["botkins", "phone", task, mode, variant]), task === "control");
  for (const r of rows) {
    const key = firstKey(r);
    assert(keys.has(key), "unmatched or duplicated proposal");
    assert.equal(r.control, keys.get(key));
    keys.delete(key);
    assert.equal(r.executed, 0, "only dry proposals are permitted");
    const phone = r.area === "phone";
    if (phone) {
      assert(/^\d{4}-\d{2}-\d{2}$/.test(r.day) && Number.isFinite(Date.parse(r.day)) && new Date(r.day).toISOString().slice(0, 10) === r.day);
      days.add(r.day);
    } else assert.equal(r.day, undefined);
    assert(["chat", "responses"].includes(r.wire));
    assert([r.bytes, r.auxiliary, r.functions].every(count) && r.bytes > 0);
    assert(typeof r.hint === "boolean" && typeof r.inlineCatalog === "boolean" && typeof r.shellAdapter === "boolean");
    if (r.shellAdapter) assert(r.wire === "responses" && r.functions === 1);
    const decisionSet = r.control
      ? ["exact", "unexpected-call"]
      : choices.concat(phone ? ["discovery", "unrecognized-program", "wrong-window"] : ["wrong-target"]);
    assert(allowed.concat(decisionSet).includes(r.decision));
    assert.equal(r.success, r.decision === (r.control ? "exact" : "target"));
    if (r.success && !r.control) assert(r.functions > 0);
    const x = r.stats;
    assert.equal(x.condition, "first-action");
    assert(x.cache === 0 && count(x.input) && x.input > 0 && count(x.output) && x.output <= spec.maxOutput);
    assert.equal(x.overflow, x.input + spec.maxOutput > spec.maxContext);
    assert.equal(x.overflow, r.decision === "context-limit");
    if (x.overflow) assert.equal(x.output, 0);
    else {
      assert(finite(x.promptMs) && finite(x.generationMs));
      assert.equal(x.exhausted, r.decision === "output-limit");
    }
  }
  assert(days.size <= 1, "inconsistent calendar day");
  return { day: [...days][0], remaining: new Set(keys.keys()) };
}

function describe(rows) {
  const median = (fn) => quantile(rows.map(fn), 0.5);
  return {
    n: rows.length,
    correct: rows.filter((r) => r.success).length,
    decisions: Object.fromEntries([...group(rows, (r) => r.decision)].map(([k, xs]) => [k, xs.length])),
    inlineCatalogs: rows.filter((r) => r.inlineCatalog).length,
    hints: rows.filter((r) => r.hint).length,
    shellAdapter: rows.filter((r) => r.shellAdapter).length,
    medianFunctions: median((r) => r.functions),
    medianRequestBytes: median((r) => r.bytes),
    medianInputTokens: median((r) => r.stats.input),
    medianOutputTokens: median((r) => r.stats.output),
  };
}
export function firstReport(rows) {
  const { day, remaining } = firstProgress(rows);
  assert.equal(remaining.size, 0, "incomplete first-action replay");
  const table = (area) =>
    Object.fromEntries(
      [
        ...group(
          rows.filter((r) => r.area === area),
          arm,
        ),
      ].map(([name, all]) => [
        name,
        {
          requests: describe(all.filter((r) => !r.control)),
          controls: describe(all.filter((r) => r.control)),
        },
      ]),
    );
  return { model: spec.model, kind: spec.kind, proposals: rows.length, executed: 0, day, repository: table("repository"), phone: table("phone") };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const rows = (await readFile(process.argv[2], "utf8"))
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  console.log(JSON.stringify(firstReport(rows), null, 2));
}
