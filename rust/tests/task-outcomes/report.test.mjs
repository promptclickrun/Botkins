import assert from "node:assert/strict";
import test from "node:test";
import { external, families, timing } from "./report.mjs";
import { development } from "./workloads.mjs";
const opts = { samples: 60, seed: 1234 };
test("the external headline excludes follow-up search and unsuccessful launches from common timing", () => {
  const rows = ["a", "b"].flatMap((harness) =>
    ["brief", "wide", "search"].map((task) => ({
      harness,
      task,
      outcome: harness === "a" && task === "wide" ? "missing-evidence" : "verified",
      elapsedMs: task === "brief" ? 711 : 2,
      bytes: 10,
      requests: 2,
      tools: 1,
      auxiliary: 0,
    })),
  );
  const report = external(rows);
  assert.deepEqual(report.commonTasks, ["brief"]);
  assert.equal(report.arms.a.overall.attempted, 2);
  assert.equal(report.arms.a.overall.extracted, 1);
  assert.equal(report.arms.b.overall.extracted, 2);
  assert.equal(report.arms.b.common.successMedian.elapsedMs, 711);
  assert.equal(report.arms.a.overall.all.requests, 4);
  assert.equal(report.search.a.extracted, 1);
});
test("all development snapshots stay paired, and unknown coverage stays unknown", () => {
  const make = (arm, f) =>
    development()
      .filter((r) => f(r.family))
      .map((r) => ({
        scenario: r.id,
        snapshot: r.snapshot,
        family: r.family,
        passed: true,
        arm,
        elapsedUs: arm === "control" ? 20 : 15,
      }));
  const s = {
    repository: ["control", "botkins"].flatMap((arm) => make(arm, (f) => f === "repository")),
    "phone-original": make("control", (f) => f !== "repository"),
    "phone-current": make("botkins", (f) => f !== "repository"),
  };
  s.repository[0].passed = false;
  const result = families(s, opts);
  assert.equal(result.repository.comparison.sourcePairs, 60);
  assert.equal(result.repository.comparison.independent, undefined);
  assert.deepEqual(result.repository.comparison.requests, { path: "scripted-link", templates: 1 });
  for (const family of ["calendar", "device"])
    assert.deepEqual(result[family].comparison.requests, { path: "phone-adapter", templates: 0 });
  assert.equal(result.repository.comparison.common, 59);
  assert.deepEqual(result.repository.comparison.gained, [s.repository[0].scenario]);
  assert.equal(result.calendar.comparison.pairedConnectorOrLinkMedianRatio.point, 0.75);
  assert.equal(result.device.byArm.botkins.proof, undefined);
  s.repository[0].snapshot = "replaced";
  assert.throws(() => families(s, opts));
});
test("timing resamples complete process blocks and keeps both denominators", () => {
  const rows = [1, 1, 1, 1.1].map((change) => ({ release: true, pairs: Array.from({ length: 100 }, () => [100, 100 * change]) }));
  const out = timing(rows);
  assert.equal(out.off, 100);
  assert.equal(out.on, 100);
  assert.deepEqual(
    out.bootstrap95.map((x) => Math.round(x * 100)),
    [100, 110],
  );
  assert.equal(out.n, 400);
  assert.throws(() => timing([{ release: true, pairs: [[100, 1]] }]));
});
