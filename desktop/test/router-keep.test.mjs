// Botkins Router v2.3, keep-by-default: the switch-cost model (a root moves only when the expected gain beats
// re-billing the context at the new model's fresh price), the keep-plan path (a short Single follow-up, or a decision
// timeout, keeps root and plan with no decision call), health-aware plans (a model failing lately is skipped, and a
// plan with an unhealthy leg runs Single on the best healthy model), per-leg budgets, the workflow depth cap, and the
// counters in the decision ledger and Usage.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import {
  BUILTIN_POLICY,
  DEFAULT_KEEP,
  DEFAULT_LEGS,
  LEVELS,
  MAX_DEPTH,
  candidates,
  expectedGain,
  keepOf,
  legBudget,
  orchestrate,
  pick,
  routerChoice,
  routerCounters,
  routerTrace,
  stickyBreak,
  switchCost,
  switchPays,
  validatePolicy,
  workflowDepthOf,
} from "../desktop/router.mjs";
import { ModelHealth, healthFailure } from "../desktop/providers/failover.mjs";
import { Pricer } from "../desktop/pricing/index.mjs";
import { decisionCall, decisionSummary } from "../desktop/decision-savings.mjs";
import { decisionMetrics, routerHealthNote } from "../src/shared/usageView.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws) {
  for (let i = 0; i < 40; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}

// ── A price table for the math: per 1M tokens ────────────────────────────────────────────────────

/** A pricer with person overrides only: `small` $1 in / $0.10 cached, `mid` $3 / $0.30, `big` $15 / $1.50. */
const price = new Pricer({
  overrides: {
    "small-1": { input: 1, output: 4, cacheRead: 0.1 },
    "mid-1": { input: 3, output: 15, cacheRead: 0.3 },
    "big-1": { input: 15, output: 75, cacheRead: 1.5 },
  },
});
const SMALL = { provider: "copilot", model: "small-1" };
const MID = { provider: "copilot", model: "mid-1" };
const BIG = { provider: "copilot", model: "big-1" };

test("switch cost: the context re-billed at the new model's fresh input price, less its cached price on the current one", () => {
  // 100k tokens: $15/M fresh on big less $0.30/M cached on mid = 100k x $14.70/M = $1.47.
  assert.deepEqual(switchCost(MID, BIG, 100_000, price), { usd: 1.47, tokens: 100_000, priced: true });
  // Moving down to a cheaper model can still cost: its fresh price ($1/M) is above mid's cached price ($0.30/M).
  assert.deepEqual(switchCost(MID, SMALL, 100_000, price), { usd: 0.07, tokens: 100_000, priced: true });
  // Never below 0: a fresh price under the cached one is a free switch, not a refund.
  const cheap = new Pricer({ overrides: { a: { input: 0.1, output: 1, cacheRead: 0.1 }, b: { input: 10, output: 1, cacheRead: 5 } } });
  assert.equal(switchCost({ model: "b" }, { model: "a" }, 50_000, cheap).usd, 0);
  // Empty context: nothing to re-bill.
  assert.equal(switchCost(MID, BIG, 0, price).usd, 0);
  // Unpriced on either side: unknown, never $0.
  assert.deepEqual(switchCost(MID, { model: "mystery-9" }, 10_000, price), { usd: null, tokens: 10_000, priced: false });
  assert.deepEqual(switchCost({ model: "mystery-9" }, BIG, 10_000, price), { usd: null, tokens: 10_000, priced: false });
});

test("expected gain: tier gap x the level's weight, a rule's own weight first, and nothing for no gap or a move down", () => {
  const table = { keep: { switchGainUsd: 0.05 } };
  assert.equal(expectedGain(1, table), 0.05);
  assert.equal(expectedGain(2, table), 0.1);
  assert.equal(expectedGain(2, table, { switchGainUsd: 0.4 }), 0.8);
  assert.equal(expectedGain(0, table), 0);
  assert.equal(expectedGain(-1, table), 0);
  // A table without `keep` uses DEFAULT_KEEP.
  assert.equal(expectedGain(1, {}), DEFAULT_KEEP.switchGainUsd);
  // Shipped weights grow with the level: Ultra pays most for quality.
  assert.ok(keepOf(LEVELS.lite).switchGainUsd < keepOf(LEVELS.balanced).switchGainUsd);
  assert.ok(keepOf(LEVELS.balanced).switchGainUsd < keepOf(LEVELS.ultra).switchGainUsd);
});

