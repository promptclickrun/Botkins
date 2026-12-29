// Separate from the deterministic transport scorecard. This measures a
// single local model on tool results, not planning or all-in inference.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import recipe from "./synthesis.json" with { type: "json" };
import contract from "./contract.json" with { type: "json" };
import { paired, match } from "./pairs.mjs";
import { group, finite, quantile } from "./metrics.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const arm = (r) => r.harness + "/" + r.inference.condition;
const aggregate = (xs, read) => xs.reduce((sum, r) => sum + Number(read(r)), 0);

function validate(rows) {
  const expected = new Set();
  for (const h of recipe.harnesses)
    for (const condition of recipe.probe.includes(h) ? ["plain", "literal"] : ["plain"])
      for (const task of Object.keys(recipe.seeds))
        for (let repeat = 0; repeat < recipe.repeats; repeat++) expected.add(JSON.stringify([h, condition, task, repeat]));
  const sources = new Map();
  for (const r of rows) {
    assert(["verified", "format", "extra-work", "missing-evidence", "context-limit"].includes(r.outcome), "a comparison run was not completed");
    const x = r.inference;
    assert(x && r.aligned === true && r.model === recipe.model && r.wireModel === contract.model && r.wireEffort === contract.effort);
    assert(expected.delete(JSON.stringify([r.harness, x.condition, r.task, r.repeat])), "unknown or duplicated comparison");
    const key = JSON.stringify([r.task, r.repeat]);
    assert(/^[0-9a-f]{64}$/.test(r.snapshot));
    if (sources.has(key)) assert.equal(sources.get(key), r.snapshot, "source mismatch");
    sources.set(key, r.snapshot);
    assert([r.tools, r.requests, r.bytes, r.evidence, x.input, x.output, x.unsupported, x.records, x.values].every(count));
    assert(x.cache === 0 && x.input > 0 && x.output <= recipe.maxOutput && x.values <= 3 && x.records <= x.values && r.evidence <= 3);
    assert(x.overflow === x.input + recipe.maxOutput > recipe.maxContext && x.overflow === (r.outcome === "context-limit"));
    if (x.overflow) assert.equal(x.output, 0);
    else {
      assert(finite(x.promptMs) && finite(x.generationMs) && typeof x.exhausted === "boolean");
      if (recipe.probe.includes(r.harness)) {
        assert(typeof x.shadow?.proposed === "boolean" && typeof x.shadow?.exact === "boolean");
        if (x.shadow.exact) assert(x.shadow.proposed && r.evidence === 3);
      }
    }
    if (r.outcome === "verified") assert(r.evidence === 3 && x.values === 3 && x.records === 3 && !x.unsupported);
    assert(finite(r.elapsedMs) && finite(r.totalMs) && r.totalMs >= r.elapsedMs);
  }
  assert.equal(expected.size, 0, "incomplete local solver comparison");
  assert.equal(new Set(sources.values()).size, sources.size, "repeated source");
}

function describe(rows) {
  const hits = rows.filter((r) => r.outcome === "verified");
  const tested = rows.filter((r) => !r.inference.overflow);
  const input = aggregate(tested, (r) => r.inference.input);
  const output = aggregate(tested, (r) => r.inference.output);
  const projected = rows.filter((r) => r.inference.shadow?.proposed);
  return {
    n: rows.length,
    exact: hits.length,
    allObserved: aggregate(rows, (r) => r.evidence === 3),
    containsValues: aggregate(rows, (r) => r.inference.values === 3),
    containsRecords: aggregate(rows, (r) => r.inference.records === 3),
    unsupported: aggregate(rows, (r) => r.inference.unsupported > 0),
    formatFailures: aggregate(rows, (r) => r.outcome === "format"),
    exhausted: aggregate(rows, (r) => r.inference.exhausted === true),
    overflow: rows.length - tested.length,
    tools: aggregate(rows, (r) => r.tools),
    requests: aggregate(rows, (r) => r.requests),
    auxiliary: aggregate(rows, (r) => r.auxiliary),
    synthesis: {
      calls: tested.length,
      input,
      output,
      tokensPerSuccess: hits.length && tested.length === rows.length ? (input + output) / hits.length : null,
      medianMs: quantile(
        tested.map((r) => r.inference.promptMs + r.inference.generationMs),
        0.5,
      ),
    },
    medianColdMs: quantile(
      rows.map((r) => r.totalMs),
      0.5,
    ),
    successMedianColdMs: quantile(
      hits.map((r) => r.totalMs),
      0.5,
    ),
    ...(recipe.probe.includes(rows[0].harness)
      ? {
          shadow: {
            proposed: projected.length,
            recovered: aggregate(projected, (r) => r.outcome !== "verified" && r.inference.shadow.exact),
            lost: aggregate(projected, (r) => r.outcome === "verified" && !r.inference.shadow.exact),
            incorrect: aggregate(projected, (r) => !r.inference.shadow.exact),
          },
        }
      : {}),
  };
}

export function localReport(rows, options = contract.bootstrap) {
  validate(rows);
  const map = group(rows, arm);
  const arms = Object.fromEntries(
    [...map].map(([k, xs]) => [
      k,
      {
        all: describe(xs),
        tasks: Object.fromEntries([...group(xs, (r) => r.task)].map(([task, rs]) => [task, describe(rs)])),
      },
    ]),
  );
  function compare(a, b) {
    const point = (r) => ({
      scenario: r.task,
      repeat: r.repeat,
      family: "repository",
      difficulty: "development",
      success: r.outcome === "verified",
      delivery: r.totalMs,
      user: {},
    });
    const pairs = match(map.get(a).map(point), map.get(b).map(point));
    const delta = paired(pairs, options);
    const names = (xs) => xs.map(([x]) => x.scenario + "/" + x.repeat);
    return {
      a,
      b,
      templates: delta.clusters,
      success: delta.success,
      common: delta.common,
      medianRatio: delta.ratios.median,
      gained: names(pairs.filter(([x, y]) => !x.success && y.success)),
      lost: names(pairs.filter(([x, y]) => x.success && !y.success)),
    };
  }
  return {
    recipeVersion: recipe.version,
    model: recipe.model,
    engine: recipe.llama,
    releaseEligible: false,
    rows: rows.length,
    arms,
    comparisons: [
      compare("control/plain", "botkins/plain"),
      compare("botkins/plain", "trial/plain"),
      ...recipe.probe.map((h) => compare(h + "/plain", h + "/literal")),
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const raw = await readFile(process.argv[2], "utf8");
  const rows = raw
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  console.log(JSON.stringify(localReport(rows), null, 2));
}
