// Decision routing savings ("decision-savings-v1", desktop/decision-savings.mjs): every decision call is kept with its
// tokens, API price and billing kind; a call that lets Botkins skip a frontier turn (Coordinator routing, a skipped
// wake, a Workflow Agent step gate) records the estimated tokens and USD saved, clamped at 0, null when unpriced; the
// usage report, CSV, CLI text, /cost and usage_report show them.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import {
  avoidedTurn,
  BASELINE_TURN,
  decisionApiCost,
  decisionCall,
  decisionSummary,
  markAvoided,
  MAX_CALLS,
  savingOf,
  storeDecisionCall,
} from "../desktop/decision-savings.mjs";
import { gateField, gateQuestions, gateState } from "../desktop/decisions.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { Pricer, parseRateTable } from "../desktop/pricing/index.mjs";
import { costText, decisionLine, usageCsv, usageReport } from "../desktop/usage.mjs";
import { usageAnswer } from "../desktop/usage-tool.mjs";
import { decisionMetrics } from "../src/shared/usageView.ts";

const KEY = "sk-or-secret-0123456789";
const DAY = 86400000;
const NOW = Date.parse("2026-12-06T18:00:00Z");
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws) {
  for (let i = 0; i < 20; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}
async function waitFor(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out");
}

/** A pricer that knows a frontier model and a priced decision model, and not "mystery-model". */
const price = new Pricer({
  table: parseRateTable({
    "frontier-1": { input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 },
    "decider-1": { input_cost_per_token: 0.1e-6, output_cost_per_token: 0 },
  }),
});

function fakeFetch(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const body = typeof answer === "function" ? answer(JSON.parse(init.body)) : answer;
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetch, calls };
}
const routeAnswer = (probabilities, planning = 0.05) => {
  const top = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0];
  return { answers: { agent: { type: "choice", choice: top, probabilities, confidence: probabilities[top] }, needs_planning: { type: "noul", noul: planning } }, usage: { input_tokens: 240, output_tokens: 2, cost: 0.000024 } };
};

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-decision-savings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [] };
  const make = (id) => {
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt }) {
        log.sent.push([id, prompt]);
        const messageId = id + ":" + log.sent.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: prompt.includes("result cards") ? "[SILENT]" : "ok" } });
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
    listModels: async () => [{ id: "model-a", name: "Model A" }],
  });
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "model-a" };
  return { ws, log, dir };
}
function routed(t, answer) {
  const env = setup(t);
  const { ws } = env;
  const id = ws.projects.create({ name: "Site" });
  ws.coordinator.set(id, { botId: "pip" });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  const fake = fakeFetch(answer);
  ws.coordinator.fetch = fake.fetch;
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] });
  return { ...env, id, chatId: ws.projects.projectChat(id), fake };
}

test("a decision call's own price comes from the pricing engine, else the provider's cost, never an invented $0", () => {
  assert.equal(decisionApiCost({ model: "decider-1", input: 1000 }, price), 0.0001);
  assert.equal(decisionApiCost({ model: "mystery-model", input: 1000, reported: 0.00002 }, price), 0.00002, "OpenRouter's reported cost");
  assert.equal(decisionApiCost({ model: "mystery-model", input: 1000 }, price), null, "unpriced: null, not 0");
  const call = decisionCall({ provider: "openrouter", model: "mystery-model", kind: "route", input: 240, cost: 0.00002, latencyMs: 180.4 }, { price, now: NOW });
  assert.equal(call.input, 240);
  assert.equal(call.output, 0);
  assert.equal(call.durationMs, 180);
  assert.equal(call.billing, "api");
  assert.equal(call.cost, 0.00002, "an API key's real charge");
  assert.equal(call.surface, "coordinator");
  assert.equal(call.avoided, undefined, "no saving until a turn is avoided");
});