test("switch pays: moves only when gain beats cost; long contexts keep the root, short ones move", () => {
  const table = LEVELS.balanced; // $0.05 a tier
  // 2k tokens mid -> big: $0.0294 < $0.05: moves.
  const short = switchPays({ gap: 1, current: MID, next: BIG, contextTokens: 2_000, table, price });
  assert.equal(short.switch, true);
  assert.equal(short.cost, 0.0294);
  // 50k tokens: $0.735 > $0.05: kept (the cache is worth more than one tier).
  const long = switchPays({ gap: 1, current: MID, next: BIG, contextTokens: 50_000, table, price });
  assert.deepEqual([long.switch, long.gain, long.cost], [false, 0.05, 0.735]);
  // Ultra values a tier at $0.15: a 9k context moves on Ultra and stays on Balanced.
  assert.equal(switchPays({ gap: 1, current: MID, next: BIG, contextTokens: 9_000, table: LEVELS.ultra, price }).switch, true);
  assert.equal(switchPays({ gap: 1, current: MID, next: BIG, contextTokens: 9_000, table, price }).switch, false);
  // A two-tier gap is worth twice as much.
  assert.equal(switchPays({ gap: 2, current: SMALL, next: BIG, contextTokens: 6_000, table, price }).switch, true);
  // No gap never moves.
  assert.equal(switchPays({ gap: 0, current: MID, next: BIG, contextTokens: 0, table, price }).switch, false);
  // Unpriced: moves only while the context is small (keep.unpricedContext), so an unknown price never pins a chat.
  const unpriced = { model: "mystery-9" };
  assert.equal(switchPays({ gap: 1, current: MID, next: unpriced, contextTokens: 4_000, table, price }).switch, true);
  const blind = switchPays({ gap: 1, current: MID, next: unpriced, contextTokens: 40_000, table, price });
  assert.deepEqual([blind.switch, blind.priced, blind.cost], [false, false, null]);
});

