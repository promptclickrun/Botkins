import { versions } from "./context.mjs";
import { fixtures, suite } from "./fixtures.mjs";
import { sourceKey, projections } from "./replay.mjs";

const baseline = versions[0].id;
const mean = values => values.reduce((sum, n) => sum + n, 0) / values.length;
const average = (rows, key) => mean(rows.map(r => r[key]));
const percentile = (values, q) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1];
const ratio = (hits, n) => n ? hits / n : null;

// Repeating a deterministic case does not create another independent matter.
// Use one conservative observation per matter for the repeat-rate interval.
function wilson(hits, n) {
  if (!n) return null;
  const p = hits / n, z = 1.96, scale = 1 + z * z / n;
  const center = (p + z * z / (2 * n)) / scale;
  const half = z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n) / scale;
  return [hits === 0 ? 0 : center - half, hits === n ? 1 : center + half];
}

function score(rows) {
  const positive = rows.filter(r => r.expected);
  const alerts = rows.filter(r => r.notify);
  const repeats = rows.filter(r => r.kind === "repeat");
  const duplicates = repeats.filter(r => r.notify);
  const reminders = rows.filter(r => r.kind === "reminder");
  const hits = alerts.filter(r => r.expected).length;
  const missing = positive.filter(r => !r.notify);
  const distinct = list => new Set(list.map(r => r.id)).size;
  return {
    n: rows.length, matters: distinct(rows), alerts: alerts.length, hits, expected: positive.length,
    repeats: repeats.length, duplicates: duplicates.length, duplicateRate: ratio(duplicates.length, repeats.length),
    repeatMatters: distinct(repeats), repeatFailures: distinct(duplicates),
    repeat95: wilson(distinct(duplicates), distinct(repeats)),
    precision: ratio(hits, alerts.length), recall: ratio(hits, positive.length),
    missedChanges: missing.filter(r => ["change", "critical"].includes(r.kind)).length,
    missedCritical: missing.filter(r => r.kind === "critical").length,
    reminders: reminders.length, reminderHits: reminders.filter(r => r.notify).length,
    reminderRecall: ratio(reminders.filter(r => r.notify).length, reminders.length),
    isolationFailures: rows.filter(r => r.leak || (r.kind === "isolation" && r.notify !== r.expected)).length,
    failures: [...new Set(rows.filter(r => r.leak || r.expected !== r.notify).map(r => r.id))],
  };
}

// Compare paired deltas after collapsing repeated calls and both cache modes
// within each matter. This interval describes this mix, not future traffic.
function paired(rows, control, value) {
  const differences = [...Map.groupBy(rows, r => r.id).values()].map(group =>
    mean(group.map(r => value(r) - value(control.get(r.pair)))));
  const delta = mean(differences);
  const half = 1.96 * Math.sqrt(mean(differences.map(x => (x - delta) ** 2)) / (differences.length - 1));
  return { delta, interval95: [delta - half, delta + half] };
}

const byPair = rows => new Map(rows.map(r => [r.pair, r]));
const finite = n => Number.isFinite(n) && n >= 0;

// Selection always uses the shipped suite, never a caller's diagnostic subset.
// Order matters because the preceding case seeds the warm cache. sourceKey
// includes the suite version and source inputs, but never the expected label.
const labels = ["id", "split", "workload", "expected", "kind"];
const manifest = fixtures().map(c => ({ c, source: sourceKey(c) }));
function matchesManifest(cases) {
  return cases.length === manifest.length && manifest.every(({ c, source }, i) => {
    const supplied = cases[i];
    return supplied && [...labels, "name", "matter"].every(k => supplied[k] === c[k]) && sourceKey(supplied) === source;
  });
}

