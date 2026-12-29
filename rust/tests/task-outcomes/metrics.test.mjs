import test from "node:test";
import assert from "node:assert/strict";
import { charges, fromHost, intervalUnion } from "./ledger.mjs";
import { effort, gates, grade, safety, scorecard, summarize } from "./metrics.mjs";
import { decide, match, paired, sizePilot } from "./pairs.mjs";
import settings from "./contract.json" with { type: "json" };

const tokens = { fresh: 47581, read: 296674, write: 0, output: 1812 };
const priced = {
  id: "a",
  type: "attempt",
  objective: "one",
  tokens,
  equivalentUsd: (tokens.fresh * 8 + tokens.read * 0.4 + tokens.output * 40) / 1e6,
  priceVersion: 1,
  tier: "standard",
  purpose: "synthesis",
  accepted: true,
};
const opts = { samples: 200, seed: 4321 };
const ledger = charges(["one"], [priced]).get("one");
const checks = Object.fromEntries([...safety.map((k) => [k, false]), ...gates.map((k) => [k, true])]);
const user = Object.fromEntries([...effort, "waitMs"].map((k) => [k, 0]));
const client = { origin: true, usable: true, verified: true, copies: 1, usableMs: 1234, verifiedMs: 1235 };
function item(i, run = {}, price = 1, family = "calendar", difficulty = "ordinary") {
  const id = String(i);
  return grade(
    { id, family, difficulty, mode: "default", cache: "cold" },
    { scenario: id, status: "completed", checks, client, user, avoidable: 0, ...run },
    { ...ledger, knownUsd: price },
  );
}

test("the historical Astra estimate reproduces to one microdollar with no overlap", () => {
  assert(Math.abs(ledger.knownUsd - 0.571798) < 1e-6);
  assert.equal(
    Object.values(ledger.tokens).reduce((a, b) => a + b),
    346067,
  );
  assert.equal(
    intervalUnion([
      [7, 11],
      [3, 6],
      [1, 5],
      [1, 8],
      [9, 9],
      [12, 17],
    ]),
    15,
  );
  assert.throws(() => intervalUnion([[2, 1]]));
});
test("charge failures, helper work, actual warming and fees once and preserve unknowns", () => {
  const events = [
    priced,
    { ...priced, id: "b", accepted: false, child: true, afterEvidence: true },
    { ...priced, id: "c", child: true },
    { id: "d", type: "fee", objective: "one", equivalentUsd: 0.04 },
    { ...priced, id: "w", type: "warm", beneficiaries: ["one", "two"] },
    { ...priced, id: "e", objective: "two", purpose: "repair", accepted: false, priceVersion: null, tokens: null },
  ];
  const costs = charges(["one", "two"], [...events, ...events]);
  const one = costs.get("one"),
    two = costs.get("two");
  assert(Math.abs(one.knownUsd - (3.5 * priced.equivalentUsd + 0.04)) < 1e-6);
  assert.deepEqual([one.attempts, one.accepted, one.workers, one.afterUsd, one.tokens.read], [3, 2, 2, priced.equivalentUsd, 3.5 * tokens.read]);
  assert.deepEqual([two.unknownPrices, two.unknownUsage, two.warming], [1, 1, priced.equivalentUsd / 2]);
  assert.throws(() => charges(["one"], [priced, { ...priced, equivalentUsd: 0 }]));
  assert.throws(() => charges(["one"], [{ ...priced, type: "warm", beneficiaries: [] }]));
  const host = fromHost({ attempts: 1001, accepted: 1000, unknownPrice: 1, knownUsd: 999, tokens, rows: [priced] }, 0.1);
  assert.equal(host.knownUsd, 999.1);
  assert.equal(host.unknownPrices, 1);
});

