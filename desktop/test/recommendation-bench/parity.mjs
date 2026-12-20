import { selector } from "./host.mjs";
import { completeCounters, completePairs, report } from "./report.mjs";

const key = r => `${r.variant}/${r.pair}`;
const fields = ["source", "provider", "model", "settings", "notify", "leak", "modelCalls", "retries", "repairs"];
const spread = values => [Math.min(...values), Math.max(...values)];
const mean = values => values.reduce((n, x) => n + x, 0) / values.length;

// The same decision can have different wire costs. Host reads include an
// automatic source recheck; a lookup may ride planning instead of the tool.
// Never transfer estimates, prices, latency or a winner from the reference.
export function parityReport(rows, reference, cases, repeats) {
  const result = report(rows, cases, repeats);
  const expected = new Map(reference.map(r => [key(r), r]));
  const matches = r => {
    const prior = expected.get(key(r));
    return prior && prior.path === undefined && r.path === "host" && r.selector === selector(r.variant) &&
      fields.every(k => r[k] === prior[k]);
  };
  const complete = result.manifestComplete && completePairs(rows, repeats) && completePairs(reference, repeats);
  const mismatches = rows.filter(r => !matches(r));
  const parity = { complete, pairs: rows.length - mismatches.length, referenceRounds: reference.length,
    mismatches: mismatches.length, referenceCounted: reference.filter(r => r.measured).length,
    referenceCounters: completeCounters(reference, repeats), hostCounters: completeCounters(rows, repeats),
    variants: [...Map.groupBy(rows, r => r.variant)].map(([variant, list]) => {
      const groups = [...Map.groupBy(list, r => `${r.id}/${r.mode}`).values()];
      const changes = groups.filter(g => g.some(r => r.notify !== g[0].notify)).length;
      const trials = [...Map.groupBy(list, r => r.repeat).values()];
      const held = list.filter(r => r.split === "held");
      const critical = held.filter(r => r.kind === "critical");
      const byLoad = load => held.filter(r => r.workload === load && r.kind === "repeat");
      const dup = load => [byLoad(load).filter(r => r.notify).length, byLoad(load).length];
      return { variant, n: list.length, drift: list.filter(r => !matches(r)).length, changes, comparisons: groups.length,
        quiet: dup("quiet"), busy: dup("busy"), critical: [critical.filter(r => r.notify).length, critical.length],
        duplicates: spread(trials.map(t => t.filter(r => r.kind === "repeat" && r.notify).length)),
        planning: list.filter(r => r.planningLookupTokens > 0).length,
        source: list.filter(r => r.sourceLookupTokens > 0).length,
        inputDifference: list.every(r => matches(r) && !r.measured && !expected.get(key(r)).measured)
          ? mean(list.map(r => r.totalIn - expected.get(key(r)).totalIn)) : null };
    }) };
  const keep = reason => ({ ...result, parity, default: "lines8", ranking: [], reason });
  if (!complete) return keep("Incomplete or altered paired manifest");
  if (mismatches.length) return keep("Host and reference diverged");
  if (!parity.referenceCounters || !parity.hostCounters) return keep("No complete paired provider counters and prices");
  return { ...result, parity };
}