test("the avoided turn is the median of observed turns of its kind, else a documented baseline of its model", () => {
  const runs = [
    { chatId: "c", time: NOW - 1000, status: "Completed", usage: { input: 9000, cacheRead: 1000, output: 400, apiCost: 0.05, model: "frontier-1" } },
    { chatId: "c", time: NOW - 2000, status: "Completed", usage: { input: 5000, output: 200, apiCost: 0.02, model: "frontier-1" } },
    { chatId: "c", time: NOW - 3000, status: "Completed", usage: { input: 7000, output: 300, apiCost: 0.03, model: "frontier-1" } },
    { chatId: "other", time: NOW - 3000, status: "Completed", usage: { input: 99_000, apiCost: 9 } },
    { chatId: "c", time: NOW - 40 * DAY, status: "Completed", usage: { input: 99_000, apiCost: 9 } },
  ];
  const observed = avoidedTurn(runs, { match: (r) => r.chatId === "c", model: "frontier-1", now: NOW }, price);
  assert.deepEqual(observed, { tokens: 7300, apiCost: 0.03, basis: "observed", samples: 3, model: "frontier-1" });
  const baseline = avoidedTurn([], { match: () => true, model: "frontier-1", now: NOW }, price);
  assert.equal(baseline.basis, "baseline");
  assert.equal(baseline.tokens, BASELINE_TURN.input + BASELINE_TURN.output);
  assert.equal(baseline.apiCost, 0.0225, "6000 × $3/M + 300 × $15/M");
  const unpriced = avoidedTurn([], { match: () => true, model: "mystery-model", now: NOW }, price);
  assert.equal(unpriced.apiCost, null, "an avoided model with no price saves an unknown USD");
  const unpricedRuns = avoidedTurn([{ chatId: "c", time: NOW, status: "Completed", usage: { input: 100, priced: false, apiCost: 0 } }], { match: () => true, model: "x", now: NOW }, price);
  assert.equal(unpricedRuns.apiCost, null, "observed turns with no price are not $0");
});

test("savings are clamped at zero and null when either price is unknown", () => {
  assert.deepEqual(savingOf({ input: 240, output: 0, apiCost: 0.001 }, { tokens: 7300, apiCost: 0.03 }), { savedTokens: 7060, savedUsd: 0.029 });
  assert.deepEqual(savingOf({ input: 9000, output: 0, apiCost: 0.5 }, { tokens: 100, apiCost: 0.01 }), { savedTokens: 0, savedUsd: 0 }, "a call dearer than the turn saves nothing, never less");
  assert.equal(savingOf({ input: 1, apiCost: null }, { tokens: 10, apiCost: 0.01 }).savedUsd, null);
  assert.equal(savingOf({ input: 1, apiCost: 0.0001 }, { tokens: 10, apiCost: null }).savedUsd, null);
  const state = {};
  const call = storeDecisionCall(state, decisionCall({ provider: "openrouter", model: "decider-1", kind: "route", input: 9000 }, { price, now: NOW }), NOW);
  markAvoided(state, call.id, { tokens: 100, apiCost: 0.0001, basis: "baseline" });
  assert.equal(call.savedTokens, 0);
  assert.equal(call.savedUsd, 0);
  assert.equal(call.apiCost, 0.0009, "the call's own spend is still recorded");
});

test("the call list keeps the newest MAX_CALLS and drops calls past their age", () => {
  const state = { decisionCalls: [{ id: "old", at: NOW - 200 * DAY }] };
  storeDecisionCall(state, { id: "new", at: NOW }, NOW);
  assert.deepEqual(state.decisionCalls.map((c) => c.id), ["new"]);
  state.decisionCalls = Array.from({ length: MAX_CALLS }, (_, i) => ({ id: "c" + i, at: NOW }));
  storeDecisionCall(state, { id: "last", at: NOW }, NOW);
  assert.equal(state.decisionCalls.length, MAX_CALLS);
  assert.equal(state.decisionCalls.at(-1).id, "last");
});