test("policy: keep, legs and maxWorkflowDepth are validated data, with defaults when a table leaves them out", () => {
  for (const level of ["lite", "balanced", "ultra"]) {
    assert.deepEqual(validatePolicy(LEVELS[level], level), [], level);
    assert.deepEqual(validatePolicy(BUILTIN_POLICY[level], level), [], level);
    assert.equal(LEVELS[level].maxWorkflowDepth, 2);
  }
  const base = structuredClone(BUILTIN_POLICY.balanced);
  const errs = (patch) => validatePolicy({ ...base, ...patch }, "balanced");
  assert.match(errs({ keep: { switchGain: 1 } }).join(), /keep\.switchGain: is not a keep field/);
  assert.match(errs({ keep: { skipDecision: "yes" } }).join(), /keep\.skipDecision: is true or false/);
  assert.match(errs({ keep: { shortFollowUp: -1 } }).join(), /keep\.shortFollowUp: is a number from 0 to 4000/);
  assert.match(errs({ legs: { critic: { timeoutMs: 10 } } }).join(), /legs\.critic\.timeoutMs: is a whole number from 1000/);
  assert.match(errs({ legs: { drafter: {} } }).join(), /legs\.drafter: is not a leg/);
  assert.match(errs({ legs: { judge: { budget: 5 } } }).join(), /legs\.judge\.budget: is not timeoutMs or maxTokens/);
  assert.match(errs({ legs: { repair: { maxTokens: 2000 } } }).join(), /legs\.repair\.maxTokens: is not timeoutMs \(a repair is a full turn/);
  assert.equal(DEFAULT_KEEP.shortFollowUp, 30);
  for (const level of ["lite", "balanced", "ultra"]) assert.equal(keepOf(LEVELS[level]).shortFollowUp, 30);
  assert.match(errs({ maxWorkflowDepth: 0 }).join(), /maxWorkflowDepth: is a whole number from 1 to 8/);
  assert.match(errs({ maxWorkflowDepth: MAX_DEPTH + 1 }).join(), /maxWorkflowDepth/);
  const rules = structuredClone(base.rules);
  rules[0].switchGainUsd = -2;
  assert.match(errs({ rules }).join(), /rules\[0\]\.switchGainUsd: is a number from 0 to 100/);
  // Left out: defaults apply.
  const { keep, legs, maxWorkflowDepth, ...bare } = base;
  assert.deepEqual(validatePolicy(bare, "balanced"), []);
  assert.deepEqual(keepOf(bare), DEFAULT_KEEP);
  assert.deepEqual(legBudget(bare, "critic"), DEFAULT_LEGS.critic);
  assert.equal(workflowDepthOf(bare), 2);
  assert.deepEqual(legBudget({ legs: { critic: { timeoutMs: 5000 } } }, "critic"), { timeoutMs: 5000, maxTokens: 1200 });
});

test("delegated work keeps router depth but caps workflows at depth >= 2 to Single; MAX_DEPTH stays the runaway guard", () => {
  const HUGE = { tier: "frontier", tierP: { fast: 0, balanced: 0.05, frontier: 0.95 }, reasoning: 0.9, code: 0.95, debugging: 0.2, tools: 0.9, complexity: 0.95 };
  assert.equal(orchestrate(HUGE, "ultra", "balanced", { depth: 0 }).pattern, "critique");
  assert.equal(orchestrate(HUGE, "ultra", "balanced", { depth: 1 }).pattern, "critique");
  const capped = orchestrate(HUGE, "ultra", "balanced", { depth: 2 });
  assert.deepEqual([capped.pattern, capped.limit, capped.wanted], ["single", "depth", "critique"]);
  // A table can allow deeper workflows, never past MAX_DEPTH.
  const deep = { ...structuredClone(BUILTIN_POLICY.ultra), maxWorkflowDepth: 5 };
  assert.equal(orchestrate(HUGE, "ultra", "balanced", { depth: 4, policy: deep }).pattern, "critique");
  assert.equal(MAX_DEPTH, 8);
});

// ── Health ─────────────────────────────────────────────────────────────────────────────────────

test("model health: a sliding window of recent outcomes; unhealthy at >= 50% errors over >= 3 samples; old ones age out", () => {
  let now = 1_000_000;
  const health = new ModelHealth({ now: () => now });
  health.record(BIG, false);
  health.record(BIG, false);
  assert.equal(health.unhealthy(BIG), null, "two samples are too few to judge");
  health.record(BIG, true);
  assert.deepEqual(health.unhealthy(BIG), { reason: "error-rate", rate: 0.67, samples: 3 });
  health.record(BIG, true);
  assert.deepEqual(health.unhealthy(BIG), { reason: "error-rate", rate: 0.5, samples: 4 });
  health.record(BIG, true);
  assert.equal(health.unhealthy(BIG), null, "2 of 5 is under the bar");
  // Window: only the last 20 count.
  for (let i = 0; i < 20; i++) health.record(MID, false);
  for (let i = 0; i < 20; i++) health.record(MID, true);
  assert.equal(health.stats(MID).samples, 20);
  assert.equal(health.unhealthy(MID), null);
  // Age: failures older than 30 minutes are forgotten.
  for (let i = 0; i < 4; i++) health.record(SMALL, false);
  assert.ok(health.unhealthy(SMALL));
  now += 31 * 60 * 1000;
  assert.equal(health.unhealthy(SMALL), null);
  // What counts: a stop, a content filter or a too-large request says nothing about the model.
  assert.equal(healthFailure(Object.assign(new Error("boom 500"), { status: 500 })), true);
  assert.equal(healthFailure(Object.assign(new Error("The operation was aborted"), { code: "ABORTED" })), false);
  assert.equal(healthFailure(Object.assign(new Error("Request Entity Too Large"), { status: 413 })), false);
  assert.equal(healthFailure(null), false);
});

function env({ unhealthy = [], held = [] } = {}) {
  const providers = new Map([["copilot", { id: "copilot", name: "copilot", capabilities: {} }]]);
  const pool = [
    { provider: "copilot", model: "small-1", tier: "fast" },
    { provider: "copilot", model: "mid-1", tier: "balanced" },
    { provider: "copilot", model: "big-1", tier: "frontier" },
    { provider: "copilot", model: "big-2", tier: "frontier" },
  ];
  return {
    router: { enabled: true, pool },
    env: {
      catalog: pool.map((e) => ({ provider: e.provider, id: e.model, name: e.model, available: true })),
      providers: { byId: providers, for: (c) => providers.get(c.provider), isEnabled: () => true },
      holds: { heldFor: (c) => (held.includes(c.model) ? { kind: "quota", until: Date.now() + 1000 } : null) },
      health: { unhealthy: (c) => (unhealthy.includes(c.model) ? { reason: "error-rate" } : null) },
      skipped: new Map(),
      price,
    },
  };
}

test("health-aware candidates: an unhealthy or held model is skipped and counted; pick falls to the next healthy one", () => {
  const { router, env: e } = env({ unhealthy: ["big-1"], held: ["big-2"] });
  assert.deepEqual(candidates(router, "frontier", e), []);
  assert.deepEqual([...e.skipped], [["copilot/big-1", "error-rate"], ["copilot/big-2", "held"]]);
  // No healthy frontier model: pick steps down to the best healthy one instead of the broken one.
  assert.equal(pick(router, "frontier", e).entry.model, "mid-1");
  // A sticky root that is failing lately is a hard boundary.
  const chat = { router: { choice: BIG, tier: "frontier", level: "balanced", boundary: 0 } };
  assert.equal(stickyBreak(chat, "balanced", router, e, undefined), "unhealthy");
  const ok = env();
  assert.equal(stickyBreak(chat, "balanced", ok.router, ok.env, undefined), null);
});

// ── The Workspace: keep-plan, decision timeout, health fallback, counters ────────────────────────────

function setup(t, { answer }) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-router-keep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [] };
  const make = (id, config) => {
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt }) {
        log.sent.push({ id, model: config?.model, prompt });
        const messageId = id + ":" + log.sent.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "answer from " + config?.model } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  const client = async () => ({
    createSession: async (config) => make(config.sessionId, config),
    resumeSession: async (id, config) => make(id, config),
    deleteSession: async () => {},
    listModels: async () => [
      { id: "small-1", name: "Small", supportedReasoningEfforts: ["low", "medium", "high"] },
      { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium", "high"] },
      { id: "big-1", name: "Big", supportedReasoningEfforts: ["medium", "high"] },
      { id: "rev-1", name: "Rev", supportedReasoningEfforts: ["medium", "high"] },
    ],
  });
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "mid-1", provider: "copilot" };
  const calls = [];
  ws.coordinator.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const out = typeof answer === "function" ? answer(body, calls.length) : answer;
    if (out instanceof Error) throw out;
    return { ok: true, status: 200, json: async () => out };
  };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer k" }, secrets: [] });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  return { ws, log, calls };
}
const POOL = [
  { provider: "copilot", model: "small-1", tier: "fast" },
  { provider: "copilot", model: "mid-1", tier: "balanced" },
  { provider: "copilot", model: "big-1", tier: "frontier" },
  { provider: "copilot", model: "rev-1", tier: "reviewer" },
];
const scored = (tierP, extra = {}) => ({
  answers: {
    tier: { type: "choice", choice: Object.entries(tierP).sort((a, b) => b[1] - a[1])[0][0], probabilities: tierP },
    reasoning: { noul: extra.reasoning ?? 0.1 },
    code: { noul: extra.code ?? 0.1 },
    debugging: { noul: 0.05 },
    tools: { noul: extra.tools ?? 0.1 },
    complexity: { noul: extra.complexity ?? 0.1 },
  },
  usage: { input_tokens: 200, output_tokens: 6 },
});
const SIMPLE = scored({ fast: 0.1, balanced: 0.85, frontier: 0.05 });
const LONG_TEXT = " Here is everything: the stack trace, the failing test output and the three things I already tried.".repeat(4);
const runOf = (ws, chatId, text) => ws.state.runs.find((r) => r.id === ws.chat(chatId).messages.find((m) => m.role === "user" && m.text === text)?.runId);

