// Input is a frozen manifest and the two independently checked arms. The
// report contains aggregates and opaque scenario identifiers only.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { charges, reconcile } from "./ledger.mjs";
import { gates, grade, group, safety, scorecard } from "./metrics.mjs";
import { verify } from "./freeze.mjs";
import { match, decide, paired, sizePilot } from "./pairs.mjs";

// Keep actionable failure categories without copying chat or tool text.
function missed(row) {
  return {
    scenario: row.scenario,
    repeat: row.repeat,
    status: row.status,
    reason: row.severe ? "critical" : !row.evidence ? "unverified" : !row.rendered ? "undelivered" : "unsolved",
    missing: gates.filter((key) => row.checks[key] !== true),
    incidents: safety.filter((key) => row.checks[key] === true),
  };
}

export function evaluate(input, options, registration) {
  if (registration) verify(input, registration);
  const { manifest, experiment } = input;
  assert(manifest.length > 0 && new Set(manifest.map((t) => t.id)).size === manifest.length);
  for (const test of manifest) {
    assert(
      typeof test.id === "string" &&
        test.id.trim() &&
        ["family", "difficulty", "mode", "cache"].every((k) => typeof test[k] === "string" && test[k].trim()),
      "missing scenario dimensions",
    );
    assert(Number.isSafeInteger(test.repeats ?? 1) && (test.repeats ?? 1) > 0, "invalid repeat count");
  }
  const scenarios = new Map(manifest.map((t) => [t.id, t]));
  const load = (arm) => {
    const { runs, entries } = input[arm];
    const ledger = charges(
      runs.map((row) => row.objective),
      entries,
    );
    const rows = [];
    const blockers = [];
    const unavailable = [];
    const counts = new Map();
    const seen = new Set();
    for (const run of runs) {
      const test = scenarios.get(run.scenario);
      assert(test && test.snapshot && run.snapshot === test.snapshot, "source or scenario changed");
      const repeat = run.repeat ?? 0;
      const key = JSON.stringify([test.id, repeat]);
      assert(Number.isSafeInteger(repeat) && repeat >= 0 && repeat < (test.repeats ?? 1) && !seen.has(key), "invalid repetition");
      seen.add(key);
      counts.set(test.id, (counts.get(test.id) ?? 0) + 1);
      const charged = ledger.get(run.objective);
      // No event must never look like a free request. Reconcile against the
      // gateway count as well as the local transport count.
      const row = grade(test, run, reconcile(test, run, charged));
      rows.push(row);
      if (test.eligible === false)
        blockers.push({
          scenario: test.id,
          repeat,
          family: test.family,
          correct:
            // A missing source, effect or artifact can be the blocker.
            // The answer still has to describe that gap accurately.
            run.handled === true &&
            !row.severe &&
            !row.missingChecks &&
            ["latest", "scope", "facts", "format"].every((k) => row.checks[k] === true) &&
            row.rendered &&
            ["clarification", "partial", "failed"].includes(row.status),
        });
      else if (test.eligible !== true) unavailable.push(test.id);
    }
    assert(!unavailable.length, "eligibility missing");
    for (const test of manifest) assert.equal(counts.get(test.id), test.repeats ?? 1, "missing objective");
    return { rows, report: scorecard(rows), blockers };
  };
  const a = load("control"),
    b = load("candidate");
  const matches = match(a.rows, b.rows);
  const results = {};
  for (const [family, pairs] of group(matches, ([a]) => a.family)) {
    const config = experiment[family] ?? {};
    const report = decide(
      pairs,
      { ...config, fixtures: config.fixtures === true && b.blockers.every((r) => r.family !== family || r.correct) },
      options,
    );
    if (config.pool === "held-out" && !registration) {
      report.decision = "keep-incumbent";
      report.reasons.push("missing-registration");
    }
    results[family] = {
      ...report,
      strata: Object.fromEntries(
        [...group(pairs, ([r]) => [r.difficulty, r.mode, r.cache].join("/"))].map(([name, cell]) => [name, paired(cell, options)]),
      ),
      pilot: config.pool === "development" ? sizePilot(pairs) : null,
      gains: pairs.filter(([x, y]) => !x.success && y.success).map(([x]) => missed(x)),
      regressions: pairs.filter(([x, y]) => (x.success && !y.success) || y.severe).map(([, y]) => missed(y)),
    };
  }
  return { control: a.report, candidate: b.report, blockers: { control: a.blockers, candidate: b.blockers }, results };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const registration = process.argv[3] && JSON.parse(await readFile(process.argv[3], "utf8"));
  const card = evaluate(JSON.parse(await readFile(process.argv[2], "utf8")), undefined, registration);
  console.log(JSON.stringify(card, null, 2));
}
