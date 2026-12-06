// Decision-model routing ("decision-routing-v1", desktop/decisions.mjs): the three wire formats, the typed answers,
// fail-open on timeout and errors, the confidence and margin gate, the @bot bypass, the opt-out default (no calls at
// all), result-card wake gating, Test routing, the Link's argument checks and the keyed picker filter.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import {
  decide,
  decisionEndpoint,
  decisionModelField,
  routedTrace,
  routingField,
  routingOf,
  routingQuestions,
  routingState,
  routingVerdict,
  writeDecisionLog,
} from "../desktop/decisions.mjs";
import { coordinatorField } from "../desktop/coordinator.mjs";
import { decisionArgs, coordinatorArgs } from "../desktop/link/methods.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { routeUnifiedCall, scopeId } from "../desktop/unified-hosts.mjs";
import { routedLabel, routingSummary } from "../src/shared/projectCoordinator.ts";

const KEY = "sk-or-secret-0123456789";
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws) {
  for (let i = 0; i < 20; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}

/** A fetch that answers like a decisions endpoint, and records each request. */
function fakeFetch(answer, { status = 200, delay = 0 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (delay) await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delay);
      init.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
    });
    const body = typeof answer === "function" ? answer(JSON.parse(init.body)) : answer;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetch, calls };
}
const choice = (probabilities, extra = {}) => {
  const top = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0];
  return { type: "choice", choice: top, probabilities, confidence: probabilities[top], ...extra };
};
const routeAnswer = (probabilities, planning = 0.1) => ({ model: "microsoft/microsoft-decision-1.1-20261117", answers: { agent: choice(probabilities), needs_planning: { type: "noul", noul: planning } }, usage: { input_tokens: 240, output_tokens: 2, cost: 0.00001 } });

/** A workspace with bots that answer with their names, as the coordinator tests use. */
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-decisions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [] };
  let ws;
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
  ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "model-a" };
  return { ws, log, dir };
}
/** A project with a coordinator (pip) and routing on, with a fake endpoint and fetch. */
function routed(t, answer, options) {
  const env = setup(t);
  const { ws } = env;
  const id = ws.projects.create({ name: "Site" });
  ws.coordinator.set(id, { botId: "pip" });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  const fake = fakeFetch(answer, options);
  ws.coordinator.fetch = fake.fetch;
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] });
  const chatId = ws.projects.projectChat(id);
  return { ...env, id, chatId, fake };
}

test("decisionEndpoint builds each provider's address from its connection, key in the headers only", () => {
  const conn = (baseUrl, extra = {}) => ({ baseUrl, headers: { authorization: "Bearer " + KEY }, secrets: [KEY], ...extra });
  assert.equal(decisionEndpoint("openrouter", conn("https://openrouter.ai/api/v1")).url, "https://openrouter.ai/api/alpha/decisions");
  const foundry = decisionEndpoint("foundry", conn("https://res.services.ai.azure.com/openai/v1", { headers: { "api-key": KEY }, query: { "api-version": "preview" } }));
  assert.equal(foundry.url, "https://res.services.ai.azure.com/providers/microsoft/v1/systemone?api-version=preview");
  assert.equal(foundry.headers["api-key"], KEY);
  assert.equal(decisionEndpoint("openai-api", conn("https://api.openai.com/v1/")).url, "https://api.openai.com/v1/decisions");
  assert.equal(decisionEndpoint("openai-api", conn("http://localhost:4000/v1")).url, "http://localhost:4000/v1/decisions", "LiteLLM and other gateways");
  assert.equal(decisionEndpoint("copilot", conn("https://x")), null);
  assert.equal(decisionEndpoint("openrouter", null), null, "no key set: no endpoint");
});