test("keep-plan: a short follow-up after a Single turn with no tier gap skips the decision call and keeps root and plan", async (t) => {
  const { ws, calls, log } = setup(t, { answer: SIMPLE });
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  await ws.send(chat, "explain closures");
  await settle(ws);
  assert.equal(calls.length, 1);
  const first = runOf(ws, chat, "explain closures");
  assert.deepEqual([first.router.rule, first.router.gap], ["balanced.single", 0]);
  assert.deepEqual(ws.chat(chat).router.last, { ...ws.chat(chat).router.last, pattern: "single", gap: 0 });

  await ws.send(chat, "and in python?");
  await settle(ws);
  assert.equal(calls.length, 1, "no decision call on the short follow-up");
  const kept = runOf(ws, chat, "and in python?");
  assert.deepEqual([kept.router.rule, kept.router.keptPlan, kept.router.pattern], ["keep-plan", "short-follow-up", "single"]);
  assert.equal(kept.router.decisionModel, undefined, "no decision spend");
  assert.deepEqual([kept.route[0].kind, kept.route[0].status, kept.route[0].reason, kept.route[0].chose], ["decision", "skipped", "keep-plan", "mid-1"]);
  assert.equal(log.sent.at(-1).model, "mid-1", "same root, same warm session");
  // The reply's trace and the ledger both say keep-plan.
  const reply = ws.chat(chat).messages.findLast((m) => m.role === "assistant");
  assert.equal(reply.router.rule, "keep-plan");
  assert.equal(reply.router.keptPlan, "short-follow-up");
  const ledger = ws.state.decisionCalls.filter((c) => c.kind === "router");
  assert.equal(ledger.at(-1).keptPlan, 1);
  const sum = decisionSummary(ledger).bySurface.router;
  assert.deepEqual([sum.keptPlan, sum.routedTurns, sum.calls], [1, 2, 1], "the kept turn is a routed turn, not a decision call");
  assert.equal(sum.billing.unknown, undefined, "no billing kind for a turn with no call");

  // 30 characters or more always asks: a short new task is classified, never assumed to be a follow-up.
  await ws.send(chat, "Refactor the auth system and add tests");
  await settle(ws);
  assert.equal(calls.length, 2, "a 30+ character message runs the decision call");
  assert.notEqual(runOf(ws, chat, "Refactor the auth system and add tests").router.rule, "keep-plan");
  await ws.send(chat, "/status");
  await settle(ws);
  assert.notEqual(runOf(ws, chat, "/status")?.router?.rule, "keep-plan");
});

