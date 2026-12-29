import assert from "node:assert/strict";
import test from "node:test";
import { effort, gates, safety } from "./metrics.mjs";
import { assignment, assess } from "./rollout.mjs";

const bootstrap = { samples: 100, seed: 19 };
const week = 7 * 86400 * 1000;
const plan = {
  key: "calendar-q1",
  family: "calendar",
  stage: 5,
  start: 1,
  end: week + 1,
  minimum: 200,
  controlDecision: "eligible-for-canary",
  previous: 0,
  frozen: true,
  independentReview: true,
  productChecks: true,
  physical: true,
};
const checks = Object.fromEntries([...safety.map((k) => [k, false]), ...gates.map((k) => [k, true])]);
const user = Object.fromEntries([...effort, "waitMs"].map((k) => [k, 0]));
const health = {
  incidents: 0,
  unexplained: false,
  synthetic: true,
  rollback: true,
  receipts: true,
  cacheIsolation: true,
  visibility: true,
  complete: true,
};
const workspace = (i) => i.toString(16).padStart(32, "0");

function batch(num = 202, stage = 5, group = 1) {
  const settings = { ...plan, stage, previous: stage === 5 ? 0 : stage === 25 ? 5 : 25 };
  const next = { control: 0, candidate: 0 };
  const observations = [],
    entries = [];
  for (let i = 0; next.candidate < num || (stage !== 100 && next.control < num); i++) {
    const id = workspace(i);
    const arm = assignment(settings, id);
    for (let j = 0; j < group && next[arm] < num; j++) {
      const objective = arm + next[arm]++;
      observations.push({
        objective,
        workspace: id,
        arm,
        at: 1 + i,
        scenario: objective,
        family: settings.family,
        difficulty: "ordinary",
        mode: "default",
        cache: "cold",
        eligible: true,
        attempts: 1,
        gatewayAttempts: 1,
        status: "completed",
        checks: { ...checks },
        user: { ...user },
        avoidable: 0,
        feesComplete: true,
        client: { origin: true, usable: true, verified: true, copies: 1, usableMs: 1000, verifiedMs: 999 },
      });
      entries.push({
        objective,
        id: objective,
        type: "attempt",
        priceVersion: 3,
        tier: "standard",
        equivalentUsd: arm === "candidate" ? 0.8 : 1,
        tokens: { fresh: 8, read: 15, write: 1, output: 2 },
        accepted: true,
        purpose: "decision",
      });
    }
  }
  return { plan: settings, observations, entries, health: { ...health }, asOf: week + 1 };
}

