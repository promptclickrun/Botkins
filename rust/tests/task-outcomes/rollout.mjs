// An offline evaluator for a single family and a single fixed observation
// period. It never writes settings, changes a running host or replays effects.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import contract from "./contract.json" with { type: "json" };
import { charges, reconcile } from "./ledger.mjs";
import { effort, finite, grade, group, quantile, ratio, safety, summarize } from "./metrics.mjs";

const day = 86400_000;

// The caller supplies a random workspace pseudonym shared across the paired
// clients. Do not use an account, path, device name or installation secret.
// Hash once per experiment, keeping membership nested as exposure increases.
export function assignment({ key, stage }, workspace) {
  assert(typeof key === "string" && /^[a-z][a-z0-9-]{2,63}$/.test(key) && contract.stages.includes(stage));
  assert(typeof workspace === "string" && /^[a-f0-9]{32}$/.test(workspace));
  const bucket = createHash("sha256")
    .update(key + "\0" + workspace)
    .digest()
    .readUInt32BE(0);
  return bucket / 2 ** 32 < stage / 100 ? "candidate" : "control";
}

function endpoints(rows) {
  let cost = 0,
    first = 0,
    onTime = 0,
    rescue = 0;
  const times = [];
  for (const r of rows) {
    if (r.success) times.push(r.delivery);
    cost += r.cost;
    first += r.first;
    onTime += r.onTime;
    rescue += r.user.rescues;
  }
  return {
    success: times.length / rows.length,
    first: first / rows.length,
    onTime: onTime / rows.length,
    rescue: rescue / rows.length,
    unitCost: ratio(cost, times.length),
    median: quantile(times, 0.5),
    p95: quantile(times, 0.95),
  };
}

const ratios = ["unitCost", "median", "p95"];
function contrast(a, b) {
  return Object.fromEntries(Object.keys(a).map((key) => [key, ratios.includes(key) ? ratio(b[key], a[key]) : b[key] - a[key]]));
}
function signed(list, p) {
  if (!list.every(Number.isFinite)) return null;
  const min = Math.min(...list);
  return (
    min +
    quantile(
      list.map((n) => n - min),
      p,
    )
  );
}

// Concurrent arms are unpaired. Sample whole workspaces within each arm,
// retaining every objective, including unsuccessful and canceled attempts.
function compare(a, b, { samples, seed }) {
  assert(Number.isSafeInteger(samples) && samples > 0 && Number.isSafeInteger(seed));
  const cluster = (rows) => [...group(rows, (r) => r.workspace).values()];
  const x = cluster(a),
    y = cluster(b);
  const draw = (groups) => {
    const pool = [];
    for (let i = 0; i < groups.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      for (const row of groups[Math.floor((seed / 2 ** 32) * groups.length)]) pool.push(row);
    }
    return endpoints(pool);
  };
  const point = contrast(endpoints(a), endpoints(b));
  const values = Object.fromEntries(Object.keys(point).map((k) => [k, []]));
  for (let i = 0; i < samples; i++) {
    const trial = contrast(draw(x), draw(y));
    for (const k in values) values[k].push(trial[k]);
  }
  const result = {};
  for (const [k, v] of Object.entries(values)) {
    result[k] = { point: point[k], lower: signed(v, 0.025), upper: signed(v, 0.975) };
  }
  // When the candidate has no losses, a naive bootstrap can give a
  // zero-width interval. Also require an exact bound on the probability
  // that a new workspace sees any failure, even with many repeated runs.
  const lower = signed(values.success, 0.05);
  result.success.lower95 = b.every((r) => r.success) ? Math.min(lower, 0.05 ** (1 / y.length) - 1) : lower;
  return result;
}

function summary(rows) {
  const cells = group(rows, (r) => [r.difficulty, r.mode, r.cache].join("/"));
  const tail = Object.fromEntries([...cells].map(([k, rs]) => [k, rs.filter((r) => r.success).length]));
  const { independent: scenarios, ...summary } = summarize(rows);
  return { ...summary, scenarios, workspaces: group(rows, (r) => r.workspace).size, tail };
}