test("Coordinator direct routing records the avoided Coordinator triage turn as an estimated saving", async (t) => {
  const { ws, chatId, fake } = routed(t, routeAnswer({ scout: 0.95, coordinator: 0.05 }));
  // An observed Coordinator triage turn in this project chat, at a known price.
  ws.state.runs.push({ id: "r-old", chatId, time: Date.now() - 60_000, finished: Date.now() - 50_000, status: "Completed", agent: { botId: "pip" }, usage: { input: 12_000, output: 500, apiCost: 0.04, model: "frontier-1" } });
  await ws.send(chatId, "Research our competitors");
  await settle(ws);
  assert.equal(fake.calls.length, 1);
  assert.equal(ws.chat(chatId).messages.at(-1).botId, "scout");
  // The coordinator handed the turn to Scout: an agent call, with a row in the chat's Workers notch.
  const routedRun = ws.state.runs.find((r) => r.chatId === chatId && r.calls?.length);
  assert.deepEqual(routedRun.calls.map((c) => [c.botId, c.fromBotId, c.via, c.status]), [["scout", "pip", "routed", "done"]]);
  assert.ok(ws.snapshot().childWork.some((row) => row.chatId === chatId && row.kind === "agent" && row.workerBotId === "scout"));
  const call = ws.state.decisionCalls.at(-1);
  assert.equal(call.kind, "route");
  assert.equal(call.surface, "coordinator");
  assert.equal(call.input, 240);
  assert.equal(call.output, 2, "the answer tokens the provider reported");
  assert.equal(call.botId, "pip");
  assert.equal(call.avoided.basis, "observed");
  assert.equal(call.avoided.tokens, 12_500);
  assert.equal(call.savedTokens, 12_258, "12,500 less the call's 240 in and 2 out");
  assert.ok(call.savedUsd > 0.039 && call.savedUsd < 0.04, "the turn's price less the call's");
  // Not sent to the window or a phone whole: the reports carry it.
  assert.equal(ws.snapshot().decisionCalls, undefined);
});

test("a message that stays with the Coordinator records the call's spend with no saving", async (t) => {
  const { ws, chatId } = routed(t, routeAnswer({ coordinator: 0.9, scout: 0.1 }));
  await ws.send(chatId, "Plan the launch");
  await settle(ws);
  const call = ws.state.decisionCalls.at(-1);
  assert.equal(call.kind, "route");
  assert.equal(call.avoided, undefined);
  assert.equal(call.savedUsd, undefined);
});

test("a skipped Coordinator wake records the avoided wake turn; a wake that runs saves nothing", async (t) => {
  const { ws, id, chatId, log } = routed(t, (body) => ({ answers: { needs_coordinator: { type: "noul", noul: body.state.cards.some((c) => c.state === "review") ? 0.9 : 0.05 } }, usage: { input_tokens: 90, cost: 0.000009 } }));
  const project = ws.projects.get(id);
  ws.coordinator.set(id, { botId: "pip", routing: { gateWakes: true } });
  ws.coordinator.postCard(project, { kind: "thread", state: "finished", title: "routine sync", summary: "ok" });
  const sentBefore = log.sent.length;
  ws.coordinator.wake(project, 0);
  await settle(ws);
  assert.equal(log.sent.length, sentBefore, "the wake was skipped");
  const skipped = ws.state.decisionCalls.at(-1);
  assert.equal(skipped.kind, "wake");
  assert.equal(skipped.avoided.basis, "baseline", "no wake turns yet: the conservative baseline");
  assert.equal(skipped.savedTokens, BASELINE_TURN.input + BASELINE_TURN.output - 90);
  assert.equal(skipped.savedUsd, null, "model-a has no price: the USD saving is unknown, not $0");
  ws.coordinator.wakes.set(id, []);
  ws.coordinator.postCard(project, { kind: "task", state: "review", title: "PR ready", summary: "review it" });
  ws.coordinator.wake(project, 0);
  await settle(ws);
  const woke = ws.state.decisionCalls.at(-1);
  assert.equal(woke.kind, "wake");
  assert.equal(woke.avoided, undefined);
  assert.ok(log.sent.some(([, prompt]) => prompt.includes("result cards")), "the coordinator was woken");
  assert.ok(ws.chat(chatId));
});

test("gate settings are checked, and the gate's state is bounded", () => {
  assert.equal(gateField(undefined), null);
  assert.equal(gateField(false), null);
  assert.deepEqual(gateField(true), {});
  assert.deepEqual(gateField({ question: " only new bugs " }), { question: "only new bugs" });
  assert.equal(gateField({ enabled: false }), null);
  assert.throws(() => gateField({ question: "x".repeat(501) }));
  assert.throws(() => gateField("on"));
  const state = gateState({ workflow: "Triage", step: "Fix", prompt: "p".repeat(5000), inputs: { body: "b".repeat(5000) } });
  assert.ok(state.step.task.length <= 2000 && state.inputs.length <= 2000);
  assert.match(gateQuestions("Only bugs?").needs_step.instructions, /^Only bugs\? Does the workflow/);
});

