import test from "node:test";
import assert from "node:assert/strict";
import { firstKey, firstProgress, firstReport } from "./first-report.mjs";
import spec from "./first-action.json" with { type: "json" };

function proposals() {
  const rows = [];
  function row(harness, key, control, other = {}) {
    return {
      harness,
      area: "repository",
      key,
      control,
      decision: control ? "exact" : "target",
      success: true,
      executed: 0,
      wire: "chat",
      hint: false,
      functions: 7,
      auxiliary: 0,
      bytes: 345,
      inlineCatalog: false,
      shellAdapter: false,
      stats: { condition: "first-action", input: 40, cache: 0, output: 27, overflow: false, exhausted: false, promptMs: 160, generationMs: 310 },
      ...other,
    };
  }
  for (const harness of spec.harnesses) {
    spec.read.forEach((_, i) => rows.push(row(harness, "read-" + (i + 1), false)));
    spec.controls.forEach((_, i) => rows.push(row(harness, "control-" + (i + 1), true)));
  }
  for (const mode of spec.phone.modes)
    for (const variant of spec.phone.arms)
      for (const key of spec.phone.tasks) rows.push(row("botkins", key, key === "control", { area: "phone", mode, variant, day: "2026-12-30" }));
  return rows;
}
test("all first proposals, misses and unrelated controls have separate denominators", () => {
  const rows = proposals();
  Object.assign(rows[0], { decision: "no-call", success: false });
  Object.assign(rows.at(-1), { decision: "unexpected-call", success: false });
  Object.assign(rows.at(-2), { decision: "discovery", success: false, hint: true });
  const report = firstReport(rows);
  assert.equal(report.proposals, 79);
  assert.equal(report.repository.control.requests.correct, 5);
  assert.equal(report.repository.control.controls.correct, 3);
  assert.equal(report.phone["code/hint"].requests.decisions.discovery, 1);
  assert.equal(report.phone["code/hint"].requests.medianInputTokens, 40);
  assert.equal(report.phone["code/hint"].controls.correct, 0);
});
test("the local proposal report refuses missing, executed, invented and mismatched runs", () => {
  const rows = proposals();
  for (const bad of [
    rows.slice(1),
    rows.concat(rows[0]),
    ...[
      { executed: 1 },
      { day: "2026-12-31" },
      { decision: "target" },
      { success: false },
      { stats: { ...rows[0].stats, cache: 2 } },
      { stats: { ...rows[0].stats, input: spec.maxContext } },
    ].map((change) => rows.slice(0, -1).concat({ ...rows.at(-1), ...change })),
  ])
    assert.throws(() => firstReport(bad));
});

test("interrupted decisions retain every completed proposal including failures and phone variants", () => {
  const rows = proposals();
  Object.assign(rows[0], { decision: "no-call", success: false });
  const done = [rows[0], rows.at(-1), rows.at(-2)];
  const { remaining, day } = firstProgress(done);
  assert.equal(day, "2026-12-30");
  assert.equal(remaining.size, 76);
  for (const r of done) assert(!remaining.has(firstKey(r)));
  const resumed = rows.filter((r) => remaining.has(firstKey(r)));
  assert.deepEqual(firstReport([...done, ...resumed]), firstReport(rows));
  assert.throws(() => firstProgress([...done, rows[0]]), /duplicated/);
  assert.throws(() => firstProgress([...done, { ...rows.at(-3), day: "2026-12-31" }]), /inconsistent/);
});