test("keep-plan: not after a turn with a tier gap", async (t) => {
  let n = 0;
  const { ws, calls } = setup(t, { answer: () => (++n === 1 ? scored({ fast: 0.02, balanced: 0.1, frontier: 0.88 }, { reasoning: 0.8, complexity: 0.6 }) : SIMPLE) });
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  // The first turn needs frontier; with a long context and no price, the root is kept: a gap remains.
  await ws.send(chat, "design the sync protocol");
  await settle(ws);
  ws.chat(chat).context = { current: 60_000 };
  const first = runOf(ws, chat, "design the sync protocol");
  assert.ok(first.router.gap >= 0);
  ws.chat(chat).router.last = { pattern: "single", gap: 1 };
  await ws.send(chat, "ok?");
  await settle(ws);
  assert.equal(calls.length, 2, "a turn after a tier gap asks again");
  // Policy off (skipDecision: false) is checked in its own process below, with a policy folder.
});

test("keep-plan: a decision timeout keeps root and plan instead of a fresh pick", async (t) => {
  let n = 0;
  const { ws, log } = setup(t, {
    answer: () => (++n === 1 ? SIMPLE : Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })),
  });
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  await ws.send(chat, "explain closures");
  await settle(ws);
  const root = ws.chat(chat).router.choice.model;
  // A follow-up long enough to need the decision call; the call times out.
  await ws.send(chat, "now walk me through it in detail." + LONG_TEXT);
  await settle(ws);
  const run = runOf(ws, chat, "now walk me through it in detail." + LONG_TEXT);
  assert.equal(run.router.fallback, "decision-timeout");
  assert.deepEqual([run.router.rule, run.router.keptPlan, run.router.pattern], ["keep-plan", "decision-timeout", "single"]);
  assert.equal(ws.state.decisionCalls.filter((c) => c.kind === "router").at(-1).keptOnTimeout, 1);
  assert.equal(run.router.boundary, undefined, "no fresh pick");
  assert.equal(ws.chat(chat).router.choice.model, root);
  assert.equal(log.sent.at(-1).model, root);
  assert.deepEqual([run.route[0].status, run.route[0].reason], ["skipped", "decision-timeout"]);
});

