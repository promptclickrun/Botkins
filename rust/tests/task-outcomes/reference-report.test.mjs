import test from "node:test";
import assert from "node:assert/strict";
import { summarizeVolume, validateSample, pricePairs } from "./reference-report.mjs";
import { createMeter } from "./reference.mjs";

function row(task, ok = true) {
  const meter = createMeter((s) => Buffer.from(s));
  const input = { messages: [{ role: "user", content: "x".repeat(1100) }] };
  meter.request(input, true, { text: "hello" });
  meter.request(input, true, { text: "world" });
  meter.request(input, false, { text: "title" });
  return { volume: meter.record(), task, passed: ok, generations: 2, auxiliary: 1 };
}
test("eligible misses, blocked outcomes and helper work remain in all-attempt totals", () => {
  const one = row("empty"),
    fail = row("morning", false),
    block = row("unavailable");
  const sums = summarizeVolume("agenda", [one, fail, block]);
  assert.deepEqual([sums.n, sums.eligible, sums.verified, sums.handled], [3, 2, 1, 1]);
  assert.equal(sums.attempts, 9);
  assert.equal(sums.auxiliary, 3);
  assert.equal(sums.cached, 3 * 1024);
  assert.equal(sums.output, 45);
  assert.equal(sums.prefix.perSuccessUSD, sums.prefix.modeledUSD);
  assert.equal(sums.prefix.eligiblePerSuccessUSD, summarizeVolume("agenda", [one, fail]).prefix.perSuccessUSD);
  assert.equal(sums.perMillion, 1e6 / (sums.input + sums.output));
  assert(sums.prefix.perDollar > sums.full.perDollar);
});
test("a successful clarification, a script-only probe or zero correct results cannot earn a unit cost", () => {
  for (const [probe, sample] of [
    ["home", row("ambiguous")],
    ["discovery", row("agenda")],
    ["agenda", row("busy", false)],
  ]) {
    const totals = summarizeVolume(probe, [sample]);
    assert.equal(totals.verified, 0);
    assert.equal(totals.full.perSuccessUSD, null);
    assert.equal(totals.prefix.perSuccessUSD, null);
    assert(totals.full.modeledUSD > 0);
  }
});
test("a dated comparison cannot silently drop an arm, repeat a cell or change its day", () => {
  const sample = ["original", "baseline", "search", "hint", "both"].flatMap((variant) =>
    ["default", "code"].flatMap((mode) =>
      ["agenda", "localized", "correction", "control"].map((task) => ({
        task,
        mode,
        variant,
        repeat: 0,
        day: "2026-12-30",
        passed: true,
        aligned: true,
      })),
    ),
  );
  validateSample("discovery", sample);
  for (const change of [
    { day: "2026-12-31" },
    { task: "localized" },
    { mode: "unknown" },
    { variant: "missing" },
    { repeat: 1 },
    { passed: undefined },
  ]) {
    assert.throws(() => validateSample("discovery", [{ ...sample[0], ...change }, ...sample.slice(1)]));
  }
  assert.throws(() => validateSample("discovery", sample.slice(1)));
});

test("unit price ratios resample whole scenarios, charge blocked attempts and refuse duplicate cells", () => {
  const both = ["empty", "unavailable"].flatMap((task) =>
    ["default", "code"].flatMap((mode) =>
      ["original", "narrow"].map((variant) => {
        const test = { ...row(task), variant, mode };
        if (variant === "narrow" && task === "unavailable") test.volume[2].sent += 1000;
        return test;
      }),
    ),
  );
  const options = { samples: 100, seed: 33 };
  const result = pricePairs("agenda", both, "original", "narrow", options);
  const total = (arm) =>
    summarizeVolume(
      "agenda",
      both.filter((r) => r.variant === arm),
    );
  assert.equal(result.incremental, null);
  assert.equal(result.clusters, 2);
  assert.equal(result.pairs, 4);
  for (const kind of ["full", "prefix"]) {
    const expected = total("narrow")[kind].perSuccessUSD / total("original")[kind].perSuccessUSD;
    assert(Math.abs(result[kind].point - expected) < 1e-10);
    assert(result[kind].point > 1);
    assert.equal(result[kind].lower, result[kind].upper);
  }
  assert.throws(() => pricePairs("agenda", [...both, both[0]], "original", "narrow", options), /unmatched/);
  for (const r of both.filter((r) => r.variant === "original")) r.passed = false;
  const missing = pricePairs("agenda", both, "original", "narrow", options);
  assert.deepEqual(missing.full, { point: null, lower: null, upper: null });
  // The two extra successes cost 2,000 more fresh units on *blocked*
  // objectives. A ratio is undefined here, but an increment is measurable.
  assert.equal(missing.incremental.additionalSuccesses, 2);
  for (const key of ["full", "prefix"]) {
    assert(Math.abs(missing.incremental[key] - 0.008) < 1e-10);
  }
  assert.equal(missing.prefix.point, null);
});

test("the primary cross-harness price comparison excludes targeted search and groups common source templates", () => {
  const sample = ["irregular", "references", "search", "brief", "throttle"].flatMap((task) =>
    ["control", "pi"].flatMap((harness) =>
      [0, 1, 2].map((repeat) => {
        const test = { ...row(task), harness, repeat, outcome: "verified" };
        if (task === "search" && harness === "control") test.volume[0].sent += 2000;
        return test;
      }),
    ),
  );
  const result = pricePairs("rivals", sample, "control", "pi", { samples: 100, seed: 21 });
  assert.equal(result.clusters, 2);
  assert.equal(result.pairs, 12);
  assert.deepEqual(result.full, { point: 1, lower: 1, upper: 1 });
});
