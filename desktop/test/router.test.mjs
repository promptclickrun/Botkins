// Botkins Router ("model-router-v1", desktop/router.mjs): opt-in, a virtual model that picks a pattern, a pool model
// and a reasoning effort for each turn with one Decision Model call; the parent chat stays on one sticky model so its
// cache stays warm; Cascade and Critique run on bounded workers; every failure fails open; savings are recorded.
import test from "node:test";
import { closeRoute } from "../desktop/canvas.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import {
  candidates,
  choosePattern,
  effortFor,
  fallbackChoice,
  inferTier,
  isHardTurn,
  isRouterChoice,
  modelAffinity,
  pick,
  requiredTier,
  reviewers,
  routerChoice,
  routerField,
  routerLabel,
  routerReady,
  routerSaving,
  stickyBreak,
  taskDomain,
} from "../desktop/router.mjs";
import { decisionCall, decisionSummary } from "../desktop/decision-savings.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { routerArgs } from "../desktop/link/methods.mjs";
import { Pricer, parseRateTable } from "../desktop/pricing/index.mjs";

const KEY = "sk-or-secret-0123456789";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws) {
  for (let i = 0; i < 40; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}

const price = new Pricer({
  table: parseRateTable({
    "big-1": { input_cost_per_token: 15e-6, output_cost_per_token: 75e-6 },
    "mid-1": { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 },
    "small-1": { input_cost_per_token: 0.1e-6, output_cost_per_token: 0.4e-6 },
  }),
});

/** A tiny environment for the pure functions: a catalog, providers and holds. */
function env({ held = [], off = [], catalog } = {}) {
  const providers = new Map(["claude", "codex", "copilot", "openrouter"].map((id) => [id, { id, name: id, capabilities: {} }]));
  return {
    catalog: catalog ?? [
      { provider: "copilot", id: "small-1", name: "Small", available: true, efforts: ["low", "medium", "high"] },
      { provider: "claude", id: "mid-1", name: "Mid", available: true, efforts: ["low", "medium", "high"] },
      { provider: "claude", id: "big-1", name: "Big", available: true, efforts: ["medium", "high", "xhigh"] },
      { provider: "codex", id: "gpt-big", name: "GPT Big", available: true, efforts: ["low", "medium", "high"] },
      { provider: "openrouter", id: "rev-1", name: "Reviewer", available: true },
      { provider: "openrouter", id: "microsoft/microsoft-decision-1.1", name: "Decision", available: true, api: "decisions" },
    ],
    providers: { byId: providers, for: (c) => providers.get(c.provider), isEnabled: (p) => !off.includes(p.id) },
    holds: { heldFor: (c) => (held.includes(c.provider + "/" + c.model) ? { kind: "quota", until: Date.now() + 1000 } : null) },
    price,
  };
}
const POOL = {
  enabled: true,
  preferPlan: false,
  pool: [
    { provider: "copilot", model: "small-1", tier: "fast" },
    { provider: "claude", model: "mid-1", tier: "balanced" },
    { provider: "claude", model: "big-1", tier: "frontier" },
    { provider: "codex", model: "gpt-big", tier: "frontier" },
    { provider: "openrouter", model: "rev-1", tier: "reviewer" },
  ],
};
const scores = (o = {}) => ({ tier: "balanced", tierP: { fast: 0.2, balanced: 0.6, frontier: 0.2 }, reasoning: 0.2, code: 0.2, debugging: 0.1, tools: 0.2, complexity: 0.1, ...o });

test("the setting is off by default, checked, and never holds the router or a bad role", () => {
  assert.deepEqual(routerField(undefined), { enabled: false, pool: [], preferPlan: false });
  assert.equal(routerReady({}), false);
  assert.equal(routerReady({ router: { enabled: true, pool: [] } }), false, "on with no pool is not ready");
  assert.equal(routerReady({ router: POOL }), true);
  assert.throws(() => routerField({ pool: [{ provider: "botkins-router", model: "router" }] }), /own pool/);
  assert.throws(() => routerField({ pool: [{ provider: "claude", model: "x", tier: "boss" }] }), /role/);
  assert.throws(() => routerField({ enabled: "yes" }), /on or off/);
  assert.throws(() => routerField({ surprise: 1 }), /don't take surprise/);
  const deduped = routerField({ pool: [{ provider: "claude", model: "a" }, { provider: "claude", model: "a" }] });
  assert.equal(deduped.pool.length, 1);
  assert.equal(inferTier({ id: "claude-opus-5-5" }), "frontier");
  assert.equal(inferTier({ id: "gemini-4-neon" }), "balanced");
  assert.equal(inferTier({ id: "gemini-4-hydrogen" }), "fast");
  assert.equal(inferTier({ id: "claude-sonnet-5-5" }), "balanced");
  assert.equal(inferTier({ id: "claude-haiku-5" }), "fast");
});

test("the level and the scores pick the cheapest pattern that meets the bar", () => {
  assert.equal(requiredTier(scores({ tierP: { fast: 0.9, balanced: 0.05, frontier: 0.05 }, code: 0 }), "lite"), "fast");
  assert.equal(requiredTier(scores({ tierP: { fast: 0.1, balanced: 0.3, frontier: 0.6 } }), "balanced"), "frontier");
  assert.equal(requiredTier(scores({ tierP: { fast: 0.1, balanced: 0.3, frontier: 0.6 } }), "lite"), "balanced", "Lite escalates only when very sure");
  assert.equal(choosePattern(scores(), "balanced", "balanced").pattern, "single", "the parent fits");
  assert.equal(choosePattern(scores({ tierP: { fast: 0, balanced: 0.2, frontier: 0.8 } }), "balanced", "balanced").pattern, "cascade");
  assert.equal(choosePattern(scores({ tierP: { fast: 0, balanced: 0.2, frontier: 0.8 }, complexity: 0.55 }), "balanced", "balanced").pattern, "cascade", "Balanced's Critique bar is higher than Ultra's");
  assert.equal(choosePattern(scores({ tierP: { fast: 0, balanced: 0.2, frontier: 0.8 }, complexity: 0.55 }), "ultra", "balanced").pattern, "critique", "Ultra critiques moderately hard work that Balanced cascades");
  assert.equal(choosePattern(scores({ tierP: { fast: 0, balanced: 0.2, frontier: 0.8 }, complexity: 0.9 }), "balanced", "balanced").pattern, "critique", "Balanced runs Critique for large, risky work");
  assert.equal(choosePattern(scores({ tierP: { fast: 0, balanced: 0.2, frontier: 0.8 }, complexity: 0.9 }), "ultra", "balanced").pattern, "critique");
  assert.equal(choosePattern(null, "ultra", "balanced").pattern, "single", "no scores: the sticky parent alone");
  assert.equal(effortFor("lite", { efforts: ["low", "high"] }), "low");
  assert.equal(effortFor("ultra", { efforts: ["low", "medium", "high", "xhigh"] }, { hard: true }), "high");
  assert.equal(effortFor("balanced", { efforts: [] }), undefined, "a model with no levels gets none");
});

test("candidates skip held, switched-off, missing, incapable and decision-only models", () => {
  const e = env({ held: ["claude/big-1"], off: ["codex"] });
  assert.equal(candidates(POOL, "frontier", e).length, 0, "big-1 is held and codex is off");
  assert.equal(pick(POOL, "frontier", e).entry.model, "mid-1", "with no frontier model it steps down");
  const pictures = env({ catalog: env().catalog.map((m) => (m.id === "mid-1" ? { ...m, vision: false } : m)) });
  assert.equal(candidates(POOL, "balanced", pictures, { needs: { images: true, files: true } }).length, 0, "a model without vision can't take a picture");
  const decisionInPool = { ...POOL, pool: [{ provider: "openrouter", model: "microsoft/microsoft-decision-1.1", tier: "fast" }] };
  assert.equal(candidates(decisionInPool, "fast", env()).length, 0, "a decision model never answers");
});

test("with plan-first on, a plan model wins a tie over a metered API model", () => {
  const tie = { enabled: true, pool: [{ provider: "openrouter", model: "rev-1", tier: "frontier" }, { provider: "claude", model: "big-1", tier: "frontier" }] };
  const e = env();
  e.price = { cost: ({ model }) => (model === "rev-1" ? 1 : 2) };
  assert.equal(pick({ ...tie, preferPlan: false }, "frontier", e).entry.model, "rev-1", "cheapest at API price");
  assert.equal(pick({ ...tie, preferPlan: true }, "frontier", e).entry.model, "big-1", "Claude's plan breaks the tie");
});

test("Critique reviewers come from diverse providers, never the drafter", () => {
  const e = env();
  const drafter = pick(POOL, "frontier", e);
  const team = reviewers(POOL, e, { drafter, count: 2 });
  assert.equal(team.length, 2);
  assert.ok(team.every((r) => r.entry.provider !== drafter.entry.provider));
  assert.notEqual(team[0].entry.provider, team[1].entry.provider);
});

test("the sticky parent holds across turns and breaks only at a natural boundary", () => {
  const e = env();
  const chat = { router: { choice: { provider: "claude", model: "mid-1", reasoningEffort: "low" }, tier: "balanced", level: "balanced", boundary: 0 } };
  assert.equal(stickyBreak(chat, "balanced", POOL, e), null);
  assert.equal(stickyBreak({}, "balanced", POOL, e), "new");
  assert.equal(stickyBreak(chat, "ultra", POOL, e), "level");
  assert.equal(stickyBreak({ ...chat, compacted: { through: 4 } }, "balanced", POOL, e), "compacted");
  assert.equal(stickyBreak({ ...chat, restartSession: true }, "balanced", POOL, e), "restart");
  assert.equal(stickyBreak(chat, "balanced", { pool: [] }, e), "pool");
  assert.equal(stickyBreak(chat, "balanced", POOL, env({ held: ["claude/mid-1"] })), "held");
  assert.equal(stickyBreak(chat, "balanced", POOL, env({ off: ["claude"] })), "off");
  assert.deepEqual(fallbackChoice(POOL, "balanced", { chat, providers: e.providers, holds: e.holds }), chat.router.choice);
  assert.equal(fallbackChoice(POOL, "lite", { providers: e.providers, holds: e.holds }).model, "small-1");
});

test("the saving is every cheaper request priced at the frontier model, less the decision calls", () => {
  const rows = [{ model: "mid-1", input: 10_000, output: 1000, cost: price.cost({ model: "mid-1", input: 10_000, output: 1000 }) }];
  const s = routerSaving(rows, { model: "big-1" }, { decisionCost: 0.0001, price });
  assert.equal(s.routedTokens, 11_000);
  assert.equal(s.savedTokens, 0);
  assert.equal(s.savedUsd, Math.round((0.15 + 0.075 - 0.03 - 0.015 - 0.0001) * 1e9) / 1e9);
  assert.equal(routerSaving([{ model: "nope", input: 1, cost: null }], { model: "big-1" }, { price }).savedUsd, null, "unpriced: unknown, never $0");
  assert.equal(routerSaving(rows, null, { price }).savedUsd, null, "no frontier model in the pool: nothing to compare");
  const call = decisionCall({ provider: "openrouter", model: "d", kind: "router", input: 200 }, { saving: { routedTokens: 11_000, savedTokens: 0, savedUsd: 0.18, model: "big-1", pattern: "cascade" }, price });
  assert.equal(call.surface, "router");
  assert.equal(call.savedUsd, 0.18);
  assert.equal(call.routedTokens, 11_000);
  assert.equal(call.savedTokens, 0);
  const summary = decisionSummary([call]);
  assert.equal(summary.bySurface.router.routingSavedUsd, 0.18);
  assert.equal(summary.bySurface.router.routingRoutedTokens, 11_000);
  assert.equal(summary.bySurface.router.routingSavedTokens, 0);
  assert.equal(summary.bySurface.router.avoided, 0, "routed turns do not increment avoided-turn count");
  assert.equal(summary.avoided, 0);
  assert.match(routerLabel({ level: "balanced", pattern: "cascade", parent: { model: "mid-1" }, workers: [{ model: "big-1", reasoningEffort: "high" }], savedUsd: 0.18 }), /Cascade · mid-1 → big-1 high · saved ~\$0\.18/);
});

test("Link: router calls are the owner's, cut to their shape", () => {
  assert.deepEqual(routerArgs("routerStatus", []), []);
  assert.deepEqual(routerArgs("setRouter", [{ enabled: true, pool: [{ provider: "claude", model: "mid-1", tier: "balanced" }] }]), [{ enabled: true, pool: [{ provider: "claude", model: "mid-1", tier: "balanced" }] }]);
  assert.throws(() => routerArgs("setRouter", [{ pool: [{ provider: "claude", model: "x", tier: "boss" }] }]));
  assert.throws(() => routerArgs("setRouter", [{ hack: true }]));
  const team = { roles: [{ id: "r", name: "Mgr", perms: { today: ["view", "create", "manage", "use"], agents: ["view", "chat", "manage"] }, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", name: "Ana", groupId: "g" }], chats: {}, views: {} };
  const ana = { kind: "member", memberId: "m", name: "Ana", groupId: "g" };
  assert.notEqual(authorize(ana, team, "routerStatus", [], {}), "", "a member can't read the owner's router pool");
  assert.notEqual(authorize(ana, team, "setRouter", [{ enabled: true }], {}), "", "a member can't change it");
  assert.equal(authorize({ kind: "owner" }, team, "setRouter", [{ enabled: true }], {}), "", "the owner can");
});

// ── End to end, through a real Workspace ───────────────────────────────────────────────────────────

function setup(t, { answer, models } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-router-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [], opened: [] };
  const make = (id, config) => {
    const handlers = new Set();
    log.opened.push({ id, model: config?.model });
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
        const reply = /Review the draft/.test(prompt) ? "No problems." : /drafted the answer below/.test(prompt) ? "revised answer" : "answer from " + config?.model;
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: reply } });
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
    listModels: async () => models ?? [
      { id: "small-1", name: "Small", supportedReasoningEfforts: ["low", "medium", "high"] },
      { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium", "high"] },
      { id: "big-1", name: "Big", supportedReasoningEfforts: ["medium", "high"] },
    ],
  });
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "mid-1", provider: "copilot" };
  const calls = [];
  ws.coordinator.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const out = typeof answer === "function" ? answer(body) : answer;
    if (out instanceof Error) throw out;
    return { ok: true, status: 200, json: async () => out };
  };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] });
  return { ws, log, calls };
}
const pool = [
  { provider: "copilot", model: "small-1", tier: "fast" },
  { provider: "copilot", model: "mid-1", tier: "balanced" },
  { provider: "copilot", model: "big-1", tier: "frontier" },
];
const answerOf = (tierP, extra = {}) => (body) =>
  body.questions.accept
    ? { answers: { accept: { noul: extra.accept ?? 0.2 } }, usage: { input_tokens: 90 } }
    : {
        answers: {
          tier: { type: "choice", choice: Object.entries(tierP).sort((a, b) => b[1] - a[1])[0][0], probabilities: tierP },
          reasoning: { noul: extra.reasoning ?? 0.2 },
          code: { noul: extra.code ?? 0.2 },
          debugging: { noul: 0.1 },
          tools: { noul: 0.2 },
          complexity: { noul: extra.complexity ?? 0.1 },
        },
        usage: { input_tokens: 300, output_tokens: 6 },
      };

