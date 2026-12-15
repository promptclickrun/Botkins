// What decision-model calls cost, and what they saved ("decision-savings-v1").
//
// A decision model (desktop/decisions.mjs) answers in one forward pass and writes no text. When its answer lets
// Botkins skip a frontier-model turn, that turn's tokens and API price are saved, less the decision call's own:
//
//   route     Project Coordinator routing sent a message straight to a confident specialist: the Coordinator's
//             triage turn is avoided.
//   wake      wake gating skipped a Coordinator wake for result cards that needed nothing.
//   workflow  a Workflow Agent step's decision gate (node.config.gate) skipped the step's agent turn.
//   router    Botkins Router (desktop/router.mjs): one routed turn's decision calls, and its saving against running
//             the frontier pool model throughout (every request that went to a cheaper model, at both prices).
//             Its `keptPlan`, `healthSkipped` and `healthFallbacks` counters say how often the decision call was
//             skipped (keep-plan), how many pool models a plan left out as unhealthy, and how often a plan fell back
//             to Single on a healthy model.
//   test      Test routing: a call with a cost and no saving.
//
// Every call is kept in `state.decisionCalls` (newest last, at most MAX_CALLS and MAX_AGE_DAYS) with its real
// tokens, its API price from the pricing engine (desktop/pricing) or the provider's reported cost, and its billing
// kind. A saving is an estimate, never a charge: the avoided turn is the median of the same bot's recent turns of the
// same kind (`basis: "observed"`), or a conservative turn of its model (`basis: "baseline"`) when there are none
// yet. Savings are clamped at 0. A saving in USD is null ("–") when the avoided model or the call has no known price.
import { randomUUID } from "node:crypto";
import { billingOf, pricer } from "./pricing/index.mjs";

export const DECISION_SAVINGS = "decision-savings-v1";
/** The decision calls kept: the newest this many, and none older than MAX_AGE_DAYS. */
export const MAX_CALLS = 5000;
export const MAX_AGE_DAYS = 120;
/** What a call was for. */
export const DECISION_KINDS = ["route", "wake", "workflow", "router", "test", "computer"];
/** Where a call happened: the Project Coordinator (route, wake, test), a Workflow (workflow) or Botkins Router (router). */
export const surfaceOf = (kind) => (kind === "computer" ? "computer" : kind === "workflow" ? "workflow" : kind === "router" ? "router" : "coordinator");
/**
 * A conservative turn of a model with no observed turns yet: a small prompt and a short reply, under what a real
 * Coordinator triage or agent turn reads (system prompt, tools, history). Documented so the estimate can be checked.
 */
export const BASELINE_TURN = Object.freeze({ input: 6000, output: 300 });
/** The observed turns a baseline reads: at most this many, from the last LOOKBACK_DAYS. */
const SAMPLE = 40;
const LOOKBACK_DAYS = 30;
const DAY = 86400000;

