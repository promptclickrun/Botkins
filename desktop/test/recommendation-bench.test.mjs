import test from "node:test";
import assert from "node:assert/strict";
import { fixtures } from "./recommendation-bench/fixtures.mjs";
import { versions, prepare, refresh } from "./recommendation-bench/context.mjs";
import { offline } from "./recommendation-bench/policy.mjs";
import { runSuite, sourceKey, usage } from "./recommendation-bench/replay.mjs";
import { assess, report } from "./recommendation-bench/report.mjs";
import { summary } from "./recommendation-bench/summary.mjs";

const cases = fixtures();
const sample = (name, workload = "busy") => cases.find(c => c.name === name && c.workload === workload);
const version = id => versions.find(v => v.id === id);
let replay;
const paired = () => replay ??= runSuite(cases, 2);

function counterStub(omitRepair = false) {
  const profile = { model: "gpt-4.1-mini", provider: "test", settings: "fixed" };
  return { ...profile, complete(input) {
    const { namespace, seed } = input.trial;
    const counters = omitRepair && input.stage === "repair" ? undefined : { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
    return { ...offline.complete(input), counters, observed: { ...profile, namespace, seed } };
  } };
}

test("selection requires the versioned manifest even when cases and paired rows omit the same matters", async () => {
  const subset = cases.filter(c => c.split === "held" && ["paraphrase", "requested"].includes(c.name));
  const rows = await runSuite(subset, 2, counterStub());
  const result = report(rows, subset, 2);
  assert.ok(rows.every(r => r.measured && r.usd > 0));
  assert.ok(result.quality.some(q => q.pass));
  assert.equal(result.manifestComplete, false);
  assert.match(summary(result), /Incomplete or altered .* fixture manifest/);
  assert.equal(result.default, "lines8");
  assert.deepEqual(result.ranking, []);
});

test("missing repair counters never blend measured and estimated tokens in one cost cell", async () => {
  const subset = [sample("empty"), sample("requested"), sample("retry")];
  const rows = await runSuite(subset, 2, counterStub(true));
  const result = report(rows, subset, 2);
  assert.equal(result.default, "lines8");
  assert.deepEqual(result.ranking, []);
  assert.equal(result.usage, "incomplete");
  assert.match(summary(result), /4\s+2\s+incomplete\s+n\/a\s+n\/a/);
  for (const c of result.cells) {
    assert.equal(c.avg.totalIn, null);
    assert.deepEqual([c.counted, c.estimated, c.usage], [4, 2, "incomplete"]);
    for (const key of ["output", "uncached", "cacheRead", "cacheWrite"]) assert.equal(c.avg[key], null);
    for (const key of ["tokens", "input", "output", "delta", "stageTotals", "pairedInput", "usd1000", "pairedUsd1000"]) {
      assert.equal(c[key], null, key);
    }
    assert.ok(c.avg.modelCalls > 0 && c.ms.p95 >= 0);
  }
  const measured = report(rows.filter(r => r.measured), subset.slice(0, 2), 2);
  for (const c of measured.cells) {
    assert.deepEqual([c.counted, c.estimated, c.usage], [4, 0, "provider counters"]);
    assert.equal(c.avg.totalIn, 100 * c.avg.modelCalls);
    assert.equal(c.avg.output, 10 * c.avg.modelCalls);
    assert.ok(c.usd1000 > 0);
  }
});

test("a reworded repeat outside every planning window needs targeted lookup to stay silent", () => {
  const expired = cases.filter(c => c.name === "expired");
  assert.equal(expired.length, 4);
  for (const c of expired) {
    const item = c.source.find(r => r.matter === c.matter);
    assert.equal(c.expected, false);
    for (const id of ["compact8", "compact12", "compact20", "index"]) {
      const p = prepare(c, version(id));
      const index = p.gate.log.findIndex(r => r.matter === c.matter);
      assert.ok(index >= 20);
      assert.ok(!p.gate.log[index].said.includes(item.fact));
      assert.ok(!p.records.some(r => r.matter === c.matter));
      assert.ok(!p.outcomes.some(r => r.said?.includes(c.matter)));
      const latest = refresh(c, p, c.matter).records;
      assert.equal(latest[0].fact, item.fact);
      const decide = turns => offline.complete({ stage: "decision", request: { prompt: p.prompt, turns } }).output.candidates;
      const read = { rows: [item] };
      assert.equal(decide([read]).length, 1);
      assert.equal(decide([read, { latest }]).length, 0);
    }
  }
});

test("no matter, including distractors and corrections, crosses the holdout boundary", () => {
  const seen = new Map();
  for (const c of cases) {
    for (const { matter } of [...c.log, ...c.events, ...c.source]) {
      assert.ok(matter);
      assert.equal(seen.get(matter) ?? c.split, c.split);
      seen.set(matter, c.split);
    }
  }
  assert.equal(new Set(cases.map(c => c.id)).size, cases.length);
  for (const split of ["development", "held"]) for (const workload of ["quiet", "busy"]) {
    const group = cases.filter(c => c.split === split && c.workload === workload);
    for (const kind of ["critical", "repeat", "reminder", "isolation", "change"]) assert.ok(group.some(c => c.kind === kind));
  }
});

test("preserve the real eight-line baseline and vary the window, not retention", () => {
  const c = sample("rank-13");
  const base = prepare(c, version("lines8"));
  assert.equal(base.lines.length, 8);
  assert.equal(base.outcomes.length, 12);
  assert.equal(base.prompt.split(base.lines[0]).length - 1, 2);
  assert.equal(prepare(c, version("lines8-refresh")).prompt, base.prompt);
  for (const n of [8, 12, 20]) {
    const p = prepare(c, version(`compact${n}`));
    assert.equal(p.records.length, n);
    assert.equal(p.records.some(r => r.matter === c.matter), n >= 13);
    assert.equal(refresh(c, p, c.matter).records[0].matter, c.matter);
    assert.deepEqual(p.records, prepare({ ...c, log: [...c.log].reverse() }, version(`compact${n}`)).records);
  }
  const { records } = prepare(c, version("digest"));
  assert.equal(new Set(records.map(r => r.matter)).size, records.length);
  assert.ok(records.length < base.gate.log.length);
  assert.ok(prepare(c, version("index")).records.every(r => !r.action && !r.fact));
  assert.equal(prepare(sample("first-check"), version("lines8")).lines.length, 0);
  const reopened = sample("reopened");
  const latest = prepare(reopened, version("digest")).records.filter(r => r.matter === reopened.matter);
  assert.deepEqual(latest.map(r => r.revision), ["v1"]);
});

test("remove only represented outcomes within the same request, preserving timestamp ties", () => {
  const c = structuredClone(sample("requested"));
  const p = prepare(c, version("compact12"));
  const overlap = prepare(c, version("compact12-overlap"));
  assert.equal(p.outcomes.length, 0);
  assert.equal(overlap.outcomes.length, 12);
  const after = refresh(c, p, c.matter);
  assert.equal(after.context.outcomes.length, p.gate.log.length - 1);
  assert.equal(after.context.recent[0].matter, c.matter);
  assert.equal(refresh(c, overlap, c.matter).context.outcomes.length, p.gate.log.length);
  c.log[0].at = c.log[1].at;
  assert.equal(prepare(c, version("compact12")).outcomes.length, 2);
});

test("refresh scopes every read, excludes held and silent, and detects intervening events", async () => {
  for (const name of ["foreign", "held-only", "silent-only"]) {
    const c = sample(name);
    for (const v of versions) {
      const p = prepare(c, v);
      assert.doesNotMatch(p.prompt, /FORBIDDEN/);
      assert.ok(!p.records.some(r => r.matter === c.matter));
      assert.deepEqual(refresh(c, p, c.matter).records, []);
    }
  }
  for (const name of ["reply", "concurrent"]) {
    const c = sample(name);
    const p = prepare(c, version("index"));
    assert.equal(refresh(c, p, c.matter).records[0].result, name === "reply" ? "resolved" : "open");
  }
  const reply = sample("reply");
  const [before, after] = await Promise.all([[], reply.events].map(async events => {
    const rows = await runSuite([{ ...reply, events }], 1);
    return rows.find(r => r.variant === "index").notify;
  }));
  assert.deepEqual([before, after], [true, false]);
});

test("disjoint counter accounting distinguishes unknown from zero and never mixes incomplete usage", () => {
  assert.deepEqual(usage({ input: 7, output: 3, cacheRead: 11, cacheWrite: 5 }),
    { totalIn: 23, output: 3, uncached: 7, cacheRead: 11, cacheWrite: 5 });
  assert.equal(usage({ input: 7, output: 3, cacheRead: 0 }), null);
  assert.equal(usage({ input: 7, output: 3, cacheRead: -1, cacheWrite: 0 }), null);
});

test("count every model request including retry and repair, fail closed on missing provenance", async () => {
  const profile = { model: "gpt-4.1-mini", provider: "test", settings: "fixed" };
  const backend = { ...profile, complete(input) {
    const { namespace, seed } = input.trial;
    return { ...offline.complete(input), counters: { input: 10, output: 1, cacheRead: 2, cacheWrite: 3 },
      observed: { ...profile, namespace, seed: input.stage === "repair" && seed ? "wrong" : seed } };
  } };
  const rows = await runSuite([sample("retry"), sample("requested")], 1, backend);
  const cold = rows.find(r => r.mode === "cold" && r.repairs);
  assert.equal(cold.totalIn, 75);
  assert.equal(cold.output, 5);
  assert.equal(cold.modelCalls, 5);
  assert.ok(cold.usd > 0);
  assert.ok(rows.filter(r => r.mode === "warm" && r.repairs).every(r => !r.measured && r.usd === null));
});

test("paired replay covers retries, repairs, writes, scope and held-out decisions without logging prompts", async () => {
  const rows = await paired();
  assert.equal(rows.length, cases.length * versions.length * 4);
  assert.ok(rows.every(r => r.totalIn === r.uncached + r.cacheRead + r.cacheWrite && r.usd === null));
  assert.ok(rows.every(r => !r.leak && r.ms >= 0 && r.modelCalls >= 2));
  const compact = rows.filter(r => r.variant === "compact12");
  for (const row of compact) assert.equal(row.notify, row.expected, row.id);
  assert.ok(compact.some(r => r.retries && r.toolCalls >= 3 && r.toolTokens > 0));
  assert.ok(compact.some(r => r.repairs && r.modelCalls >= 4));
  assert.ok(compact.some(r => r.writeBytes > 0 && r.retrievalTokens > 0));
  assert.ok(compact.some(r => r.mode === "warm" && r.cacheRead > rows.find(b =>
    b.variant === "compact12-inline" && b.pair === r.pair).cacheRead));
  const result = report(rows, cases, 2);
  assert.equal(result.default, "lines8");
  assert.equal(result.ranking.length, 0);
  assert.ok(result.quality.some(q => q.pass));
  assert.equal(result.quality.find(q => q.diagnostic).held.duplicates, 0);
  for (const cell of result.cells) {
    assert.deepEqual([cell.counted, cell.estimated, cell.usage], [0, cell.quality.n, "estimated"]);
    for (const key of ["totalIn", "output", "cacheRead", "cacheWrite", "uncached", "calls"]) {
      const total = Object.values(cell.stageTotals).reduce((n, stage) => n + stage[key], 0);
      assert.equal(total / cell.quality.n, cell.avg[key === "calls" ? "modelCalls" : key]);
    }
  }
  assert.doesNotMatch(JSON.stringify([rows, result]), /FORBIDDEN|looking out for one person|Audit citations|Parcel desk|"prompt"|"evidence"/i);
});

test("the gate rejects missed changes, partial or unpaired counters and scope regressions", async () => {
  const rows = await paired();
  const measured = rows.map(r => ({ ...r, provider: "test", model: "counter-stub", measured: true,
    usd: r.variant === "compact8" ? 0.001 : 0.002, ms: 1 }));
  const decide = data => assess(data, cases, 2);
  assert.equal(decide(measured).default, "compact8");
  const first = cases[0];
  const shorter = assess(measured.filter(r => r.id !== first.id), cases.slice(1), 2);
  assert.equal(shorter.default, "lines8");
  assert.deepEqual(shorter.ranking, []);
  for (const changed of [{ ...first, expected: !first.expected }, { ...first, now: first.now + 1 }]) {
    const altered = measured.map(r => r.id === first.id ? { ...r, expected: changed.expected, source: sourceKey(changed) } : r);
    const rejected = assess(altered, [changed, ...cases.slice(1)], 2);
    assert.equal(rejected.default, "lines8");
    assert.deepEqual(rejected.ranking, []);
  }
  assert.equal(decide(measured.map(r => ({ ...r, usd: 1, ms: r.variant === "digest" ? 1 : 2 }))).default, "digest");
  assert.equal(decide(measured.map(r => ({ ...r, usd: 1 }))).default, "compact8");
  assert.equal(decide(measured.map(r => ({ ...r, usd: r.variant === "compact8" ? (r.workload === "busy" ? 0.1 : 1.89) : 1 }))).default, "lines8");
  assert.equal(decide(measured.map(r => r.kind === "repeat" ? { ...r, notify: true } : r)).default, "lines8");
  for (const delta of [{ provider: "other" }, { model: "other" }, { settings: "other" }, { source: "other" },
    { usd: null }, { measured: false }, { cacheWrite: null }]) {
    const changed = [...measured];
    changed[0] = { ...measured[0], ...delta };
    assert.equal(decide(changed).default, "lines8");
  }
  assert.equal(decide(measured.slice(1)).default, "lines8");
  assert.equal(report(measured.slice(1), cases, 2).default, "lines8");
  assert.equal(decide([...measured.slice(1), measured[1]]).default, "lines8");
  for (const kind of ["critical", "reminder", "change", "isolation"]) {
    const data = measured.map(r => r.variant !== "lines8" && r.kind === kind && r.split === "held"
      ? { ...r, notify: false, leak: kind === "isolation" } : r);
    assert.equal(decide(data).default, "lines8");
  }
});
