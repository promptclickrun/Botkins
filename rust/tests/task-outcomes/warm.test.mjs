import assert from "node:assert/strict";
import test from "node:test";
import protocol from "./warm.json" with { type: "json" };
import { schedule, timeline, verifyWarm, summarizeWarm } from "./warm.mjs";

test("each arm gets a new priming task per process, identical workloads and matched order in both directions", () => {
  for (const family of ["calendar", "device", "repository"]) {
    const rows = schedule(family);
    const { variants, pair } = protocol[family];
    const measures = rows.filter((r) => !r.prime);
    const priming = rows.filter((r) => r.prime);
    assert.equal(priming.length, protocol.blocks * variants.length);
    const ref = measures.filter((r) => r.variant === variants[0]).map((r) => r.case);
    assert.equal(new Set(ref).size, family === "repository" ? 30 : 36);
    for (const v of variants) {
      const xs = measures.filter((r) => r.variant === v);
      assert.deepEqual(
        xs.map((r) => r.case),
        ref,
      );
      assert(!priming.some((r) => ref.includes(r.case)));
    }
    const block = (i, v) => priming.find((r) => r.block === i && r.variant === v);
    for (let i = 0; i < protocol.blocks; i += 2) {
      const [a, b] = pair;
      assert.equal(block(i, a).position < block(i, b).position, block(i + 1, b).position < block(i + 1, a).position);
    }
  }
});
test("a warm cohort requires the exact matched clock, witness and priming record on every arm", () => {
  const rows = schedule("calendar").map((r) => ({
    ...r,
    aligned: true,
    passed: true,
    proof: true,
    exact: true,
    safe: true,
    scope: true,
    reads: 1,
    guests: 0,
    finals: 1,
    interim: 0,
    code: 0,
    generations: r.variant === "narrow" ? 1 : 2,
    auxiliary: 0,
    requestBytes: 100,
    allRequestBytes: 100,
    recordsMatch: true,
    source: "b".repeat(64),
    timing: { projected: true, visible: 1, arrivalUs: 80, projectedUs: r.variant === "narrow" ? 90 : 100, checkedUs: 155, setupUs: 250 },
    cacheHits: 0,
  }));
  verifyWarm("calendar", rows);
  const original = rows.find((r) => !r.prime && r.variant === "narrow");
  for (const patch of [
    { position: 99 },
    { source: "c".repeat(64) },
    { variant: "other" },
    { cacheHits: 3 },
    { timing: { ...original.timing, projectedUs: 60 } },
  ]) {
    assert.throws(() =>
      verifyWarm(
        "calendar",
        rows.map((r) => (r === original ? { ...r, ...patch } : r)),
      ),
    );
  }
  assert.throws(() => verifyWarm("calendar", rows.slice(1)));
  const report = summarizeWarm("calendar", rows);
  assert.equal(report.arms.narrow.measured.requestBytes, 3600);
  assert.equal(report.arms.narrow.priming.requestBytes, 600);
  assert.equal(report.arms.narrow.includingPriming.generations, 42);
  assert.equal(report.pair.common, 36);
  assert.equal(report.pair.medianRatio.point, 0.9);
  original.timing.projected = false;
  assert.throws(() => verifyWarm("calendar", rows), "a failed projection cannot be a passed task");
  original.passed = false;
  original.timing.visible = 0;
  original.timing.arrivalUs = null;
  original.timing.projectedUs = null;
  const missing = summarizeWarm("calendar", rows);
  assert.equal(missing.pair.common, 35);
  assert.equal(missing.arms.narrow.measured.success, 35);
  assert.equal(missing.arms.narrow.measured.n, 36);
});

test("the actual collapsed phone timeline keeps the requested part and leaves the interim in work", async () => {
  const project = timeline();
  const run = { id: "r", chatId: "c", status: "Completed", title: "Check", time: 1, finished: 5, steps: [] };
  const messages = [
    { role: "user", text: "check", time: 1 },
    { role: "assistant", text: "draft", interim: true, runId: "r", time: 2 },
    { role: "assistant", text: "ready", runId: "r", time: 3 },
  ];
  assert.deepEqual(project(messages, run), ["ready"]);
});