test("decide sends { model, state, questions } and reads typed choice and noul answers", async () => {
  const { fetch, calls } = fakeFetch(routeAnswer({ glory: 0.94, sentinel: 0.04, coordinator: 0.02 }, 0.12));
  const endpoint = { url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] };
  const questions = { agent: { type: "choice", instructions: "Who?", criteria: { coordinator: "c", glory: "g", sentinel: "s" } }, needs_planning: { type: "boolean", instructions: "Plan?" } };
  let clock = 1000;
  const r = await decide({ endpoint, model: "microsoft/microsoft-decision-1.1", state: { message: "fix the build" }, questions, fetch, now: () => (clock += 150) });
  assert.equal(calls[0].url, endpoint.url);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer " + KEY);
  assert.deepEqual(Object.keys(calls[0].body), ["model", "state", "questions"]);
  assert.equal(calls[0].body.questions.needs_planning.type, "noul", "boolean goes on the wire as noul");
  assert.equal(r.answers.agent.choice, "glory");
  assert.equal(r.answers.agent.probabilities.glory, 0.94);
  assert.ok(Math.abs(r.answers.agent.margin - 0.9) < 1e-9, "top-1 minus top-2");
  assert.equal(r.answers.needs_planning.p, 0.12);
  assert.deepEqual(r.usage, { input: 240, output: 2, cost: 0.00001 });
  assert.equal(r.latencyMs, 150);
});

