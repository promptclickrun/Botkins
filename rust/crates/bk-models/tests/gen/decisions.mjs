// Decision models (routing, wakes, step gates) and the ledger of their calls and savings.
import {
  decide, decisionEndpoint, decisionModelField, gateField, gateQuestions, gateState, isDecisionModel, percent, routedTrace, routingField, routingOf, routingQuestions, routingState, routingVerdict, wakeState, WAKE_QUESTIONS,
} from "../../../../../desktop/desktop/decisions.mjs";
import { avoidedTurn, decisionCall, decisionCallsBetween, decisionSummary, markAvoided, savingOf, storeDecisionCall, turnTokens, decisionApiCost, surfaceOf } from "../../../../../desktop/desktop/decision-savings.mjs";
import { brief, play } from "./run.mjs";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 5, 12);
const KEY = "sk-secret-key-1234";
const call = (name, ...args) => ({ call: name, args });

// The endpoint and the questions a step means when it names none.
const endpoint0 = { url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] };
const routeQuestions0 = { agent: { type: "choice", instructions: "Who?", criteria: { coordinator: "c", glory: "g", sentinel: "s" } }, needs_planning: { type: "boolean", instructions: "Plan?" } };

// A fetch that answers as the descriptor says, and keeps what it was sent.
async function ask({ echo = false, endpoint: given = endpoint0, model = "microsoft/microsoft-decision-1.1", state = { message: "hi" }, questions = routeQuestions0, reply, timeoutMs = 4000 }) {
  const sent = [];
  const fetcher = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (reply.fail === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    if (reply.fail === "network") throw Object.assign(new Error(reply.message ?? "fetch failed"), reply.cause ? { cause: { code: reply.cause } } : {});
    return { ok: (reply.status ?? 200) >= 200 && (reply.status ?? 200) < 300, status: reply.status ?? 200, json: async () => (reply.text !== undefined ? JSON.parse(reply.text) : reply.body) };
  };
  const endpoint = given === "none" ? undefined : given;
  let clock = 1000;
  const now = () => (clock += reply.step ?? 150);
  try {
    const out = await decide({ endpoint, model, state, questions, fetch: fetcher, timeoutMs, now });
    return { out, ...(echo && { sent }) };
  } catch (error) {
    return { error: error.message, code: error.code, ...(echo && { sent }) };
  }
}

const table = {
  isModel: (list) => list.map((each) => isDecisionModel(each)),
  modelField: (value) => decisionModelField(value),
  routingField: (value) => routingField(value),
  routingOf: (project, settings) => routingOf(project, settings),
  endpoint: (id, connection) => decisionEndpoint(id, connection),
  decide: (descriptor) => ask(descriptor),
  state: (input) => brief(routingState(input)),
  questions: (input) => brief(routingQuestions(input)),
  verdict: (answers, options) => routingVerdict(answers, options),
  wakeState: (input) => brief(wakeState(input)),
  wakeQuestions: () => WAKE_QUESTIONS,
  gateField: (value) => gateField(value),
  gateState: (input) => brief(gateState(input)),
  gateQuestions: (question) => brief(gateQuestions(question)),
  trace: (list) => list.map((each) => routedTrace(each)),
  percent: (list) => list.map((each) => percent(each)),
  // The ledger of calls.
  tokens: (list) => list.map((each) => turnTokens(each)),
  surface: (list) => list.map((each) => surfaceOf(each)),
  apiCost: (list) => list.map((each) => decisionApiCost(each)),
  keep: (value) => value,
  // `count` runs of the glory bot: the i-th ended i ms before the first, has i more input tokens, and costs a thousandth more.
  manyRuns: (count) => Array.from({ length: count }, (_, i) => ({ id: "r" + i, chatId: "c", botId: "glory", time: NOW - 1000 - i, status: "Completed", usage: { input: 100 + i, output: 10, cacheRead: 0, cacheWrite: 0, model: "claude-opus-5-5", apiCost: 0.01 + i / 1000, priced: true } })),
  avoided: ({ runs, match, model, provider, now }) => avoidedTurn(runs, { match: (run) => run.botId === match, model, provider, now }),
  saving: (callEntry, avoided) => savingOf(callEntry, avoided),
  makeCall(entry, options, id) {
    const made = decisionCall(entry, options);
    if (!/^dc_[0-9a-f]{8}-[0-9a-f]{3}$/.test(made.id)) throw new Error("the id of a call is dc_ and the first 12 characters of a uuid: " + made.id);
    made.id = id;
    return made;
  },
  ledger: (calls) => ({ decisionCalls: calls }),
  // A ledger of `count` calls, the oldest first, all older than 99 days.
  bigLedger: (count) => ({ decisionCalls: Array.from({ length: count }, (_, i) => ({ id: "x" + i, at: NOW - 100 * DAY + i })) }),
  edges: (ref) => ({ length: ref.decisionCalls.length, first: ref.decisionCalls[0].id, last: ref.decisionCalls.at(-1).id }),
  none: () => ({}),
  store: (ref, made, now) => storeDecisionCall(ref, made, now),
  mark: (ref, id, avoided) => markAvoided(ref, id, avoided),
  kept: (ref) => ref.decisionCalls ?? null,
  between: (ref, from, to, options) => decisionCallsBetween(ref, from, to, options),
  summary: (ref, from, to, options) => decisionSummary(decisionCallsBetween(ref, from, to, options)),
  summaryOf: (calls) => decisionSummary(calls),
};

