import assert from "node:assert/strict";
import test from "node:test";
import { overhead } from "./overhead-report.mjs";
import spec from "./overhead.json" with { type: "json" };

const options = { seed: 7, samples: 80 };
function trials(delta = 1) {
  const rows = [];
  const width = spec.primePairs + spec.pairsPerBlock;
  for (let block = 0; block < spec.blocks; block++) {
    const shared = { smoke: false, program: "d".repeat(64), block };
    for (let index = 0; index < width; index++) {
      const prime = index < spec.primePairs;
      const seed = spec.firstSeed + block * width + index;
      for (let position = 0; position < 2; position++) {
        const arm = spec.variant[(block + index + position) % 2];
        rows.push({
          ...shared,
          seed,
          arm,
          index,
          position,
          prime,
          snapshot: seed.toString(16).padStart(64, "0"),
          checked: arm === "trace" ? true : null,
          exact: true,
          aligned: true,
          finals: 1,
          interim: 0,
          reads: 1,
          calls: 1,
          requests: 2,
          auxiliary: 0,
          results: 1,
          timing: { setupUs: 111, projected: true, visible: 1, arrivalUs: 42, projectedUs: 48, checkedUs: 55 },
          cpu: [prime ? 900 : 45 + (arm === "trace" ? delta : 0), 40, 15],
        });
      }
    }
    for (const arm of spec.variant) rows.push({ ...shared, arm, idleUs: spec.idleSeconds * 1e6, requests: 0, cpu: [2000000, 3000000, 0] });
  }
  return rows;
}
test("process totals include all three roles and keep primes and idle windows separate", () => {
  const stats = overhead(trials(), options);
  assert.deepEqual(stats.cpuNs, { n: 100, off: 100, trace: 101, ratio: 1.01, bootstrap95: [1.01, 1.01] });
  assert.equal(stats.summary.trace.idle.medianCpuMsPerSecond, 0.5);
  assert.equal(stats.summary.trace.prime.cpuNs, 9550);
  assert.equal(stats.summary.off.requests, 200);
  assert.equal(stats.summary.off.prime.requests, 20);
  assert.equal(stats.projectedUs.ratio, 1);
  assert(stats.withinTarget && stats.upperWithinTarget);
  assert(!overhead(trials(2), options).withinTarget);
});
test("no missing clocks, duplicate snapshots, dropped runs, changed arm or short idle sample", () => {
  for (const edit of [
    (rows) => rows.pop(),
    (rows) => (rows[0].smoke = true),
    (rows) => (rows[1].program = "b".repeat(64)),
    (rows) => (rows[1].snapshot = rows[2].snapshot),
    (rows) => (rows[1].position = 0),
    (rows) => rows[3].cpu.pop(),
    (rows) => (rows[3].cpu[0] = -1),
    (rows) => (rows[4].timing.projectedUs = 12),
    (rows) => (rows.at(-1).idleUs = 2000),
  ]) {
    const rows = trials();
    edit(rows);
    assert.throws(() => overhead(rows, options));
  }
});
test("an extra call, stale result, missing trace, noisy idle or missing receipt blocks the comparison", () => {
  for (const edit of [
    (rows) => (rows[2].checked = null),
    (rows) => (rows[3].checked = true),
    (rows) => rows[0].requests++,
    (rows) => (rows[44].timing.projected = false),
    (rows) => rows[0].calls++,
    (rows) => rows[1].interim++,
    (rows) => (rows[26].exact = false),
    (rows) => rows.at(-1).requests++,
  ]) {
    const rows = trials();
    edit(rows);
    const stats = overhead(rows, options);
    assert.equal(stats.cpuNs, null);
    assert.equal(stats.projectedUs, null);
    assert.equal(stats.failures.length, 1);
    assert(!stats.withinTarget && !stats.upperWithinTarget);
  }
});