export function assess(input, bootstrap = contract.bootstrap) {
  const { plan, observations, entries, health = {}, asOf } = input;
  const severe = health.incidents > 0 || observations.some((r) => safety.some((k) => r.checks?.[k] === true) || r.client?.copies > 1);
  if (severe) return { decision: "disable", reasons: ["severe-incident"] };
  const reasons = new Set();
  const require = (ok, why) => {
    if (!ok) reasons.add(why);
  };
  const { stage, start, end } = plan;
  require(typeof plan.family === "string" && Object.hasOwn(contract.deadlineMs, plan.family), "unfrozen-family");
  const index = contract.stages.indexOf(stage);
  const limited = stage !== 100;
  require(index >= 0 && plan.previous === (contract.stages[index - 1] ?? 0) && plan.controlDecision === "eligible-for-canary", "stage-order");
  require(plan.frozen === true && plan.independentReview === true && plan.physical === true && plan.productChecks === true, "unapproved");
  require(health.incidents === 0 &&
    health.unexplained === false &&
    ["synthetic", "rollback", "receipts", "cacheIsolation", "visibility", "complete"].every((k) => health[k] === true), "operational-checks");
  require([start, end, asOf].every(Number.isSafeInteger) && end - start >= contract.observationDays * day && asOf >= end, "window");
  require(Number.isSafeInteger(plan.minimum) && plan.minimum >= contract.minimumPairs, "sample-plan");
  const output = { arms: {} };
  const finish = () => {
    const decision = reasons.size ? "hold" : limited ? "review-next-stage" : "observe";
    return { ...output, decision, reasons: [...reasons], next: decision === "review-next-stage" ? contract.stages[index + 1] : null };
  };
  // Examine safety continuously. Compute a promotion comparison only once
  // the fixed window is over, never on a favorable intermediate sample.
  if (reasons.size) return finish();
  const arms = { control: [], candidate: [] };
  const totals = charges(
    observations.map((r) => r.objective),
    entries,
  );
  for (const run of observations) {
    if (
      run.eligible !== true ||
      run.family !== plan.family ||
      !Number.isSafeInteger(run.at) ||
      run.at < start ||
      run.at >= end ||
      run.arm !== assignment(plan, run.workspace) ||
      !Object.hasOwn(contract.difficulty, run.difficulty) ||
      !contract.modes.includes(run.mode) ||
      !contract.cache.includes(run.cache)
    ) {
      reasons.add("assignment-or-population");
      continue;
    }
    const test = {
      id: run.scenario,
      family: plan.family,
      cache: run.cache,
      difficulty: run.difficulty,
      mode: run.mode,
      deadlineMs: contract.deadlineMs[plan.family],
    };
    require(finite(test.deadlineMs) && test.deadlineMs > 0, "deadline");
    const row = grade(test, run, reconcile(test, run, totals.get(run.objective)));
    arms[run.arm].push({ ...row, workspace: run.workspace });
  }
  for (const arm of limited ? ["control", "candidate"] : ["candidate"]) {
    const list = arms[arm];
    require(list.length >= plan.minimum, "undersized");
    if (!list.length) continue;
    const s = summary(list);
    output.arms[arm] = s;
    require(!s.missingChecks && !s.unconfirmedDelivery && !s.missingPrices && !s.missingUsage, "missing-data");
    require(Object.values(s.tail).every((n) => n >= contract.minimumTail), "undersized-tail");
    require(!limited || s.workspaces > 1, "no-independent-units");
  }
  if (reasons.size || !limited) return finish();
  const { control: a, candidate: b } = output.arms;
  require(Object.keys(a.tail).sort().join("|") === Object.keys(b.tail).sort().join("|"), "strata");
  const d = compare(arms.control, arms.candidate, bootstrap);
  output.comparison = d;
  require(d.success.point >= 0 && d.success.lower95 > contract.noninferiority && d.first.point >= 0 && d.onTime.point >= 0, "quality");
  require(effort.every((k) => b.user[k] / b.eligible <= a.user[k] / a.eligible), "user-effort");
  for (const k of ratios) {
    const v = d[k];
    require(finite(v.point) &&
      finite(v.upper) &&
      (k === contract.primary ? v.point <= contract.ratio && v.upper < 1 : v.point <= 1 && v.upper <= contract.secondaryUpper), k);
  }
  return finish();
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const report = assess(JSON.parse(await readFile(process.argv[2], "utf8")));
  console.log(JSON.stringify(report, null, 2));
  if (["disable", "hold"].includes(report.decision)) process.exitCode = 1;
}