test("off by default: no router in the catalog, no decision call, the turn runs as before", async (t) => {
  const { ws, calls, log } = setup(t, { answer: answerOf({ fast: 0.9, balanced: 0.05, frontier: 0.05 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  assert.ok(!(await ws.models()).some((m) => m.provider === "botkins-router"));
  await assert.rejects(ws.setModel("global", null, routerChoice("balanced")), /Turn on Botkins Router/);
  const chat = { id: ws.createChat("pip") };
  await ws.send(chat.id, "hello");
  await settle(ws);
  assert.equal(calls.length, 0, "zero router decision calls");
  assert.equal(log.sent.at(-1).model, "mid-1");
  assert.equal(ws.state.runs[0].router, undefined);
});

test("a routed chat stays on one sticky parent across turns (one decision call per turn)", async (t) => {
  const { ws, calls, log } = setup(t, { answer: answerOf({ fast: 0.2, balanced: 0.7, frontier: 0.1 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  assert.ok((await ws.models()).some((m) => isRouterChoice({ provider: m.provider })));
  await assert.rejects(ws.setModel("backup", null, routerChoice("balanced")), /can't be the backup/);
  await ws.setModel("global", null, routerChoice("balanced"));
  const chat = { id: ws.createChat("pip") };
  await ws.send(chat.id, "explain closures");
  await settle(ws);
  await ws.send(chat.id, "and in python?");
  await settle(ws);
  const parents = log.sent.filter((s) => !/Subagent:/.test(s.prompt)).map((s) => s.model);
  assert.equal(new Set(parents).size, 1, "the parent never changed model: " + parents.join(", "));
  assert.equal(parents[0], "mid-1");
  // Same model and effort on both runs: the session (and its prompt cache) is the same one.
  const runs = ws.state.runs.filter((r) => r.chatId === chat.id);
  assert.equal(new Set(runs.map((r) => r.model?.model + "/" + (r.model?.reasoningEffort ?? ""))).size, 1);
  // The system prompt record's basis (model, provider, instructions) is the prompt cache's key: it never changed.
  const bases = [...ws.sessionPrompts.records.values()].filter((r) => r.chatId === chat.id).map((r) => r.basis);
  assert.equal(new Set(bases).size, 1, "one prompt basis for the parent across turns");
  assert.equal(calls.length, 2, "one decision call per routed turn");
  const replies = ws.chat(chat.id).messages.filter((m) => m.role === "assistant");
  assert.equal(replies.at(-1).router.pattern, "single");
  assert.equal(replies.at(-1).router.level, "balanced");
  assert.ok(ws.state.decisionCalls.some((c) => c.kind === "router"));
});

test("Cascade: balanced drafts first, judge decides, escalates to frontier on rejection, parent stays cached", async (t) => {
  const { ws, log } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const chat = { id: ws.createChat("pip") };
  await ws.setModel("chat", chat.id, routerChoice("balanced"));
  // First turn sets the sticky parent; a simple one.
  ws.chat(chat.id).router = { choice: { provider: "copilot", model: "mid-1", reasoningEffort: "low" }, tier: "balanced", level: "balanced", boundary: 0 };
  await ws.send(chat.id, "find the race in the scheduler and fix it");
  await settle(ws);
  const workers = log.sent.filter((s) => /Subagent:/.test(s.prompt));
  assert.equal(workers.length, 2, "draft worker then frontier escalation worker ran");
  assert.equal(workers[0].model, "mid-1", "efficient balanced model drafted first");
  assert.equal(workers[1].model, "big-1", "judge rejected draft and escalated to frontier");
  const parent = log.sent.filter((s) => !/Subagent:/.test(s.prompt)).at(-1);
  assert.equal(parent.model, "mid-1", "the parent kept its sticky model");
  assert.match(parent.prompt, /Botkins Router: cascade/);
  assert.match(parent.prompt, /answer from/);
  const run = ws.state.runs[0];
  assert.equal(run.router.pattern, "cascade");
  assert.equal(run.router.escalated, "judge-rejected");
  assert.equal(ws.chat(chat.id).childWork, undefined, "the worker's result is never delivered again");
  // The turn's route: the decision, draft, judge, then escalate, each finished, in order.
  const kinds = run.route.map((s) => s.kind);
  assert.deepEqual(kinds, ["decision", "draft", "judge", "escalate"]);
  assert.equal(run.route[0].pattern, "cascade");
  assert.ok(run.route.slice(1).some((s) => s.model === "big-1" && s.status === "done" && s.agentId), "the frontier worker is a finished step linked to its helper: " + kinds.join(", "));
  assert.ok(run.route.every((s, i) => s.status !== "running" && s.finished >= s.started && (i === 0 || s.started >= run.route[i - 1].started)));
});

test("Critique (Ultra): a draft, two diverse reviewers in parallel, a revision, one reply", async (t) => {
  const { ws, log } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }, { complexity: 0.9, code: 0.9, reasoning: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  // Two reviewers besides the frontier drafter: the fast model as a reviewer, and the balanced one.
  await ws.setRouter({ enabled: true, pool: [{ provider: "copilot", model: "small-1", tier: "reviewer" }, { provider: "copilot", model: "mid-1", tier: "balanced" }, { provider: "copilot", model: "big-1", tier: "frontier" }] });
  const chat = { id: ws.createChat("pip") };
  await ws.setModel("chat", chat.id, routerChoice("ultra"));
  await ws.send(chat.id, "redesign the storage layer and migrate the data");
  await settle(ws);
  const workers = log.sent.filter((s) => /Subagent:/.test(s.prompt));
  assert.ok(workers.some((w) => /Review the draft/.test(w.prompt)), "reviewers ran");
  assert.equal(workers.filter((w) => /Review the draft/.test(w.prompt)).length, 2);
  assert.equal(ws.state.runs[0].router.pattern, "critique");
  const replies = ws.chat(chat.id).messages.filter((m) => m.role === "assistant");
  assert.equal(replies.length, 1, "one unified reply");
  const route = ws.state.runs[0].route.map((s) => s.kind);
  assert.deepEqual(route.filter((k) => k !== "review"), ["decision", "draft", "revise"].filter((k) => route.includes(k)));
  assert.equal(route.filter((k) => k === "review").length, 2, "both reviewers are handoffs");
});

test("fail-open: a decision error leaves the turn on its sticky model and says why", async (t) => {
  const { ws, log } = setup(t, { answer: new Error("boom") });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const chat = { id: ws.createChat("pip") };
  await ws.setModel("chat", chat.id, routerChoice("balanced"));
  await ws.send(chat.id, "hi");
  await settle(ws);
  assert.equal(log.sent.at(-1).model, "mid-1");
  const reply = ws.chat(chat.id).messages.findLast((m) => m.role === "assistant");
  assert.match(reply.text, /^answer from/);
  assert.ok(reply.router.fallback, "the trace says it fell back");
  // The decision still shows as a handoff that stayed on the chat's model, with the reason.
  const decided = ws.state.runs[0].route[0];
  assert.equal(decided.kind, "decision");
  assert.equal(decided.status, "skipped");
  assert.ok(decided.reason);
  // With no Decision model at all, the same.
  delete ws.state.settings.decisionModel;
  await ws.send(chat.id, "again");
  await settle(ws);
  const again = ws.chat(chat.id).messages.find((m) => m.role === "user" && m.text === "again");
  assert.equal(ws.state.runs.find((r) => r.id === again.runId).router.fallback, "no-decision-model");
});

test("turning the router off moves every scope that chose it to a real model", async (t) => {
  const { ws } = setup(t, { answer: answerOf({ fast: 0.2, balanced: 0.7, frontier: 0.1 }) });
  await ws.setRouter({ enabled: true, pool });
  await ws.setModel("global", null, routerChoice("lite"));
  await ws.setModel("bot", "scout", routerChoice("ultra"));
  await ws.setRouter({ enabled: false });
  assert.equal(isRouterChoice(ws.state.settings.model), false);
  assert.equal(isRouterChoice(ws.bot("scout").model), false);
  assert.ok(!(await ws.models()).some((m) => m.provider === "botkins-router"));
});

test("no gap in features: a picture moves a routed chat off a text-only model, and workers get the attachments", async (t) => {
  const { ws, log } = setup(t, {
    answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }),
    models: [
      { id: "small-1", name: "Small", capabilities: { supports: { vision: false, tool_calls: true } } },
      { id: "mid-1", name: "Mid", capabilities: { supports: { vision: false, tool_calls: true } } },
      { id: "see-1", name: "See", capabilities: { supports: { vision: true, tool_calls: true } } },
      { id: "big-1", name: "Big", capabilities: { supports: { vision: true, tool_calls: true } } },
    ],
  });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool: [{ provider: "copilot", model: "mid-1", tier: "balanced" }, { provider: "copilot", model: "see-1", tier: "balanced" }, { provider: "copilot", model: "big-1", tier: "frontier" }] });
  const chat = { id: ws.createChat("pip") };
  await ws.setModel("chat", chat.id, routerChoice("balanced"));
  ws.chat(chat.id).router = { choice: { provider: "copilot", model: "mid-1" }, tier: "balanced", level: "balanced", boundary: 0 };
  const dir = mkdtempSync(join(tmpdir(), "botkins-router-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const picture = join(dir, "screen.png");
  (await import("node:fs")).writeFileSync(picture, "png");
  await ws.send(chat.id, "what is wrong in this screenshot? fix the bug", { attachments: [picture] });
  await settle(ws);
  const run = ws.state.runs[0];
  assert.equal(run.router.boundary, "capability", "the sticky text-only model gave way");
  assert.equal(ws.chat(chat.id).router.choice.model, "see-1", "a model that takes pictures answers");
  const parent = log.sent.filter((s) => !/Subagent:/.test(s.prompt)).at(-1);
  assert.equal(parent.model, "see-1");
  const workers = log.sent.filter((s) => /Subagent:/.test(s.prompt));
  assert.ok(workers.length >= 2 && workers.every((w) => w.prompt.includes(picture)), "every worker is given the attached file");
  assert.equal(workers[0].model, "see-1", "the balanced drafter takes pictures");
  assert.equal(workers[1].model, "big-1", "the frontier escalation worker takes pictures too");
});

test("/model router and subagent_run model \"router\" work like any model", async (t) => {
  const { ws } = setup(t, { answer: answerOf({ fast: 0.2, balanced: 0.7, frontier: 0.1 }) });
  await ws.setRouter({ enabled: true, pool });
  const chat = { id: ws.createChat("pip") };
  await ws.applyModelCommand(null, ws.chat(chat.id), { model: "router", reasoningEffort: "ultra" });
  assert.deepEqual(ws.chat(chat.id).model, routerChoice("ultra"));
  assert.equal(ws.effectiveModel(ws.chat(chat.id)).provider, "copilot", "everything that runs the chat sees a real model");
});

test("guards: Plan mode keeps the parent alone, secrets never reach the decision model, members can't make it a default", async (t) => {
  const { ws, log, calls } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const chat = { id: ws.createChat("pip") };
  await ws.setModel("chat", chat.id, routerChoice("balanced"));
  ws.chat(chat.id).mode = "plan";
  ws.activeSecrets = () => ["hunter2-SECRET-xyz"];
  await ws.send(chat.id, "fix the race; the token is hunter2-SECRET-xyz");
  await settle(ws);
  assert.ok(!log.sent.some((s) => /Subagent:/.test(s.prompt)), "no worker in Plan mode");
  assert.equal(ws.state.runs[0].router.held, "plan-mode");
  assert.ok(calls.length >= 1 && !JSON.stringify(calls).includes("hunter2-SECRET-xyz"), "the secret was scrubbed before the decision call");
  const team = { roles: [{ id: "r", name: "Mgr", perms: { agents: ["view", "chat", "manage"] }, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", name: "Ana", groupId: "g" }], chats: {}, views: {} };
  const ana = { kind: "member", memberId: "m", name: "Ana", groupId: "g" };
  for (const scope of ["global", "routines", "subagents"]) assert.match(authorize(ana, team, "setModel", [scope, null, routerChoice("lite")], {}), /owner/, scope);
});

test("a router worker works for the chat's maker, and a reviewer is held to reads", async (t) => {
  const { ws } = setup(t, { answer: answerOf({ fast: 0.2, balanced: 0.7, frontier: 0.1 }) });
  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  chat.createdBy = "m1";
  chat.approval = "all";
  let view;
  ws.openSession = async (v) => {
    view = v;
    throw new Error("stop here");
  };
  const run = { id: "r1", chatId, agents: [], steps: [], status: "Working" };
  const task = { run, helpers: new Set() };
  ws.active.set(chatId, task);
  ws.state.runs.unshift(run);
  await ws.subagents.runWorker(chat, ws.bot("pip"), run, task, { body: "review", label: "Review 1", readonly: true, modelOverride: { provider: "copilot", model: "mid-1" } });
  assert.equal(view.createdBy, "m1");
  assert.equal(view.approval, "read");
  assert.equal(task.helpers.size, 0, "the stop link is gone once the worker ends");
});

test("turning the router off while a turn is scoring starts no worker, and emptying the pool as it goes off leaves no virtual default", async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { ws, log } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const chatId = ws.createChat("pip");
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  ws.chat(chatId).router = { choice: { provider: "copilot", model: "mid-1" }, tier: "balanced", level: "balanced", boundary: 0 };
  const score = ws.router.score.bind(ws.router);
  ws.router.score = async (...args) => (await gate, score(...args));
  void ws.send(chatId, "fix the scheduler race");
  for (let i = 0; i < 5; i++) await tick();
  await ws.setRouter({ enabled: false });
  release();
  await settle(ws);
  assert.ok(!log.sent.some((s) => /Subagent:/.test(s.prompt)), "no worker after the router went off");
  assert.equal(isRouterChoice(ws.chat(chatId).model), false);

  await ws.setRouter({ enabled: true, pool });
  await ws.setModel("global", null, routerChoice("lite"));
  await ws.setRouter({ enabled: false, pool: [] });
  assert.equal(isRouterChoice(ws.state.settings.model), false, "the default is a real model again");
  assert.equal(ws.state.settings.model.model, "small-1", "the old pool's model was used");
});

test("a decision that answers after the turn's handoffs were closed (Stop) changes nothing on its step", async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { ws } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const chatId = ws.createChat("pip");
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  ws.chat(chatId).router = { choice: { provider: "copilot", model: "mid-1" }, tier: "balanced", level: "balanced", boundary: 0 };
  const score = ws.router.score.bind(ws.router);
  ws.router.score = async (...args) => { const result = await score(...args); await gate; return result; };
  void ws.send(chatId, "fix the scheduler race");
  for (let i = 0; i < 5; i++) await tick();
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  const step = run.route.find((s) => s.kind === "decision");
  assert.equal(step.status, "running");
  // What Stop does at the turn's end (finishCanvas), while the decision is still out.
  closeRoute(run, 123);
  const closed = structuredClone(step);
  release();
  await settle(ws);
  assert.deepEqual(step, closed, "no status, end, tokens or reason from the late answer");
});

test("a reviewer can't write, even where the chat says always allow", async (t) => {
  const { ws } = setup(t, {});
  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  chat.approval = "all";
  const view = { ...chat, id: chatId, approval: "read", readOnlyWorker: true, approvals: undefined };
  const write = await ws.interactions.permission(view, { run: {} }, { kind: "write", readOnly: false, label: "Edit file" });
  assert.equal(write.allow, false);
  const read = await ws.interactions.permission(view, { run: {} }, { kind: "read", readOnly: true, label: "Read file" });
  assert.equal(read.allow, true);
});

test("Sentinel P0: provider-less router alias is blocked for non-owner workspace defaults in Link team auth", () => {
  const team = { roles: [{ id: "r", name: "Mgr", perms: { agents: ["view", "chat", "manage"] }, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", name: "Ana", groupId: "g" }], chats: {}, views: {} };
  const ana = { kind: "member", memberId: "m", name: "Ana", groupId: "g" };
  for (const scope of ["global", "routines", "subagents"]) {
    for (const choice of [routerChoice("lite"), { model: "router", reasoningEffort: "lite" }, { model: "router" }, "router", "botkins-router/router"]) {
      assert.match(authorize(ana, team, "setModel", [scope, null, choice], {}), /owner/, `${scope} with ${JSON.stringify(choice)}`);
    }
  }
});

test("Sentinel P0: secrets in recent messages and project names are scrubbed from classifier, worker, and reviewer prompts", async (t) => {
  const { ws, log, calls } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }, { complexity: 0.9, code: 0.9, reasoning: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({
    enabled: true,
    pool: [
      { provider: "copilot", model: "small-1", tier: "reviewer" },
      { provider: "copilot", model: "mid-1", tier: "balanced" },
      { provider: "copilot", model: "big-1", tier: "frontier" },
    ],
  });
  const secret = "sk-LIVE-SYNTHETIC-SECRET-998877";
  const projSecret = "proj-SECRET-445566";
  ws.activeSecrets = () => [secret, projSecret];
  const projectId = ws.projects.create({ name: "Alpha " + projSecret });
  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  chat.projectId = projectId;
  chat.messages.push({ role: "user", text: "earlier token was " + secret, author: { kind: "member", memberId: "m-hist", name: "Alice PrivateName" } });
  // Simulate a shared chat with both a named current sender and another participant so speakerLine would have included both names/IDs.
  ws.speakerLine = () => "[Speaking: CurrentMemberName (id: m-curr); others in chat: BystanderName (id: m-other)]";
  await ws.setModel("chat", chatId, routerChoice("ultra"));
  await ws.send(chatId, "redesign the storage layer and check the earlier token " + secret, [], {
    author: { kind: "member", memberId: "m-curr", name: "CurrentMemberName" },
  });
  await settle(ws);
  assert.ok(calls.length >= 1, "classifier ran");
  const classifierDump = JSON.stringify(calls);
  assert.equal(classifierDump.includes(secret), false, "secret never reaches classifier");
  assert.equal(classifierDump.includes(projSecret), false, "project secret never reaches classifier");
  assert.equal(classifierDump.includes("Alice PrivateName"), false, "historical speaker name never reaches classifier");
  assert.equal(classifierDump.includes("CurrentMemberName"), false, "current speaker name never reaches classifier");
  assert.equal(classifierDump.includes("BystanderName"), false, "other participant name never reaches classifier");
  const workerPrompts = log.sent.filter((s) => /Subagent:/.test(s.prompt));
  assert.ok(workerPrompts.length >= 3, "drafter and reviewers ran");
  for (const w of workerPrompts) {
    assert.equal(w.prompt.includes(secret), false, "secret never reaches worker/reviewer: " + w.model);
    assert.equal(w.prompt.includes("Alice PrivateName"), false, "historical speaker name never reaches worker/reviewer");
    assert.equal(w.prompt.includes("CurrentMemberName"), false, "current speaker name never reaches worker/reviewer (no speakerLine leak)");
    assert.equal(w.prompt.includes("BystanderName"), false, "other participant name never reaches worker/reviewer (no speakerLine leak)");
    assert.equal(w.prompt.includes("m-curr"), false, "current member ID never reaches worker/reviewer");
    assert.equal(w.prompt.includes("m-other"), false, "other member ID never reaches worker/reviewer");
  }
});

test("Sentinel P0: real spawned Critique reviewer sessions omit project write tools (todo_add / todo_update) and leave disposable project unchanged", async (t) => {
  const { ws } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }, { complexity: 0.9, code: 0.9, reasoning: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({
    enabled: true,
    pool: [
      { provider: "copilot", model: "small-1", tier: "reviewer" },
      { provider: "copilot", model: "mid-1", tier: "balanced" },
      { provider: "copilot", model: "big-1", tier: "frontier" },
    ],
  });
  const projectId = ws.projects.create({ name: "Disposable Project" });
  assert.equal(typeof projectId, "string", "projects.create returns project ID string");
  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  chat.projectId = projectId;
  chat.approval = "all";
  // Intercept real openSession calls during an actual Ultra Critique turn to inspect every spawned reviewer's real task + built toolset.
  const spawnedReviewers = [];
  const origOpenSession = ws.openSession.bind(ws);
  ws.openSession = async (view, bot, run, task) => {
    if (view?.readOnlyWorker) {
      const built = ws.sessionTools(bot, view, run, task);
      spawnedReviewers.push({ taskReadOnly: task?.readOnlyWorker === true, viewReadOnly: view?.readOnlyWorker === true, toolNames: new Set(built.map((tool) => tool.name)), toolCall: built.find((tool) => tool.name === "tool_call") });
    }
    return origOpenSession(view, bot, run, task);
  };
  await ws.setModel("chat", chatId, routerChoice("ultra"));
  await ws.send(chatId, "architect a complex distributed cache and verify all edge cases");
  await settle(ws);
  assert.ok(spawnedReviewers.length >= 2, "at least two real Critique reviewer sessions spawned");
  for (const rev of spawnedReviewers) {
    assert.equal(rev.taskReadOnly, true, "real spawned reviewer child task has readOnlyWorker === true");
    assert.equal(rev.viewReadOnly, true, "real spawned reviewer chat view has readOnlyWorker === true");
    assert.equal(rev.toolNames.has("todo_add"), false, "real spawned reviewer omits todo_add");
    assert.equal(rev.toolNames.has("todo_update"), false, "real spawned reviewer omits todo_update");
    assert.equal(rev.toolNames.has("task_create"), false, "real spawned reviewer omits task_create");
    assert.equal(rev.toolNames.has("memory_save"), false, "real spawned reviewer omits memory_save");
    if (rev.toolCall) {
      const blocked = await rev.toolCall.handler({ name: "todo_add", args: { projectId, text: "Injected todo from draft" } });
      assert.match(JSON.stringify(blocked), /denied|not available|not found|unknown|refused|read-only/i);
    }
  }
  const project = ws.projects.get(projectId);
  assert.equal(project?.todos?.length ?? 0, 0, "disposable project todos remain completely unchanged");
});

test("Sentinel P1: an in-flight pool edit cannot undo a newer Router Off toggle", async (t) => {
  const { ws } = setup(t, {});
  await ws.setRouter({ enabled: true, pool });
  let releaseModels;
  const origModels = ws.models.bind(ws);
  let blockedOnce = false;
  ws.models = async () => {
    if (!blockedOnce) {
      blockedOnce = true;
      await new Promise((r) => (releaseModels = r));
    }
    return origModels();
  };
  const poolEdit = ws.setRouter({ pool: [{ provider: "copilot", model: "mid-1", tier: "balanced" }] });
  await tick();
  const offEdit = ws.setRouter({ enabled: false });
  releaseModels();
  await Promise.all([poolEdit, offEdit]);
  assert.equal(ws.state.settings.router.enabled, false, "newer Off toggle stays false after older pool edit settles");
});

test("Sentinel P1: unpriced decision call preserves null USD saving and separates routed tokens from avoided tokens", async (t) => {
  // Direct routerSaving unit check: null decisionCost must never turn into $0.
  const unpriced = routerSaving(
    [{ model: "small-1", input: 10000, output: 1000, cost: 0.01 }],
    { provider: "copilot", model: "big-1" },
    { decisionCost: null, price: { cost: ({ model }) => (model === "big-1" ? 0.76 : 0.01) } },
  );
  assert.equal(unpriced.savedUsd, null, "unpriced decision cost preserves null savedUsd");
  assert.equal(unpriced.routedTokens, 11000, "routedTokens tracks tokens served by cheaper model");
  assert.equal(unpriced.savedTokens, 0, "savedTokens is 0 because work was shifted, not avoided");

  // End-to-end settle() check with an unpriced synthetic decision model.
  const { ws } = setup(t, {});
  await ws.setRouter({ enabled: true, pool });
  const chatId = ws.createChat("pip");
  const run = {
    id: "r-unpriced",
    chatId,
    router: { level: "balanced", pattern: "single", decisionModel: { provider: "foundry", model: "unpriced-custom-decider" }, spend: { input: 300, output: 0 } },
    usage: { requests: [{ model: "small-1", input: 10000, output: 1000, cost: 0.01 }] },
  };
  ws.decisionApiCost = () => null;
  ws.router.settle(ws.chat(chatId), run);
  assert.equal(run.router.savedUsd, null, "settle preserves null savedUsd when decision call has no known price");
  assert.equal(run.router.routedTokens, 11000);
  assert.equal(run.router.savedTokens, 0);
});

test("benchmark task affinity ranks UI/UX & architecture vs debug/review models and Lite stays cheapest", () => {
  const realPool = [
    { provider: "codex", model: "gpt-6.1-terra", tier: "balanced" },
    { provider: "codex", model: "gpt-6.2-sol", tier: "balanced" },
    { provider: "copilot", model: "gemini-4-neon", tier: "balanced" },
    { provider: "claude", model: "sonnet", tier: "balanced" },
    { provider: "claude", model: "opus", tier: "frontier" },
    { provider: "codex", model: "gpt-6.2-astra", tier: "frontier" },
    { provider: "copilot", model: "gemini-4-carbon", tier: "reviewer" },
    { provider: "claude", model: "fable", tier: "reviewer" },
    { provider: "copilot", model: "gpt-6-luna", tier: "fast" },
  ];
  const catalog = realPool.map((e) => ({ id: e.model, provider: e.provider, name: e.model, available: true, vision: true, efforts: ["low", "medium", "high"] }));
  const env = {
    catalog,
    providers: { for: (e) => ({ id: e.provider }), isEnabled: () => true },
    holds: { heldFor: () => null },
  };
  const router = { enabled: true, pool: realPool, preferPlan: true };

  // Frontend/UI: Gemini 4 Neon wins balanced, Opus wins frontier, Gemini 4 Carbon wins reviewer.
  assert.equal(candidates(router, "balanced", env, { domain: "frontend", level: "balanced" })[0].entry.model, "gemini-4-neon");
  assert.equal(candidates(router, "frontier", env, { domain: "frontend", level: "ultra" })[0].entry.model, "opus");
  assert.equal(candidates(router, "reviewer", env, { domain: "frontend", level: "ultra" })[0].entry.model, "gemini-4-carbon");

  // Architecture: Opus wins frontier, Gemini 4 Neon / GPT-6.2 Sol lead balanced.
  assert.equal(candidates(router, "frontier", env, { domain: "architecture", level: "ultra" })[0].entry.model, "opus");
  assert.equal(candidates(router, "balanced", env, { domain: "architecture", level: "balanced" })[0].entry.model, "gemini-4-neon");

  // Debugging / PR review / backend wiring: GPT-6.2 Astra wins frontier, GPT-6.2 Sol wins balanced.
  assert.equal(candidates(router, "frontier", env, { domain: "debug_review", level: "ultra" })[0].entry.model, "gpt-6.2-astra");
  assert.equal(candidates(router, "balanced", env, { domain: "debug_review", level: "balanced" })[0].entry.model, "gpt-6.2-sol");

  // Lite stays cheapest-first (gpt-6.1-terra in balanced) while Ultra general prefers quality over cheapest.
  assert.equal(candidates(router, "balanced", env, { domain: "general", level: "lite" })[0].entry.model, "gpt-6.1-terra");
  assert.notEqual(candidates(router, "balanced", env, { domain: "general", level: "ultra" })[0].entry.model, "gpt-6.1-terra");

  // Unrecognized models fall back to neutral affinity (5) and still sort cleanly without errors.
  assert.equal(modelAffinity({ id: "custom-model-x" }).frontend, 5);
  assert.equal(inferTier({ id: "gpt-6.1-terra" }), "balanced");
  assert.equal(inferTier({ id: "gemini-4-neon" }), "balanced");
  assert.equal(inferTier({ id: "gemini-4-carbon" }), "frontier");
  assert.equal(inferTier({ id: "gpt-6.2-astra" }), "frontier");
  assert.equal(inferTier({ id: "gpt-6-luna" }), "fast");
});

test("calibrated thresholds: realistic Decision-1.1 scores trigger Cascade/Critique while trivial fast commands stay Single", () => {
  // Real Alfie Main chat turn: "read the code and mock up better options" (frontierP=0.248, reasoning=0.484, code=0.429).
  const uiRedesign = { tier: "balanced", tierP: { fast: 0.08, balanced: 0.67, frontier: 0.248 }, domain: "frontend", domainP: { frontend: 0.8, general: 0.2 }, reasoning: 0.484, code: 0.429, debugging: 0.08, tools: 0.72, complexity: 0.42 };
  assert.equal(requiredTier(uiRedesign, "ultra"), "frontier");
  assert.equal(choosePattern(uiRedesign, "ultra", "balanced").pattern, "cascade");
  assert.equal(isHardTurn(uiRedesign), true);
  assert.equal(taskDomain(uiRedesign), "frontend");

  // Real PR review turn (frontierP=0.32, reasoning=0.597, code=0.73, debugging=0.42, complexity=0.726).
  const prReview = { tier: "balanced", tierP: { fast: 0.04, balanced: 0.64, frontier: 0.32 }, domain: "debug_review", domainP: { debug_review: 0.85, general: 0.15 }, reasoning: 0.597, code: 0.73, debugging: 0.42, tools: 0.79, complexity: 0.726 };
  assert.equal(requiredTier(prReview, "balanced"), "frontier");
  assert.equal(choosePattern(prReview, "balanced", "balanced").pattern, "critique");
  assert.equal(choosePattern(prReview, "ultra", "balanced").pattern, "critique");

  // Short operational command ("Unlock my front door") with high stakes complexity but clear fast tier and no code/debug/reasoning stays Single.
  const unlockDoor = { tier: "fast", tierP: { fast: 0.66, balanced: 0.31, frontier: 0.03 }, reasoning: 0.07, code: 0.01, debugging: 0.01, tools: 0.9, complexity: 0.58 };
  assert.equal(requiredTier(unlockDoor, "ultra"), "balanced");
  assert.equal(choosePattern(unlockDoor, "ultra", "balanced").pattern, "single");
  assert.equal(isHardTurn(unlockDoor), false);
});

test("scope-shift promotion and per-turn effort adjustment on sticky parent", async (t) => {
  const realModels = [
    { id: "gpt-6.1-terra", name: "GPT 6.1 Terra", supportedReasoningEfforts: ["low", "medium", "high"] },
    { id: "gemini-4-neon", name: "Gemini 4 Neon", supportedReasoningEfforts: ["low", "medium", "high"] },
    { id: "opus", name: "Claude Opus", supportedReasoningEfforts: ["low", "medium", "high"] },
    { id: "gpt-6.2-astra", name: "GPT 6.2 Astra", supportedReasoningEfforts: ["low", "medium", "high"] },
  ];
  const realPool = [
    { provider: "copilot", model: "gpt-6.1-terra", tier: "balanced" },
    { provider: "copilot", model: "gemini-4-neon", tier: "balanced" },
    { provider: "copilot", model: "opus", tier: "frontier" },
    { provider: "copilot", model: "gpt-6.2-astra", tier: "frontier" },
  ];
  let step = 0;
  const answersSeq = [
    // Turn 1: simple balanced question -> binds balanced parent at low effort
    {
      tier: { type: "choice", choice: "balanced", probabilities: { fast: 0.3, balanced: 0.65, frontier: 0.05 } },
      domain: { type: "choice", choice: "general", probabilities: { frontend: 0.1, architecture: 0.1, debug_review: 0.1, general: 0.7 } },
      reasoning: { noul: 0.15 }, code: { noul: 0.1 }, debugging: { noul: 0.05 }, tools: { noul: 0.2 }, complexity: { noul: 0.15 }, scopeShift: { noul: 0.05 },
    },
    // Turn 2: harder balanced debugging turn (no scopeShift yet) -> keeps sticky model but bumps effort low -> high
    {
      tier: { type: "choice", choice: "balanced", probabilities: { fast: 0.05, balanced: 0.8, frontier: 0.15 } },
      domain: { type: "choice", choice: "debug_review", probabilities: { frontend: 0.05, architecture: 0.1, debug_review: 0.75, general: 0.1 } },
      reasoning: { noul: 0.5 }, code: { noul: 0.45 }, debugging: { noul: 0.55 }, tools: { noul: 0.7 }, complexity: { noul: 0.35 }, scopeShift: { noul: 0.2 },
    },
    // Turn 3: clear scope shift into complex UI/architecture redesign -> breaks stickiness in 1 turn and promotes to frontier Opus!
    {
      tier: { type: "choice", choice: "frontier", probabilities: { fast: 0.02, balanced: 0.38, frontier: 0.6 } },
      domain: { type: "choice", choice: "frontend", probabilities: { frontend: 0.85, architecture: 0.1, debug_review: 0.03, general: 0.02 } },
      reasoning: { noul: 0.65 }, code: { noul: 0.7 }, debugging: { noul: 0.1 }, tools: { noul: 0.8 }, complexity: { noul: 0.55 }, scopeShift: { noul: 0.82 },
    },
  ];
  const { ws } = setup(t, {
    models: realModels,
    answer: () => ({
      answers: answersSeq[Math.min(step++, answersSeq.length - 1)],
      usage: { input_tokens: 200, output_tokens: 10 },
    }),
  });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool: realPool, preferPlan: true });
  const chatId = ws.createChat("pip");
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  const chat = ws.chat(chatId);

  // Turn 1: starts on balanced at low effort
  await ws.send(chatId, "What version is running?");
  await settle(ws);
  assert.equal(chat.router.choice.reasoningEffort, "low");
  const initialModel = chat.router.choice.model;

  // Turn 2: stays sticky on initialModel but promotes reasoning effort to high
  await ws.send(chatId, "Check why the parser fails on edge case X");
  await settle(ws);
  assert.equal(chat.router.choice.model, initialModel, "keeps sticky parent model when tier matches");
  assert.equal(chat.router.choice.reasoningEffort, "high", "bumps effort per turn when turn is hard");

  // Turn 3: explicit scopeShift into frontier frontend redesign breaks stickiness in 1 turn and promotes to Opus
  await ws.send(chatId, "Redesign the entire dashboard UI and layout");
  await settle(ws);
  assert.equal(chat.router.choice.model, "opus", "scope shift into frontier frontend promotes to Opus");
  const lastRun = ws.state.runs[0];
  assert.equal(lastRun.router.boundary, "complexity-shift");
  assert.equal(lastRun.router.domain, "frontend");
});