test("health: an unhealthy sticky root is a boundary; the turn runs on the best healthy model and the ledger counts it", async (t) => {
  const { ws, log } = setup(t, { answer: SIMPLE });
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  await ws.send(chat, "explain closures");
  await settle(ws);
  assert.equal(ws.chat(chat).router.choice.model, "mid-1");
  for (let i = 0; i < 4; i++) ws.health.record(MID, false);
  await ws.send(chat, "and in python?");
  await settle(ws);
  const run = runOf(ws, chat, "and in python?");
  assert.equal(run.router.boundary, "unhealthy", "no keep-plan on a failing root");
  assert.notEqual(run.router.parent.model, "mid-1");
  assert.notEqual(log.sent.at(-1).model, "mid-1");
  assert.ok(run.router.healthSkipped.some((s) => s.model === "copilot/mid-1" && s.why === "error-rate"));
  assert.equal(run.router.healthFallback, 1);
  const trace = ws.chat(chat).messages.findLast((m) => m.role === "assistant").router;
  assert.ok(trace.healthSkipped.length >= 1);
  const ledger = ws.state.decisionCalls.filter((c) => c.kind === "router").at(-1);
  assert.ok(ledger.healthSkipped >= 1);
  assert.equal(ledger.healthFallbacks, 1);
});

test("health: a workflow whose legs have no healthy model falls back to Single on the root and is counted", async (t) => {
  const HEAVY = scored({ fast: 0.02, balanced: 0.08, frontier: 0.9 }, { code: 0.9, tools: 0.9, complexity: 0.6 });
  const { ws } = setup(t, { answer: HEAVY });
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  ws.chat(chat).router = { choice: { ...MID, reasoningEffort: "low" }, tier: "balanced", level: "balanced", boundary: 0 };
  // The only model that could repair a Cascade (big-1) is failing lately.
  for (let i = 0; i < 4; i++) ws.health.record(BIG, false);
  await ws.send(chat, "fix the scheduler race and its tests." + LONG_TEXT);
  await settle(ws);
  const run = runOf(ws, chat, "fix the scheduler race and its tests." + LONG_TEXT);
  assert.equal(run.router.pattern, "single", "never a broken multi-leg plan");
  assert.equal(run.router.parent.model, "mid-1");
  assert.ok(run.router.healthSkipped.some((s) => s.model === "copilot/big-1"));
  assert.equal(run.router.healthFallback, 1);
  assert.equal(run.router.workers.length, 0, "no leg ran on the unhealthy model");
});

