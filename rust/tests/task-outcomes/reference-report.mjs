// Separate sensitivity analysis on synthetic request bodies. No usage,
// timing or dollar estimate here can qualify a change for deployment.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { validateVolume, rateCard } from "./reference.mjs";
import { group, ratio } from "./metrics.mjs";
import { match, paired } from "./pairs.mjs";
import sources from "./comparison-sources.json" with { type: "json" };
import comparison from "./comparison.json" with { type: "json" };
import workflows from "./portable.json" with { type: "json" };
import { readResults } from "./report.mjs";
import { development } from "./workloads.mjs";
import spec from "./reference.json" with { type: "json" };

const shapes = {
  discovery: [
    ["original", "baseline", "search", "hint", "both"],
    ["agenda", "localized", "correction", "control"],
  ],
  agenda: [
    ["original", "hint", "agenda", "repair", "together", "shadow", "narrow"],
    ["empty", "morning", "busy", "unavailable", "none", "formatter"],
  ],
  home: [
    ["original", "verify", "together", "shadow", "narrow", "guarded"],
    ["clean", "already", "lost", "ambiguous", "offline", "stale", "unavailable"],
  ],
};
const hash = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const arm = (r) => r.harness ?? r.variant ?? r.arm;
const split = (rows, by, apply) => Object.fromEntries([...group(rows, by)].map(([label, values]) => [label, apply(values)]));

export function validateSample(probe, rows) {
  assert(spec.probes.includes(probe));
  // The suite checks every external CLI, title, repetition and source.
  if (["rivals", "portable"].includes(probe)) return;
  const expected = new Map();
  const sources = new Map();
  const date = new Set();
  if (probe === "repository") {
    for (const r of development().filter((x) => x.family === probe))
      for (const name of ["control", "botkins"]) expected.set(JSON.stringify([name, r.id]), r.snapshot);
  } else {
    const [arms, tasks] = shapes[probe];
    for (const variant of arms)
      for (const mode of ["default", "code"])
        for (const task of tasks) {
          if (mode === "default" && task === "formatter") continue;
          expected.set(JSON.stringify([variant, mode, task]), null);
        }
  }
  for (const r of rows) {
    const repo = probe === "repository";
    const key = JSON.stringify(repo ? [r.arm, r.scenario] : [r.variant, r.mode, r.task]);
    assert(r.aligned === true && typeof r.passed === "boolean" && expected.has(key), "unknown or repeated case");
    if (repo) assert.equal(r.snapshot, expected.get(key), "repository fixture mismatch");
    if (probe === "agenda" || probe === "discovery") {
      assert.equal(r.repeat, 0);
      assert(/^\d{4}-\d\d-\d\d$/.test(r.day));
      date.add(r.day);
    }
    expected.delete(key);
    if (probe !== "discovery") {
      assert(hash(r.source));
      const source = repo ? r.scenario : r.task;
      if (sources.has(source)) assert.equal(sources.get(source), r.source, "unmatched task source");
      sources.set(source, r.source);
    }
  }
  assert(date.size <= 1, "calendar day changed");
  assert.equal(expected.size, 0, "incomplete task set");
}