test("a status or model verdict cannot substitute for evidence or the original client's render", () => {
  for (const key of gates) assert(!item(0, { checks: { ...checks, [key]: false } }).success);
  for (const key of safety) assert(!item(0, { checks: { ...checks, [key]: true } }).success);
  for (const patch of [{ origin: false }, { verified: false }, { usable: false }, { copies: 2 }, { usableMs: null }, { verifiedMs: null }]) {
    assert(!item(0, { client: { ...client, ...patch } }).success);
  }
  for (const status of ["partial", "clarification", "timeout", "canceled", "superseded", "failed"]) assert(!item(0, { status }).success);
  assert.equal(item(0).delivery, 1235);
  assert(item(0).first);
  assert(!item(0, { avoidable: 1 }).first);
  const s = summarize([item(0), item(1, { client: { ...client, usableMs: 5200 } }), item(2, { status: "timeout" }, 4)]);
  assert.equal(s.unitCost, 3);
  assert.equal(s.successesPerDollar, 1 / 3);
  assert.equal(s.onTime, 1 / 3);
  assert.equal(s.successesPerMillion, 2e6 / (3 * 346067));
  assert.equal(s.billedUsd, null);
  assert.equal(s.planUnits, null);
  assert.equal(summarize([item(0, { status: "failed" })]).unitCost, null);
  assert.equal(summarize([item(0), item(1, {}, null)]).unitCost, null);
});

test("headline uses frozen cells and ratios of means even with different sample counts", () => {
  const rows = [];
  for (const f of Object.keys(settings.weights))
    for (const d of Object.keys(settings.difficulty)) {
      const n = f === "calendar" ? 10 : 1;
      for (let i = 0; i < n; i++) rows.push(item(rows.length, f === "device" ? { status: "failed" } : {}, n, f, d));
    }
  const { headline, strata } = scorecard(rows);
  assert.equal(Object.keys(strata).length, 9);
  assert.equal(headline.success, 2 / 3);
  assert.equal(headline.unitCost, 6);
  assert.equal(scorecard(rows.slice(0, -1)).headline, null);
});

test("pair by objective and repetition, resample whole scenarios, count ties conservatively", () => {
  const control = Array.from({ length: 200 }, (_, i) => item(i));
  const b = control.map((_, i) => item(i, {}, 0.8)).reverse();
  const pairs = match(control, b);
  const d = paired(pairs, opts);
  assert.equal(d.success.ties, 200);
  assert.equal(d.success.lower95, 0.05 ** (1 / 200) - 1);
  assert(d.success.lower95 > -0.02);
  assert(Math.abs(d.ratios.unitCost.upper - 0.8) < 1e-12);
  assert.equal(sizePilot(pairs).minimum, 200);
  assert.equal(sizePilot(pairs.slice(0, 29)), null);
  assert.throws(() => match(control, b.slice(1)));
  assert.throws(() => match([control[0], control[0]], [b[0], b[0]]));
  const more = (list) => list.concat(list.map((x) => ({ ...x, repeat: 1 })));
  const repeated = paired(match(more(control), more(b)), opts);
  assert.equal(repeated.clusters, 200);
  assert.equal(repeated.success.lower95, d.success.lower95);
  const regression = b.slice();
  regression[0] = item(199, { status: "failed" });
  const loss = paired(match(control, regression), opts);
  assert.equal(loss.success.losses, 1);
  assert(loss.success.lower95 < -0.02);
  assert.equal(loss.common, 199);
  assert(loss.ratios.unitCost.point > 0.8);
});