const round = (usd) => Math.round(usd * 1e9) / 1e9;
const finite = (n) => typeof n === "number" && Number.isFinite(n);
const median = (list) => {
  if (!list.length) return null;
  const sorted = list.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
/** All the tokens a turn moved: input, cache read and written, and output. */
export const turnTokens = (u) => (Number(u?.input) || 0) + (Number(u?.cacheRead) || 0) + (Number(u?.cacheWrite) || 0) + (Number(u?.output) || 0);

/**
 * A decision call's own price at API list price: the pricing engine's for its model, else what the provider reported
 * (OpenRouter's `usage.cost`), else null. Never $0 for an unknown price.
 */
export function decisionApiCost({ model, input = 0, output = 0, reported }, price = pricer()) {
  const listed = price.cost({ model, input, output });
  if (finite(listed)) return listed;
  return finite(reported) && reported >= 0 ? round(reported) : null;
}

/**
 * The turn a decision avoided, estimated from the workspace's own runs. `match(run)` picks the runs of the same kind
 * (the coordinator's triage turns, its wakes, one workflow step's turns); `model` is the model that turn would run on,
 * for the conservative baseline when nothing matches. Returns { tokens, apiCost, basis, samples, model }.
 */
export function avoidedTurn(runs, { match, model, provider, now = Date.now() }, price = pricer()) {
  const since = now - LOOKBACK_DAYS * DAY;
  const seen = [];
  for (let i = runs.length - 1; i >= 0 && seen.length < SAMPLE; i--) {
    const run = runs[i];
    if (!run?.usage || run.status === "Working" || !(run.time >= since) || !match(run)) continue;
    seen.push(run);
  }
  if (seen.length) {
    const priced = seen.filter((run) => finite(run.usage.apiCost) && run.usage.priced !== false).map((run) => run.usage.apiCost);
    return {
      tokens: Math.round(median(seen.map((run) => turnTokens(run.usage)))),
      apiCost: priced.length ? round(median(priced)) : null,
      basis: "observed",
      samples: seen.length,
      model: seen[0].usage.model || seen[0].model?.model || model || null,
    };
  }
  const apiCost = model ? price.cost({ model, ...BASELINE_TURN }) : null;
  return { tokens: BASELINE_TURN.input + BASELINE_TURN.output, apiCost: finite(apiCost) ? apiCost : null, basis: "baseline", samples: 0, model: model ?? null, ...(provider && { provider }) };
}

/** What a call saved against the turn it avoided, clamped at 0: { savedTokens, savedUsd } (savedUsd null when unpriced). */
export function savingOf(call, avoided) {
  if (!avoided) return { savedTokens: 0, savedUsd: 0 };
  const spentTokens = (call.input || 0) + (call.output || 0);
  const savedTokens = Math.max(0, Math.round((avoided.tokens || 0) - spentTokens));
  const savedUsd = finite(avoided.apiCost) && finite(call.apiCost) ? Math.max(0, round(avoided.apiCost - call.apiCost)) : null;
  return { savedTokens, savedUsd };
}

const clip = (s, n) => (typeof s === "string" ? s.slice(0, n) : undefined);

/**
 * One decision call as kept: its spend, and its saving when `avoided` is the turn it let Botkins skip. `entry` is
 * { provider, model, kind, input, output?, cost? (provider-reported USD), latencyMs, projectId?, workflowId?, nodeId?,
 * botId? }. Returns the record (not yet stored).
 */
export function decisionCall(entry, { avoided = null, saving = null, now = Date.now(), price = pricer() } = {}) {
  const kind = DECISION_KINDS.includes(entry.kind) ? entry.kind : "test";
  const input = Math.max(0, Math.round(Number(entry.input) || 0));
  const output = Math.max(0, Math.round(Number(entry.output) || 0));
  const apiCost = decisionApiCost({ model: entry.model, input, output, reported: entry.cost }, price);
  // No decision call (a routed turn that kept its plan or failed open): no billing kind, no spend.
  const billing = entry.model ? billingOf({ provider: entry.provider }) : undefined;
  const call = {
    id: "dc_" + randomUUID().slice(0, 12),
    at: now,
    kind,
    surface: surfaceOf(kind),
    provider: clip(entry.provider, 40),
    model: clip(entry.model, 128),
    input,
    output,
    ...(finite(entry.latencyMs) && { durationMs: Math.max(0, Math.round(entry.latencyMs)) }),
    ...(billing && { billing }),
    apiCost: entry.model ? apiCost : 0,
    priced: entry.model ? apiCost !== null : true,
    // What the provider really charged, for an API key (a plan or a local model charges nothing per call).
    ...(billing === "api" && finite(entry.cost) && { cost: round(entry.cost) }),
    ...(entry.projectId && { projectId: clip(entry.projectId, 80) }),
    ...(entry.workflowId && { workflowId: clip(entry.workflowId, 80) }),
    ...(entry.nodeId && { nodeId: clip(entry.nodeId, 80) }),
    ...(entry.botId && { botId: clip(entry.botId, 80) }),
  };
  if (avoided) {
    const { savedTokens, savedUsd } = savingOf(call, avoided);
    call.avoided = {
      tokens: avoided.tokens,
      apiCost: avoided.apiCost,
      basis: avoided.basis,
      samples: avoided.samples ?? 0,
      ...(avoided.model && { model: clip(avoided.model, 128) }),
    };
    call.savedTokens = savedTokens;
    call.savedUsd = savedUsd;
  } else if (saving) {
    // A routed turn's saving, already net of the router's own calls (router.mjs routerSaving).
    // `routedTokens` (tokens served by a cheaper model) is tracked separately from `savedTokens` (avoided turns).
    const routedTokens = Math.max(0, Math.round(saving.routedTokens || 0));
    const avoidedTokens = Math.max(0, Math.round(saving.savedTokens || 0));
    call.avoided = {
      tokens: avoidedTokens,
      routedTokens,
      apiCost: null,
      basis: "router",
      samples: 0,
      ...(saving.model && { model: clip(saving.model, 128) }),
      ...(saving.pattern && { pattern: clip(saving.pattern, 12) }),
    };
    call.routedTokens = routedTokens;
    call.savedTokens = avoidedTokens;
    // A router estimate can be negative: its judges, reviewers and revisions may cost more than they save.
    call.savedUsd = finite(saving.savedUsd) ? round(saving.savedUsd) : null;
    if (saving.job) call.job = clip(saving.job, 80);
    // Router v2.3 counters: a kept plan, the pool models a plan skipped as unhealthy, and health fallbacks to Single.
    for (const key of ["keptPlan", "keptOnTimeout", "healthSkipped", "healthFallbacks"]) {
      const n = Math.max(0, Math.round(Number(saving[key]) || 0));
      if (n) call[key] = Math.min(n, 99);
    }
  }
  return call;
}

/** Keeps a call in `state.decisionCalls`, dropping the oldest past the limits. Returns the call. */
export function storeDecisionCall(state, call, now = Date.now()) {
  const list = Array.isArray(state.decisionCalls) ? state.decisionCalls : (state.decisionCalls = []);
  list.push(call);
  const oldest = now - MAX_AGE_DAYS * DAY;
  let drop = Math.max(0, list.length - MAX_CALLS);
  while (drop < list.length && !(list[drop].at >= oldest)) drop++;
  if (drop) list.splice(0, drop);
  return call;
}

/**
 * Attaches the avoided turn to a call kept earlier: a routing call learns only after it answered whether a
 * specialist took the turn. Returns the call, or null when it is gone.
 */
export function markAvoided(state, callId, avoided) {
  const call = state.decisionCalls?.find((c) => c.id === callId);
  if (!call || call.avoided) return call ?? null;
  const { savedTokens, savedUsd } = savingOf(call, avoided);
  call.avoided = { tokens: avoided.tokens, apiCost: avoided.apiCost, basis: avoided.basis, samples: avoided.samples ?? 0, ...(avoided.model && { model: clip(avoided.model, 128) }) };
  call.savedTokens = savedTokens;
  call.savedUsd = savedUsd;
  return call;
}

// ── Reports ──────────────────────────────────────────────────────────────────────────────────────
const blankSide = () => ({ calls: 0, routedTurns: 0, keptOnTimeout: 0, input: 0, output: 0, apiCost: 0, apiPriced: 0, cost: 0, priced: 0, avoided: 0, routingSavedTokens: 0, routingRoutedTokens: 0, routingSavedUsd: 0, savedPriced: 0, savedUnpriced: 0, keptPlan: 0, healthSkipped: 0, healthFallbacks: 0, billing: {} });
function addCall(total, call) {
  // A routed turn that made no decision call (keep-plan, or one that failed open) is counted, never as a call.
  if (call.kind === "router") total.routedTurns++;
  if (call.model || call.kind !== "router") total.calls++;
  total.keptPlan += call.keptPlan || 0;
  total.keptOnTimeout += call.keptOnTimeout || 0;
  total.healthSkipped += call.healthSkipped || 0;
  total.healthFallbacks += call.healthFallbacks || 0;
  total.input += call.input || 0;
  total.output += call.output || 0;
  if (finite(call.apiCost)) {
    total.apiCost = round(total.apiCost + call.apiCost);
    total.apiPriced++;
  }
  if (finite(call.cost)) {
    total.cost = round(total.cost + call.cost);
    total.priced++;
  }
  // Each billing kind apart: never added into one spend.
  if (!call.model && call.kind === "router") return addSaving(total, call);
  const kind = (total.billing[call.billing || "unknown"] ??= { calls: 0, apiCost: 0, apiPriced: 0, cost: 0, priced: 0 });
  kind.calls++;
  if (finite(call.apiCost)) {
    kind.apiCost = round(kind.apiCost + call.apiCost);
    kind.apiPriced++;
  }
  if (finite(call.cost)) {
    kind.cost = round(kind.cost + call.cost);
    kind.priced++;
  }
  addSaving(total, call);
}
function addSaving(total, call) {
  if (call.avoided) {
    // Only count an avoided turn when a turn was actually skipped (not when Botkins Router shifted work to a cheaper model).
    if (call.avoided.basis !== "router" || (call.savedTokens || 0) > 0) total.avoided++;
    total.routingSavedTokens += Math.max(0, call.savedTokens || 0);
    total.routingRoutedTokens += Math.max(0, call.routedTokens ?? call.avoided.routedTokens ?? 0);
    if (finite(call.savedUsd)) {
      total.routingSavedUsd = round(total.routingSavedUsd + (call.avoided.basis === "router" ? call.savedUsd : Math.max(0, call.savedUsd)));
      total.savedPriced++;
    } else total.savedUnpriced++;
  }
}

/** The decision calls in [from, to), of one billing kind and one avoided bot when asked. */
export function decisionCallsBetween(state, from, to, { billing, botId } = {}) {
  return (state.decisionCalls ?? []).filter((c) => c.at >= from && c.at < to && (billing === undefined || (c.billing || "unknown") === billing) && (botId === undefined || c.botId === botId));
}

/**
 * The Decision routing part of a usage report: totals, the Coordinator and Workflows apart, and each kind. Savings
 * are estimated (`estimated: true`); `routingSavedUsd` counts only the calls whose saving has a price, and
 * `savedUnpriced` says how many avoided turns had none. Null when there were no calls.
 */
export function decisionSummary(calls) {
  if (!calls.length) return null;
  const totals = blankSide();
  const bySurface = { coordinator: blankSide(), workflow: blankSide(), router: blankSide() };
  const byKind = {};
  for (const call of calls) {
    addCall(totals, call);
    if (call.surface === 'computer') addCall(bySurface.computer ??= blankSide(), call);
    else addCall(bySurface[call.surface === "workflow" || call.surface === "router" ? call.surface : "coordinator"], call);
    addCall((byKind[call.kind] ??= blankSide()), call);
  }
  return { estimated: true, ...totals, bySurface, byKind };
}