const route = (probabilities, extra = {}) => ({ answers: { agent: { type: "choice", probabilities, ...extra }, needs_planning: { noul: 0.1 } }, usage: { input_tokens: 240, output_tokens: 2, cost: 0.00001 } });
const routeQuestions = { agent: { type: "choice", instructions: "Who?", criteria: { coordinator: "c", glory: "g", sentinel: "s" } }, needs_planning: { type: "boolean", instructions: "Plan?" } };
const endpoint = { url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer " + KEY }, secrets: [KEY] };
const go = (reply, over = {}) => call("decide", { reply, ...over });
const echoed = (reply, over = {}) => go(reply, { echo: true, ...over });

export async function steps() {
  const list = [];
  list.push(call("isModel", [{ architecture: { output_modalities: ["text", "decisions"] } }, { architecture: { output_modalities: ["text"] } }, { architecture: {} }, {}, null, { architecture: { output_modalities: "decisions" } }]));
  const fields = [null, "x", [], 5, {}, { provider: "openrouter" }, { provider: "nope", model: "m" }, { provider: "openrouter", model: "" }, { provider: "openrouter", model: "a b" }, { provider: "openrouter", model: { $repeat: ["x", 129] } }, { provider: "openrouter", model: { $repeat: ["x", 128] } },
    { provider: "foundry", model: "microsoft/microsoft-decision-1.1" }, { provider: "openai-api", model: "a:b@c+d~e-f_g.h/i", extra: 1 }, { provider: "openrouter", model: "é" }, { provider: "openrouter", model: 7 }, { provider: "openrouter", model: "m\n" }, { provider: ["openrouter"], model: "m" }];
  for (const each of fields) list.push(call("modelField", each));
  const routings = [null, "x", [], 5, {}, { model: "off" }, { model: null, sensitivity: "balanced" }, { model: { provider: "openrouter", model: "m" } }, { model: { provider: "bad", model: "m" } }, { model: "other" }, { sensitivity: "loose" }, { sensitivity: "balanced" }, { sensitivity: 5 }, { sensitivity: "constructor" }, { sensitivity: "conservative", gateWakes: true },
    { gateWakes: false }, { gateWakes: "yes" }, { gateWakes: 1 }, { model: "off", sensitivity: "balanced", gateWakes: true }, { sensitivity: "toString" }];
  for (const each of routings) list.push(call("routingField", each));
  const m = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  const projects = [[{}, {}], [null, null], [{}, { decisionModel: m }], [{}, { decisionModel: m, decisionSensitivity: "balanced" }], [{ coordinator: { routing: { model: "off" } } }, { decisionModel: m }], [{ coordinator: { routing: { model: { provider: "foundry", model: "f" }, sensitivity: "balanced", gateWakes: true } } }, { decisionModel: m, decisionSensitivity: "conservative" }],
    [{ coordinator: { routing: { sensitivity: "balanced", gateWakes: "true" } } }, { decisionModel: m }], [{}, { decisionModel: { provider: "copilot", model: "x" } }], [{}, { decisionModel: { provider: "openrouter" } }], [{}, { decisionModel: m, decisionSensitivity: "weird" }], [{}, { decisionModel: "abc" }], [{ coordinator: { routing: {} } }, { decisionModel: m, decisionSensitivity: "balanced" }]];
  for (const [p, s] of projects) list.push(call("routingOf", p, s));
  const conn = (baseUrl, extra = {}) => ({ baseUrl, headers: { authorization: "Bearer " + KEY }, secrets: [KEY], ...extra });
  const endpoints = [["openrouter", conn("https://openrouter.ai/api/v1")], ["openrouter", conn("http://anything")], ["foundry", conn("https://res.services.ai.azure.com/openai/v1", { headers: { "api-key": KEY }, query: { "api-version": "preview", "a b": "c&d" } })], ["foundry", conn("https://res.services.ai.azure.com:8443/openai/v1", { query: {} })],
    ["foundry", conn("https://res.services.ai.azure.com/openai/v1", { query: "x=1&y=a b" })], ["foundry", conn("https://res.services.ai.azure.com/openai/v1", { query: [["k", "v"]] })], ["foundry", conn("http://localhost:1234/openai/v1")], ["foundry", conn("http://example.com/openai/v1")],
    ["openai-api", conn("https://api.openai.com/v1/")], ["openai-api", conn("https://api.openai.com/v1///")], ["openai-api", conn("http://localhost:4000/v1")], ["openai-api", conn("http://127.0.0.1:4000/v1")], ["openai-api", conn("http://127.1.2.3/v1")], ["openai-api", conn("http://[::1]:8080/v1")], ["openai-api", conn("http://127.foo.local/v1")], ["openai-api", conn("http://LOCALHOST/v1")],
    ["openai-api", conn("http://10.0.0.1/v1")], ["openai-api", conn("ftp://localhost/v1")], ["openai-api", conn("not a url")], ["openai-api", conn("")], ["openai-api", { baseUrl: "https://x/v1" }], ["openai-api", conn("http://127.0.0.256/v1")], ["copilot", conn("https://x")], ["openrouter", null], ["openrouter", {}], ["foundry", conn("https://f.example/x", { headers: undefined })]];
  for (const [id, c] of endpoints) list.push(call("endpoint", id, c));

  // decide
  list.push(echoed({ body: route({ coordinator: 0.02, glory: 0.94, sentinel: 0.04 }) }));
  list.push(go({ body: route({ coordinator: 0.02, glory: 0.94, sentinel: 0.04 }, { choice: "sentinel", confidence: 0.5 }) }));
  list.push(go({ body: route({ coordinator: 0.5, glory: 0.5, sentinel: 0 }) }));
  list.push(go({ body: route({ coordinator: 2, glory: -1, sentinel: "x" }) }));
  list.push(go({ body: route({ coordinator: 0.3, glory: 0.3, sentinel: 0.4 }, { choice: "nobody", confidence: 7 }) }));
  list.push(go({ body: { answers: { agent: { probabilities: { coordinator: 0.6, glory: 0.4 } } }, usage: { prompt_tokens: 12 } }, step: 20 }, { questions: { agent: routeQuestions.agent } }));
  list.push(go({ body: { answers: { agent: null, needs_planning: { noul: 0.1 } } } }));
  list.push(go({ body: { answers: { needs_planning: { noul: 0.1 } } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } }, needs_planning: { noul: 1.5 } } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } }, needs_planning: { boolean: 0.4 } } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } }, needs_planning: { probability: 0 } } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } }, needs_planning: { noul: null, probability: 0.3 } } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } }, needs_planning: "yes" } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } }, needs_planning: [] } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } } } } }, { questions: { agent: routeQuestions.agent, extra: { type: "noul", optional: true, instructions: "?" } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } }, extra: { noul: 0.2 } } } }, { questions: { agent: routeQuestions.agent, extra: { type: "noul", optional: true, instructions: "?" } } }));
  list.push(go({ body: { answers: { agent: { probabilities: { glory: 1 } } } } }, { questions: { agent: routeQuestions.agent, extra: { type: "noul", instructions: "?" } } }));
  list.push(go({ body: { answers: { a: { probabilities: { x: 0.2 } } } } }, { questions: { a: { type: "weird", instructions: "?" } } }));
  list.push(go({ body: { answers: { a: { probabilities: { x: 0.2 } } } } }, { questions: { a: { instructions: "?" } } }));
  list.push(echoed({ body: { answers: { a: { probabilities: { "2": 0.2, "1": 0.7, b: 0.1 } } } } }, { questions: { a: { type: "choice", criteria: { b: "b", "2": "two", "1": "one" } } } }));
  list.push(go({ body: { answers: { a: { probabilities: {} } } } }, { questions: { a: { type: "choice", criteria: {} } } }));
  list.push(go({ body: { answers: { a: { probabilities: { x: 1 } } } } }, { questions: { a: { type: "choice" } } }));
  list.push(go({ body: { answers: { a: { probabilities: { x: 1 } } } } }, { questions: {} }));
  list.push(go({ body: { answers: { a: { noul: 0.5 } }, usage: { input_tokens: "5", output_tokens: Number.MAX_SAFE_INTEGER, cost: 0 } } }, { questions: { a: { type: "boolean", instructions: "?" } } }));
  list.push(go({ body: { answers: { a: { noul: 0.5 } }, usage: { input_tokens: null, prompt_tokens: 9, cost: -1 } } }, { questions: { a: { type: "noul", instructions: "?" } } }));
  list.push(go({ body: { answers: { a: { noul: 0.5 } }, model: "echo " + KEY } }, { questions: { a: { type: "noul", instructions: "?" } }, model: "mine" }));
  list.push(go({ body: { answers: { a: { noul: 0.5 } } }, step: -50 }, { questions: { a: { type: "noul", instructions: "?" } } }));
  list.push(echoed({ body: { answers: { a: { noul: 0.5 } } } }, { endpoint: { url: "https://x/d", headers: { accept: "text/plain", "x-extra": "1" }, secrets: [] }, questions: { a: { type: "noul", instructions: "?" } } }));
  list.push(go({ body: { answers: { a: { noul: 0.5 } } } }, { endpoint: { url: "https://x/d" }, questions: { a: { type: "noul", instructions: "?" } } }));
  list.push(go({ body: {} }, { endpoint: {} }));
  list.push(go({ body: {} }, { endpoint: "none" }));
  list.push(go({ fail: "timeout" }, { timeoutMs: 20 }));
  list.push(go({ fail: "network", cause: "ECONNREFUSED", message: "connect " + KEY }));
  list.push(go({ fail: "network", message: "connect failed for " + KEY + " twice " + KEY }));
  list.push(go({ fail: "network", message: "ab" + "abc" }, { endpoint: { ...endpoint, secrets: ["abc", "abcd", 5, null] } }));
  list.push(go({ status: 401, body: { error: { message: "bad key " + KEY } } }));
  list.push(go({ status: 403, body: { error: { message: "no" } } }));
  list.push(go({ status: 502, body: { error: { message: "boom" } } }));
  list.push(go({ status: 500, body: { error: { message: { $repeat: ["x ", 300] } } } }));
  list.push(go({ status: 500, body: { error: {} } }));
  list.push(go({ status: 500, body: { error: { message: 42 } } }));
  list.push(go({ status: 500, body: null }));
  list.push(go({ status: 500, text: "oops" === "" ? "" : "{" }));
  list.push(go({ status: 204, body: null }));
  list.push(go({ body: { nope: 1 } }));
  list.push(go({ body: { answers: 5 } }));
  list.push(go({ body: { answers: null } }));
  list.push(go({ body: [] }));
  list.push(go({ body: "text" }));

  // verdicts, on what decide answered
  const a = (probabilities, extra) => ({ agent: { type: "choice", choice: Object.keys(probabilities)[0], probabilities, confidence: 0.9, margin: 0.5, ...extra }, needs_planning: { type: "noul", p: 0.1 } });
  const verdicts = [
    [a({ glory: 0.9, coordinator: 0.1 }), { coordinatorId: "boss", threshold: 0.85 }], [a({ coordinator: 0.9, glory: 0.1 }), { coordinatorId: "boss", threshold: 0.85 }], [a({ glory: 0.8, coordinator: 0.2 }, { margin: 0.6 }), { coordinatorId: "boss", threshold: 0.85 }], [a({ glory: 0.8, coordinator: 0.2 }, { margin: 0.6 }), { coordinatorId: "boss", threshold: 0.75 }],
    [a({ glory: 0.9, coordinator: 0.1 }, { margin: 0.1 }), { coordinatorId: "boss", threshold: 0.85 }], [{ ...a({ glory: 0.9, coordinator: 0.1 }), needs_planning: { type: "noul", p: 0.5 } }, { coordinatorId: "boss", threshold: 0.85 }], [{ ...a({ glory: 0.9, coordinator: 0.1 }), needs_planning: { type: "noul", p: 0.49 } }, { coordinatorId: "boss", threshold: 0.85 }],
    [{ agent: a({ glory: 0.9 }).agent }, { coordinatorId: "boss", threshold: 0.85 }], [{ needs_planning: { type: "noul", p: 0 } }, { coordinatorId: "boss", threshold: 0.85 }], [{}, { coordinatorId: "boss", threshold: 0.85 }], [a({ glory: 0.85, coordinator: 0.05 }, { margin: 0.2 }), { coordinatorId: "boss", threshold: 0.85 }],
  ];
  for (const [answers, options] of verdicts) list.push(call("verdict", answers, options));

  // states and questions
  const bots = [{ id: "glory", name: "Glory", role: "  Builds   watch\nfaces  " }, { id: "sentinel", name: "Sentinel", description: "Guards the build" }, { id: "plain", name: "Plain" }, { id: "x".repeat(3), name: "R", role: { $repeat: ["r", 300] } }, { name: "NoId" }, { id: 7, name: "Num", role: 5 }];
  const many = Array.from({ length: 26 }, (_, i) => ({ id: "b" + i, name: "Bot " + i, role: "role " + i }));
  const recent = Array.from({ length: 9 }, (_, i) => ({ from: i % 2 ? "person" : "Glory ".repeat(20), text: i === 3 ? { $repeat: ["t", 700] } : "m" + i }));
  const states = [
    { project: { name: "Proj", brief: { text: "Brief   text" } }, bots, coordinator: { name: "Boss" }, recent, message: "  fix  the build\n now " },
    { project: { name: { $repeat: ["N", 200] }, brief: { text: { $repeat: ["b", 1300] } } }, bots: many, coordinator: null, recent: [], message: { $repeat: ["m", 4100] } },
    { project: null, bots: [], coordinator: { id: "c" }, recent: [{ from: 5, text: null }], message: 42 },
    { project: { name: "Plain", brief: { text: "" } }, bots: [], coordinator: undefined, message: undefined },
    { project: { name: ["a"] }, bots: [{ id: "1", name: "one" }, { id: "0", name: "zero" }, { id: "b", name: "bee" }, { id: "1", name: "uno" }], coordinator: { name: "Boss" }, recent: [], message: "x" },
  ];
  for (const each of states) {
    list.push(call("state", each));
    list.push(call("questions", { bots: each.bots, coordinator: each.coordinator }));
  }
  const cards = Array.from({ length: 10 }, (_, i) => ({ kind: i % 2 ? "workflow" : "task", state: "done", title: { $repeat: ["T", i * 30] }, summary: { $repeat: ["s ", i * 20] }, ...(i === 2 && { stage: "review", needsYou: true }), ...(i === 3 && { stage: "", needsYou: 0 }) }));
  list.push(call("wakeState", { project: { name: "P", brief: { text: "B" } }, cards }));
  list.push(call("wakeState", { project: null, cards: [{ title: 5 }, {}] }));
  list.push(call("wakeQuestions"));
  const gates = [null, undefined, false, true, "x", 5, [], {}, { enabled: false }, { enabled: true }, { question: "" }, { question: null }, { question: "  Is it new?  " }, { question: { $repeat: ["q", 500] } }, { question: { $repeat: ["q", 501] } }, { question: 5 }, { question: ["a"] }, { question: { $repeat: ["é", 500] } }, { question: { $repeat: ["😀", 251] } }, { enabled: false, question: 5 }];
  for (const each of gates) list.push(call("gateField", each));
  const gs = [{ workflow: "W", step: "S", prompt: "do it", inputs: { a: 1 } }, { workflow: { $repeat: ["W", 200] }, step: { $repeat: ["S", 200] }, prompt: { $repeat: ["p", 2100] }, inputs: "text   input" }, { workflow: null, step: null, prompt: null, inputs: null }, { workflow: 1, step: 2, prompt: 3, inputs: undefined }, { workflow: "W", step: "S", prompt: "P", inputs: { big: { $repeat: ["x", 2100] } } }, { workflow: "W", step: "S", prompt: "P", inputs: [1, [2]] }, { workflow: "W", step: "S", prompt: "P", inputs: 5 }, { workflow: "W", step: "S", prompt: "P", inputs: "" }];
  for (const each of gs) list.push(call("gateState", each));
  for (const q of [undefined, null, "", "Is it new?", "q".repeat(600), 5, "  padded  "]) list.push(call("gateQuestions", q));
  list.push(call("trace", [undefined, null, 0, "", { botId: "b", model: "m", confidence: 0.9, specialist: true, reason: "confident", latencyMs: 12 }, { botId: "b", confidence: NaN, specialist: "yes", latencyMs: Infinity }, { specialist: false }, { confidence: "0.5", latencyMs: null }, {}, { botId: "b", model: "m", confidence: 0, latencyMs: 0, reason: "r", extra: 1 }]));
  list.push(call("percent", [0, 1, 0.5, 0.005, 0.995, 0.994, -1, 2, 0.123456, 0.285, 0.145]));

  // The ledger.
  list.push(call("tokens", [{}, null, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, { input: "5", output: "x", cacheRead: null }, { input: 1.5 }, undefined]));
  list.push(call("surface", ["computer", "workflow", "router", "route", "wake", "test", "", undefined]));
  list.push(call("apiCost", [{ model: "claude-opus-5-5", input: 1000, output: 100 }, { model: "mystery-9", input: 10, output: 1, reported: 0.0123456789123 }, { model: "mystery-9", input: 10, output: 1, reported: -1 }, { model: "mystery-9", reported: "x" }, { model: "mystery-9" }, { model: "kimi-k3", input: 500, reported: 9 }, { model: "", input: 5, reported: 0.5 }]));
  const run = (id, ago, usage, over = {}) => ({ id, chatId: "c", botId: "glory", time: NOW - ago, status: "Completed", usage, ...over });
  const used = (extra) => ({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0, model: "claude-opus-5-5", apiCost: 0.01, priced: true, ...extra });
  const runs = [run("old", 40 * DAY, used()), run("a", 5 * DAY, used({ input: 300, apiCost: 0.03 })), run("b", 4 * DAY, used({ input: 500, apiCost: 0.05 })), run("c", 3 * DAY, used({ input: 100, apiCost: undefined, priced: false })), run("w", 100, used(), { status: "Working" }), run("n", 2 * DAY, undefined), run("other", 2 * DAY, used({ input: 9999 }), { botId: "sentinel" }),
    run("d", 1 * DAY, used({ model: undefined, input: 700 }), { model: { model: "from-run" } }), run("e", 1000, used({ model: "", input: 200, apiCost: 0.02 }), { model: {} })];
  list.push({ call: "keep", args: [runs], id: "runs" }, { call: "keep", args: [runs.slice(0, 2)], id: "runs02" }, { call: "keep", args: [runs.slice(0, 1)], id: "runs01" }, { call: "keep", args: [runs.slice(2, 4)], id: "runs24" });
  const R = { $obj: "runs" };
  list.push(call("avoided", { runs: R, match: "glory", model: "claude-opus-5-5", provider: "claude", now: NOW }));
  list.push(call("avoided", { runs: { $obj: "runs02" }, match: "glory", model: "x", now: NOW }));
  list.push(call("avoided", { runs: { $obj: "runs01" }, match: "glory", model: "claude-opus-5-5", provider: "claude", now: NOW }));
  list.push(call("avoided", { runs: [], match: "glory", model: "claude-opus-5-5", now: NOW }));
  list.push(call("avoided", { runs: [], match: "glory", model: "mystery-9", provider: "", now: NOW }));
  list.push(call("avoided", { runs: [], match: "glory", now: NOW }));
  list.push(call("avoided", { runs: [], match: "glory", model: "", provider: "p", now: NOW }));
  list.push(call("avoided", { runs: { $obj: "runs24" }, match: "glory", model: "m", now: NOW }));
  list.push(call("avoided", { runs: [run("only", 1000, used({ model: "" }), { model: { model: "" } })], match: "glory", model: "fallback", now: NOW }));
  list.push({ call: "manyRuns", args: [30], id: "runs30" });
  list.push(call("avoided", { runs: { $obj: "runs30" }, match: "glory", model: "m", now: NOW }));
  const avoidedOf = (over = {}) => ({ tokens: 6300, apiCost: 0.05, basis: "baseline", samples: 0, model: "claude-opus-5-5", ...over });
  const calls = [{ call: { input: 100, output: 10, apiCost: 0.01 }, avoided: avoidedOf() }, { call: { input: 9000, output: 10, apiCost: 0.01 }, avoided: avoidedOf() }, { call: { input: 100, output: 10, apiCost: 0.5 }, avoided: avoidedOf() }, { call: { input: 100 }, avoided: avoidedOf({ apiCost: null }) }, { call: {}, avoided: null }, { call: { apiCost: null }, avoided: avoidedOf() }, { call: { input: 100.4, output: 0.2 }, avoided: avoidedOf({ tokens: 500.6 }) }];
  for (const each of calls) list.push(call("saving", each.call, each.avoided));
  const entries = [
    { provider: "openrouter", model: "microsoft/microsoft-decision-1.1", kind: "route", input: 240, output: 2, cost: 0.00001, latencyMs: 120.6, projectId: "p1", botId: "glory" },
    { provider: "openrouter", model: "kimi-k3", kind: "wake", input: 100.4, output: -5, cost: 0.002 },
    { provider: "foundry", model: "microsoft/x", kind: "workflow", input: "12", workflowId: { $repeat: ["w", 100] }, nodeId: "n1" },
    { provider: "local", model: "gpt-oss", kind: "bogus", input: 5, cost: 0.1, latencyMs: NaN },
    { provider: "openai-api", model: "mystery-9", kind: "test", input: 5, cost: 0.1234567891234 },
    { provider: "codex", model: "claude-opus-5-5", kind: "computer", input: 1000, output: 100, latencyMs: -4 },
    { kind: "router", provider: { $repeat: ["x", 60] }, model: "" },
    { kind: "router" },
    { provider: 5, model: 7, kind: "route", input: 1, projectId: 9, workflowId: "", nodeId: null, botId: "b" },
    { provider: "openrouter", model: "kimi-k3", kind: "route", input: 1, cost: "0.5" },
  ];
  let n = 0;
  const price = undefined;
  for (const entry of entries) list.push(call("makeCall", entry, { now: NOW, price }, "dc_" + String(++n).padStart(12, "0")));
  list.push(call("makeCall", entries[0], { avoided: avoidedOf(), now: NOW }, "dc_av0000000001"));
  list.push(call("makeCall", entries[1], { avoided: avoidedOf({ apiCost: null, model: { $repeat: ["m", 200] }, samples: undefined, basis: "observed" }), now: NOW }, "dc_av0000000002"));
  list.push(call("makeCall", entries[2], { saving: { routedTokens: 1200.4, savedTokens: 300.5, savedUsd: -0.0123456789123, model: "kimi-k3", pattern: { $repeat: ["p", 20] }, job: { $repeat: ["j", 100] }, keptPlan: 3, keptOnTimeout: 500, healthSkipped: 1.4, healthFallbacks: "2" }, now: NOW }, "dc_sv0000000001"));
  list.push(call("makeCall", entries[2], { saving: { routedTokens: -5, savedTokens: "x", savedUsd: "no", keptPlan: -1 }, now: NOW }, "dc_sv0000000002"));
  list.push(call("makeCall", entries[2], { avoided: avoidedOf(), saving: { savedTokens: 5 }, now: NOW }, "dc_sv0000000003"));
  list.push(call("makeCall", entries[0], { saving: {}, now: NOW }, "dc_sv0000000004"));
  list.push(call("makeCall", entries[0], { now: 12345 }, "dc_at"));

  // Stored calls, marked, filtered and summed.
  list.push({ call: "none", args: [], id: "empty" });
  list.push({ call: "ledger", args: [[]], id: "l1" });
  const made = (id, over) => ({ id, at: NOW - 1000, kind: "route", surface: "coordinator", provider: "openrouter", model: "m", input: 100, output: 2, billing: "api", apiCost: 0.001, priced: true, cost: 0.001, ...over });
  list.push(call("store", { $obj: "empty" }, made("dc_1"), NOW));
  list.push(call("store", { $obj: "empty" }, made("dc_2", { at: NOW - 200 * DAY }), NOW));
  list.push(call("store", { $obj: "empty" }, made("dc_3", { at: undefined }), NOW));
  list.push(call("store", { $obj: "l1" }, made("dc_4", { botId: "glory", billing: "plan", kind: "wake", surface: "coordinator", apiCost: 0.002, avoided: { tokens: 6300, apiCost: 0.05, basis: "observed", samples: 3, model: "m" }, savedTokens: 6000, savedUsd: 0.048 }), NOW));
  list.push(call("kept", { $obj: "empty" }));
  list.push(call("mark", { $obj: "empty" }, "dc_1", avoidedOf()));
  list.push(call("mark", { $obj: "empty" }, "dc_1", avoidedOf({ apiCost: null })));
  list.push(call("mark", { $obj: "empty" }, "dc_missing", avoidedOf()));
  list.push(call("mark", { $obj: "l1" }, "dc_4", avoidedOf({ tokens: 1 })));
  list.push(call("kept", { $obj: "empty" }));
  list.push({ call: "none", args: [], id: "bare" });
  list.push(call("mark", { $obj: "bare" }, "x", avoidedOf()));
  list.push(call("between", { $obj: "bare" }, 0, NOW, {}));
  // A long ledger: the oldest go past 5000.
  list.push({ call: "bigLedger", args: [4999], id: "big" });
  list.push(call("store", { $obj: "big" }, made("dc_a"), NOW));
  list.push(call("store", { $obj: "big" }, made("dc_b"), NOW));
  list.push(call("store", { $obj: "big" }, made("dc_c"), NOW));
  list.push(call("edges", { $obj: "big" }));
  list.push({ call: "ledger", args: [[]], id: "sum" });
  const sums = [
    made("s1", { at: NOW - 10, kind: "route", avoided: { tokens: 6300, apiCost: 0.05, basis: "observed", samples: 2 }, savedTokens: 6000, savedUsd: 0.048, botId: "glory" }),
    made("s2", { at: NOW - 20, kind: "wake", billing: "plan", apiCost: 0.002, cost: undefined, avoided: { tokens: 100, apiCost: null, basis: "baseline", samples: 0 }, savedTokens: 0, savedUsd: null }),
    made("s3", { at: NOW - 30, kind: "workflow", surface: "workflow", billing: undefined, apiCost: null, priced: false, cost: undefined, botId: "sentinel" }),
    made("s4", { at: NOW - 40, kind: "router", surface: "router", model: undefined, billing: undefined, apiCost: 0, cost: undefined, keptPlan: 2, keptOnTimeout: 1, healthSkipped: 3, healthFallbacks: 1 }),
    made("s5", { at: NOW - 50, kind: "router", surface: "router", avoided: { tokens: 400, routedTokens: 900, apiCost: null, basis: "router", samples: 0 }, savedTokens: 400, routedTokens: 900, savedUsd: -0.01 }),
    made("s6", { at: NOW - 60, kind: "router", surface: "router", avoided: { tokens: 0, routedTokens: 50, apiCost: null, basis: "router", samples: 0 }, savedTokens: 0, routedTokens: 50, savedUsd: 0.02 }),
    made("s7", { at: NOW - 70, kind: "computer", surface: "computer", billing: "credits", cost: 0.0004 }),
    made("s8", { at: NOW - 80, kind: "test", surface: "weird", billing: "plan", input: undefined, output: undefined }),
    made("s9", { at: NOW + 5, kind: "route" }),
    made("s10", { at: NOW - 90, kind: "route", avoided: { tokens: 100, apiCost: 0.01, basis: "observed", samples: 1 }, savedTokens: 50, savedUsd: -0.5 }),
  ];
  for (const each of sums) list.push(call("store", { $obj: "sum" }, each, NOW));
  list.push(call("between", { $obj: "sum" }, NOW - 1000, NOW, {}));
  list.push(call("between", { $obj: "sum" }, NOW - 1000, NOW, { billing: "plan" }));
  list.push(call("between", { $obj: "sum" }, NOW - 1000, NOW, { billing: "unknown" }));
  list.push(call("between", { $obj: "sum" }, NOW - 1000, NOW, { botId: "glory" }));
  list.push(call("between", { $obj: "sum" }, NOW - 1000, NOW + 10, { billing: "api", botId: "sentinel" }));
  list.push(call("summary", { $obj: "sum" }, NOW - 1000, NOW, {}));
  list.push(call("summary", { $obj: "sum" }, NOW - 1000, NOW + 10, { billing: "api" }));
  list.push(call("summary", { $obj: "bare" }, 0, NOW, {}));
  list.push(call("summary", { $obj: "empty" }, 0, NOW, undefined));
  return play(list, table);
}