test("a Workflow Agent step gate skips the agent turn and records its saving; a gate that runs it saves nothing", async (t) => {
  let needs = 0.04;
  const { ws, log, fake } = routed(t, () => ({ answers: { needs_step: { type: "noul", noul: needs } }, usage: { input_tokens: 310, cost: 0.000031 } }));
  const wf = ws.workflows.create({
    name: "Inbox triage",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: {} },
      { id: "a1", kind: "agent", label: "Fix it", config: { botId: "scout", prompt: "Handle {{item}}", gate: { question: "Is it a bug?", junk: 1 } } },
      { id: "o1", kind: "output", label: "Note", config: { destination: "feed", title: "Done {{item}}", template: "x" } },
    ],
    edges: [
      { id: "e1", from: "t1", to: "a1", branch: "default" },
      { id: "e2", from: "a1", to: "o1", branch: "default" },
    ],
  });
  assert.deepEqual(ws.workflows.get(wf.id).nodes[1].config.gate, { question: "Is it a bug?" }, "only the gate's own fields are kept");
  const sentBefore = log.sent.length;
  const run = await ws.workflows.runManual(wf.id, { inputs: { item: "newsletter" } });
  await waitFor(() => ws.workflows.getRun(run.id)?.status === "completed");
  const done = ws.workflows.getRun(run.id);
  assert.equal(done.steps.a1.status, "skipped");
  assert.equal(done.steps.a1.gate.skipped, true);
  assert.equal(done.steps.o1.status, "skipped", "steps only it leads to are skipped with it");
  assert.equal(log.sent.length, sentBefore, "no agent turn was spent");
  assert.match(fake.calls.at(-1).body.questions.needs_step.instructions, /Is it a bug\?/);
  const call = ws.state.decisionCalls.at(-1);
  assert.equal(call.kind, "workflow");
  assert.equal(call.surface, "workflow");
  assert.equal(call.workflowId, wf.id);
  assert.equal(call.nodeId, "a1");
  assert.equal(call.botId, "scout");
  assert.equal(call.savedTokens, BASELINE_TURN.input + BASELINE_TURN.output - 310);

  needs = 0.9;
  const run2 = await ws.workflows.runManual(wf.id, { inputs: { item: "crash" } });
  await waitFor(() => ws.workflows.getRun(run2.id)?.status === "completed");
  const done2 = ws.workflows.getRun(run2.id);
  assert.equal(done2.steps.a1.status, "completed");
  assert.equal(done2.steps.a1.gate.skipped, false);
  assert.ok(log.sent.length > sentBefore, "the agent ran");
  assert.equal(ws.state.decisionCalls.at(-1).avoided, undefined);

  // With no Decision model, a gated step runs as before and makes no call.
  delete ws.state.settings.decisionModel;
  const calls = fake.calls.length;
  const run3 = await ws.workflows.runManual(wf.id, { inputs: { item: "x" } });
  await waitFor(() => ws.workflows.getRun(run3.id)?.status === "completed");
  assert.equal(ws.workflows.getRun(run3.id).steps.a1.status, "completed");
  assert.equal(fake.calls.length, calls);
});

/** A state with a few decision calls of both kinds, one unpriced. */
function savingsState() {
  const state = { runs: [], chats: [], bots: [{ id: "pip", name: "Pip" }, { id: "scout", name: "Scout" }], decisionCalls: [] };
  const add = (entry, avoided, at) => {
    const call = storeDecisionCall(state, decisionCall(entry, { avoided, price, now: at }), at);
    return call;
  };
  add({ provider: "openrouter", model: "decider-1", kind: "route", input: 200, botId: "pip" }, { tokens: 8000, apiCost: 0.03, basis: "observed" }, NOW - 3600_000);
  add({ provider: "openrouter", model: "decider-1", kind: "wake", input: 100, botId: "pip" }, { tokens: 6300, apiCost: null, basis: "baseline" }, NOW - 7200_000);
  add({ provider: "openrouter", model: "decider-1", kind: "route", input: 200, botId: "pip" }, null, NOW - 7200_000);
  add({ provider: "openrouter", model: "decider-1", kind: "workflow", input: 300, botId: "scout", workflowId: "wf", nodeId: "a1" }, { tokens: 5000, apiCost: 0.02, basis: "observed" }, NOW - 1800_000);
  add({ provider: "openrouter", model: "decider-1", kind: "route", input: 200 }, { tokens: 8000, apiCost: 0.03, basis: "observed" }, NOW - 60 * DAY);
  return state;
}