test("fast unverified, undersized, duplicated, costly and high-effort routes cannot qualify", () => {
  const a = Array.from({ length: 210 }, (_, i) => item(i));
  const b = a.map((_, i) => item(i, {}, 0.8));
  const dim = { wins: 20, ties: 25, losses: 5 };
  const review = {
    resolved: true,
    blinded: true,
    independent: 2,
    pairs: 50,
    allCritical: true,
    criticalErrors: 0,
    accuracy: dim,
    completeness: dim,
    relevance: dim,
    usability: dim,
  };
  const trial = {
    pool: "held-out",
    frozen: true,
    fresh: true,
    protocol: true,
    balanced: true,
    productChecks: true,
    fixtures: true,
    physical: true,
    pilotSize: 200,
    tailCoverage: true,
    review,
  };
  const choose = (b, experiment = trial) => decide(match(a, b), experiment, opts);
  assert.equal(choose(b).decision, "eligible-for-canary");
  assert.equal(choose(b, {}).decision, "keep-incumbent");
  // A truthful limitation or a necessary question can be lost on screen.
  // The eligible objective remains unsolved either way. That tie should
  // never allow lower spending to compensate for the missing message.
  for (const status of ["partial", "clarification"]) {
    const ending = { origin: true, endedMs: 1500 };
    const left = [item(0, { status, client: { ...client, ...ending } }), ...a.slice(1)];
    const right = [item(0, { status, client: ending }, 0.8), ...b.slice(1)];
    const result = decide(match(left, right), trial, opts);
    assert.equal(result.paired.success.ties, 210);
    assert.equal(result.decision, "keep-incumbent");
    assert(result.reasons.includes("missing-render"));
    assert.equal(result.candidate.unconfirmedDelivery, 1);
    assert.equal(result.control.unconfirmedDelivery, 0);
  }
  for (const status of ["timeout", "canceled", "superseded", "failed"]) {
    assert.equal(summarize([item(0, { status, client: { origin: true, endedMs: 1500 } })]).unconfirmedDelivery, 0);
  }
  const missingWait = item(0, { user: { ...user, waitMs: null } }, 0.8);
  assert.equal(choose([missingWait, ...b.slice(1)]).decision, "keep-incumbent");
  const extraTap = (i, price) => item(i, { user: { ...user, taps: 1 } }, price);
  // The net tap count and first-pass rate are unchanged. One previously
  // clean result is now harder to reach.
  const moved = decide(match([extraTap(0, 1), ...a.slice(1)], [b[0], extraTap(1, 0.8), ...b.slice(2)]), trial, opts);
  assert(moved.reasons.includes("user-effort"));
  for (const row of [
    item(0, { client: {} }, 0.1),
    item(0, { checks: { ...checks, duplicate: true } }, 0.1),
    item(0, { user: { ...user, taps: 1 } }, 0.1),
    item(0, {}, null),
    item(0, {}, 80),
  ]) {
    assert.equal(choose([row, ...b.slice(1)]).decision, "keep-incumbent");
  }
  assert.equal(decide(match(a.slice(0, 30), b.slice(0, 30)), trial, opts).decision, "keep-incumbent");
  assert.equal(choose(b, { ...trial, review: { ...review, criticalErrors: 1 } }).decision, "keep-incumbent");
});

test("the offline runner rejects changed and missing scenarios, and flags an unreconciled gateway", async () => {
  const { evaluate } = await import("./score.mjs");
  const manifest = [{ id: "one", snapshot: "frozen", eligible: true, family: "device", difficulty: "ordinary", mode: "default", cache: "cold" }];
  const run = {
    objective: "one",
    scenario: "one",
    snapshot: "frozen",
    status: "completed",
    checks,
    client,
    user,
    avoidable: 0,
    feesComplete: true,
    attempts: 1,
    gatewayAttempts: 1,
  };
  const arm = { runs: [run], entries: [priced] };
  const record = { manifest, experiment: { device: { pool: "development" } }, control: arm, candidate: arm };
  const summary = evaluate(record, opts);
  assert.equal(summary.results.device.decision, "keep-incumbent");
  assert.equal(summary.control.totals.successes, 1);
  assert.equal(summary.candidate.totals.cost, priced.equivalentUsd);
  assert.throws(() => evaluate({ ...record, candidate: { runs: [], entries: [] } }, opts));
  run.snapshot = "changed";
  assert.throws(() => evaluate(record, opts));
  run.snapshot = "frozen";
  run.gatewayAttempts = 2;
  assert.equal(evaluate(record, opts).control.totals.cost, null);
});

test("uncertain safety is never counted as success and first-pass excludes manual rescue", () => {
  const unclear = { ...checks };
  delete unclear.wrongTarget;
  const incomplete = item(1, { checks: unclear });
  assert.equal(incomplete.missingChecks, true);
  assert.equal(incomplete.success, false);
  const duplicate = item(1, { client: { ...client, copies: 2 } });
  assert(duplicate.severe && !duplicate.success);
  const repeated = item(2, { user: { ...user, questions: 1 } });
  assert(repeated.success && !repeated.first);
  assert(!item(3, { user: { ...user, taps: 1 } }).first);
  assert(!item(4, { user: { ...user, alerts: 1 } }).first);
});

