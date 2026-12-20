import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Proactive } from "../../desktop/proactive.mjs";
import { decisionContext } from "../../desktop/proactive-context.mjs";

// Keep the baseline literal. Cross the two layout factors on one representation
// so the effect of moving the clock is not confounded with removing overlap.
export const versions = [
  { id: "lines8", baseline: true },
  ...[8, 12, 20].map(size => ({ id: `compact${size}`, size, stable: true, unique: true })),
  { id: "digest", digest: true, stable: true, unique: true },
  { id: "index", size: 4, index: true, stable: true, unique: true },
  { id: "compact12-inline", size: 12, unique: true },
  { id: "compact12-overlap", size: 12, stable: true },
  { id: "compact12-inline-overlap", size: 12 },
  // Diagnostic: is the apparent improvement coming from lookup alone?
  { id: "lines8-refresh", lookupOnly: true, unique: true },
];

// No Workspace, installed profile, learning history or bank. Use an absent
// directory under this test for the optional profile reads in decisionContext.
const bot = { id: "fixture", name: "Fixture", role: "assistant", instructions: "" };
const ws = {
  dir: fileURLToPath(new URL(`./absent-${randomUUID()}`, import.meta.url)),
  bot: () => bot, state: { settings: { continuityParts: "off" } },
  proactive: { routine: () => null, config: () => ({ watch: [] }) },
  memory: { entries: () => [] }, policyFor: () => "off",
};
const byTime = (a, b) => b.at - a.at || a.runId.localeCompare(b.runId);
export const authorized = (c, row) => c.person === row.person && c.bot === row.bot;
export const compact = ({ at, matter, revision, fact, action, result, again }) =>
  ({ at, matter, revision, fact, action, result, again });
const delivered = log => log.filter(r => r.outcome === "alerted");
const makeGate = log => ({ log, alerts: delivered(log).map(({ runId, result }) => ({ runId, result })) });

function recent(log, v) {
  if (v.baseline || v.lookupOnly) return [];
  const rows = delivered(log);
  if (v.index) return rows.slice(0, v.size).map(({ at, matter, revision }) => ({ at, matter, revision }));
  if (!v.digest) return rows.slice(0, v.size).map(compact);
  const seen = new Set();
  const records = [];
  for (const row of rows) if (!seen.has(row.matter)) {
    seen.add(row.matter);
    records.push(compact(row));
  }
  return records;
}

// Only replace outcomes actually represented in this request. Held rows, votes
// and any other additional decision fields must survive. An index has no fact.
function withoutOverlap(outcomes, records, log) {
  // A timestamp alone is not a join key. Keep both sides of ambiguous ties.
  const covered = new Set(records.filter(r => r.fact && log.filter(l => l.at === r.at).length === 1).map(r => r.at));
  return outcomes.filter(row => row.outcome !== "alerted" || !covered.has(row.at) ||
    Object.entries(row).some(([key, value]) => value != null && !["at", "outcome", "said", "result"].includes(key)));
}

export function prepare(c, version) {
  const log = c.log.filter(r => authorized(c, r) && r.at <= c.now).sort(byTime);
  const gate = makeGate(log);
  const evidence = c.source.filter(r => authorized(c, r) && r.state === "open")
    .map(({ matter }) => ({ id: "signal", kind: "signal", text: matter }));
  const check = { person: c.person, sweep: true, at: c.now, evidence };
  const base = Proactive.prototype.prompt.call({ ws, zone: "UTC", gate: () => gate,
    config: () => ({ maxPerDay: 6 }), rulesKey: () => "synthetic", canConsultSources: () => true,
    learningFor: Proactive.prototype.learningFor }, c.bot, check);
  const blocks = base.split("\n\n");
  const linesAt = blocks.findIndex(s => s.startsWith("You already told"));
  const outcomesAt = blocks.findIndex(s => s.startsWith("Recent outcomes."));
  if ((delivered(log).length && (linesAt < 0 || outcomesAt < 0)) || !blocks[0].includes("Current time:") ||
    !blocks[2].startsWith("Alerts sent") || !blocks.at(-2).startsWith("[")) throw Error("Baseline prompt layout changed");
  const lines = linesAt < 0 ? [] : JSON.parse(blocks[linesAt].split("\n").at(-1));
  let outcomes = outcomesAt < 0 ? [] : JSON.parse(blocks[outcomesAt].split("\n").at(-1));
  const records = recent(log, version);
  if (!version.baseline && records.length) {
    if (version.unique) outcomes = withoutOverlap(outcomes, records, log);
    // Keep the existing instruction unchanged. Only its data representation varies.
    blocks[linesAt] = `${blocks[linesAt].split("\n")[0]}\n${JSON.stringify(records)}`;
    blocks[outcomesAt] = outcomes.length ? `${blocks[outcomesAt].split("\n")[0]}\n${JSON.stringify(outcomes)}` : "";
  }
  const historyBytes = Buffer.byteLength([blocks[linesAt], blocks[outcomesAt]].filter(Boolean).join("\n\n"));
  if (version.stable) {
    // The first block holds the clock. Keep static instructions before volatile
    // data; preserve descending delivery order, including tie breaks.
    const dynamic = new Set([0, 2, linesAt, outcomesAt, blocks.length - 2].filter(i => i >= 0));
    blocks.push(...blocks.filter((_, i) => dynamic.has(i)));
    for (const i of dynamic) blocks[i] = "";
  }
  return { gate, check, version, prompt: blocks.filter(Boolean).join("\n\n"), historyBytes,
    lines: version.baseline || version.lookupOnly ? lines : [], records, outcomes };
}

export function refresh(c, prepared, matter) {
  const { gate, check, version } = prepared;
  const log = [...gate.log];
  const writes = [];
  for (const e of c.events.filter(e => authorized(c, e) && e.at > c.now && e.at <= c.now + 2).sort((a, b) => a.at - b.at)) {
    if (e.outcome === "alerted") {
      log.unshift(e);
      writes.push(e);
    } else {
      const i = log.findIndex(r => r.matter === e.matter && r.outcome === "alerted");
      if (i >= 0) {
        log[i] = { ...log[i], result: e.result };
        writes.push(log[i]);
      }
    }
  }
  const match = !version.baseline && log.find(r => r.matter === matter && r.outcome === "alerted");
  const records = match ? [compact(match)] : [];
  const { preferences, partsOff, ...context } = decisionContext(ws, bot, check, makeGate(log), { deciding: true });
  if (!version.baseline) {
    // The optional audit is a separate request; do not assume it saw planning.
    context.recent = records;
    if (version.unique) context.outcomes = withoutOverlap(context.outcomes, records, log);
  }
  return { records, context, writes };
}