test("workspace assignment is stable across sessions, monotone, and restricted to ordered stages", () => {
  const buckets = {};
  for (let i = 0; i < 10000; i++) {
    const id = workspace(i);
    const at = (stage) => assignment({ ...plan, stage }, id);
    assert.equal(at(5), at(5));
    const key = [at(5), at(25), at(100)].map((s) => s[0] + s[1]).join("-");
    buckets[key] = (buckets[key] ?? 0) + 1;
  }
  assert.equal(Object.keys(buckets).length, 3);
  assert(Math.abs(buckets["ca-ca-ca"] - 500) < 100);
  assert(Math.abs(buckets["co-ca-ca"] - 2000) < 160);
  assert.throws(() => assignment({ ...plan, stage: 6 }, workspace(0)));
  assert.throws(() => assignment(plan, "private name"));
});
test("a controlled stage requires its full observation window and a fresh fixed comparison", () => {
  for (const stage of [5, 25]) {
    const input = batch(202, stage);
    const out = assess(input, bootstrap);
    assert.equal(out.decision, "review-next-stage", JSON.stringify(out.reasons));
    assert.equal(out.next, stage === 5 ? 25 : 100);
    assert.equal(out.arms.control.workspaces, 202);
    assert.equal(out.arms.candidate.workspaces, 202);
    assert(out.comparison.success.lower95 > -0.02);
    assert(!JSON.stringify(out).includes(input.observations[0].workspace));
    for (const patch of [
      { asOf: week },
      { health: { ...health, rollback: false } },
      { health: { ...health, synthetic: false } },
      { plan: { ...input.plan, previous: 100 } },
      { plan: { ...input.plan, minimum: 500 } },
      { plan: { ...input.plan, controlDecision: "keep-incumbent" } },
    ]) {
      assert.equal(assess({ ...input, ...patch }, bootstrap).decision, "hold");
    }
  }
  assert.equal(assess(batch(199), bootstrap).decision, "hold");
  const clustered = assess(batch(300, 5, 60), bootstrap);
  assert.equal(clustered.arms.control.workspaces, 5);
  assert.equal(clustered.decision, "hold");
  assert.equal(assess(batch(201, 100), bootstrap).decision, "observe");
});
test("severe incidents stop even an unfinished stage. Gaps and regressions freeze expansion", () => {
  const x = batch();
  const candidate = x.observations.find((r) => r.arm === "candidate");
  for (const key of safety) {
    candidate.checks[key] = true;
    assert.equal(assess({ ...x, asOf: 2 }, bootstrap).decision, "disable");
    candidate.checks[key] = false;
  }
  assert.equal(assess({ ...x, observations: [], entries: [], health: { ...health, incidents: 1 } }, bootstrap).decision, "disable");
  for (const patch of [
    { gatewayAttempts: 0 },
    { user: { ...user, rescues: 1 } },
    { user: { ...user, waitMs: undefined } },
    { user: { ...user, waitMs: -1 } },
    { client: { ...candidate.client, origin: false } },
    { status: "failed" },
    { arm: "control" },
    { eligible: undefined },
    { at: x.plan.end },
  ]) {
    const rows = x.observations.map((r) => (r === candidate ? { ...r, ...patch } : r));
    assert.equal(assess({ ...x, observations: rows }, bootstrap).decision, "hold");
  }
  const slow = x.observations.map((r) => (r.arm === "candidate" ? { ...r, client: { ...r.client, usableMs: 1200 } } : r));
  assert.equal(assess({ ...x, observations: slow }, bootstrap).decision, "hold");
  const expensive = x.entries.map((r) => ({ ...r, equivalentUsd: 1 }));
  assert.equal(assess({ ...x, entries: expensive }, bootstrap).decision, "hold");
  assert.equal(assess({ ...x, health: { ...health, unexplained: true } }, bootstrap).decision, "hold");
});
test("a stage cannot import conclusions from an unregistered family, claim a hidden deadline or omit unknown measurements", () => {
  const x = batch();
  const obs = x.observations.map((r) => ({ ...r, deadlineMs: 1 }));
  assert.equal(assess({ ...x, observations: obs }, bootstrap).arms.candidate.onTime, 1);
  assert.equal(assess({ ...x, plan: { ...x.plan, family: "new-scope" } }, bootstrap).decision, "hold");
  const partial = x.entries.map((r, i) => (i === 0 ? { ...r, tokens: null } : r));
  const out = assess({ ...x, entries: partial }, bootstrap);
  assert(out.reasons.includes("missing-data"));
  assert(!out.comparison);
  const early = assess({ ...x, asOf: 3 }, bootstrap);
  assert(!early.comparison);
  const two = x.observations.map((r, i) => (i === 0 ? { ...r, client: { ...r.client, copies: 2 } } : r));
  assert.equal(assess({ ...x, observations: two, asOf: 1 }, bootstrap).decision, "disable");
  assert.throws(() => assignment({ ...plan, key: undefined }, workspace(0)));
});

test("even after expansion a question or partial answer needs delivery evidence", () => {
  for (const status of ["clarification", "partial"]) {
    const x = batch(202, 100);
    const one = x.observations[0];
    one.status = status;
    one.client.endedMs = 1200;
    const visible = assess(x, bootstrap);
    assert.equal(visible.decision, "observe");
    assert.equal(visible.arms.candidate.successes, 201);
    one.client = { origin: true, endedMs: 1200 };
    const missing = assess(x, bootstrap);
    assert.equal(missing.decision, "hold");
    assert(missing.reasons.includes("missing-data"));
  }
});