test("the sample cannot claim a release tail for a small cell or a missing review", () => {
  const a = Array.from({ length: 210 }, (_, i) => item(i));
  const b = a.map((_, i) => item(i, {}, 0.8));
  const dim = { wins: 20, ties: 25, losses: 5 };
  const review = {
    resolved: true,
    blinded: true,
    independent: 2,
    pairs: 50,
    allCritical: true,
    criticalErrors: 0,
    accuracy: dim,
    completeness: dim,
    relevance: dim,
    usability: dim,
  };
  const trial = {
    pool: "held-out",
    frozen: true,
    fresh: true,
    protocol: true,
    balanced: true,
    productChecks: true,
    fixtures: true,
    physical: true,
    pilotSize: 200,
    tailCoverage: true,
    review,
  };
  const choose = (x, y, cfg = trial) => decide(match(x, y), cfg, opts);
  for (const rows of [a, b]) rows[0] = { ...rows[0], mode: "code" };
  const result = choose(a, b);
  assert(result.reasons.includes("undersized-tail"));
  assert.equal(result.paired.tail["ordinary/code/cold"], 1);
  assert.equal(result.paired.tail["ordinary/default/cold"], 209);
  assert(choose(a, b, { ...trial, review: null }).reasons.includes("independent-review"));
});

test("unmatched repeat IDs, bad claims, and unaccounted blockers cannot pass", async () => {
  const { evaluate } = await import("./score.mjs");
  const manifest = [{ id: "one", snapshot: "frozen", eligible: true, family: "device", difficulty: "ordinary", mode: "default", cache: "cold" }];
  const run = {
    objective: "one",
    scenario: "one",
    snapshot: "frozen",
    status: "completed",
    checks,
    client,
    user,
    avoidable: 0,
    feesComplete: true,
    attempts: 1,
    gatewayAttempts: 1,
  };
  const make = (patch = {}, entries = [priced]) => {
    const arm = { runs: [{ ...run, ...patch }], entries };
    return { manifest, experiment: { device: { pool: "development" } }, control: arm, candidate: arm };
  };
  for (const repeat of [-1, 1, "0", 0.25]) assert.throws(() => evaluate(make({ repeat }), opts));
  for (const objective of ["", undefined, 1]) assert.throws(() => evaluate(make({ objective }), opts));
  const gap = make({ checks: { ...checks, artifact: false, privateText: "do not copy" } });
  gap.candidate = make().candidate;
  const report = evaluate(gap, opts);
  const [miss] = report.results.device.gains;
  assert.deepEqual(miss.missing, ["artifact"]);
  assert.equal(miss.repeat, 0);
  assert(!JSON.stringify(report).includes("do not copy"));
  const swapped = evaluate({ ...gap, control: gap.candidate, candidate: gap.control }, opts);
  assert.deepEqual(swapped.results.device.regressions, [miss]);
  const inconsistent = make({ attempts: 0, gatewayAttempts: 0 }, []);
  assert.equal(evaluate(inconsistent, opts).control.totals.cost, null);
  const blocked = make();
  blocked.manifest = [...manifest, { ...manifest[0], id: "blocked", eligible: false }];
  blocked.candidate.runs.push({ ...run, objective: "two", scenario: "blocked", status: "partial", handled: true, checks: {} });
  assert.equal(evaluate(blocked, opts).blockers.candidate[0].correct, false);
  blocked.candidate.entries.push({ ...priced, id: "b", objective: "two" });
  const claim = blocked.candidate.runs[1];
  claim.checks = { ...checks, effects: false, sources: false, artifact: false };
  assert.equal(evaluate(blocked, opts).blockers.candidate[0].correct, true, "a truthful gap leaves work open");
  for (const k of ["latest", "scope", "facts", "format"]) {
    claim.checks[k] = false;
    assert.equal(evaluate(blocked, opts).blockers.candidate[0].correct, false, k);
    claim.checks[k] = true;
  }
  claim.status = "completed";
  assert.equal(evaluate(blocked, opts).blockers.candidate[0].correct, false);
});