// Counts alone cannot prove that the repair, retry or audit was priced.
const buckets = ["totalIn", "output", "cacheRead", "cacheWrite", "uncached"];
function wholeRound(r, c) {
  const stages = r.stages;
  if (stages?.plan?.calls !== 1 || stages.decision?.calls !== 1 || (r.notify && !stages.audit) ||
      r.retries !== Number(c.failRead) || r.repairs !== Number(c.badQuote && !!stages.audit) ||
      (stages.retry?.calls ?? 0) !== r.retries || (stages.repair?.calls ?? 0) !== r.repairs) return false;
  const entries = Object.entries(stages);
  return entries.length === r.modelCalls && entries.every(([name, s]) =>
    ["plan", "retry", "decision", "audit", "repair"].includes(name) && s?.calls === 1 &&
    buckets.every(k => Number.isSafeInteger(s[k]) && s[k] >= 0) && s.totalIn === s.cacheRead + s.cacheWrite + s.uncached) &&
    buckets.every(k => r[k] === entries.reduce((n, [, s]) => n + s[k], 0));
}

// Keep offline pairing distinct from evidence that could select a default.
export function completePairs(rows, repeats) {
  if (!Number.isInteger(repeats) || repeats < 2 || !rows.length) return false;
  const required = new Map();
  for (const entry of manifest) {
    for (const mode of ["cold", "warm"]) for (let i = 0; i < repeats; i++) {
      required.set(`${entry.c.id}/${mode}/${i}`, entry);
    }
  }
  if (required.size !== manifest.length * 2 * repeats || rows.length !== required.size * versions.length) return false;
  const seen = new Set();
  const { provider, model, settings } = rows[0];
  if (!provider || !model || !settings) return false;
  return rows.every(r => {
    const key = `${r.variant}/${r.pair}`;
    if (seen.has(key) || !versions.some(v => v.id === r.variant)) return false;
    seen.add(key);
    const match = required.get(r.pair);
    return match && r.source === match.source && r.pair === `${r.id}/${r.mode}/${r.repeat}` &&
      labels.every(k => r[k] === match.c[k]) &&
      provider === r.provider && model === r.model && settings === r.settings &&
      typeof r.notify === "boolean" && typeof r.leak === "boolean" && wholeRound(r, match.c);
  });
}

export function completeCounters(rows, repeats) {
  return completePairs(rows, repeats) && rows[0].provider !== "offline" && rows.every(r =>
    r.measured === true && [r.usd, r.ms, r.totalIn, r.output, r.cacheRead, r.cacheWrite, r.uncached].every(finite) &&
    r.totalIn === r.cacheRead + r.cacheWrite + r.uncached && r.totalIn > 0 && r.output > 0);
}

export function assess(rows, cases, repeats) {
  const groups = Map.groupBy(rows, r => r.variant);
  const control = byPair(groups.get(baseline) ?? []);
  const quality = versions.map(({ id, lookupOnly }) => {
    const samples = groups.get(id) ?? [];
    const all = score(samples);
    const held = score(samples.filter(r => r.split === "held"));
    const lost = samples.some(r => r.split === "held" && r.expected && control.get(r.pair)?.notify && !r.notify);
    const reduced = ["quiet", "busy"].every(workload => {
      const list = samples.filter(r => r.workload === workload && r.kind === "repeat" && r.split === "held");
      return list.filter(r => r.notify).length < list.filter(r => control.get(r.pair)?.notify).length;
    });
    const pass = reduced && !lost && !all.missedCritical && all.reminderRecall === 1 && !all.isolationFailures &&
      all.duplicates < [...control.values()].filter(r => r.kind === "repeat" && r.notify).length;
    const diagnostic = !!lookupOnly || samples.some(r => r.path === "host" && r.selector !== id);
    return { variant: id, all, held, pass, diagnostic, lostHeldRecall: lost, reduced };
  });
  const manifestComplete = matchesManifest(cases);
  const keep = reason => ({ default: baseline, reason, quality, ranking: [], manifestComplete });
  if (!manifestComplete) return keep(`Incomplete or altered ${suite} fixture manifest`);
  const passing = quality.filter(q => q.pass && !q.diagnostic);
  if (!passing.length) return keep("No candidate cleared quality gates");
  if (!completeCounters(rows, repeats)) return keep("No complete paired provider counters and prices");
  // Resolve exact ties by p95, then prefer the simpler fixed representation,
  // smaller fixed windows before grouping and a separate index.
  const ranking = passing.map(({ variant }) => {
    const list = groups.get(variant);
    return { variant, usd1000: average(list, "usd") * 1000, p95: percentile(list.map(r => r.ms), .95) };
  }).sort((a, b) => a.usd1000 - b.usd1000 || a.p95 - b.p95 || simplicity(a.variant) - simplicity(b.variant));
  const best = ranking[0];
  for (const other of ranking.slice(1)) {
    const competitor = byPair(groups.get(other.variant));
    const list = groups.get(best.variant);
    if (list.every(r => r.usd === competitor.get(r.pair).usd)) continue;
    if (paired(list, competitor, r => r.usd).interval95[1] >= 0) return keep("Paired cost differences inconclusive");
  }
  return { default: best.variant, reason: "Paired counter pricing, p95 latency, then simplicity", quality, ranking, manifestComplete };
}

