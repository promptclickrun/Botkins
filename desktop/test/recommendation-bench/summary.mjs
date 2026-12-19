import { shippedTable } from "../../desktop/pricing/index.mjs";
import { projections } from "./replay.mjs";

const pct = n => n == null ? "n/a" : `${(100 * n).toFixed(1)}%`;
const range = (values, format) => values.map(format).join("..");
const whole = n => n.toFixed(0);
const usd = n => n.toFixed(3);
const compact = n => n.toFixed(2);
const table = (columns, rows) => {
  const data = [columns.split(" "), ...rows].map(row => row.map(String));
  const widths = data[0].map((_, i) => Math.max(...data.map(row => row[i].length)));
  return data.map(row => row.map((s, i) => i ? s.padStart(widths[i]) : s.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
};

export function summary(result) {
  const { cells, quality } = result;
  const name = c => `${c.workload}/${c.mode}/${c.variant}`;
  const verdict = `Review default: ${result.default}. ${result.reason}. No production change.`;
  // The offline comparison below assumes all layouts and both workloads. A
  // diagnostic subset or counter adapter may have no valid paired intervals.
  if (!result.manifestComplete || result.counted || cells.length !== quality.length * 4 || cells.some(c => !c.delta)) {
    return [
      `Recommendation replay | ${result.suite} | ${result.trials} rounds`, verdict,
      "Counts are whole rounds. Mixed counter and estimate cells have unavailable token aggregates.",
      table("Provider/Model/Load/Cache/Layout Counted Estimated Usage In Out", cells.map(c => [
        `${c.provider}/${c.model}/${name(c)}`, c.counted, c.estimated, c.usage,
        c.avg.totalIn == null ? "n/a" : whole(c.avg.totalIn), c.avg.output == null ? "n/a" : whole(c.avg.output)])),
    ].join("\n");
  }
  const prices = projections.map(model => {
    const r = shippedTable().get(model);
    return `${model}: ${[r.input, r.output, r.cacheRead, r.cacheWrite].map(v => Number((v * 1e6).toFixed(6))).join(" / ")}`;
  });
  const variants = quality.map(q => q.variant);
  const order = c => variants.indexOf(c.variant) + variants.length * ((c.workload === "quiet" ? 0 : 2) + (c.mode === "cold" ? 0 : 1));
  const sorted = cells.toSorted((a, b) => order(a) - order(b));
  const byLoad = sorted.filter(c => c.mode === "cold");
  const diagnostic = quality.find(q => q.diagnostic).held;
  const busy = id => sorted.find(c => c.workload === "busy" && c.mode === "warm" && c.variant === id).avg;
  return [
    `Recommendation replay | ${result.suite} | Node ${process.versions.node} | ${cells[0].provider}/${cells[0].model}`,
    verdict,
    "From desktop: npm ci --offline --ignore-scripts (with a populated cache) or use installed locked dependencies.",
    "Run: node test/recommendation-bench/run.mjs (add --json for all aggregates, including per-stage totals)",
    `Regression: node --test test/recommendation-bench.test.mjs`,
    "",
    `${result.trials} local rounds = ${result.matters} distinct matters x ${result.repeats} repeats x cold/warm x ${quality.length} layouts.`,
    `Each cost cell: ${cells[0].counted} counter rounds, ${cells[0].estimated} estimated rounds, ${cells[0].quality.matters} matters. Same sources and settings (${result.settings}).`,
    `Provider-counter rounds: ${result.counted}. Actual provider tokens, cache use, spend and latency: unavailable.`,
    "Measured: stub and tool invocations, decisions, serialized write bytes and local wall time. External calls: 0.",
    "Estimated: UTF-8 bytes / 4 rounded up per request or response. Prefix sharing starts at 1024 estimated tokens",
    "in 128-token blocks. Cold starts empty but may hit on continuations. Warm seeds from a different matter",
    "in the same split, workload, version and repeat. These are sensitivities, not provider cache guarantees.",
    "Prices per million input / output / cache read / cache write from desktop/pricing/prices.json:",
    ...prices.map((p, i) => `  ${i ? "B" : "A"} ${p}`),
    "",
    "Quality of the visibility probe, not model performance",
    "The real planning prompt includes up to eight first lines and twelve outcomes. The deterministic probe",
    "matches visible matter + fact text or the latest structured fact. A due repeat overrides unchanged facts.",
    "The real candidate evaluator runs with one exact-key control and a stubbed citation audit, not a live host.",
    "No bank, learning, connector, live summarization or delivery. Contention is an ordered event replay.",
    "Held-out matters use different IDs, facts and wording. Scenarios share templates. Intervals are descriptive.",
    "The expired repeat is reworded and older than all three compact windows. Only a full fixture manifest can rank layouts.",
    "Compact = newest delivered records. Digest = newest per matter. Index = four timestamps, keys and revisions.",
    "Inline keeps the clock early. Overlap keeps redundant outcomes. Otherwise structured layouts put stable",
    "instructions first and remove covered outcomes. Lines8-refresh isolates lookup without changing planning.",
    "Dup = repeat alerts / repeat opportunities. P = correct alerts / alerts. R = correct alerts / expected.",
    "95% Wilson range counts distinct repeat matters with any failure, not independent copies of each replay.",
    table("Layout Split Rounds Dup Rate Wilson95 P R MissChange Critical ReminderHits IsolationFaults ProbeGate", quality.flatMap(q =>
      ["all", "held"].map(split => {
        const s = q[split];
        return [q.variant, split, s.n, `${s.duplicates}/${s.repeats}`, pct(s.duplicateRate), range(s.repeat95, pct),
          pct(s.precision), pct(s.recall), s.missedChanges, s.missedCritical, `${s.reminderHits}/${s.reminders}`,
          s.isolationFailures, q.variant === "lines8" ? "control" : q.diagnostic ? "diagnostic" : q.pass ? "pass" : "fail"];
      }))),
    ...quality.filter(q => q.held.failures.length).map(q => `${q.variant} held failures: ${[...new Set(q.held.failures.map(f => f.split("/").at(-1)))].join(", ")}`),
    "",
    "Whole-round means and tails by workload and cache state",
    "In = uncached + read + write (rounded separately). Out includes plans, retries, decisions, audits and repairs.",
    "dIn and dOut are paired differences from lines8. p50/p95 cover total input + output. A and B are projected",
    "USD per 1000 rounds, not measured bills. dA95 is the approximate 95% interval for the paired cost difference",
    "using the standard error across matter means. JSON includes B intervals, input/output tails and call deltas.",
    table("Load/Cache/Layout In dIn Out dOut Uncached Read Write p50 p95 A/1k B/1k dA95", sorted.map(c => {
      const { avg: a, delta: d } = c;
      const [one, two] = projections.map(k => c.projections[k]);
      return [name(c), ...[a.totalIn, d.totalIn, a.output, d.output, a.uncached, a.cacheRead, a.cacheWrite, c.tokens.p50, c.tokens.p95].map(whole),
        usd(one.usd1000), usd(two.usd1000), range(one.interval95, usd)];
    })),
    "",
    "Work per round (same counts warm and cold)",
    "Hist = planning history tokens. Model = simulated requests. Tools include source attempts and local refresh.",
    "Result tokens include the lookup subset and are already charged in continuation input. Retries and repairs",
    "are included in Model. Writes amortize new deliveries and responses. WriteB counts serialized bytes,",
    "not disk I/O. No extra model writes. Provider-specific tool fees, storage and transport overhead unknown.",
    table("Load/Layout Hist Model Tools Retry Repair ResultTok Lookups LookupTok Writes WriteB", byLoad.map(({ workload, variant, avg: a }) => [
      `${workload}/${variant}`, whole(a.historyTokens), ...[a.modelCalls, a.toolCalls, a.retries, a.repairs].map(compact),
      whole(a.toolTokens), compact(a.retrievals), whole(a.retrievalTokens), compact(a.writes), whole(a.writeBytes)])),
    "",
    "Local wall time in ms, including in-memory writes, excluding pricing and cache simulation. Nearest-rank tails.",
    "Timing varies with scheduling and runtime warmup. No inference or network time. Maxima retained, not trimmed.",
    table("Load/Cache/Layout p50ms p95ms MaxMs Slowest MaxTokens Largest", sorted.map(c => [name(c),
      ...[c.ms.p50, c.ms.p95, c.ms.max].map(usd), c.ms.worst, c.tokens.max, c.tokens.worst])),
    "",
    `Lookup with unchanged planning: ${diagnostic.failures.length} failed held-out matters out of ${diagnostic.matters}.`,
    `Busy compact12: removing overlap saved ${whole(busy("compact12-overlap").totalIn - busy("compact12").totalIn)} estimated input tokens per round.`,
    `Moving the clock behind stable instructions added ${whole(busy("compact12").cacheRead - busy("compact12-inline").cacheRead)} simulated cache reads (tokens) per warm round.`,
    "Review: do not select a window from this run. All structured layouts refresh the matching matter before",
    "decision. The probe can use that lookup even on a miss in planning. It cannot establish what a model will",
    "investigate, how well it interprets paraphrases, or whether a larger window changes that behavior.",
    "Before changing the default, repeat with matched provider counters, effective settings and cache isolation.",
    "Require critical and reminder hits, fewer duplicates, no lost held-out positives and no scope failures.",
    "Rank by counter-priced cost, then p95 and simplicity. Keep lines8 on uncertainty. After any separately",
    "approved rollout, compare aggregate usage and outcomes by workload with the control and revert on regression.",
  ].join("\n");
}