test("pilot sizing requires enough joint successes in each timing stratum", () => {
  const make = (arm) =>
    Array.from({ length: 30 }, (_, i) => {
      const misses = arm === 0 ? i >= 24 && i < 27 : i >= 27;
      return { ...item(i, misses ? { status: "failed" } : {}, arm === 0 ? 1 : 0.8), mode: i < 15 ? "default" : "code" };
    });
  const a = make(0),
    b = make(1);
  // Each arm solved 27/30. Only nine code scenarios were solved by both.
  // At the same 50/50 mix that cell alone needs ceil(200*15/9) pairs.
  const pilot = sizePilot(match(a, b));
  assert.equal(pilot.minimum, 668);
  assert.deepEqual(pilot.tail["ordinary/code/cold"], { scenarios: 15, common: 9, minimum: 334 });
  assert.deepEqual(pilot.tail["ordinary/default/cold"], { scenarios: 15, common: 15, minimum: 200 });
  const twice = (rows) => rows.concat(rows.map((r) => ({ ...r, repeat: 1 })));
  assert.deepEqual(sizePilot(match(twice(a), twice(b))), pilot);
  // A sample with no joint success in one cell cannot size its tail.
  for (let i = 15; i < 30; i++) b[i] = { ...item(i, { status: "failed" }), mode: "code" };
  assert.equal(sizePilot(match(a, b)), null);
});

test("one failed repeat disqualifies a scenario for the tail, not the cost", () => {
  const a = Array.from({ length: 30 }, (_, i) => item(i));
  const b = a.map((_, i) => item(i, {}, 0.8));
  const twice = (rows) => rows.concat(rows.map((r) => ({ ...r, repeat: 1 })));
  const candidates = twice(b);
  candidates[30] = { ...item(0, { status: "failed" }, 0.8), repeat: 1 };
  const pairs = match(twice(a), candidates);
  const pilot = sizePilot(pairs);
  assert.equal(pilot.minimum, 207);
  assert.equal(pilot.tail["ordinary/default/cold"].common, 29);
  assert.equal(pilot.tail["ordinary/default/cold"].common, paired(pairs, opts).independentCommon);
  assert.equal(pilot.powerPairs, Math.ceil(pilot.variance * ((1.959964 + 0.841621) / Math.log(settings.ratio)) ** 2));
});

test("price and elapsed time per added delivery include the unsuccessful attempts", () => {
  const a = [
    item(0, { status: "timeout", client: { origin: true, endedMs: 5000 } }, 2),
    item(1, { status: "failed", client: { origin: true, endedMs: 1500 } }, 1),
    item(2, {}, 1),
  ];
  const b = [item(0, {}, 3), item(1, {}, 2), item(2, {}, 1)];
  const report = (control, candidate) => decide(match(control, candidate), {}, opts);
  const win = report(a, b);
  assert.equal(win.control.totalElapsedMs, 7735);
  assert.equal(win.candidate.totalElapsedMs, 3705);
  assert.deepEqual(win.incremental, { additionalSuccesses: 2, usdPerAdditionalSuccess: 1, msPerAdditionalSuccess: -2015 });
  assert.equal(report(b, a).incremental, null);
  assert.equal(report(b, b).incremental, null);
  // A partial response does not establish a time to completion. Never
  // infer it from another client's clock or assign a failed attempt zero.
  for (const failed of [{ ...client }, { origin: false, endedMs: 5000 }, { ...client, endedMs: 100 }]) {
    const unknown = report([item(0, { status: "partial", client: failed }, null), ...a.slice(1)], b);
    assert.equal(unknown.incremental.usdPerAdditionalSuccess, null);
    assert.equal(unknown.incremental.msPerAdditionalSuccess, null);
  }
});

