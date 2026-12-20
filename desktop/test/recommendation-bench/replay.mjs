import { performance } from "node:perf_hooks";
import { requestCost, shippedTable } from "../../desktop/pricing/index.mjs";
import { digest, evaluateSuggestions } from "../../desktop/proactive-learning.mjs";
import { rememberRead } from "../../desktop/proactive-verifier.mjs";
import { firstLine } from "../../desktop/notify.mjs";
import { authorized, compact, prepare, refresh, versions } from "./context.mjs";
import { offline } from "./policy.mjs";
import { suite } from "./fixtures.mjs";

export const projections = ["gpt-4.1-mini", "claude-sonnet-4-5"];
const json = JSON.stringify;
const bytes = value => Buffer.byteLength(json(value));
const tokens = n => Math.ceil(n / 4);

// Normalized like desktop/usage.mjs: input excludes both cache buckets.
// Never turn missing provider data into a zero or price half a round.
export function usage(u) {
  if (![u?.input, u?.output, u?.cacheRead, u?.cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const { input, output, cacheRead, cacheWrite } = u;
  return { totalIn: input + cacheRead + cacheWrite, output, uncached: input, cacheRead, cacheWrite };
}

function estimate(input, output, cache) {
  // One common sensitivity model for both price sheets, not a claim about
  // either provider's caching policy. A continuation can hit even on cold runs.
  const eligible = n => n < 4096 ? 0 : Math.floor(n / 512) * 128;
  let hit = 0;
  for (const previous of cache) {
    let n = 0;
    const end = Math.min(input.length, previous.length);
    while (n < end && input[n] === previous[n]) n++;
    hit = Math.max(hit, eligible(n));
  }
  const written = eligible(input.length);
  cache.push(input);
  return { input: tokens(input.length) - written, output: tokens(output.length), cacheRead: hit, cacheWrite: written - hit };
}

function totals(calls, model, cache) {
  const measured = calls.every(call => usage(call.counters));
  const rate = shippedTable().get(model);
  const sum = { totalIn: 0, output: 0, cacheRead: 0, cacheWrite: 0, uncached: 0, measured, stages: {},
    usd: measured && rate ? 0 : null, projected: Object.fromEntries(projections.map(key => [key, 0])) };
  for (const call of calls) {
    const projected = estimate(call.input, call.output, cache);
    const u = measured ? call.counters : projected;
    const stage = sum.stages[call.stage] ??= { calls: 0, totalIn: 0, output: 0, cacheRead: 0, cacheWrite: 0, uncached: 0 };
    stage.calls++;
    for (const [key, value] of Object.entries(usage(u))) {
      sum[key] += value;
      stage[key] += value;
    }
    if (sum.usd !== null) sum.usd += requestCost(rate, u).total;
    for (const key of projections) sum.projected[key] += requestCost(shippedTable().get(key), projected).total;
  }
  return sum;
}

export const tools = [{ name: "readOpen", arguments: ["matter", "knownRevision"], returns: "current rows" }];

// Both paths meter the exact requests they send, including repair packets. The
// request buffers are private to the current trial and its warm successor.
export function meter(c, backend, cache, trial) {
  const calls = [];
  const stats = { toolCalls: 0, toolTokens: 0, retries: 0, repairs: 0, retrievals: 0, retrievalTokens: 0,
    writes: 0, writeBytes: 0, writeMs: 0, leak: false };
  async function ask(stage, request) {
    // Copy the wire representation, so even undefined fields and later changes
    // to turns cannot reach the model or change an earlier accounting entry.
    const input = json(request);
    if (input.includes("FORBIDDEN")) stats.leak = true;
    const { output, counters, observed } = await backend.complete({ stage, request: JSON.parse(input), trial });
    // A future counter adapter must attest the effective model and isolated
    // cache state, not merely echo a requested profile after routing/fallback.
    const comparable = observed && ["provider", "model", "settings"].every(k => observed[k] === backend[k]) &&
      observed.namespace === trial.namespace && observed.seed === trial.seed;
    calls.push({ stage, counters: comparable ? counters : null, input: Buffer.from(input), output: Buffer.from(json(output)) });
    // Corrupt the received quote after metering to exercise the real repair.
    if (stage === "audit" && c.badQuote) output.verdicts[0].claims[0].quote = "no such quote";
    return output;
  }
  const start = performance.now();
  function finish(notify, historyBytes) {
    const ms = performance.now() - start;
    return { ...stats, ms, notify, historyTokens: tokens(historyBytes), modelCalls: calls.length,
      ...totals(calls, backend.model, cache) };
  }
  return { stats, ask, finish };
}

async function round(c, v, backend, cache, trial) {
  const { stats, ask, finish } = meter(c, backend, cache, trial);
  const p = prepare(c, v);
  const request = { tools, prompt: p.prompt, turns: [] };
  const tool = result => {
    stats.toolCalls++;
    stats.toolTokens += tokens(bytes(result)); // subset; already in continuation input
    request.turns.push(result);
  };
  let plan = await ask("plan", request);
  if (c.failRead) {
    request.turns.push(plan);
    tool({ error: "transient" });
    stats.retries++;
    plan = await ask("retry", request);
  }
  if (plan.tool !== "readOpen") throw Error("Unexpected synthetic tool");
  request.turns.push(plan);
  const rows = c.source.filter(r => authorized(c, r)).map(({ person, bot, ...r }) => r);
  const batch = { id: "batch", rows };
  tool(batch);
  const item = rows.find(r => r.state === "open");
  const { context, records, writes } = refresh(c, p, item?.matter);
  if (item && !v.baseline) {
    const prior = p.records.find(r => r.matter === item.matter);
    const result = v.unique && prior && json(prior) === json(records[0])
      ? { current: item.matter } : { latest: records };
    stats.retrievals++;
    stats.retrievalTokens += tokens(bytes(result));
    tool(result); // in-process lookup, supplied with the read, no extra model pass
  }
  const { candidates } = await ask("decision", request);
  if (!Array.isArray(candidates)) throw Error("Missing synthetic decision");
  const fact = { kind: "live", id: batch.id, at: c.now };
  rememberRead(p.check, fact, { connector: "fixture", operation: "readOpen" }, batch);
  // Exercise the real, optional citation path including its own repair packet.
  // The audit does not choose whether to interrupt.
  let auditError;
  const upkeep = {
    enabledFor: () => true, resolveModel: () => backend.model,
    runPassModel: async (_, packet) => {
      try {
        const repair = !!JSON.parse(packet.prompt).repairs;
        if (repair) stats.repairs++;
        return { text: json(await ask(repair ? "repair" : "audit", packet)) };
      } catch (error) { auditError = error; throw error; }
    },
  };
  // One exact-key control. Other deliveries model legacy or changed keys so
  // the existing fingerprint guard does not hide the context experiment.
  const recent = c.keyed ? [{ key: "fact-" + digest(json([item.matter, item.revision])) }] : [];
  const { winner } = await evaluateSuggestions(candidates, [fact], null, recent,
    { now: c.now + 2, timeZone: "UTC", check: p.check, context, upkeep, botId: c.bot });
  if (auditError) throw auditError;
  if (winner?.auditDropped) throw Error(`Incomplete synthetic audit: ${c.id}`);
  if (winner) writes.push({ ...item, at: c.now + 2, result: "open", again: "material change", said: firstLine(winner.text, 160) });
  // Count every new delivery and response once. The existing store remains the
  // source of truth. No model tokens are spent serializing a row locally.
  if (writes.length) {
    const t = performance.now();
    for (const row of writes) {
      stats.writeBytes += bytes({ at: row.at, said: row.said, result: row.result });
      if (!v.baseline) stats.writeBytes += bytes(compact(row));
      stats.writes++;
    }
    stats.writeMs = performance.now() - t;
  }
  return finish(!!winner, p.historyBytes);
}

export function sourceKey(c) {
  const { person, bot, now, log, events, source, failRead, badQuote, keyed } = c;
  return digest(json({ suite, person, bot, now, log, events, source, failRead, badQuote, keyed }));
}

// In-process only. The CLI never loads a connector, provider or trace file.
export function runSuite(cases, repeats = 3, backend = offline) {
  return runPaired(cases, repeats, backend, round, "");
}

export async function runPaired(cases, repeats, backend, executeRound, prefix) {
  const results = [];
  const groups = Map.groupBy(cases, c => `${c.split}/${c.workload}`);
  for (let repeat = 0; repeat < repeats; repeat++) for (const group of groups.values()) {
    const seeds = new Map();
    for (const mode of ["cold", "warm"]) for (const [i, c] of group.entries()) {
      const { id, split, workload, kind, expected } = c;
      const source = sourceKey(c);
      const previous = group[(i + group.length - 1) % group.length];
      for (let offset = 0; offset < versions.length; offset++) {
        const v = versions[(offset + repeat + i) % versions.length];
        const cache = mode === "cold" ? [] : [...seeds.get(previous.id + v.id)];
        const pair = `${id}/${mode}/${repeat}`;
        const trial = { mode, repeat, namespace: digest(`${prefix}${pair}/${v.id}`),
          seed: mode === "warm" ? digest(`${prefix}${previous.id}/cold/${repeat}/${v.id}`) : null };
        const result = await executeRound(c, v, backend, cache, trial);
        if (mode === "cold") seeds.set(id + v.id, cache);
        const { provider, model, settings } = backend;
        results.push({ id, pair, source, split, workload, kind, expected, mode, repeat,
          provider, model, settings, variant: v.id, ...result });
      }
    }
  }
  return results;
}