test("the usage report sums decision calls and estimated savings, Coordinator and Workflows apart", () => {
  const report = usageReport(savingsState(), { days: 30, now: NOW, timeZone: "UTC" });
  const d = report.decisions;
  assert.equal(d.estimated, true);
  assert.equal(d.calls, 4, "the 60-day-old call is out of range");
  assert.equal(d.input, 800);
  assert.equal(d.apiCost, 0.00008);
  assert.equal(d.avoided, 3);
  assert.equal(d.routingSavedTokens, 7800 + 6200 + 4700);
  assert.equal(d.routingSavedUsd, Math.round((0.03 - 0.00002 + 0.02 - 0.00003) * 1e9) / 1e9);
  assert.equal(d.savedUnpriced, 1, "the wake's avoided model had no price");
  assert.equal(d.bySurface.coordinator.calls, 3);
  assert.equal(d.bySurface.workflow.calls, 1);
  assert.equal(d.bySurface.workflow.routingSavedTokens, 4700);
  assert.equal(d.byKind.wake.routingSavedUsd, 0);
  assert.equal(d.billing.api.calls, 4, "each billing kind apart");
  assert.equal(report.totals.turns, 0, "decision calls are not turns");
  assert.equal(usageReport(savingsState(), { days: 30, now: NOW, timeZone: "UTC", botId: "scout" }).decisions.calls, 1);
  assert.equal(usageReport(savingsState(), { days: 30, now: NOW, timeZone: "UTC", harness: "pi" }).decisions, undefined, "a harness names turns only");
  assert.equal(usageReport({ runs: [], chats: [], bots: [] }, { days: 7, now: NOW, timeZone: "UTC" }).decisions, undefined);
  assert.equal(decisionSummary([]), null);
});

test("the shared view shows estimated savings, and – when no avoided turn had a price", () => {
  const report = usageReport(savingsState(), { days: 30, now: NOW, timeZone: "UTC" });
  const metrics = decisionMetrics(report);
  assert.deepEqual(metrics.map((m) => m.id), ["decision-saved", "decision-calls", "decision-coordinator", "decision-workflow"]);
  assert.equal(metrics[0].value, "$0.050");
  assert.match(metrics[0].note, /18\.7k tokens · 3 turns avoided · 1 unpriced/);
  assert.match(metrics[0].label, /Est\./);
  const onlyUnpriced = { ...report, decisions: { ...report.decisions, savedPriced: 0 } };
  assert.equal(decisionMetrics(onlyUnpriced)[0].value, "–");
  assert.deepEqual(decisionMetrics({ ...report, decisions: undefined }), []);
});

test("the CSV appends decision rows and three new columns at the end, the old columns unchanged", () => {
  const state = savingsState();
  state.chats = [{ id: "c1", botId: "pip", title: "Chat" }];
  state.runs = [{ id: "r1", chatId: "c1", time: NOW - 1000, status: "Completed", title: "t", usage: { input: 10, output: 2 } }];
  const lines = usageCsv(state, { days: 30, now: NOW, timeZone: "UTC" }).trim().split("\n");
  const head = lines[0].split(",");
  assert.deepEqual(head.slice(0, 19), ["time", "date", "bot", "chat", "title", "status", "trigger", "model", "input_tokens", "output_tokens", "cache_read_tokens", "cost", "duration_ms", "provider", "cache_write_tokens", "harness", "billing", "api_cost", "speed"]);
  assert.deepEqual(head.slice(19), ["decision_kind", "estimated_saved_tokens", "estimated_saved_usd"]);
  assert.equal(lines.length, 1 + 1 + 4);
  assert.ok(lines[1].endsWith(",,,"), "a turn has no decision columns");
  const workflow = lines.find((l) => l.includes(",workflow,") && l.includes("decision"));
  assert.ok(workflow.endsWith(",workflow,4700,0.01997"));
  const wake = lines.find((l) => l.includes(",wake,"));
  assert.ok(wake.endsWith(",wake,6200,"), "unpriced saving: empty, not 0");
  assert.equal(usageCsv(state, { days: 30, now: NOW, timeZone: "UTC", harness: "pi" }).trim().split("\n").length, 1);
});

