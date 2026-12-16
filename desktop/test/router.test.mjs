// Botkins Router ("model-router-v1", desktop/router.mjs): opt-in, a virtual model that picks a pattern, a pool model
// and a reasoning effort for each turn with one Decision Model call; the parent chat stays on one sticky model so its
// cache stays warm; Cascade and Critique run on bounded workers; every failure fails open; savings are recorded.
import test from "node:test";
import * as routerModule from "../desktop/router.mjs";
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
  entryRoles,
  fallbackChoice,
  inferTier,
  isHardTurn,
  isRouterChoice,
  LEVELS,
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
import { changePool, entryRoles as uiRoles, toggleRole } from "../src/shared/modelRouter.ts";
import { routerRoles } from "../cli/commands/workspace.mjs";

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
  // Frontier-tier work without tools or checkable changes is a chat turn: Single, and the trace says why.
  const chatty = choosePattern(scores({ tierP: { fast: 0, balanced: 0.2, frontier: 0.8 } }), "balanced", "balanced");
  assert.deepEqual([chatty.pattern, chatty.reason, chatty.rule], ["single", "short-or-unverifiable", "balanced.single"]);
  const work = (o) => scores({ tierP: { fast: 0, balanced: 0.2, frontier: 0.8 }, tools: 0.85, code: 0.8, ...o });
  assert.equal(choosePattern(work({ complexity: 0.55 }), "balanced", "balanced").pattern, "cascade", "Balanced's Critique bar is higher than Ultra's");
  assert.equal(choosePattern(work({ complexity: 0.55 }), "ultra", "balanced").pattern, "cascade", "under Ultra's Critique bar, a balanced root cascades");
  assert.equal(choosePattern(work({ complexity: 0.75 }), "ultra", "balanced").pattern, "critique", "Ultra critiques long verifiable work Balanced cascades");
  assert.equal(choosePattern(work({ complexity: 0.75 }), "balanced", "balanced").pattern, "cascade");
  assert.equal(choosePattern(work({ complexity: 0.9 }), "balanced", "balanced").pattern, "critique", "Balanced runs Critique for long multi-file work");
  assert.equal(choosePattern(work({ complexity: 0.9 }), "ultra", "balanced").pattern, "critique");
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
    log.opened.push({ id, model: config?.model, tools: config?.tools?.length ?? 0 });
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt }) {
        log.sent.push({ id, model: config?.model, prompt });
        log.sendHook?.({ prompt });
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
// Frontier-heavy work in these stubs is long, verifiable coding work (tools, code, complexity), so the v2.1 workflow
// gate (verifiable && long) lets it Cascade or Critique; everything else stays Single.
const answerOf = (tierP, extra = {}) => (body) => {
  const heavy = (tierP.frontier ?? 0) >= 0.5;
  return body.questions.accept
    ? { answers: { accept: { noul: extra.accept ?? 0.2 } }, usage: { input_tokens: 90 } }
    : {
        answers: {
          tier: { type: "choice", choice: Object.entries(tierP).sort((a, b) => b[1] - a[1])[0][0], probabilities: tierP },
          reasoning: { noul: extra.reasoning ?? 0.2 },
          code: { noul: extra.code ?? (heavy ? 0.8 : 0.2) },
          debugging: { noul: 0.1 },
          tools: { noul: extra.tools ?? (heavy ? 0.85 : 0.2) },
          complexity: { noul: extra.complexity ?? (heavy ? 0.6 : 0.1) },
        },
        usage: { input_tokens: 300, output_tokens: 6 },
      };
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

test("a routed chat stays on one sticky parent across turns; a short Single follow-up keeps its plan with no decision call", async (t) => {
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
  // v2.3 keep-plan: the first turn asks the decision model; the short follow-up after a Single turn with no tier gap
  // keeps root and plan without a call (no decision spend, no added latency).
  assert.equal(calls.length, 1, "one decision call: the short follow-up kept the plan");
  assert.ok(calls.every((c) => c.questions.verifiable?.type === "noul" && c.questions.tools), "verifiable rides the same call");
  const replies = ws.chat(chat.id).messages.filter((m) => m.role === "assistant");
  assert.equal(replies.at(-1).router.pattern, "single");
  // Every trace says which rule fired under which policy version, on the run and on the reply.
  const ordered = [...runs].sort((a, b) => a.time - b.time);
  assert.deepEqual([ordered[0].router.rule, ordered[0].router.policyVersion], ["balanced.single", LEVELS.balanced.version]);
  assert.deepEqual([ordered[1].router.rule, ordered[1].router.keptPlan, ordered[1].router.policyVersion], ["keep-plan", "short-follow-up", LEVELS.balanced.version]);
  assert.deepEqual([ordered[1].route[0].kind, ordered[1].route[0].status, ordered[1].route[0].reason], ["decision", "skipped", "keep-plan"]);
  assert.equal(replies.at(-1).router.rule, "keep-plan");
  assert.equal(replies.at(-1).router.policyVersion, LEVELS.balanced.version);
  assert.equal(replies.at(-1).router.level, "balanced");
  assert.ok(ws.state.decisionCalls.some((c) => c.kind === "router"));
});

test("one root: Cascade and Critique turns run the sticky parent first in its own session, with no pre-turn worker", async (t) => {
  const { ws, log } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const chat = { id: ws.createChat("pip") };
  await ws.setModel("chat", chat.id, routerChoice("balanced"));
  ws.chat(chat.id).router = { choice: { provider: "copilot", model: "mid-1", reasoningEffort: "low" }, tier: "balanced", level: "balanced", boundary: 0 };
  await ws.send(chat.id, "find the race in the scheduler and fix it");
  await settle(ws);
  const parent = log.sent.at(0);
  assert.doesNotMatch(parent.prompt, /Subagent:/, "no worker drafted before the parent");
  // The fake judge answers without a score, so one repair follows the root: after it, never before.
  const workers = log.sent.filter((s) => /Subagent:/.test(s.prompt));
  assert.ok(workers.length <= 1 && workers.every((w) => /do not start over/.test(w.prompt)), "at most one repair, after the root");
  assert.equal(parent.model, "mid-1", "the sticky parent does the work");
  assert.doesNotMatch(parent.prompt, /Botkins Router: cascade/, "no worker note is injected");
  const run = ws.state.runs[0];
  assert.equal(ws.chat(chat.id).childWork, undefined);
  assert.equal(run.route[0].kind, "decision");
  assert.ok(run.route.every((s) => s.status !== "running"));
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
  assert.deepEqual([reply.router.rule, reply.router.policyVersion], ["balanced.single", LEVELS.balanced.version], "a fallback trace is labeled too");
  // The decision still shows as a handoff that stayed on the chat's model, with the reason.
  const decided = ws.state.runs[0].route[0];
  assert.equal(decided.kind, "decision");
  assert.equal(decided.status, "skipped");
  assert.ok(decided.reason);
  // With no Decision model at all, the same (on a new chat: a short follow-up here would keep its plan instead).
  delete ws.state.settings.decisionModel;
  delete ws.chat(chat.id).router;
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

test("no gap in features: a picture moves a routed chat off a text-only model, and the root gets the attachments", async (t) => {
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
  // The root's turn is the first sent; a judge leg (if any) comes after it.
  const parent = log.sent.find((s) => !/Subagent:|strict reviewer scoring|independent code critic/.test(s.prompt));
  assert.equal(parent.model, "see-1");
  assert.ok(parent.prompt.includes(picture) || log.sent.indexOf(parent) === 0, "the root is given the turn");
  assert.doesNotMatch(log.sent[0].prompt, /Subagent:/, "the root works first: no pre-turn worker");
});

test("/model router and subagent_run model \"router\" work like any model", async (t) => {
  const { ws } = setup(t, { answer: answerOf({ fast: 0.2, balanced: 0.7, frontier: 0.1 }) });
  await ws.setRouter({ enabled: true, pool });
  const chat = { id: ws.createChat("pip") };
  await ws.applyModelCommand(null, ws.chat(chat.id), { model: "router", reasoningEffort: "ultra" });
  assert.deepEqual(ws.chat(chat.id).model, routerChoice("ultra"));
  assert.equal(ws.effectiveModel(ws.chat(chat.id)).provider, "copilot", "everything that runs the chat sees a real model");
});

test("a goal keeps the selected parent without scheduling another review after the native verdict", async t => {
  const { ws } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool });
  const chat = ws.chat(ws.createChat("pip"));
  await ws.setModel("chat", chat.id, routerChoice("balanced"));
  const run = { id: "goal", chatId: chat.id, goalRevision: "r1", steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  try {
    await ws.router.prepare(chat, ws.bot("pip"), "/goal Fix the race and verify the result", run, task);
    assert.ok(run.router.parent.model);
    assert.equal(run.router.reason, "command");
    assert.equal(run.router.plan, undefined);
  } finally { ws.active.delete(chat.id); }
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

test("Sentinel P0: secrets in recent messages and project names are scrubbed from classifier and critic prompts (critics read the diff)", async (t) => {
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
  const repoDir = mkdtempSync(join(tmpdir(), "botkins-router-repo-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const g = (...a) => execFileSync("git", ["-C", repoDir, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgSign=false", ...a]);
  g("init", "-q");
  writeFileSync(join(repoDir, "store.js"), "x\n");
  g("add", "-A");
  g("commit", "-qm", "i");
  // The parent writes the secret into a file: the critics read the diff, scrubbed.
  const send = log.sendHook;
  log.sendHook = ({ prompt }) => {
    if (!/independent code critic/.test(prompt)) writeFileSync(join(repoDir, "store.js"), "key = " + secret + "\n");
    return send?.({ prompt });
  };
  const projectId = ws.projects.create({ name: "Alpha " + projSecret, folder: repoDir });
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
  const workerPrompts = log.sent.filter((s) => /independent code critic/.test(s.prompt));
  assert.ok(workerPrompts.length >= 1, "critics ran: " + log.sent.length);
  assert.ok(workerPrompts.some((w) => /store\.js/.test(w.prompt)), "critics read the diff");
  for (const w of workerPrompts) {
    assert.equal(w.prompt.includes(projSecret), false, "project secret never reaches a critic");
    assert.equal(w.prompt.includes(secret), false, "secret never reaches worker/reviewer: " + w.model);
    assert.equal(w.prompt.includes("Alice PrivateName"), false, "historical speaker name never reaches worker/reviewer");
    assert.equal(w.prompt.includes("CurrentMemberName"), false, "current speaker name never reaches worker/reviewer (no speakerLine leak)");
    assert.equal(w.prompt.includes("BystanderName"), false, "other participant name never reaches worker/reviewer (no speakerLine leak)");
    assert.equal(w.prompt.includes("m-curr"), false, "current member ID never reaches worker/reviewer");
    assert.equal(w.prompt.includes("m-other"), false, "other member ID never reaches worker/reviewer");
  }
});

test("Sentinel P0: Critique critics are tool-less one-shots: no subagent session, no tools, no project writes", async (t) => {
  const { ws, log } = setup(t, { answer: answerOf({ fast: 0.05, balanced: 0.15, frontier: 0.8 }, { complexity: 0.9, code: 0.9, reasoning: 0.8 }) });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool: [{ provider: "copilot", model: "small-1", tier: "reviewer" }, { provider: "copilot", model: "mid-1", tier: "balanced" }, { provider: "copilot", model: "big-1", tier: "frontier" }] });
  const repoDir = mkdtempSync(join(tmpdir(), "botkins-router-repo-"));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const g = (...a) => execFileSync("git", ["-C", repoDir, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgSign=false", ...a]);
  g("init", "-q");
  writeFileSync(join(repoDir, "cache.js"), "x\n");
  g("add", "-A");
  g("commit", "-qm", "i");
  log.sendHook = ({ prompt }) => {
    if (!/independent code critic/.test(prompt)) writeFileSync(join(repoDir, "cache.js"), "y\n");
  };
  const projectId = ws.projects.create({ name: "Disposable Project", folder: repoDir });
  const chatId = ws.createChat("pip");
  ws.chat(chatId).projectId = projectId;
  ws.chat(chatId).approval = "all";
  const spawned = [];
  const origOpenSession = ws.openSession.bind(ws);
  ws.openSession = async (view, ...rest) => (spawned.push(view), origOpenSession(view, ...rest));
  await ws.setModel("chat", chatId, routerChoice("ultra"));
  await ws.send(chatId, "architect a complex distributed cache and verify all edge cases");
  await settle(ws);
  const critics = log.sent.filter((s) => /independent code critic/.test(s.prompt));
  assert.ok(critics.length >= 1, "critics ran");
  assert.ok(spawned.every((v) => !v.subagent && !v.readOnlyWorker), "no subagent or worker session was opened");
  for (const c of critics) assert.equal(log.opened.find((o) => o.id === c.id)?.tools ?? 0, 0, "a critic session has no tools");
  assert.equal(ws.projects.get(projectId)?.todos?.length ?? 0, 0, "the project is unchanged");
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

test("tie-break inside a tier is price, then pool order (no benchmark affinity)", () => {
  const realPool = [
    { provider: "codex", model: "gpt-6.1-terra", tier: "balanced" },
    { provider: "codex", model: "gpt-6.2-sol", tier: "balanced" },
    { provider: "copilot", model: "gemini-4-neon", tier: "balanced" },
    { provider: "claude", model: "sonnet", tier: "balanced" },
    { provider: "claude", model: "opus", tier: "frontier" },
    { provider: "codex", model: "gpt-6.2-astra", tier: "frontier" },
    { provider: "copilot", model: "unpriced-a", tier: "reviewer" },
    { provider: "copilot", model: "unpriced-b", tier: "reviewer" },
  ];
  const catalog = realPool.map((e) => ({ id: e.model, provider: e.provider, name: e.model, available: true, vision: true, efforts: ["low", "medium", "high"] }));
  const env = { catalog, providers: { for: (e) => ({ id: e.provider }), isEnabled: () => true }, holds: { heldFor: () => null } };
  const prices = { "gpt-6.1-terra": 1, "gpt-6.2-sol": 3, "gemini-4-neon": 2, sonnet: 3, opus: 10, "gpt-6.2-astra": 8 };
  env.price = { cost: ({ model }) => prices[model] ?? null };
  const router = { enabled: true, pool: realPool };
  const order = (tier) => candidates(router, tier, env).map((c) => c.entry.model);
  assert.deepEqual(order("balanced"), ["gpt-6.1-terra", "gemini-4-neon", "gpt-6.2-sol", "sonnet"], "cheapest first; Sol before Sonnet on a price tie by pool order");
  assert.deepEqual(order("frontier"), ["gpt-6.2-astra", "opus"]);
  assert.deepEqual(order("reviewer"), ["unpriced-a", "unpriced-b"], "unpriced models keep pool order");
  // A domain or level no longer reorders a tier.
  assert.deepEqual(candidates(router, "balanced", env, { domain: "frontend", level: "ultra" }).map((c) => c.entry.model), order("balanced"));
  // v2.3: the benchmark affinity table is gone with the scope-jump check it served (switch cost decides instead).
  assert.equal(routerModule.modelAffinity, undefined);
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
  // Code 0.43 is under the verifiable bar: a mock-up turn stays Single in v2.1 (it was Cascade before).
  assert.equal(choosePattern(uiRedesign, "ultra", "balanced").pattern, "single");
  assert.equal(isHardTurn(uiRedesign), true);
  assert.equal(taskDomain(uiRedesign), "frontend");

  // Real PR review turn (frontierP=0.32, reasoning=0.597, code=0.73, debugging=0.42, complexity=0.726).
  const prReview = { tier: "balanced", tierP: { fast: 0.04, balanced: 0.64, frontier: 0.32 }, domain: "debug_review", domainP: { debug_review: 0.85, general: 0.15 }, reasoning: 0.597, code: 0.73, debugging: 0.42, tools: 0.79, complexity: 0.726 };
  assert.equal(requiredTier(prReview, "balanced"), "frontier");
  // Long and verifiable: Ultra critiques it (2 critics); Balanced keeps Critique for multi-file work and cascades this.
  assert.equal(choosePattern(prReview, "balanced", "balanced").pattern, "cascade");
  assert.deepEqual([choosePattern(prReview, "ultra", "balanced").pattern, choosePattern(prReview, "ultra", "balanced").critics], ["critique", 2]);

  // Short operational command ("Unlock my front door") with high stakes complexity but clear fast tier and no code/debug/reasoning stays Single.
  const unlockDoor = { tier: "fast", tierP: { fast: 0.66, balanced: 0.31, frontier: 0.03 }, reasoning: 0.07, code: 0.01, debugging: 0.01, tools: 0.9, complexity: 0.58 };
  assert.equal(requiredTier(unlockDoor, "ultra"), "balanced");
  assert.equal(choosePattern(unlockDoor, "ultra", "balanced").pattern, "single");
  assert.equal(isHardTurn(unlockDoor), false);
});

test("v2.3 keep-by-default: per-turn effort on the sticky root, keep-plan on short follow-ups, a switch only when it pays", async (t) => {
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

  // Turn 2: stays sticky on initialModel but promotes reasoning effort to high. Longer than keep.shortFollowUp, so
  // the decision call runs (a short follow-up after a Single turn with no gap keeps the plan without one).
  const detail = " The parser drops the last token when the input ends in a quoted string with an escaped quote.".repeat(4);
  await ws.send(chatId, "Check why the parser fails on edge case X." + detail);
  await settle(ws);
  assert.equal(chat.router.choice.model, initialModel, "keeps sticky parent model when tier matches");
  assert.equal(chat.router.choice.reasoningEffort, "high", "bumps effort per turn when turn is hard");

  // Turn 3: long, verifiable frontier work. No scope-shift heuristic any more: the root keeps its warm session and the
  // rule's workflow closes the gap after it (Cascade: Opus repairs the root's draft only when the judge says so).
  chat.context = { current: 3_000 };
  await ws.send(chatId, "Redesign the entire dashboard UI and layout." + detail);
  await settle(ws);
  assert.equal(chat.router.choice.model, initialModel, "the root is kept: the workflow brings in the stronger model");
  const lastRun = ws.state.runs[0];
  assert.equal(lastRun.router.pattern, "cascade");
  assert.equal(lastRun.router.boundary, undefined, "no boundary, no cache break");
  assert.ok(lastRun.router.workers.some((w) => w.role === "repair" && ["opus", "gpt-6.2-astra"].includes(w.model)));
  assert.equal(lastRun.router.domain, "frontend");
});

// ── router-multi-role: one pool model can hold several roles (Balanced + Frontier + Reviewer) ──────────────

const MULTI = {
  enabled: true,
  preferPlan: false,
  pool: [
    { provider: "copilot", model: "small-1", tier: "fast" },
    { provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier", "reviewer"] },
    { provider: "codex", model: "gpt-big", tier: "frontier", roles: ["frontier", "reviewer"] },
    { provider: "openrouter", model: "rev-1", tier: "reviewer" },
  ],
};

test("router-multi-role: roles normalize the same way every time and save with tier = roles[0]", () => {
  const saved = routerField({ pool: [{ provider: "claude", model: "big-1", roles: ["frontier", "balanced", "frontier", "boss", "reviewer"] }] });
  assert.deepEqual(saved.pool[0], { provider: "claude", model: "big-1", tier: "frontier", roles: ["frontier", "balanced", "reviewer"] }, "duplicates and non-roles dropped, first-seen order kept");
  assert.deepEqual(routerField(saved), saved, "saving again changes nothing");
  assert.deepEqual(routerField({ pool: [{ provider: "claude", model: "big-1", roles: ["balanced"] }] }).pool[0], { provider: "claude", model: "big-1", tier: "balanced" }, "one role is written as tier alone");
  assert.deepEqual(routerField({ pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }] }).pool[0].roles, ["balanced", "frontier"], "tier and roles together agree");
  assert.throws(() => routerField({ pool: [{ provider: "claude", model: "x", roles: ["boss"] }] }), /at least one role/, "no valid role is rejected, never defaulted");
  assert.throws(() => routerField({ pool: [{ provider: "claude", model: "x", roles: [] }] }), /at least one role/);
  assert.throws(() => routerField({ pool: [{ provider: "claude", model: "x", roles: "frontier" }] }), /list/);
  assert.throws(() => routerField({ pool: [{ provider: "claude", model: "x", tier: "boss", roles: ["frontier"] }] }), /role/);
});

test("router-multi-role: a legacy tier-only entry reads and saves back unchanged, and an older client's tier edit wins", () => {
  const legacy = { enabled: true, preferPlan: false, pool: [{ provider: "claude", model: "mid-1", tier: "balanced" }] };
  assert.deepEqual(routerField(legacy), legacy, "a file from before multi-role loads with no change");
  assert.deepEqual(entryRoles(legacy.pool[0]), ["balanced"]);
  assert.deepEqual(uiRoles(legacy.pool[0]), ["balanced"], "Settings shows its one role chip on");
  assert.equal(candidates(legacy, "balanced", env())[0].entry.model, "mid-1", "it routes as before");
  // An older client only rewrites `tier`; when that no longer matches roles[0] it is the newer choice.
  const edited = routerField({ pool: [{ provider: "claude", model: "big-1", tier: "reviewer", roles: ["balanced", "frontier"] }] });
  assert.deepEqual(edited.pool[0], { provider: "claude", model: "big-1", tier: "reviewer" });
});

test("router-multi-role: one model works as Balanced at one level and Frontier at another", () => {
  const e = env();
  assert.ok(candidates(MULTI, "balanced", e).some((c) => c.entry.model === "big-1"));
  assert.ok(candidates(MULTI, "frontier", e).some((c) => c.entry.model === "big-1"));
  assert.ok(candidates(MULTI, "reviewer", e).some((c) => c.entry.model === "big-1"));
  const solo = { enabled: true, pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }] };
  assert.deepEqual([pick(solo, "balanced", e).tier, pick(solo, "balanced", e).entry.model], ["balanced", "big-1"]);
  assert.deepEqual([pick(solo, "frontier", e).tier, pick(solo, "frontier", e).entry.model], ["frontier", "big-1"], "picked as frontier, not stepped down");
  assert.equal(fallbackChoice(solo, "ultra", { providers: e.providers, holds: e.holds }).model, "big-1");
});

test("router-multi-role: a model reviews other models' drafts, never its own, and at most once per pass", () => {
  const e = env();
  const drafter = pick(MULTI, "frontier", e);
  for (const d of [drafter, { entry: MULTI.pool[1] }, { entry: MULTI.pool[2] }]) {
    const team = reviewers(MULTI, e, { drafter: d, count: 3 });
    assert.ok(team.every((r) => r.entry.model !== d.entry.model), d.entry.model + " never reviews its own draft");
    assert.equal(new Set(team.map((r) => r.entry.provider + "/" + r.entry.model)).size, team.length, "no model twice in one pass");
  }
  const byGpt = reviewers(MULTI, e, { drafter: { entry: MULTI.pool[2] }, count: 2 });
  assert.ok(byGpt.some((r) => r.entry.model === "big-1"), "Balanced + Frontier + Reviewer reviews another model's draft");
});

test("router-multi-role: chips toggle roles, keep the primary first, and the last one off takes the model out", () => {
  assert.deepEqual(toggleRole(["balanced"], "frontier"), ["balanced", "frontier"]);
  assert.deepEqual(toggleRole(["frontier", "reviewer"], "fast"), ["frontier", "fast", "reviewer"], "the primary stays first");
  assert.deepEqual(toggleRole(["balanced", "frontier"], "balanced"), ["frontier"]);
  assert.deepEqual(toggleRole(["balanced"], "balanced"), []);
  const m = { provider: "claude", providerName: "Claude", model: "big-1", name: "Big", available: true, inPool: true, tier: "balanced", roles: ["balanced"], suggestedTier: "frontier", billing: "plan" };
  const pool = [{ provider: "claude", model: "big-1", tier: "balanced" }];
  assert.deepEqual(changePool(pool, m, { roles: ["balanced", "frontier"] }), [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }]);
  assert.deepEqual(changePool(pool, m, { roles: [] }), [], "no roles left: out of the pool");
  assert.deepEqual(changePool([], { ...m, inPool: false }, { roles: ["reviewer"] }), [{ provider: "claude", model: "big-1", tier: "reviewer" }], "a role on a model out of the pool adds it");
  assert.deepEqual(changePool(pool, m, { tier: "frontier" }), [{ provider: "claude", model: "big-1", tier: "frontier" }], "the older single-role change still works");
});

test("router-multi-role: Link passes roles and the legacy tier; the CLI takes --role comma-separated or repeated", () => {
  assert.deepEqual(routerArgs("setRouter", [{ pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier", "balanced"] }] }]), [{ pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }] }]);
  assert.deepEqual(routerArgs("setRouter", [{ pool: [{ provider: "claude", model: "mid-1", tier: "balanced" }] }]), [{ pool: [{ provider: "claude", model: "mid-1", tier: "balanced" }] }]);
  assert.throws(() => routerArgs("setRouter", [{ pool: [{ provider: "claude", model: "x", roles: ["boss"] }] }]));
  assert.throws(() => routerArgs("setRouter", [{ pool: [{ provider: "claude", model: "x", roles: [] }] }]));
  assert.throws(() => routerArgs("setRouter", [{ pool: [{ provider: "claude", model: "x", roles: "frontier" }] }]));
  assert.deepEqual(routerRoles(["claude/big-1=balanced,frontier", "claude/big-1=reviewer", "codex/gpt-big=frontier"]), { "claude/big-1": ["balanced", "frontier", "reviewer"], "codex/gpt-big": ["frontier"] });
  assert.throws(() => routerRoles(["claude/big-1=boss"]), /--role/);
  assert.throws(() => routerRoles(["claude/big-1"]), /--role/);
});

test("router-multi-role: status lists every role and the primary tier of each model", async () => {
  const { Router } = await import("../desktop/router.mjs");
  const ws = { state: { settings: { router: MULTI } }, holds: null, models: async () => env().catalog };
  const status = await new Router(ws).status();
  const big = status.models.find((m) => m.model === "big-1");
  assert.deepEqual([big.tier, big.roles], ["balanced", ["balanced", "frontier", "reviewer"]]);
  const mid = status.models.find((m) => m.model === "mid-1");
  assert.deepEqual([mid.inPool, mid.roles], [false, [mid.tier]], "a model out of the pool shows its suggested role");
});

/** A Router on a stub workspace with the test catalog: set() runs for real. */
async function hostRouter(router) {
  const { Router } = await import("../desktop/router.mjs");
  const ws = { state: { settings: { router }, bots: [], chats: [] }, holds: null, providers: null, models: async () => env().catalog, save() {}, clearCatalogs() {} };
  return { r: new Router(ws), ws };
}
const shownModel = (id, roles, inPool = true) => ({ provider: "claude", providerName: "Claude", model: id, name: id, available: true, inPool, tier: roles[0], ...(roles.length > 1 && { roles }), suggestedTier: roles[0], billing: "plan" });

const TWO = () => [{ provider: "claude", model: "big-1", tier: "balanced" }, { provider: "claude", model: "mid-1", tier: "balanced" }];
const edit = (shown, model, change, over = {}) => ({ shown, model, change, send: () => Promise.resolve(undefined), show: () => {}, refresh: () => {}, latest: () => Promise.resolve(undefined), confirmRemove: () => true, ...over });

test("router-multi-role: removing A while another device turns [A] into [A, B] keeps B and leaves the Router on", async () => {
  const { applyPoolEdit } = await import("../src/shared/modelRouter.ts");
  for (const atomic of [true, false]) {
    const { r, ws } = await hostRouter({ enabled: true, preferPlan: false, pool: [{ provider: "claude", model: "big-1", tier: "balanced" }] });
    const shown = { ...(await r.status()), ...(!atomic && { atomicEdits: undefined }) };
    const a = shown.models.find((m) => m.model === "big-1");
    const sent = [];
    await applyPoolEdit(edit(shown, a, { inPool: false }, {
      // While the dialog is open another device adds mid-1 (B).
      confirmRemove: async () => (await r.set({ pool: TWO() }), true),
      send: (patch) => (sent.push(patch), r.set(patch)),
      latest: () => r.status(),
    }));
    const now = ws.state.settings.router;
    assert.deepEqual(now.pool.map((e) => e.model), ["mid-1"], (atomic ? "edit" : "whole pool") + ": A out, B survives");
    assert.equal(now.enabled, true, "the Router stays on");
    assert.equal(sent.length, 1);
    assert.ok(atomic ? sent[0].edit : !("enabled" in sent[0]), "never sends {pool: [], enabled: false}");
  }
});

test("router-multi-role: an edit to what changed since it was shown is refused, and the page reloads the computer's status", async () => {
  const { applyPoolEdit } = await import("../src/shared/modelRouter.ts");
  const { r, ws } = await hostRouter({ enabled: true, preferPlan: false, pool: TWO() });
  const shown = await r.status();
  const a = shown.models.find((m) => m.model === "big-1");
  const refreshed = [];
  const shownStates = [];
  const out = await applyPoolEdit(edit(shown, a, { inPool: false }, {
    // Another device gives A a second role meanwhile.
    confirmRemove: async () => (await r.set({ pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }, TWO()[1]] }), true),
    send: (patch) => r.set(patch),
    show: (s) => shownStates.push(s),
    refresh: () => refreshed.push(1),
  }));
  assert.equal(out, undefined);
  assert.deepEqual(ws.state.settings.router.pool[0].roles, ["balanced", "frontier"], "the newer roles stay");
  assert.equal(refreshed.length, 1, "the computer's status is loaded again");
  assert.ok(shownStates.every((s) => s !== shown), "the stale snapshot is never put back");
  await assert.rejects(r.set({ edit: { provider: "claude", model: "mid-1", roles: [], expect: { roles: ["balanced"], enabled: false } } }), /changed on another device/, "on/off changed too");
});

test("router-multi-role: a refused role edit shows the computer's state again and never rides along with the next one", async () => {
  const { applyPoolEdit } = await import("../src/shared/modelRouter.ts");
  const { r, ws } = await hostRouter({ enabled: true, preferPlan: false, pool: TWO() });
  let shown = await r.status();
  const big = shown.models.find((m) => m.model === "big-1");
  const seen = [];
  let reloads = 0;
  // Edit A (big-1 gains Frontier) is refused.
  await applyPoolEdit(edit(shown, big, { roles: ["balanced", "frontier"] }, { send: () => Promise.reject(new Error("no")), show: (s) => seen.push(s), refresh: async () => (reloads++, (shown = await r.status())) }));
  assert.deepEqual(seen[0].models.find((m) => m.model === "big-1").roles, ["balanced", "frontier"], "the chip shows at once");
  assert.equal(reloads, 1, "then the computer's status is loaded again");
  await tick();
  assert.deepEqual(shown.models.find((m) => m.model === "big-1").roles, ["balanced"], "A is back to what the computer has");
  // Edit B (mid-1 gains Reviewer) is accepted and carries only mid-1.
  const mid = shown.models.find((m) => m.model === "mid-1");
  const sent = [];
  const after = await applyPoolEdit(edit(shown, mid, { roles: ["balanced", "reviewer"] }, { send: (p) => (sent.push(p), r.set(p)), show: (s) => seen.push(s) }));
  assert.deepEqual(sent[0].edit, { provider: "claude", model: "mid-1", roles: ["balanced", "reviewer"], expect: { roles: ["balanced"], enabled: true } });
  assert.deepEqual(ws.state.settings.router.pool[0], { provider: "claude", model: "big-1", tier: "balanced" }, "A stays unchanged at the computer");
  assert.deepEqual(after.models.find((m) => m.model === "big-1").roles, ["balanced"], "and on screen");
});

test("router-multi-role: unticking a model and turning off its last role share one confirmation; cancel sends nothing", async () => {
  const { applyPoolEdit, removeQuestion } = await import("../src/shared/modelRouter.ts");
  for (const change of [{ inPool: false }, { roles: [] }]) {
    const { r, ws } = await hostRouter({ enabled: true, preferPlan: false, pool: [{ provider: "claude", model: "big-1", tier: "balanced" }] });
    const shown = await r.status();
    const big = shown.models.find((m) => m.model === "big-1");
    const asked = [];
    const sent = [];
    const send = (p) => (sent.push(p), r.set(p));
    const shownStates = [];
    const kept = await applyPoolEdit(edit(shown, big, change, { send, show: (s) => shownStates.push(s), confirmRemove: (m) => (asked.push(removeQuestion(m, shown)), false) }));
    assert.equal(asked.length, 1, JSON.stringify(change) + " asks");
    assert.match(asked[0], /last model, so Botkins Router turns off/);
    assert.deepEqual([sent.length, kept, shownStates.length], [0, undefined, 0], "cancel sends no patch and puts back no snapshot");
    await applyPoolEdit(edit(shown, big, change, { send }));
    assert.equal(sent.length, 1, "confirm sends one");
    assert.deepEqual([ws.state.settings.router.pool, ws.state.settings.router.enabled], [[], false], "the last model out turns the router off");
  }
  let asked = 0;
  const { r } = await hostRouter({ enabled: true, preferPlan: false, pool: TWO() });
  const shown = await r.status();
  await applyPoolEdit(edit(shown, shown.models.find((m) => m.model === "big-1"), { roles: ["frontier"] }, { send: (p) => r.set(p), confirmRemove: () => (asked++, true) }));
  assert.equal(asked, 0, "changing roles never asks");
});

test("router-multi-role: when the computer can't be read after the dialog (whole-pool, or the phone moved to another computer) nothing is sent", async () => {
  const { applyPoolEdit } = await import("../src/shared/modelRouter.ts");
  const { r } = await hostRouter({ enabled: true, preferPlan: false, pool: TWO() });
  const shown = { ...(await r.status()), atomicEdits: undefined };
  const sent = [];
  let reloads = 0;
  await applyPoolEdit(edit(shown, shown.models.find((m) => m.model === "big-1"), { inPool: false }, { send: (p) => (sent.push(p), r.set(p)), latest: async () => undefined, refresh: () => reloads++ }));
  assert.deepEqual([sent.length, reloads], [0, 1]);
  // Whole pool: the router was switched off meanwhile, so a removal is refused and the newer state shows.
  const off = { ...(await r.status()), enabled: false };
  const seen = [];
  await applyPoolEdit(edit(shown, shown.models.find((m) => m.model === "big-1"), { inPool: false }, { send: (p) => (sent.push(p), r.set(p)), latest: async () => off, show: (s) => seen.push(s) }));
  assert.deepEqual([sent.length, seen.at(-1)], [0, off]);
});

test("Link: a one-model Router edit is cut to its shape", () => {
  const ok = { edit: { provider: "claude", model: "big-1", roles: ["balanced", "frontier", "balanced"], expect: { roles: ["balanced"], enabled: true } } };
  assert.deepEqual(routerArgs("setRouter", [ok]), [{ edit: { provider: "claude", model: "big-1", roles: ["balanced", "frontier"], expect: { roles: ["balanced"], enabled: true } } }]);
  assert.throws(() => routerArgs("setRouter", [{ ...ok, enabled: false }]), /Router model/);
  assert.throws(() => routerArgs("setRouter", [{ edit: { ...ok.edit, roles: ["boss"] } }]));
  assert.throws(() => routerArgs("setRouter", [{ edit: { ...ok.edit, expect: { roles: [] } } }]));
});

test("router-multi-role: removing A after another device took B out is refused until the person confirms the Router turns off", async () => {
  const { applyPoolEdit, removeQuestion } = await import("../src/shared/modelRouter.ts");
  for (const atomic of [true, false]) {
    const { r, ws } = await hostRouter({ enabled: true, preferPlan: false, pool: TWO() });
    const routed = { id: "c1", model: { provider: "botkins-router", model: "router", reasoningEffort: "balanced" }, messages: [] };
    ws.state.chats.push(routed);
    const view = async () => ({ ...(await r.status()), ...(!atomic && { atomicEdits: undefined }) });
    const shown = await view();
    const a = shown.models.find((m) => m.model === "big-1");
    const asked = [];
    const sent = [];
    const seen = [];
    let reloads = 0;
    const first = await applyPoolEdit(edit(shown, a, { inPool: false }, {
      // While the dialog is open another device takes mid-1 (B) out.
      confirmRemove: async (m) => (asked.push(removeQuestion(m, shown)), await r.set({ pool: [TWO()[0]] }), true),
      send: (p) => (sent.push(p), r.set(p)),
      show: (s) => seen.push(s),
      refresh: () => reloads++,
      latest: view,
    }));
    const label = atomic ? "edit" : "whole pool";
    assert.doesNotMatch(asked[0], /turns off/, "the first question didn't warn");
    assert.equal(first, undefined, label + ": refused");
    assert.deepEqual(ws.state.settings.router.pool.map((e) => e.model), ["big-1"], label + ": A survives");
    assert.equal(ws.state.settings.router.enabled, true, label + ": the Router stays on");
    assert.equal(routed.model.provider, "botkins-router", label + ": routed chats keep the Router");
    assert.ok(atomic ? sent.length === 1 && !sent[0].edit.expect.turnsOff : sent.length === 0, label + ": no consent was sent");
    assert.ok(atomic ? reloads === 1 : seen.at(-1)?.pool.length === 1, label + ": the fresh pool shows");
    // The second time the question warns, and that consent removes A.
    const fresh = await view();
    const again = [];
    await applyPoolEdit(edit(fresh, fresh.models.find((m) => m.model === "big-1"), { inPool: false }, { confirmRemove: (m) => (again.push(removeQuestion(m, fresh)), true), send: (p) => (sent.push(p), r.set(p)), latest: view }));
    assert.match(again[0], /last model, so Botkins Router turns off/);
    assert.deepEqual([ws.state.settings.router.pool, ws.state.settings.router.enabled], [[], false], label + ": a warned confirmation succeeds");
    assert.notEqual(routed.model.provider, "botkins-router", label + ": routed chats move to a real model");
  }
  // At the computer: no turnsOff, no removal of the last model.
  const { r } = await hostRouter({ enabled: true, preferPlan: false, pool: [TWO()[0]] });
  await assert.rejects(r.set({ edit: { provider: "claude", model: "big-1", roles: [], expect: { roles: ["balanced"], enabled: true } } }), /last model/);
});

test("router-multi-role: an older computer's whole-pool edit sends nothing when the model itself changed meanwhile, and keeps an unrelated addition", async () => {
  const { applyPoolEdit } = await import("../src/shared/modelRouter.ts");
  const legacy = (r) => async () => ({ ...(await r.status()), atomicEdits: undefined });
  // A goes Balanced -> Frontier on another device during the confirmation: the removal is not sent.
  {
    const { r, ws } = await hostRouter({ enabled: true, preferPlan: false, pool: TWO() });
    const shown = await legacy(r)();
    const sent = [];
    const seen = [];
    await applyPoolEdit(edit(shown, shown.models.find((m) => m.model === "big-1"), { inPool: false }, {
      confirmRemove: async () => (await r.set({ pool: [{ provider: "claude", model: "big-1", tier: "frontier" }, TWO()[1]] }), true),
      send: (p) => (sent.push(p), r.set(p)),
      show: (s) => seen.push(s),
      latest: legacy(r),
    }));
    assert.equal(sent.length, 0, "nothing sent");
    assert.equal(ws.state.settings.router.pool[0].tier, "frontier", "the newer role stays");
    assert.equal(seen.at(-1).pool[0].tier, "frontier", "the fresh state shows");
  }
  // A role edit on A, with A changed meanwhile: also not sent.
  {
    const { r } = await hostRouter({ enabled: true, preferPlan: false, pool: TWO() });
    const shown = await legacy(r)();
    const sent = [];
    await applyPoolEdit(edit(shown, shown.models.find((m) => m.model === "big-1"), { roles: ["balanced", "reviewer"] }, {
      send: async (p) => (sent.push(p), r.set(p)),
      latest: async () => (await r.set({ pool: [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }, TWO()[1]] }), legacy(r)()),
    }));
    assert.equal(sent.length, 0);
  }
  // An unrelated addition of B meanwhile: A's edit goes through and B survives.
  {
    const { r, ws } = await hostRouter({ enabled: true, preferPlan: false, pool: [TWO()[0]] });
    const shown = await legacy(r)();
    await applyPoolEdit(edit(shown, shown.models.find((m) => m.model === "big-1"), { roles: ["balanced", "frontier"] }, {
      send: (p) => r.set(p),
      latest: async () => (await r.set({ pool: TWO() }), legacy(r)()),
    }));
    assert.deepEqual(ws.state.settings.router.pool, [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }, TWO()[1]]);
  }
});

test("Link: a Router edit carries the consent to turn the Router off, and only as a yes", () => {
  const e = { provider: "claude", model: "big-1", roles: [], expect: { roles: ["balanced"], enabled: true, turnsOff: true } };
  assert.equal(routerArgs("setRouter", [{ edit: e }])[0].edit.expect.turnsOff, true);
  assert.equal(routerArgs("setRouter", [{ edit: { ...e, expect: { ...e.expect, turnsOff: false } } }])[0].edit.expect.turnsOff, undefined);
  assert.throws(() => routerArgs("setRouter", [{ edit: { ...e, expect: { ...e.expect, turnsOff: "yes" } } }]));
});
