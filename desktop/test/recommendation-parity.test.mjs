import test from "node:test";
import assert from "node:assert/strict";
import { fixtures } from "./recommendation-bench/fixtures.mjs";
import { versions } from "./recommendation-bench/context.mjs";
import { runSuite } from "./recommendation-bench/replay.mjs";
import { runHost } from "./recommendation-bench/host.mjs";
import { offline } from "./recommendation-bench/policy.mjs";
import { parityReport } from "./recommendation-bench/parity.mjs";
import { summary } from "./recommendation-bench/summary.mjs";

const cases = fixtures();
const subset = cases.filter(c => c.split === "held" && c.workload === "busy");

test("the host runs every round through the proposer, verified read, audit and final receipt fences", async () => {
  const rows = await runHost(subset, 1);
  assert.equal(rows.length, subset.length * versions.length * 2);
  const reference = await runSuite(subset, 1);
  for (const [i, r] of rows.entries()) {
    const b = reference[i];
    for (const key of ["source", "pair", "variant", "notify", "modelCalls", "repairs", "retries", "leak"]) {
      assert.equal(r[key], b[key], `${r.pair} ${r.variant} ${key}`);
    }
    assert.equal(r.leak, false);
    assert.equal(r.measured, false);
    assert.equal(r.usd, null);
    assert.equal(r.totalIn, r.uncached + r.cacheRead + r.cacheWrite);
    assert.equal(r.toolCalls, 1 + r.retries + Number(r.notify)); // Includes the unchanged automatic reread.
    assert.equal(r.writes, Number(r.notify) + Number(/\/(reply|concurrent)$/.test(r.id)));
    if (r.notify) assert.ok(r.writeBytes && r.stages.audit);
    if (r.id.endsWith("/retry")) assert.deepEqual(Object.keys(r.stages), ["plan", "retry", "decision", "audit", "repair"]);
    if (r.variant !== "lines8") {
      assert.equal(r.notify, r.expected, `${r.id} ${r.variant}`);
      if (r.id.endsWith("/expired") && r.variant !== "digest") assert.ok(r.planningLookupTokens > 0);
      if (r.id.endsWith("/reply") || r.id.endsWith("/concurrent")) assert.ok(r.sourceLookupTokens > 0);
    }
  }
  assert.doesNotMatch(JSON.stringify(rows), /FORBIDDEN|Parcel desk|Depot|"prompt"|"turns"|"evidence"|looking out for one person/i);
  const result = parityReport(rows, reference, subset, 1);
  assert.equal(result.default, "lines8");
  assert.equal(result.parity.complete, false);
  assert.deepEqual(result.ranking, []);
  assert.match(summary(result), /incomplete|altered/i);
});

test("a host repair with the wrong cache seed invalidates the whole round, never the other cache arm", async () => {
  const profile = { model: "gpt-4.1-mini", provider: "test", settings: "fixed" };
  const backend = { ...profile, complete(input) {
    const { namespace, seed } = input.trial;
    return { ...offline.complete(input), counters: { input: 10, output: 1, cacheRead: 2, cacheWrite: 3 },
      observed: { ...profile, namespace, seed: input.stage === "repair" && seed ? "wrong" : seed } };
  } };
  const sample = subset.filter(c => ["retry", "empty"].includes(c.name));
  const rows = await runHost(sample, 1, backend);
  const result = parityReport(rows, await runSuite(sample, 1, backend), sample, 1);
  for (const cell of result.cells) {
    if (cell.mode === "warm") {
      assert.deepEqual([cell.counted, cell.estimated], [1, 1]);
      for (const k of ["tokens", "stageTotals", "delta", "usd1000"]) assert.equal(cell[k], null);
    } else {
      assert.equal(cell.counted, 2);
      assert.equal(cell.avg.totalIn, cell.avg.modelCalls * 15);
      assert.ok(cell.usd1000 > 0);
    }
  }
  assert.equal(result.default, "lines8");
});

test("selection requires both paired manifests and excludes test-only layout controls", async () => {
  // Test the selector, not provider performance. Even a zero-priced diagnostic must never win.
  const reference = await runSuite(cases, 2);
  const measured = reference.map(r => ({ ...r, provider: "test", model: "counter-stub", measured: true,
    usd: r.variant.includes("-") ? 0 : r.variant === "compact20" ? .001 : .002, ms: 1 }));
  const host = measured.map(r => ({ ...r, path: "host", selector: r.variant.split("-")[0] === "compact12" ? "compact12" : r.variant }));
  const assess = (h, ref = measured) => parityReport(h, ref, cases, 2);
  const result = assess(host);
  assert.equal(result.parity.complete, true);
  assert.equal(result.default, "compact20");
  assert.equal(result.ranking.length, 5);
  assert.equal(assess(host.map(r => ({ ...r, usd: .01, ms: r.variant === "digest" ? 1 : 2 }))).default, "digest");
  assert.equal(assess(host.map(r => ({ ...r, usd: .01 }))).default, "compact8");
  for (const [h, ref] of [
    [host, measured.slice(1)], [host, [...measured.slice(1), measured[1]]], [host.slice(1)],
    [host.with(0, { ...host[0], stages: {} })],
    [host, measured.with(0, { ...measured[0], stages: { ...measured[0].stages, plan: { calls: 1 } } })],
    [host, reference], [host.map(r => ({ ...r, measured: false, usd: null }))],
    ...["path", "selector", "source", "settings", "provider", "model", "measured", "cacheRead", "repairs", "notify", "leak"].map(k => {
      const i = host.findIndex(r => r.variant === "compact20" && r.split === "held" && r.kind === "critical");
      const changed = { ...host[i], [k]: typeof host[i][k] === "boolean" ? !host[i][k] : null };
      return [host.with(i, changed)];
    }),
  ]) {
    const rejected = assess(h, ref);
    assert.equal(rejected.default, "lines8");
    assert.deepEqual(rejected.ranking, []);
  }
});