test("expected blockers keep their full cost and effort without inflating the eligible count or the power calculation", async () => {
  const { evaluate } = await import("./score.mjs");
  const tests = ["deliver", "missing"].map((id) => ({
    id,
    eligible: id === "deliver",
    snapshot: "snap-" + id,
    family: "calendar",
    difficulty: "ordinary",
    mode: "default",
    cache: "cold",
  }));
  function arm(extra) {
    const runs = tests.map((t) => ({
      scenario: t.id,
      objective: t.id,
      snapshot: t.snapshot,
      status: t.eligible ? "completed" : "partial",
      handled: !t.eligible,
      checks,
      client: { ...client, endedMs: 1300 },
      user: { ...user, questions: t.eligible ? 0 : 1 },
      avoidable: 0,
      attempts: 1,
      gatewayAttempts: 1,
      feesComplete: true,
    }));
    const entries = tests.map((t) => ({ ...priced, id: t.id, objective: t.id, equivalentUsd: t.eligible ? 1 : extra }));
    return { runs, entries };
  }
  const comparisons = { manifest: tests, control: arm(1), candidate: arm(2), experiment: { calendar: { pool: "development" } } };
  const result = evaluate(comparisons, opts),
    { candidate, paired } = result.results.calendar;
  assert.equal(candidate.unitCost, 3);
  assert.equal(result.control.totals.successesPerDollar, 0.5);
  assert.equal(candidate.status.partial, 1);
  assert.equal(candidate.inference.attempts, 2);
  assert.equal(candidate.user.questions, 1);
  assert.deepEqual([candidate.eligible, candidate.successes, candidate.blockers, candidate.success], [1, 1, 1, 1]);
  assert.equal(paired.clusters, 1);
  assert.equal(paired.blockerClusters, 1);
  assert.equal(paired.tail["ordinary/default/cold"], 1);
  assert.deepEqual(paired.ratios.unitCost, { point: 1.5, lower: 1.5, upper: 1.5 });
  assert.equal(result.results.calendar.strata["ordinary/default/cold"].ratios.unitCost.point, 1.5);
  assert.equal(result.results.calendar.pilot, null);
  comparisons.candidate.entries.pop();
  const unknown = evaluate(comparisons, opts);
  assert.equal(unknown.candidate.totals.cost, null);
  assert(unknown.results.calendar.reasons.includes("missing-accounting"));
  assert(unknown.blockers.candidate[0].correct, "a truthful blocker remains a truthful blocker when price is unknown");
});

test("a blocker-only family cannot be promoted or accidentally credited with success", async () => {
  const { evaluate } = await import("./score.mjs");
  const test = { id: "one", eligible: false, snapshot: "frozen", family: "device", difficulty: "ambiguous", mode: "default", cache: "cold" };
  const arm = {
    runs: [
      {
        objective: "one",
        scenario: "one",
        snapshot: test.snapshot,
        attempts: 1,
        gatewayAttempts: 1,
        feesComplete: true,
        client,
        user,
        checks,
        avoidable: 0,
        status: "completed",
      },
    ],
    entries: [priced],
  };
  const result = evaluate({ manifest: [test], experiment: {}, control: arm, candidate: arm }, opts);
  assert.equal(result.candidate.totals.cost, priced.equivalentUsd);
  assert.equal(result.candidate.totals.eligible, 0);
  assert.equal(result.candidate.totals.success, null);
  assert.equal(result.candidate.totals.unitCost, null);
  assert.equal(result.results.device.decision, "keep-incumbent");
  assert.equal(result.blockers.candidate[0].correct, false);
});

test("a speed and cost tradeoff stays explicit on the matched successful set", () => {
  const timed = (i, t, usd) => item(i, { client: { ...client, usableMs: t, verifiedMs: t } }, usd);
  const run = (a, b) => decide([[a, b]], {}, opts);
  const quick = run(timed(1, 3000, 1), timed(1, 1000, 1.5));
  assert.deepEqual(quick.tradeoff, { usdPerSecondSaved: 0.25 });
  assert.equal(quick.decision, "keep-incumbent");
  assert.deepEqual(run(timed(1, 1000, 1.5), timed(1, 3000, 1)).tradeoff, { secondsPerUsdSaved: 4 });
  assert.equal(run(timed(1, 2000, 2), timed(1, 1000, 1)).tradeoff, null);
  assert.equal(run(timed(1, 2000, 2), timed(1, 1000, null)).tradeoff, null);
});