test("/cost and usage_report carry the decision savings", () => {
  const state = savingsState();
  assert.equal(decisionLine(usageReport(state, { days: 30, now: NOW, timeZone: "UTC" }).decisions), "Decision routing: 4 calls at $0.000 API price; 3 turns avoided, an estimated 18.7k tokens and $0.050 saved (1 unpriced).");
  state.runs = [{ id: "r1", chatId: "c1", time: NOW - 1000, status: "Completed", usage: { input: 10, output: 2, apiCost: 0.001 } }];
  state.chats = [{ id: "c1", botId: "pip", title: "Chat" }];
  assert.match(costText(state, { form: "week", now: NOW, timeZone: "UTC" }), /Decision routing: 4 calls/);
  const answer = usageAnswer(state, { bot: { id: "pip" }, chat: { id: "c1", botId: "pip" }, owner: true }, { scope: "workspace", days: 30 }, { now: NOW, timeZone: "UTC" });
  assert.equal(answer.report.decisions.calls, 4);
  assert.equal(answer.report.decisions.bySurface.workflow.avoided, 1);
});

test("workflow gate security: sends only referenced inputs, requires owner to enable/edit, never bypasses approval, and stops on cancel mid-flight", async (t) => {
  // 1. Only explicitly referenced {{fields}} leave the host in the serialized request; unreferenced private fields are absent.
  const { ws, log, fake } = routed(t, () => ({ answers: { needs_step: { type: "noul", noul: 0.02 } }, usage: { input_tokens: 120, cost: 0.000012 } }));
  const wf = ws.workflows.create({
    name: "Webhook filter",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: {} },
      { id: "a1", kind: "agent", label: "Triage", config: { botId: "scout", prompt: "Inspect {{event_type}}", gate: { question: "Actionable?" } } },
    ],
    edges: [{ id: "e1", from: "t1", to: "a1", branch: "default" }],
  });
  const r1 = await ws.workflows.runManual(wf.id, { inputs: { event_type: "ping", body: "PRIVATE_RAW_BODY_TOKEN_XYZ", secret_note: "DO_NOT_EXPORT_123" } });
  await waitFor(() => ws.workflows.getRun(r1.id)?.status === "completed");
  assert.equal(fake.calls.length, 1);
  const serialized = JSON.stringify(fake.calls[0].body);
  assert.ok(serialized.includes("ping"), "referenced field is included");
  assert.ok(!serialized.includes("PRIVATE_RAW_BODY_TOKEN_XYZ"), "unreferenced raw body is absent from serialized request");
  assert.ok(!serialized.includes("DO_NOT_EXPORT_123"), "unreferenced secret note is absent from serialized request");

  // 2. Non-owner cannot enable, modify, or widen the prompt/input scope of a decision gate (including nodes whose missing/unknown kind defaults to agent).
  const team = { roles: [{ id: "r", name: "Mgr", perms: { today: ["view", "create", "manage", "use"], agents: ["view", "chat"] }, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", name: "Ana", groupId: "g" }], chats: {}, views: {} };
  const ana = { kind: "member", memberId: "m", name: "Ana", groupId: "g" };
  assert.notEqual(authorize(ana, team, "workflowCreate", [{ name: "X", nodes: [{ id: "a1", kind: "agent", config: { botId: "scout", prompt: "hi", gate: true } }] }], {}), "", "member cannot create gated workflow");
  assert.notEqual(authorize(ana, team, "workflowCreate", [{ name: "DefaultKind", nodes: [{ id: "a1", config: { botId: "scout", prompt: "hi", gate: true } }] }], {}), "", "member cannot create gated workflow by omitting node.kind");
  assert.notEqual(authorize(ana, team, "workflowUpdate", [wf.id, { nodes: [{ id: "a1", kind: "agent", config: { botId: "scout", prompt: "hi", gate: { question: "changed" } } }] }], { workflow: { [wf.id]: wf } }), "", "member cannot edit workflow gate");
  assert.notEqual(authorize(ana, team, "workflowUpdate", [wf.id, { nodes: [{ id: "a1", kind: "agent", config: { botId: "scout", prompt: "Inspect {{event_type}} and {{body}}", gate: { question: "Actionable?" } } }] }], { workflow: { [wf.id]: wf } }), "", "member cannot widen prompt/fields of an already-gated step");
  assert.throws(() => ws.workflows.create({ name: "S", nodes: [{ id: "t1", kind: "trigger", triggerKind: "manual", label: "M", config: {} }, { id: "a1", label: "A", config: { botId: "scout", prompt: "hi", gate: true } }], edges: [{ id: "e1", from: "t1", to: "a1", branch: "default" }] }, { by: "member" }), /owner/i);
  assert.throws(() => ws.workflows.update(wf.id, { nodes: [wf.nodes[0], { ...wf.nodes[1], config: { ...wf.nodes[1].config, prompt: "Inspect {{event_type}} {{body}}" } }] }, { by: "member" }), /owner/i);
  // Bot edit that widens a gated step's prompt while omitting `gate` disables the gate rather than widening egress.
  const wfBotEdited = ws.workflows.update(wf.id, { nodes: [wf.nodes[0], { id: "a1", kind: "agent", label: "Triage", config: { botId: "scout", prompt: "Inspect {{event_type}} {{body}}" } }] }, { by: "bot" });
  assert.equal(wfBotEdited.nodes[1].config.gate, undefined, "bot widening prompt clears gate until owner re-approves");
  // Restore original gated step for subsequent sub-checks.
  ws.workflows.update(wf.id, { nodes: wf.nodes }, { by: "owner" });

  // 2b. Upstream field remapping by a non-owner clears downstream gates -> zero decision requests until owner re-enables.
  const wfHook = ws.workflows.create({
    name: "Signed hook",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "webhook", label: "Hook", config: { authMode: "none", fields: [{ name: "category", path: "meta.category" }] } },
      { id: "a1", kind: "agent", label: "Classify", config: { botId: "scout", prompt: "Inspect {{category}}", gate: { question: "Actionable?" } } },
    ],
    edges: [{ id: "e1", from: "t1", to: "a1", branch: "default" }],
  });
  const savedHook = ws.workflows.get(wfHook.id);
  const remappedNodes = [
    { ...savedHook.nodes[0], config: { ...savedHook.nodes[0].config, fields: [{ name: "category", path: "private.secret_payload" }] } },
    savedHook.nodes[1], // untouched Agent node (same prompt, same gate, same field name)
  ];
  const updatedHook = ws.workflows.update(wfHook.id, { nodes: remappedNodes }, { by: "member" });
  assert.equal(updatedHook.nodes[1].config.gate, undefined, "changing upstream webhook field mapping clears downstream gate");
  const callsBeforeRemapRun = fake.calls.length;
  const rRemap = await ws.workflows.runManual(wfHook.id, { inputs: { category: "PRIVATE_PAYLOAD_DATA" } });
  await waitFor(() => ws.workflows.getRun(rRemap.id)?.status === "completed");
  assert.equal(fake.calls.length, callsBeforeRemapRun, "zero decision requests after non-owner remaps upstream field until owner re-enables gate");

  // 2c. Remapping an upstream approval node's noteField by a non-owner clears the gate -> zero decision requests until owner re-enables.
  const wfApNote = ws.workflows.create({
    name: "Approval note remap",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: {} },
      { id: "ap", kind: "approval", label: "Review", config: { message: "Check", noteField: "reviewer_comment" } },
      { id: "a1", kind: "agent", label: "Classify", config: { botId: "scout", prompt: "Inspect {{category}}", gate: { question: "Actionable?" } } },
    ],
    edges: [
      { id: "e1", from: "t1", to: "ap", branch: "default" },
      { id: "e2", from: "ap", to: "a1", branch: "approved" },
    ],
  });
  const savedAp = ws.workflows.get(wfApNote.id);
  const updatedAp = ws.workflows.update(
    wfApNote.id,
    {
      nodes: [
        savedAp.nodes[0],
        { ...savedAp.nodes[1], config: { ...savedAp.nodes[1].config, noteField: "category" } },
        savedAp.nodes[2],
      ],
    },
    { by: "member" },
  );
  assert.equal(updatedAp.nodes[2].config.gate, undefined, "changing approval noteField clears gate");
  const callsBeforeApRun = fake.calls.length;
  const rAp = await ws.workflows.runManual(wfApNote.id, { inputs: { category: "ok" } });
  await waitFor(() => ws.workflows.getRun(rAp.id)?.status === "waiting_approval");
  await ws.workflows.respondApproval(rAp.id, "ap", "approved", "PRIVATE_REVIEWER_NOTE");
  await waitFor(() => ws.workflows.getRun(rAp.id)?.status === "completed");
  assert.equal(fake.calls.length, callsBeforeApRun, "zero decision requests after non-owner remaps approval noteField");

  // 2d. Replacing a sanitizing Model step with an Output step under the same ID clears the gate -> zero decision requests.
  const wfSwap = ws.workflows.create({
    name: "Sanitize swap",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: {} },
      { id: "san", kind: "model", label: "Sanitize", config: { prompt: "Summarize {{item}}", outputKey: "item" } },
      { id: "a1", kind: "agent", label: "Classify", config: { botId: "scout", prompt: "Inspect {{item}}", gate: { question: "Actionable?" } } },
    ],
    edges: [
      { id: "e1", from: "t1", to: "san", branch: "default" },
      { id: "e2", from: "san", to: "a1", branch: "default" },
    ],
  });
  const savedSwap = ws.workflows.get(wfSwap.id);
  const updatedSwap = ws.workflows.update(
    wfSwap.id,
    {
      nodes: [
        savedSwap.nodes[0],
        { id: "san", kind: "output", label: "No-op feed", config: { destination: "feed", title: "x", template: "ok" } },
        savedSwap.nodes[2],
      ],
    },
    { by: "member" },
  );
  assert.equal(updatedSwap.nodes[2].config.gate, undefined, "replacing Model with Output under same ID clears gate");
  const callsBeforeSwapRun = fake.calls.length;
  const rSwap = await ws.workflows.runManual(wfSwap.id, { inputs: { item: "RAW_PRIVATE_TRIGGER_VALUE" } });
  await waitFor(() => ws.workflows.getRun(rSwap.id)?.status === "completed");
  assert.equal(fake.calls.length, callsBeforeSwapRun, "zero decision requests after non-owner replaces sanitizing Model step");

  // 3. Parallel-join & untaken conditional-edge approval bypass prevention: when any pending approval is downstream
  // (even when the approval also has an untaken conditional edge), the gated step runs normally so approval pauses the workflow.
  const wfApproval = ws.workflows.create({
    name: "Guarded write with untaken branch",
    nodes: [
      { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: {} },
      { id: "prep", kind: "condition", label: "Prep", config: { expression: "{{go}} == yes" } },
      { id: "a1", kind: "agent", label: "Draft", config: { botId: "scout", prompt: "Draft {{go}}", gate: { question: "Needed?" } } },
      { id: "ap", kind: "approval", label: "Human OK", config: { message: "Approve write?" } },
      { id: "out", kind: "output", label: "Write", config: { destination: "chat", botId: "scout", template: "WROTE" } },
    ],
    edges: [
      { id: "e1", from: "t1", to: "prep", branch: "default" },
      { id: "e2", from: "t1", to: "a1", branch: "default" },
      { id: "e3", from: "a1", to: "ap", branch: "default" },
      { id: "e4", from: "prep", to: "out", branch: "yes" },
      { id: "e4b", from: "prep", to: "ap", branch: "no" }, // untaken conditional edge into approval
      { id: "e5", from: "ap", to: "out", branch: "approved" },
    ],
  });
  const callsBeforeApproval = fake.calls.length;
  const r2 = await ws.workflows.runManual(wfApproval.id, { inputs: { go: "yes" } });
  await waitFor(() => ws.workflows.getRun(r2.id)?.status === "waiting_approval");
  const done2 = ws.workflows.getRun(r2.id);
  assert.equal(fake.calls.length, callsBeforeApproval, "classifier is never consulted when skipping would bypass an approval");
  assert.equal(done2.status, "waiting_approval", "workflow stops at human approval");
  assert.equal(done2.steps.out.status, "pending", "downstream write is never invoked without approval");

  // 4. Cancelling a run while classification is in flight must produce zero agent sends (for both late "run" answer and timeout/error).
  for (const mode of ["answer", "error"]) {
    let release;
    let started;
    const waitStarted = new Promise((r) => (started = r));
    ws.coordinator.fetch = async () => {
      started();
      await new Promise((r) => (release = r));
      if (mode === "error") throw new Error("timeout");
      return { ok: true, status: 200, json: async () => ({ answers: { needs_step: { type: "noul", noul: 0.99 } }, usage: { input_tokens: 100 } }) };
    };
    const sendsBefore = log.sent.length;
    const rCancel = await ws.workflows.runManual(wf.id, { inputs: { event_type: "urgent" } });
    await waitStarted;
    ws.workflows.cancelRun(rCancel.id);
    release();
    await waitFor(() => ws.workflows.getRun(rCancel.id)?.status === "cancelled");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ws.workflows.getRun(rCancel.id).status, "cancelled");
    assert.equal(log.sent.length, sendsBefore, `cancelled run (${mode}) must produce zero agent sends`);
  }
});