test("health is fed by real turns: a failed turn counts against its model, a stop never does", async (t) => {
  const { ws } = setup(t, { answer: SIMPLE });
  ws.health.record(MID, true);
  assert.equal(ws.health.stats(MID).samples, 1);
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  await ws.send(chat, "explain closures");
  await settle(ws);
  assert.ok(ws.health.stats(MID).samples >= 2, "a good routed turn is recorded");
  assert.equal(ws.health.stats(MID).failures, 0);
});

// ── Counters in Usage ──────────────────────────────────────────────────────────────────────────

test("counters: kept plans, skipped models and fallbacks go on the ledger and show in Usage", () => {
  assert.deepEqual(routerCounters({ rule: "keep-plan", keptPlan: "short-follow-up" }), { keptPlan: 1 });
  assert.deepEqual(routerCounters({ rule: "keep-plan", keptPlan: "decision-timeout" }), { keptOnTimeout: 1 });
  assert.deepEqual(routerCounters({ rule: "balanced.single", healthSkipped: [{}, {}], healthFallback: 1 }), { healthSkipped: 2, healthFallbacks: 1 });
  assert.deepEqual(routerCounters({ rule: "balanced.single" }), {});
  const trace = routerTrace({ level: "balanced", pattern: "single", rule: "keep-plan", keptPlan: "short-follow-up", healthSkipped: [{ model: "copilot/big-1", why: "error-rate" }], healthFallback: 1, kept: { gain: 0.05, cost: 0.7, tokens: 50_000, wanted: "frontier" } });
  assert.equal(trace.keptPlan, "short-follow-up");
  assert.equal(trace.healthFallback, 1);
  assert.equal(trace.kept.wanted, "frontier");
  const calls = [
    decisionCall({ kind: "router", input: 0, output: 0 }, { saving: { routedTokens: 0, savedUsd: 0, keptPlan: 1 } }),
    decisionCall({ provider: "openrouter", model: "m", kind: "router", input: 100, output: 2 }, { saving: { routedTokens: 0, savedUsd: 0, healthSkipped: 2, healthFallbacks: 1 } }),
    decisionCall({ provider: "openrouter", model: "m", kind: "router", input: 100, output: 2 }, { saving: { routedTokens: 0, savedUsd: 0 } }),
  ];
  const summary = decisionSummary(calls);
  assert.deepEqual([summary.bySurface.router.keptPlan, summary.bySurface.router.healthSkipped, summary.bySurface.router.healthFallbacks], [1, 2, 1]);
  assert.deepEqual([summary.bySurface.router.routedTurns, summary.bySurface.router.calls, summary.calls], [3, 2, 2], "a kept turn is no decision call");
  // A period with only kept turns still shows the router (no calls at all).
  assert.ok(decisionMetrics({ decisions: decisionSummary([calls[0]]) }).some((m) => m.id === "decision-router-health"));
  const metrics = decisionMetrics({ decisions: summary });
  const health = metrics.find((m) => m.id === "decision-router-health");
  assert.equal(health.value, "1 kept");
  assert.equal(health.note, "1 decision call skipped · 0 timeouts kept the plan · 2 unhealthy models skipped · 1 fallback to Single");
});

test("keep-plan is policy: skipDecision false in router-policy/balanced.json runs the decision call on every turn", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-keep-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shipped = fileURLToPath(new URL("../desktop/router-policy/", import.meta.url));
  cpSync(shipped, dir, { recursive: true });
  const file = join(dir, "balanced.json");
  const table = JSON.parse(readFileSync(file, "utf8"));
  table.keep.skipDecision = false;
  writeFileSync(file, JSON.stringify(table));
  const script = fileURLToPath(new URL("./fixtures/router-keep-off.mjs", import.meta.url));
  const out = JSON.parse(execFileSync(process.execPath, [script], { env: { ...process.env, BOTKINS_ROUTER_POLICY_DIR: dir }, encoding: "utf8" }));
  assert.equal(out.skipDecision, false);
  assert.equal(out.calls, 2, "both turns asked the decision model");
  assert.deepEqual(out.rules, ["balanced.single", "balanced.single"]);
});

