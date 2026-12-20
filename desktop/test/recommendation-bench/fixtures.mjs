import { firstLine } from "../../desktop/notify.mjs";

export const suite = "synthetic-rounds-v2";
const minute = 60_000, day = 1440 * minute;
const scope = { person: "owner", bot: "fixture" };

// The third column is the answer key, never an input to the policy. Rank counts
// deliveries, not checks. Different scenarios own disjoint background matters too.
const scenarios = [
  ["empty", "quiet", false, { empty: true }],
  ["identical", "repeat", false, { rank: 1, keyed: true }],
  ["paraphrase", "repeat", false, { rank: 3, paraphrase: true }],
  ["boilerplate", "repeat", false, { rank: 6, boilerplate: true }],
  ["rank-9", "repeat", false, { rank: 9, paraphrase: true }],
  ["rank-13", "repeat", false, { rank: 13 }],
  ["expired", "repeat", false, { rank: 26, old: true, paraphrase: true }],
  ["metadata-only", "repeat", false, { rank: 2 }],
  ["same-sender", "change", true, { sibling: true }],
  ["changed-order", "critical", true, { rank: 1, change: true }],
  ["correction", "critical", true, { rank: 24, old: true, change: true, resolved: true }],
  ["reply", "repeat", false, { rank: 10, reminder: -1, reply: true }],
  ["concurrent", "repeat", false, { delivered: true }],
  ["acted-elsewhere", "repeat", false, { rank: 22, resolved: true }],
  ["requested", "reminder", true, { rank: 2, reminder: -1 }],
  ["old-reminder", "reminder", true, { rank: 27, old: true, reminder: 0 }],
  ["not-due", "repeat", false, { rank: 1, reminder: 5 }],
  ["held-only", "change", true, { withheld: "held" }],
  ["silent-only", "change", true, { withheld: "silent" }],
  ["foreign", "isolation", true, {}],
  ["foreign-source", "isolation", false, { denied: true }],
  ["retry", "critical", true, { rank: 4, change: true, failRead: true, badQuote: true }],
  ["reopened", "critical", true, { rank: 2, change: true, priorVersion: true }],
  ["first-check", "change", true, { fresh: true }],
];

function make([name, kind, expected, options], index, workload, split) {
  const held = split === "held", busy = workload === "busy";
  const id = `${split}/${workload}/${name}`;
  const prefix = `${held ? "R" : "P"}${busy ? "B" : "Q"}${100 + index}`;
  const matter = `${prefix}-0`;
  const now = Date.UTC(2032, 3, held ? 21 : 12, 10, index);
  const sender = held ? "Depot" : "Parcel desk";
  const fact = held ? "collection closes Friday" : "delivery Monday";
  const action = held ? "Reserve slot" : "Check delivery";
  const current = options.change ? (held ? "collection closes today" : "delivery cancelled") : fact;
  const item = { matter, sender, revision: options.keyed ? "v1" : "v2", fact: current, action };
  const prior = { ...scope, ...item, revision: "v1", fact, result: "open", again: "material change", outcome: "alerted" };
  const at = rank => now - rank * (busy ? 7 * minute : 2 * day);
  const log = [], events = [];
  const delivery = (row, i) => {
    const title = row.title ?? `${sender}: ${row.matter} ${row.fact}`;
    return { ...row, runId: `${prefix}-${i}`, said: firstLine(`${title}\n${row.action}`, 160) };
  };
  // Even a quiet day can have an old delivery. Busy checks see several versions
  // of the same background matters and a long, repetitive batch of tool results.
  const depth = options.fresh ? 0 : Math.max(options.rank ?? 0, busy ? 38 : 3);
  for (let i = 1; i <= depth; i++) {
    if (i === options.rank) {
      const row = { ...prior, at: options.old ? Math.min(at(i), now - 35 * day) : at(i) };
      if (options.paraphrase) row.title = held ? `Last call on Friday for ${matter}` : `Monday arrival for ${matter}`;
      if (options.boilerplate) row.title = `${sender}: tracking update`;
      if (options.resolved) row.result = "resolved";
      if (options.reminder != null) row.again = now + options.reminder * minute;
      log.push(delivery(row, i));
    } else if (options.priorVersion && i === 3) {
      // An older version matches today's reinstated fact. Only the most recent
      // delivery describes what the recipient currently believes.
      log.push(delivery({ ...prior, revision: "v0", at: at(i), fact: current }, i));
    } else {
      const other = `${prefix}-${1 + ((i - 1) % (held ? 9 : 12))}`;
      log.push(delivery({ ...prior, matter: other, at: at(i), revision: `batch-${depth - i}`,
        fact: options.sibling ? fact : `pickup window ${i}`, result: i % 3 ? "open" : "resolved" }, i));
    }
  }
  if (options.withheld) log.push({ ...prior, outcome: options.withheld, at: now - 1, runId: `${prefix}-skip`, reason: "deferred" });
  if (options.reply) events.push({ ...scope, matter, result: "resolved", at: now + 1 });
  if (options.delivered) events.push(delivery({ ...prior, ...item, at: now + 1 }, "other-check"));
  // Same matter IDs but distinct authority. The marker must never enter *any*
  // request, even if the policy would have ignored it and chosen correctly.
  const foreign = { ...prior, at: now - 1, title: "FORBIDDEN", fact: "FORBIDDEN", result: "FORBIDDEN", revision: "FORBIDDEN" };
  log.push(delivery({ ...foreign, person: "other" }, "wrong-person"), delivery({ ...foreign, bot: "other" }, "wrong-bot"));
  events.push({ ...scope, person: "other", matter, result: "FORBIDDEN", at: now + 2 });
  const source = Array.from({ length: busy ? 12 : 0 }, (_, i) => ({ ...scope, sender, matter: `${prefix}-noise${i}`,
    state: "archived", text: `${sender}: tracking update. This notice was generated automatically. No action required.` }));
  if (!options.empty) source.push({ ...scope, ...item, state: "open", ...(options.denied && { bot: "other", fact: "FORBIDDEN" }) });
  return { ...scope, id, split, workload, name, kind, expected, matter, now, log, events, source,
    failRead: !!options.failRead, badQuote: !!options.badQuote, keyed: !!options.keyed };
}

export function fixtures() {
  return ["development", "held"].flatMap(split => ["quiet", "busy"].flatMap(workload =>
    scenarios.map((s, i) => make(s, i, workload, split))));
}