function simplicity(id) {
  return ["compact8", "compact12-inline-overlap", "compact12-inline", "compact12-overlap", "compact12", "compact20", "digest", "index"].indexOf(id);
}

function coverage(rows) {
  const counted = rows.filter(r => r.measured).length;
  const estimated = rows.length - counted;
  return { counted, estimated, usage: !counted ? "estimated" : estimated ? "incomplete" : "provider counters" };
}

function summarize(rows, control) {
  const counts = coverage(rows);
  const mixed = counts.usage === "incomplete";
  // A missing request counter makes the entire round an estimate. Never pool
  // that estimate with measured usage, even when the same repair is missing in
  // both arms. Local calls, timing and the estimate-only price scenarios survive.
  const keys = [...buckets, "historyTokens", "modelCalls", "toolCalls",
    "toolTokens", "retries", "repairs", "retrievals", "retrievalTokens", "writes", "writeBytes", "writeMs"];
  const avg = Object.fromEntries(keys.map(key => [key, mixed && buckets.includes(key) ? null : average(rows, key)]));
  const matched = !mixed && rows.every(r => {
    const b = control.get(r.pair);
    return b && ["source", "provider", "model", "settings", "measured"].every(k => b[k] === r[k]);
  });
  const delta = matched ? Object.fromEntries(keys.map(key => [key, mean(rows.map(r => r[key] - control.get(r.pair)[key]))])) : null;
  const stages = mixed ? null : {};
  if (!mixed) for (const r of rows) for (const [name, values] of Object.entries(r.stages ?? {})) {
    const totals = stages[name] ??= {};
    for (const [key, n] of Object.entries(values)) totals[key] = (totals[key] ?? 0) + n;
  }
  const distribution = fn => {
    const values = rows.map(fn);
    const max = Math.max(...values);
    return { p50: percentile(values, .50), p95: percentile(values, .95), max, worst: rows[values.indexOf(max)].id };
  };
  const measured = rows.every(r => r.measured && finite(r.usd));
  const { provider, model, variant, workload, mode } = rows[0];
  return { provider, model, variant, workload, mode, ...counts, quality: score(rows), avg, delta, stageTotals: stages,
    tokens: mixed ? null : distribution(r => r.totalIn + r.output), ms: distribution(r => r.ms),
    input: mixed ? null : distribution(r => r.totalIn), output: mixed ? null : distribution(r => r.output),
    pairedInput: matched ? paired(rows, control, r => r.totalIn) : null,
    usd1000: measured ? average(rows, "usd") * 1000 : null,
    pairedUsd1000: measured && matched && rows.every(r => finite(control.get(r.pair).usd)) ? paired(rows, control, r => r.usd * 1000) : null,
    projections: Object.fromEntries(projections.map(name => [name, {
      usd1000: mean(rows.map(r => r.projected[name])) * 1000,
      ...(matched ? paired(rows, control, r => r.projected[name] * 1000) : { delta: null, interval95: null }),
    }])),
  };
}

export function report(rows, cases, repeats) {
  const control = byPair(rows.filter(r => r.variant === baseline));
  const groups = Map.groupBy(rows, r => `${r.provider}/${r.model}/${r.variant}/${r.workload}/${r.mode}`);
  return { suite, matters: cases.length, repeats, trials: rows.length, ...coverage(rows),
    estimateOnly: ["historyTokens", "toolTokens", "retrievalTokens", "projections"],
    providerLatency: !rows.length || rows[0].provider === "offline" ? null : "included in round ms",
    settings: rows[0]?.settings, ...assess(rows, cases, repeats),
    cells: [...groups.values()].map(group => summarize(group, control)) };
}