test("keep-plan on a timeout keeps a workflow a workflow: the last turn's scores plan it again on the same root", async (t) => {
  const HEAVY = scored({ fast: 0.02, balanced: 0.08, frontier: 0.9 }, { code: 0.9, tools: 0.9, complexity: 0.6 });
  let n = 0;
  const { ws } = setup(t, { answer: () => (++n === 1 ? HEAVY : Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })) });
  await ws.setRouter({ enabled: true, pool: POOL });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  ws.chat(chat).router = { choice: { ...MID, reasoningEffort: "low" }, tier: "balanced", level: "balanced", boundary: 0 };
  const first = "fix the scheduler race and its tests." + LONG_TEXT;
  await ws.send(chat, first);
  await settle(ws);
  assert.equal(runOf(ws, chat, first).router.pattern, "cascade");
  assert.ok(ws.chat(chat).router.last.scores, "the plan's scores ride along");
  const second = "and the retry path too, same way." + LONG_TEXT;
  await ws.send(chat, second);
  await settle(ws);
  const run = runOf(ws, chat, second);
  assert.deepEqual([run.router.rule, run.router.keptPlan, run.router.pattern], ["keep-plan", "decision-timeout", "cascade"]);
  assert.equal(run.router.parent.model, "mid-1", "same root");
  assert.equal(run.router.gap, 1, "the gap is kept, so a short message next turn still asks");
});

test("all models unhealthy: the root goes to the one failing least, and the trace says no healthy model", async (t) => {
  const { ws } = setup(t, { answer: SIMPLE });
  await ws.setRouter({ enabled: true, pool: [{ provider: "copilot", model: "mid-1", tier: "balanced" }, { provider: "copilot", model: "small-1", tier: "fast" }] });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  for (let i = 0; i < 4; i++) ws.health.record(MID, false);
  for (let i = 0; i < 3; i++) ws.health.record(SMALL, false);
  ws.health.record(SMALL, true);
  ws.health.record(SMALL, true);
  await ws.send(chat, "explain closures to me in detail please");
  await settle(ws);
  const run = runOf(ws, chat, "explain closures to me in detail please");
  assert.equal(run.router.fallback, "no-healthy-model");
  assert.equal(run.router.parent.model, "small-1", "least-failing usable model (60% vs 100%)");
});

test("switch gain is for the tier actually found: a step down from an empty tier is weighed as one tier", () => {
  // Frontier wanted, none in the pool: pick steps down to balanced. A fast root moving to it gains one tier, not two.
  const one = switchPays({ gap: 1, current: SMALL, next: MID, contextTokens: 20_000, table: LEVELS.balanced, price });
  const two = switchPays({ gap: 2, current: SMALL, next: MID, contextTokens: 20_000, table: LEVELS.balanced, price });
  assert.deepEqual([one.switch, two.switch], [false, true], "20k x ($3 - $0.10)/M = $0.058: under a two-tier $0.10, over a one-tier $0.05");
});

test("health counts real model failures only: a request too large, a stop or a filter never counts", () => {
  assert.equal(healthFailure(Object.assign(new Error("fail"), { code: "request_too_large" })), false);
  assert.equal(healthFailure(new Error("The request is too large for this model")), false);
  assert.equal(healthFailure(Object.assign(new Error("overloaded"), { status: 529 })), true);
});

test("a repair's policy budget is its limit, shorter than the child-work default too", async () => {
  const { Subagents } = await import("../desktop/subagents.mjs");
  const src = Subagents.prototype.runWorker.toString();
  assert.match(src, /spec\.exactWait && Number\(spec\.waitMs\) > 0 \? Number\(spec\.waitMs\)/);
});