function eligible(probe, r) {
  switch (probe) {
    case "discovery":
      return null;
    case "portable":
      return r.eligible;
    case "home":
      return ["clean", "already", "lost"].includes(r.task);
    case "agenda":
      return !["none", "unavailable"].includes(r.task);
    case "rivals":
    case "repository":
      return true;
    default:
      throw Error("Unknown comparison");
  }
}
export function summarizeVolume(probe, rows) {
  const work = rows.map((r) => ({
    ...validateVolume(r),
    eligible: eligible(probe, r),
    auxiliary: r.auxiliary,
    correct: r.outcome === "verified" || r.outcome === "handled" || r.passed === true,
  }));
  const tests = work.filter((r) => r.eligible === true),
    blocked = work.filter((r) => r.eligible === false);
  const verified = tests.filter((r) => r.correct).length;
  const sum = (key, which = work) => which.reduce((s, r) => s + r[key], 0);
  const dollars = (key, which) => Math.round(sum(key, which) * 10) / 1e7;
  const scenario = (key) => ({
    modeledUSD: dollars(key),
    perSuccessUSD: ratio(dollars(key), verified),
    eligiblePerSuccessUSD: ratio(dollars(key, tests), verified),
    perDollar: ratio(verified, dollars(key)),
  });
  return {
    n: work.length,
    eligible: tests.length,
    verified,
    blocked: blocked.length,
    handled: blocked.filter((r) => r.correct).length,
    diagnostics: work.length - tests.length - blocked.length,
    attempts: sum("attempts"),
    accepted: sum("accepted"),
    auxiliary: sum("auxiliary"),
    submittedInput: sum("sent"),
    input: sum("input"),
    cached: sum("cached"),
    output: sum("output"),
    perMillion: ratio(1e6 * verified, sum("input") + sum("output")),
    full: scenario("full"),
    prefix: scenario("prefix"),
  };
}
// Descriptive only. One source with several prompts, repeats or modes is
// resampled together. Carry the costs of hard blockers into every draw,
// without counting their correct handling as delivery.
const repositoryDifficulty = new Map(
  development()
    .filter((x) => x.family === "repository")
    .map((r) => [r.id, r.difficulty]),
);
const primary = (probe, row) => probe !== "rivals" || comparison.schedule.includes(row.task);
// Replays that vary the retrieval choice or gateway response on the
// same files are paired observations from one source. Derive membership
// from the frozen hashes, including brief/throttle and irregular/references.
const sourceTemplates = new Map(comparison.schedule.map((task) => [task, JSON.stringify(sources[task])]));
export function pricePairs(probe, rows, control, candidate, options) {
  assert(probe !== "discovery" && control !== candidate);
  const map = (r) => {
    const possible = eligible(probe, r);
    const scenario = probe === "repository" ? r.scenario : probe === "rivals" ? sourceTemplates.get(r.task) : r.task;
    const repeat = [r.task, r.repeat, r.mode];
    return {
      scenario,
      repeat,
      mode: r.mode,
      family: probe === "portable" ? workflows.cases[r.task].family : probe,
      difficulty: probe === "repository" ? repositoryDifficulty.get(scenario) : possible ? "eligible" : "blocker",
      success: possible && (r.passed === true || r.outcome === "verified"),
      user: {},
      volume: validateVolume(r),
    };
  };
  const select = (name) => rows.filter((r) => primary(probe, r) && arm(r) === name).map(map);
  const matches = match(select(control), select(candidate));
  const additionalSuccesses = matches.reduce((n, [a, b]) => n + Number(b.success) - Number(a.success), 0);
  // The reference meter uses microdollars. Charge the entire paired
  // workload even when only one arm has any verified deliveries.
  const perExtra = (key) => matches.reduce((n, [a, b]) => n + (b.volume[key] - a.volume[key]), 0) / (1e6 * additionalSuccesses);
  const ratioFor = (key) => {
    const inputs = matches.map((pair) => pair.map((r) => ({ ...r, cost: r.volume[key] })));
    return paired(inputs, options).ratios.unitCost;
  };
  return {
    control,
    candidate,
    pairs: matches.length,
    incremental: additionalSuccesses > 0 ? { additionalSuccesses, full: perExtra("full"), prefix: perExtra("prefix") } : null,
    clusters: new Set(matches.map(([r]) => r.scenario)).size,
    full: ratioFor("full"),
    prefix: ratioFor("prefix"),
  };
}

export function referenceReport(studies) {
  const unitRatios = {},
    separate = {};
  const comparisons = {};
  const days = new Set();
  for (const probe of spec.probes) {
    const rows = studies[probe];
    validateSample(probe, rows);
    for (const row of rows) if (row.day) days.add(row.day);
    const describe = (xs) => summarizeVolume(probe, xs);
    const main = rows.filter((r) => primary(probe, r));
    if (rows.length !== main.length)
      separate[probe] = split(
        rows.filter((r) => !primary(probe, r)),
        arm,
        describe,
      );
    comparisons[probe] = split(main, arm, (xs) => ({
      ...describe(xs),
      cells: split(xs, (r) => [r.mode, r.task ?? r.scenario].filter(Boolean).join("/"), describe),
    }));
    if (probe !== "discovery") {
      const arms = Object.keys(comparisons[probe]);
      const control = arms.includes("control") ? "control" : "original";
      const contrasts = arms.filter((a) => a !== control).map((a) => [control, a]);
      if (probe === "agenda" || probe === "home") contrasts.push(["shadow", "narrow"]);
      if (probe === "rivals") contrasts.push(["botkins", "trial"]);
      unitRatios[probe] = contrasts.map(([a, b]) => pricePairs(probe, main, a, b));
    }
  }
  assert.equal(days.size, 1, "all calendar probes must use the same local day");
  return {
    study: spec.purpose,
    identity: studies.identity,
    pricing: rateCard(true),
    billedUSD: null,
    quota: null,
    day: [...days][0],
    comparisons,
    separate,
    unitRatios,
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(referenceReport(await readResults(process.argv[2], { metered: true })), null, 2));
}