test("decide fails with a coded error on timeout, HTTP, auth and malformed answers, never echoing the key", async () => {
  const endpoint = { url: "https://x/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] };
  const q = { agent: { type: "choice", instructions: "Who?", criteria: { a: "a", b: "b" } } };
  const slow = fakeFetch(routeAnswer({ a: 1, b: 0 }), { delay: 500 });
  await assert.rejects(decide({ endpoint, model: "m", state: {}, questions: q, fetch: slow.fetch, timeoutMs: 20 }), { code: "DECISION_TIMEOUT" });
  await assert.rejects(decide({ endpoint, model: "m", state: {}, questions: q, fetch: fakeFetch({ error: { message: "bad key " + KEY } }, { status: 401 }).fetch }), (e) => e.code === "DECISION_AUTH" && !e.message.includes(KEY));
  await assert.rejects(decide({ endpoint, model: "m", state: {}, questions: q, fetch: fakeFetch({ error: { message: "boom" } }, { status: 502 }).fetch }), { code: "DECISION_HTTP" });
  await assert.rejects(decide({ endpoint, model: "m", state: {}, questions: q, fetch: fakeFetch({ nope: 1 }).fetch }), { code: "DECISION_MALFORMED" });
  await assert.rejects(decide({ endpoint, model: "m", state: {}, questions: q, fetch: fakeFetch({ answers: { agent: { probabilities: { a: 7 } } } }).fetch }), { code: "DECISION_MALFORMED" });
  const broken = async () => {
    throw Object.assign(new Error("connect " + KEY), { cause: { code: "ECONNREFUSED" } });
  };
  await assert.rejects(decide({ endpoint, model: "m", state: {}, questions: q, fetch: broken }), (e) => e.code === "DECISION_NETWORK" && !e.message.includes(KEY));
  await assert.rejects(decide({ endpoint: null, model: "m", state: {}, questions: q, fetch: broken }), { code: "DECISION_UNAVAILABLE" });
});

test("routingVerdict sends to a specialist only past the threshold and margin, and without planning", () => {
  const a = (probabilities, planning) => ({ agent: { ...choice(probabilities), margin: (() => { const v = Object.values(probabilities).sort((x, y) => y - x); return v[0] - (v[1] ?? 0); })() }, needs_planning: { p: planning } });
  const opts = { coordinatorId: "pip", threshold: 0.85 };
  assert.deepEqual(routingVerdict(a({ glory: 0.94, coordinator: 0.06 }, 0.1), opts), { botId: "glory", specialist: true, reason: "confident" });
  assert.equal(routingVerdict(a({ glory: 0.8, coordinator: 0.2 }, 0.1), opts).reason, "low-confidence");
  assert.equal(routingVerdict(a({ glory: 0.8, coordinator: 0.2 }, 0.1), { ...opts, threshold: 0.75 }).botId, "glory", "Balanced lets 80% through");
  assert.equal(routingVerdict(a({ glory: 0.94, coordinator: 0.06 }, 0.7), opts).reason, "needs-planning");
  assert.equal(routingVerdict(a({ coordinator: 0.9, glory: 0.1 }, 0.1), opts).botId, "pip");
  assert.equal(routingVerdict({ agent: { choice: "glory", probabilities: { glory: 0.86, proof: 0.85 }, margin: 0.01 }, needs_planning: { p: 0 } }, opts).reason, "close-call");
});

test("routingState is bounded, and the Coordinator is an explicit option", () => {
  const bots = Array.from({ length: 40 }, (_, i) => ({ id: "b" + i, name: "Bot " + i, role: "r".repeat(1000) }));
  const state = routingState({ project: { name: "P", brief: { text: "x".repeat(5000) } }, bots, coordinator: { id: "pip", name: "Pip" }, recent: Array.from({ length: 20 }, (_, i) => ({ from: "Person", text: "m" + i + "y".repeat(2000) })), message: "z".repeat(9000) });
  assert.ok(state.project.brief.length <= 1200);
  assert.equal(state.agents.length, 25, "the coordinator and at most 24 bots");
  assert.equal(state.agents[0].id, "coordinator");
  assert.ok(state.agents[1].role.length <= 240);
  assert.equal(state.recent.length, 6);
  assert.ok(state.recent[0].text.startsWith("m14"));
  assert.ok(state.message.length <= 4000);
  const q = routingQuestions({ bots: bots.slice(0, 2), coordinator: { id: "pip", name: "Pip" } });
  assert.deepEqual(Object.keys(q.agent.criteria), ["coordinator", "b0", "b1"]);
  assert.equal(q.needs_planning.type, "noul");
});

test("settings fields: off by default, checked, and a project's routing is kept on its coordinator", () => {
  assert.equal(routingOf({}, {}), null, "nothing set: routing is off");
  assert.equal(routingOf({ coordinator: { botId: "pip" } }, {}), null);
  const g = { decisionModel: { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" } };
  assert.deepEqual(routingOf({ coordinator: { botId: "pip" } }, g), { model: g.decisionModel, sensitivity: "conservative", threshold: 0.85, gateWakes: false });
  assert.equal(routingOf({ coordinator: { botId: "pip", routing: { model: "off" } } }, g), null, "a project can turn it off");
  assert.equal(routingOf({ coordinator: { botId: "pip", routing: { sensitivity: "balanced", gateWakes: true } } }, g).threshold, 0.75);
  assert.throws(() => decisionModelField({ provider: "copilot", model: "x" }));
  assert.throws(() => decisionModelField({ provider: "openrouter", model: "bad model!" }));
  assert.throws(() => routingField({ sensitivity: "wild" }));
  assert.deepEqual(coordinatorField({ botId: "pip", routing: { model: { provider: "foundry", model: "Microsoft-Decision-1.1", extra: 1 }, gateWakes: true, junk: 1 } }), { botId: "pip", routing: { model: { provider: "foundry", model: "Microsoft-Decision-1.1" }, gateWakes: true } });
  assert.deepEqual(coordinatorField({ botId: "pip", routing: {} }), { botId: "pip" }, "empty routing is not kept");
});

test("with no decision model set, a project chat makes no decision call and the coordinator answers (opt-out default)", async (t) => {
  const { ws, chatId, fake } = routed(t, routeAnswer({ scout: 0.99, coordinator: 0.01 }));
  delete ws.state.settings.decisionModel;
  await ws.send(chatId, "Research our competitors");
  await settle(ws);
  assert.equal(fake.calls.length, 0);
  const chat = ws.chat(chatId);
  assert.equal(chat.messages.at(-1).botId, "pip");
  assert.equal(chat.messages[0].routed, undefined);
});

test("a confident specialist answers, with the trace on the message and the run", async (t) => {
  const { ws, chatId, fake, dir } = routed(t, routeAnswer({ scout: 0.95, coordinator: 0.05 }, 0.05));
  await ws.send(chatId, "Research our competitors");
  await settle(ws);
  assert.equal(fake.calls.length, 1);
  const body = fake.calls[0].body;
  assert.equal(body.model, "microsoft/microsoft-decision-1.1");
  assert.equal(body.state.message, "Research our competitors");
  assert.ok(body.state.agents.some((a) => a.id === "coordinator"));
  const chat = ws.chat(chatId);
  assert.equal(chat.messages.at(-1).botId, "scout");
  assert.deepEqual(chat.messages[0].agent, { botId: "scout" });
  assert.equal(chat.lastAgent, "scout");
  assert.deepEqual(chat.messages[0].routed, { botId: "scout", model: "microsoft/microsoft-decision-1.1", confidence: 0.95, specialist: true, reason: "confident", latencyMs: chat.messages[0].routed.latencyMs });
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.routing.inputTokens, 240);
  assert.equal(run.routing.probabilities.pip, 0.05, "the coordinator option is shown under its bot");
  // The usage line: prompt tokens, zero output, the cost; never the key or the message.
  const files = readdirSync(join(dir, "data", "spans")).filter((f) => f.startsWith("decisions-"));
  const line = JSON.parse(readFileSync(join(dir, "data", "spans", files[0]), "utf8").trim());
  assert.equal(line.output, 0);
  assert.equal(line.input, 240);
  assert.equal(line.kind, "route");
  const raw = readFileSync(join(dir, "data", "spans", files[0]), "utf8");
  assert.ok(!raw.includes(KEY) && !raw.includes("competitors"));
});

test("an unsure, close or planning answer leaves the message with the coordinator", async (t) => {
  for (const [probabilities, planning, reason] of [
    [{ scout: 0.7, coordinator: 0.3 }, 0.1, "low-confidence"],
    [{ scout: 0.95, coordinator: 0.05 }, 0.8, "needs-planning"],
    [{ coordinator: 0.9, scout: 0.1 }, 0.1, "coordinator"],
  ]) {
    const { ws, chatId } = routed(t, routeAnswer(probabilities, planning));
    await ws.send(chatId, "Plan the launch");
    await settle(ws);
    const chat = ws.chat(chatId);
    assert.equal(chat.messages.at(-1).botId, "pip", reason);
    assert.equal(chat.messages[0].routed.reason, reason);
    assert.equal(chat.messages[0].routed.specialist, false);
  }
});

test("a timeout or a failing endpoint fails open to the coordinator without failing the turn", async (t) => {
  const slow = routed(t, routeAnswer({ scout: 0.99, coordinator: 0.01 }), { delay: 10_000 });
  // A shorter limit for the test: the same path as DECISION_TIMEOUT_MS.
  const original = slow.ws.coordinator.fetch;
  slow.ws.coordinator.fetch = (url, init) => original(url, { ...init, signal: AbortSignal.timeout(30) });
  await slow.ws.send(slow.chatId, "Research");
  await settle(slow.ws);
  assert.equal(slow.ws.chat(slow.chatId).messages.at(-1).botId, "pip");
  assert.equal(slow.ws.chat(slow.chatId).messages[0].routed.reason, "error");
  assert.equal(slow.ws.state.runs.find((r) => r.chatId === slow.chatId).status, "Completed");
  const down = routed(t, { error: { message: "down" } }, { status: 503 });
  await down.ws.send(down.chatId, "Research");
  await settle(down.ws);
  assert.equal(down.ws.chat(down.chatId).messages.at(-1).botId, "pip");
  assert.equal(down.ws.state.runs.find((r) => r.chatId === down.chatId).status, "Completed");
});

test("an explicit agent pick or an @name skips the decision model", async (t) => {
  const { ws, chatId, fake } = routed(t, routeAnswer({ scout: 0.99, coordinator: 0.01 }));
  await ws.send(chatId, "Do it", { agent: { botId: "pip" } });
  await settle(ws);
  await ws.send(chatId, "@Scout look at this");
  await settle(ws);
  assert.equal(fake.calls.length, 0);
});

test("wake gating: a confident 'needs nothing' skips the coordinator's wake, a failure always wakes it", async (t) => {
  const { ws, id, chatId, log, fake } = routed(t, (body) => ({ answers: { needs_coordinator: { type: "noul", noul: body.state.cards.some((c) => c.title.includes("routine")) ? 0.05 : 0.9 } }, usage: { input_tokens: 90 } }));
  const project = ws.projects.get(id);
  // Off unless the project turns it on.
  ws.coordinator.postCard(project, { kind: "thread", state: "finished", title: "routine sync", summary: "ok" });
  ws.coordinator.wake(project, 0);
  await settle(ws);
  assert.equal(fake.calls.length, 0, "gating off: no decision call");
  const wakesBefore = log.sent.length;
  ws.coordinator.set(id, { botId: "pip", routing: { gateWakes: true } });
  ws.coordinator.wakes.set(id, []);
  ws.coordinator.postCard(project, { kind: "thread", state: "finished", title: "routine sync again", summary: "ok" });
  ws.coordinator.wake(project, 0);
  await settle(ws);
  assert.equal(fake.calls.length, 1);
  assert.equal(log.sent.length, wakesBefore, "skipped: no generative wake");
  const card = ws.chat(chatId).messages.filter((m) => m.projectCard).at(-1);
  assert.equal(card.projectCard.wake.skipped, true, "the card stays, marked");
  ws.coordinator.postCard(project, { kind: "thread", state: "failed", title: "routine deploy", summary: "boom" });
  ws.coordinator.wake(project, 0);
  await settle(ws);
  assert.equal(fake.calls.length, 1, "a failure wakes it without asking");
  assert.ok(log.sent.length > wakesBefore, "the coordinator was woken");
});

test("Test routing answers every bot's probability and sends nothing", async (t) => {
  const { ws, id, chatId, log } = routed(t, routeAnswer({ scout: 0.9, coordinator: 0.1 }));
  const r = await ws.coordinator.testRoute(id, "Research competitors");
  assert.equal(r.bot, "Scout");
  assert.equal(r.specialist, true);
  assert.equal(r.options[0].botId, "scout");
  assert.ok(r.options.some((o) => o.coordinator && o.botId === "pip"));
  assert.equal(log.sent.length, 0);
  assert.equal(ws.chat(chatId).messages.length, 0);
  delete ws.state.settings.decisionModel;
  await assert.rejects(ws.coordinator.testRoute(id, "x"), /Choose a decision model first/);
});

test("the Link cuts decision calls to their shape, and they are the owner's", () => {
  assert.deepEqual(decisionArgs("decisionModels", ["x"]), []);
  assert.deepEqual(decisionArgs("testProjectRouting", ["p1", "hello", { provider: "openrouter", model: "typesafe/jev-1.14", key: KEY }]), ["p1", "hello", { provider: "openrouter", model: "typesafe/jev-1.14" }]);
  assert.throws(() => decisionArgs("testProjectRouting", ["p1", ""]));
  assert.throws(() => decisionArgs("testProjectRouting", ["p1", "x", { provider: "evil", model: "m" }]));
  assert.equal(decisionArgs("other", []), null);
  const [, c] = coordinatorArgs("setProjectCoordinator", ["p1", { botId: "pip", routing: { model: { provider: "foundry", model: "Microsoft-Decision-1.1" }, sensitivity: "balanced", gateWakes: true, x: 1 } }]);
  assert.deepEqual(c.routing, { model: { provider: "foundry", model: "Microsoft-Decision-1.1" }, sensitivity: "balanced", gateWakes: true });
  assert.deepEqual(coordinatorArgs("setProjectCoordinator", ["p1", { botId: "pip", routing: { model: "off" } }])[1].routing, { model: "off" });
  assert.throws(() => coordinatorArgs("setProjectCoordinator", ["p1", { botId: "pip", routing: { sensitivity: "x" } }]));
  const team = { roles: [{ id: "r", name: "Member", perms: { agents: ["view", "chat", "manage"], today: [], skills: [], mcp: [], plugins: [], settings: ["manage"] }, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", name: "Ana", groupId: "g" }], chats: {}, views: {} };
  const ana = { kind: "member", memberId: "m", name: "Ana", groupId: "g" };
  for (const method of ["decisionModels", "testProjectRouting"]) assert.notEqual(authorize(ana, team, method, ["p1", "x"], {}), "", method + " is refused to a member");
  // P0: a member with agents.manage still cannot set the workspace-wide decision model.
  assert.notEqual(authorize(ana, team, "setModel", ["decision", null, { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" }], {}), "", "setModel(decision) is owner-only");
});

test("security regressions: off-loopback HTTP rejected, disabled provider skipped, member bot visibility enforced, in-flight blocker wakes, testRoute sample-only & safe routing, no echoed upstream model", async (t) => {
  // 1. Non-loopback HTTP is rejected (including `127.`-prefixed `.local` hostnames); loopback HTTP is allowed.
  assert.equal(decisionEndpoint("openai-api", { baseUrl: "http://192.168.1.50:8080/v1", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] }), null);
  assert.equal(decisionEndpoint("openai-api", { baseUrl: "http://127.evil.local:8080/v1", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] }), null);
  assert.equal(decisionEndpoint("openai-api", { baseUrl: "http://127.0.0.999:8080/v1", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] }), null);
  assert.ok(decisionEndpoint("openai-api", { baseUrl: "http://127.0.0.1:8080/v1", headers: {}, secrets: [] }));
  assert.ok(decisionEndpoint("openai-api", { baseUrl: "http://localhost:8080/v1", headers: {}, secrets: [] }));
  assert.ok(decisionEndpoint("openai-api", { baseUrl: "http://[::1]:8080/v1", headers: {}, secrets: [] }));
  assert.ok(decisionEndpoint("openai-api", { baseUrl: "https://192.168.1.50:8080/v1", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] }));

  // 2. Upstream body.model cannot reflect secrets back as model / answeredBy.
  const echoed = fakeFetch({ model: "leaked-" + KEY, answers: { agent: choice({ scout: 0.95, coordinator: 0.05 }), needs_planning: { type: "noul", noul: 0.1 } }, usage: { input_tokens: 100 } });
  const dec = await decide({
    endpoint: { url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] },
    model: "microsoft/microsoft-decision-1.1",
    state: {},
    questions: { agent: { type: "choice", instructions: "pick", criteria: { scout: "s", coordinator: "c" } }, needs_planning: { type: "noul", instructions: "plan" } },
    fetch: echoed.fetch,
  });
  assert.equal(dec.model, "microsoft/microsoft-decision-1.1");

  // 3. Disabled provider stops decision requests even when key remains in vault.
  const { ws, id, chatId, log, fake } = routed(t, routeAnswer({ scout: 0.95, coordinator: 0.05 }));
  // Restore real decisionEndpoint lookup and stub a disabled openrouter provider that still has a connection().
  delete ws.coordinator.decisionEndpoint;
  const origProviders = ws.providers;
  const fakeOpenRouter = {
    id: "openrouter",
    connection: () => ({ baseUrl: "https://openrouter.ai/api/v1", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] }),
  };
  let openRouterOn = false;
  ws.providers = Object.assign(Object.create(origProviders), {
    enabled: () => (openRouterOn ? [fakeOpenRouter, ...(origProviders.enabled?.() ?? [])] : origProviders.enabled?.().filter((p) => p.id !== "openrouter") ?? []),
    get: (pid) => (pid === "openrouter" ? fakeOpenRouter : origProviders.get(pid)),
    isEnabled: (p) => (p.id === "openrouter" ? openRouterOn : origProviders.isEnabled(p)),
  });
  assert.equal(ws.coordinator.decisionEndpoint({ provider: "openrouter", model: "microsoft/microsoft-decision-1.1" }), null);
  await ws.send(chatId, "Should stay with coordinator when provider is off");
  await settle(ws);
  assert.equal(fake.calls.length, 0);
  assert.equal(ws.chat(chatId).messages.at(-1).botId, "pip");
  openRouterOn = true;
  assert.ok(ws.coordinator.decisionEndpoint({ provider: "openrouter", model: "microsoft/microsoft-decision-1.1" }));
  ws.providers = origProviders;
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] });

  // 4. Member visibility: routing only offers bots the member's role can see, AND the coordinator itself is subject to member visibility.
  ws.teamOf = () => ({
    roles: [{ id: "r1", name: "Limited", perms: { agents: ["view", "chat"] }, bots: ["pip"] }],
    groups: [{ id: "g1", roleId: "r1" }],
    members: [{ id: "m1", name: "Member", groupId: "g1" }],
    chats: {},
    views: {},
  });
  await ws.send(chatId, "Scout should not be offered to this member", { author: { memberId: "m1", name: "Member" } });
  await settle(ws);
  assert.equal(fake.calls.length, 0, "no routable bots visible to m1 -> no decision call");
  assert.equal(ws.chat(chatId).messages.at(-1).botId, "pip");
  // Shared project chat where the member can see `scout` (original chat bot) but NOT the project's coordinator `pip`:
  ws.projects.projectAgent(ws.chat(chatId), "scout");
  ws.chat(chatId).botId = "scout";
  ws.teamOf = () => ({
    roles: [{ id: "r2", name: "ScoutOnly", perms: { agents: ["view", "chat"] }, bots: ["scout"] }],
    groups: [{ id: "g2", roleId: "r2" }],
    members: [{ id: "m2", name: "ScoutMember", groupId: "g2" }],
    chats: {},
    views: {},
  });
  assert.equal(ws.coordinator.routable(ws.projects.get(id), { memberId: "m2" }).coordinator, null);
  await ws.send(chatId, "Coordinator pip must not run for m2", { author: { memberId: "m2", name: "ScoutMember" } });
  await settle(ws);
  assert.equal(fake.calls.length, 0, "no decision call when coordinator is hidden from author");
  assert.equal(ws.chat(chatId).messages.at(-1).botId, "scout", "falls back to allowed chat bot, never hidden coordinator pip");
  // Member with NO authorized bots in the chat at all is rejected rather than starting an unauthorized coordinator:
  ws.teamOf = () => ({
    roles: [{ id: "r3", name: "None", perms: { agents: ["view", "chat"] }, bots: [] }],
    groups: [{ id: "g3", roleId: "r3" }],
    members: [{ id: "m3", name: "NoBots", groupId: "g3" }],
    chats: {},
    views: {},
  });
  assert.throws(() => ws.send(chatId, "No bot allowed", { author: { memberId: "m3", name: "NoBots" } }), /can't use/);
  ws.chat(chatId).botId = "pip";
  ws.teamOf = () => null;

  // 5. testRoute is sample-only (no project brief or chat history exported) and routeCall routes strictly by projectId.
  ws.coordinator.setBrief(id, "TOP SECRET BRIEF CONTENT", "person");
  const preview = await ws.coordinator.testRoute(id, "Research competitors");
  assert.equal(preview.answeredBy, "microsoft/microsoft-decision-1.1");
  const lastTestBody = fake.calls.at(-1).body;
  assert.equal(lastTestBody.state.project.brief, undefined);
  assert.deepEqual(lastTestBody.state.recent, []);
  const routedLocal = routeUnifiedCall("testProjectRouting", ["local-proj", scopeId("remoteHost", "entity123") + " look at this"], { settingsHost: "local" });
  assert.equal(routedLocal.kind, "local");
  const routedRemote = routeUnifiedCall("testProjectRouting", [scopeId("remoteHost", "proj9"), "plain sample"], { settingsHost: "local" });
  assert.equal(routedRemote.kind, "remote");
  assert.equal(routedRemote.hostId, "remoteHost");
  assert.deepEqual(routedRemote.args, ["proj9", "plain sample"]);

  // 6. Blocker arriving while a routine wake gate is in flight still wakes the coordinator and is not marked skipped.
  let releaseGate;
  const gateWait = new Promise((resolve) => (releaseGate = resolve));
  ws.coordinator.set(id, { botId: "pip", routing: { gateWakes: true } });
  ws.coordinator.wakes.set(id, []);
  const project = ws.projects.get(id);
  ws.coordinator.fetch = async (url, init) => {
    await gateWait;
    return { ok: true, status: 200, json: async () => ({ answers: { needs_coordinator: { type: "noul", noul: 0.02 } }, usage: { input_tokens: 80 } }) };
  };
  const wakesBefore = log.sent.length;
  ws.coordinator.postCard(project, { kind: "thread", state: "finished", title: "routine tick", summary: "ok" });
  ws.coordinator.wake(project, 0);
  await tick();
  // Blocker arrives mid-flight while routine tick is being classified.
  ws.coordinator.postCard(project, { kind: "task", state: "blocked", title: "Production broken", summary: "blocker" });
  ws.coordinator.wake(project, 0);
  releaseGate();
  await settle(ws);
  assert.ok(log.sent.length > wakesBefore, "blocker arriving during in-flight gate still wakes coordinator");
  const blockerCard = ws.chat(chatId).messages.filter((m) => m.projectCard).at(-1);
  assert.equal(blockerCard.projectCard.title, "Production broken");
  assert.equal(blockerCard.projectCard.wake, undefined, "blocker card is never stamped skipped by earlier verdict");
});

test("the trace and summary words", () => {
  const name = (id) => ({ glory: "Glory", pip: "Pip" })[id];
  assert.equal(routedLabel({ botId: "glory", model: "microsoft/microsoft-decision-1.1", confidence: 0.94, specialist: true, reason: "confident" }, name), "Routed to Glory · microsoft-decision-1.1 · 94%");
  assert.equal(routedLabel({ botId: "pip", model: "m/x", specialist: false, reason: "needs-planning" }, name), "Kept with Pip · needs planning · x");
  assert.equal(routedLabel({ botId: "pip", model: "m/x", specialist: false, reason: "error" }, name), "Kept with Pip · decision model unavailable");
  assert.match(routingSummary(undefined, null), /^Off/);
  assert.match(routingSummary({ gateWakes: true }, { provider: "openrouter", model: "a/jev-1.14" }), /jev-1\.14 \(from Settings\) · Conservative · gates result-card wakes/);
  assert.deepEqual(routedTrace({ botId: "g", model: "m", confidence: 0.9, specialist: true, reason: "confident", probabilities: { a: 1 }, latencyMs: 3 }), { botId: "g", model: "m", confidence: 0.9, specialist: true, reason: "confident", latencyMs: 3 }, "no other bot's probability on the message");
});

test("writeDecisionLog keeps no state, questions or key", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-decision-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeDecisionLog(dir, { provider: "openrouter", model: "m", kind: "route", input: 10, output: 5, cost: 1e-6, latencyMs: 300, state: { secret: KEY } });
  const raw = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
  assert.ok(!raw.includes(KEY));
  assert.equal(JSON.parse(raw).output, 0);
});
