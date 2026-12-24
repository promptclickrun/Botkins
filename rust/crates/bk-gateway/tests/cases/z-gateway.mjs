// The whole gateway: the real JavaScript server run over a loopback socket with a made-up network, recording
// what it sent upstream and what it answered. The Rust server replays each scenario against its own fake network.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load, write } from "../lib.mjs";

const PROMPT = "You are Botkins, the session prompt.";

const { Gateway } = await load("harness/gateway.mjs");
const { BotkinsSessions } = await load("harness/botkins-sessions.mjs");
const { TrustedPrompts } = await load("harness/botkins-scrub.mjs");
const { ResultFilters } = await load("harness/botkins-results.mjs");
const { BotkinsTimings } = await load("harness/botkins-timing.mjs");
const { BotkinsContexts } = await load("harness/botkins-context.mjs");
const { KeyedProvider } = await load("providers/keyed/index.mjs");
const { PlanError } = await load("harness/claude.mjs");

const SK = "sk-live-123456";
const sse = (...events) => events.map((event) => (typeof event.type === "string" && event.type.startsWith("response.") ? "event: " + event.type + "\n" : "") + "data: " + JSON.stringify(event) + "\n\n");
const completed = [
  ...sse({ type: "response.created", response: { id: "r1" } }, { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi" }] } }),
  ...sse({ type: "response.completed", response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 2 } } }),
];
const json = (status, body, headers = {}) => ({ status, headers: { "content-type": "application/json", ...headers }, chunks: [JSON.stringify(body)] });
const stream = (chunks, status = 200) => ({ status, headers: { "content-type": "text/event-stream" }, chunks });

const scenarios = [];
async function scenario(name, setup, request, upstream = []) {
  const calls = [], events = [];
  const renewed = { n: 0 };
  let tokenAt = 0;
  const fetcher = async (url, init = {}) => {
    const n = calls.length;
    calls.push({ url: String(url), method: init.method ?? "GET", headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), k.toLowerCase() === "x-request-id" ? "<uuid>" : v])), body: typeof init.body === "string" ? init.body : null, redirect: init.redirect ?? null });
    const answer = (typeof upstream === "function" ? upstream(n, calls[n]) : upstream[n] ?? upstream.at(-1)) ?? json(200, {});
    if (answer.reject) throw Object.assign(new Error(answer.reject), {});
    const encoder = new TextEncoder();
    const body = new ReadableStream({ start(controller) { for (const chunk of answer.chunks ?? []) controller.enqueue(encoder.encode(chunk)); controller.close(); } });
    return new Response(answer.status === 204 ? null : body, { status: answer.status, headers: answer.headers ?? {} });
  };
  const options = { version: "9.9.9", fetch: fetcher, waiting: 0, speedTier: async (provider, model, speed) => { events.push({ speedTier: [provider, model, speed] }); return setup.tier; }, ledger: { record: (entry) => events.push({ ledger: entry }) } };
  if (setup.chatgpt) options.chatgpt = { signIn: () => ({ token: setup.chatgpt.tokens[Math.min(tokenAt, setup.chatgpt.tokens.length - 1)], account: setup.chatgpt.account ?? "acct-1", expiresAt: 0 }), renew: async () => { renewed.n++; events.push({ renew: true }); if (setup.chatgpt.renewTo) tokenAt++; } };
  const dir = mkdtempSync(join(tmpdir(), "gw-golden-"));
  if (setup.keyed) {
    const provider = new KeyedProvider({ id: setup.keyed.id, dataDir: dir, vault: () => ({ get: () => setup.keyed.key ?? SK, has: () => true }), fetch: fetcher });
    provider.configure(setup.keyed.config ?? {});
    options.keyed = (id) => (id === setup.keyed.id ? provider.connection() : null);
  }
  if (setup.copilot) {
    const lent = (spec) => ({ url: spec.url, headers: spec.headers, at: spec.at ?? 0 });
    let borrowed = 0;
    options.copilot = () => ({
      credentials: async (model, { fresh }) => {
        events.push({ borrow: { model: model ?? null, fresh: !!fresh } });
        const spec = setup.copilot.lends[Math.min(borrowed++, setup.copilot.lends.length - 1)];
        if (spec.fail) throw Object.assign(new Error(spec.fail.message), { status: spec.fail.status });
        return lent({ at: fresh ? Date.now() : 0, ...spec });
      },
      forget: () => events.push({ forget: true }),
    });
  }
  if (setup.opencode) {
    options.opencode = () => ({
      turn: async (body, { emit }) => {
        events.push({ opencodeTurn: { stream: body?.stream ?? null } });
        for (const step of setup.opencode.steps) {
          if (step.chunk) emit(step.chunk);
          if (step.throw) throw new PlanError(step.throw.status, step.throw.type, step.throw.message);
        }
      },
    });
  }
  const sessions = new BotkinsSessions(), trusted = new TrustedPrompts(), filters = new ResultFilters(), timings = new BotkinsTimings(), contexts = new BotkinsContexts({});
  options.botkinsSessions = sessions; options.trustedPrompts = trusted; options.resultFilters = filters; options.botkinsTimings = timings; options.botkinsContexts = contexts;
  for (const text of setup.trusted ?? []) trusted.set(text.slice(0, 8), text);
  if (setup.session) {
    const spec = setup.session;
    const entry = { bridge: spec.bridge, prompt: spec.prompt ?? PROMPT, routes: new Map(Object.entries(spec.routes ?? {})), maxOutputTokens: spec.maxOutputTokens, codeMode: spec.codeMode, compactionPrompt: spec.compactionPrompt };
    if (spec.canWarm !== undefined) entry.canWarm = () => spec.canWarm;
    if (spec.onWarm) entry.onWarm = (usage) => events.push({ warm: { ...usage, at: "<ms>" } });
    sessions.set(spec.id ?? "ses_1", entry);
    if (spec.bridge && spec.filter) filters.set(spec.bridge, async ({ text }) => (spec.filter === "upper" ? text.toUpperCase() : text));
    if (spec.bridge && spec.retention) timings.setRetention(spec.bridge, spec.retention);
    if (spec.bridge && spec.timing) timings.set(spec.bridge, (phase, value) => events.push({ timing: [phase, phase === "request" || phase === "response" ? "<ms>" : value] }));
  }
  const gateway = new Gateway(options);
  const base = await gateway.start();
  const headers = { ...(request.headers ?? {}) };
  const auth = request.auth ?? "bearer";
  if (auth === "bearer") headers.authorization = "Bearer " + gateway.secret;
  else if (auth === "x-api-key") headers["x-api-key"] = gateway.secret;
  else if (auth === "wrong") headers.authorization = "Bearer nope";
  if (request.body !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
  const method = request.method ?? "POST";
  const text = request.body === undefined ? undefined : typeof request.body === "string" ? request.body : JSON.stringify(request.body);
  const res = await fetch(base + request.path, { method, headers, body: method === "GET" ? undefined : text });
  const out = await res.text();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const keep = ["content-type", "retry-after", "cache-control"];
  const answer = { status: res.status, headers: Object.fromEntries(keep.filter((name) => res.headers.has(name)).map((name) => [name, res.headers.get(name)])), body: out };
  await gateway.stop();
  const recorded = request.body !== undefined && request.big ? { ...request, body: undefined, bigBytes: request.big } : request;
  scenarios.push({ name, setup, request: recorded, upstream, out: { calls, answer, events } });
}

const chat = { model: "gpt-6", messages: [{ role: "user", content: "hi" }], stream: true };
const responses = { model: "gpt-6", instructions: "be brief", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], stream: true };
const messages = { model: "claude-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] };

// The refusals, in the order the checks run.
await scenario("no secret", {}, { path: "/key/openai-api/chat/completions", auth: "none", body: chat });
await scenario("wrong secret", {}, { path: "/key/openai-api/chat/completions", auth: "wrong", body: chat });
await scenario("origin before secret", {}, { path: "/chatgpt/responses", auth: "wrong", headers: { origin: "https://evil.example" }, body: responses });
await scenario("origin with secret", {}, { path: "/chatgpt/responses", headers: { origin: "http://localhost" }, body: responses });
await scenario("get is not allowed", {}, { path: "/chatgpt/responses", method: "GET" });
await scenario("put is not allowed", {}, { path: "/chatgpt/responses", method: "PUT", body: responses });
await scenario("not json", {}, { path: "/chatgpt/responses", body: "{nope" });
await scenario("empty body", {}, { path: "/chatgpt/responses", body: "" });
await scenario("too large", {}, { path: "/chatgpt/responses", body: "x".repeat(64 * 1024 * 1024 + 1), big: 64 * 1024 * 1024 + 1 });
await scenario("x-api-key", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/responses", auth: "x-api-key", body: responses }, [stream(completed)]);
await scenario("unknown path", {}, { path: "/nothing", body: {} });
await scenario("unknown claude path", {}, { path: "/claude/other", body: {} });
await scenario("unknown copilot messages path", {}, { path: "/copilot/nothing", body: {} });
await scenario("trailing slash", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/responses/", body: responses }, [stream(completed)]);
await scenario("dot segments", { chatgpt: { tokens: ["tok-1"] } }, { path: "/x/../chatgpt/responses", body: responses }, [stream(completed)]);
await scenario("claude not set up", {}, { path: "/claude/v1/messages", body: messages });
await scenario("claude session path", {}, { path: "/claude/s/chat%201/v1/messages", body: messages });
await scenario("claude bad session", {}, { path: "/claude/s/%E0%A4%A/v1/messages", body: messages });
await scenario("chatgpt other endpoint", { chatgpt: { tokens: ["t"] } }, { path: "/chatgpt/other", body: responses });
await scenario("copilot not set up", {}, { path: "/copilot/chat/completions", body: chat });
await scenario("opencode not set up", {}, { path: "/opencode/chat/completions", body: chat });
await scenario("keyed not set up", {}, { path: "/key/openrouter/chat/completions", body: chat });
await scenario("keyed unknown provider", {}, { path: "/key/unknown/chat/completions", body: chat });
await scenario("keyed unknown endpoint", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/embeddings", body: chat });
await scenario("keyed constructor name", {}, { path: "/key/constructor/chat/completions", body: chat });

// Key providers: the key goes in the headers, the answer comes back as it is, the key is hidden in an error.
const keyedChunks = ['data: {"choices":[{"delta":{"content":"He"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n', "data: [DONE]\n\n"];
await scenario("keyed stream", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", headers: { accept: "text/event-stream" }, body: chat }, [stream(keyedChunks)]);
await scenario("keyed json", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: { ...chat, stream: false } }, [json(200, { id: "c1", choices: [] })]);
await scenario("keyed responses", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/responses", body: responses }, [json(200, { id: "r1" })]);
await scenario("keyed error hides key", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: chat }, [json(401, { error: { message: "Bad key " + SK + " and " + SK } }, { "retry-after": "7" })]);
await scenario("keyed error text", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: chat }, [{ status: 500, headers: { "content-type": "text/plain" }, chunks: ["oops ", SK, " ", "x"] }]);
await scenario("keyed no content type", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: chat }, [{ status: 200, headers: {}, chunks: ["{}"] }]);
await scenario("keyed unreachable", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: chat }, [{ reject: "fetch failed" }]);
await scenario("keyed no content", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: chat }, [{ status: 204, headers: { "content-type": "application/json" } }]);
await scenario("keyed redirect refused", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: chat }, [{ reject: "unexpected redirect" }]);
await scenario("openai-api local", { keyed: { id: "openai-api", config: { baseUrl: "http://localhost:11434/v1" } } }, { path: "/key/openai-api/chat/completions", body: chat }, [json(200, {})]);
await scenario("openai-api openai", { keyed: { id: "openai-api", config: { baseUrl: "https://api.openai.com/v1" } } }, { path: "/key/openai-api/responses", body: { ...responses, model: "gpt-6", max_output_tokens: 50, reasoning: { effort: "high", summary: "auto" }, input: [{ role: "developer", content: "x" }, ...responses.input], temperature: 0.2 } }, [json(200, {})]);
await scenario("foundry query", { keyed: { id: "foundry", config: { endpoint: "https://r.services.ai.azure.com", apiVersion: "2025-01-01", models: [{ id: "dep1" }] } } }, { path: "/key/foundry/chat/completions", body: chat }, [json(200, {})]);
await scenario("keyed raw body kept", { keyed: { id: "openrouter" } }, { path: "/key/openrouter/chat/completions", body: '{ "model":"gpt-6",  "messages":[],\n"stream":true }' }, [json(200, {})]);

// The ChatGPT plan.
await scenario("chatgpt stream", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/responses", body: { ...responses, prompt_cache_key: "conv-1" } }, [stream(completed)]);
await scenario("chatgpt json", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/responses", body: { ...responses, stream: false } }, [stream(completed)]);
await scenario("chatgpt json ends early", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/responses", body: { ...responses, stream: false } }, [stream(sse({ type: "response.created", response: { id: "r" } }))]);
await scenario("chatgpt error as is", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/responses", body: responses }, [json(429, { error: { message: "slow down" } })]);
await scenario("chatgpt renews on 401", { chatgpt: { tokens: ["tok-1", "tok-2"], renewTo: true } }, { path: "/chatgpt/responses", body: responses }, [json(401, { error: "expired" }), stream(completed)]);
await scenario("chatgpt fast tier", { chatgpt: { tokens: ["tok-1"] }, tier: "priority" }, { path: "/chatgpt/fast/responses", body: responses }, [stream(completed)]);
await scenario("chatgpt tier refused", { chatgpt: { tokens: ["tok-1"] }, tier: "priority" }, { path: "/chatgpt/fast/responses", body: responses }, [json(400, { error: { message: "Unsupported service_tier: priority" } }), stream(completed)]);
await scenario("chatgpt ultrafast astra", { chatgpt: { tokens: ["tok-1"] }, tier: "ultra" }, { path: "/chatgpt/ultrafast/responses", body: { ...responses, model: "gpt-6.3-astra" } }, [stream(completed)]);
await scenario("chatgpt ultrafast", { chatgpt: { tokens: ["tok-1"] }, tier: "ultra" }, { path: "/chatgpt/ultrafast/responses", body: responses }, [stream(completed)]);
await scenario("chatgpt session route", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/s/abc/responses", body: responses }, [stream(completed)]);
await scenario("chatgpt unreachable", { chatgpt: { tokens: ["tok-1"] } }, { path: "/chatgpt/responses", body: responses }, [{ reject: "fetch failed" }]);

// GitHub Copilot.
const lend = (token) => ({ url: "https://api.githubcopilot.com/chat/completions", headers: { authorization: "Bearer " + token, "copilot-integration-id": "vscode-chat", "editor-version": "vscode/1.99" } });
await scenario("copilot chat", { copilot: { lends: [lend("cop-1")] } }, { path: "/copilot/chat/completions", headers: { accept: "text/event-stream" }, body: chat }, [stream(keyedChunks)]);
await scenario("copilot responses", { copilot: { lends: [lend("cop-1")] } }, { path: "/copilot/responses", body: { ...responses, tools: [{ type: "function", name: "t", parameters: { type: "object", properties: { a: { type: "string", format: "lower" } } } }] } }, [json(200, {})]);
await scenario("copilot messages", { copilot: { lends: [lend("cop-1")] } }, { path: "/copilot/v1/messages", headers: { "anthropic-beta": "x-beta" }, body: messages }, [json(200, { type: "message" })]);
await scenario("copilot error hides token", { copilot: { lends: [lend("cop-secret-token")] } }, { path: "/copilot/chat/completions", body: chat }, [json(500, { error: "bad cop-secret-token" })]);
await scenario("copilot refused then fresh", { copilot: { lends: [lend("cop-old"), lend("cop-new")] } }, { path: "/copilot/chat/completions", body: chat }, [json(401, { error: "no" }), stream(keyedChunks)]);
await scenario("copilot refused twice", { copilot: { lends: [lend("cop-old"), lend("cop-new")] } }, { path: "/copilot/chat/completions", body: chat }, [json(403, { error: "no" }), json(403, { error: "still no cop-new" })]);
await scenario("copilot refused when just lent", { copilot: { lends: [{ ...lend("cop-now"), at: Date.now() + 1e9 }] } }, { path: "/copilot/chat/completions", body: chat }, [json(401, { error: "no" })]);
await scenario("copilot borrow refused", { copilot: { lends: [{ fail: { status: 401, message: "not signed in" } }] } }, { path: "/copilot/chat/completions", body: chat });
await scenario("copilot borrow forbidden", { copilot: { lends: [{ fail: { status: 403, message: "no seat" } }] } }, { path: "/copilot/chat/completions", body: chat });
await scenario("copilot borrow failed", { copilot: { lends: [{ fail: { status: 500, message: "boom" } }] } }, { path: "/copilot/chat/completions", body: chat });
await scenario("copilot unreachable", { copilot: { lends: [lend("cop-1")] } }, { path: "/copilot/chat/completions", body: chat }, [{ reject: "fetch failed" }]);

// OpenCode.
const chunk = (content, finish = null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: finish }] });
await scenario("opencode stream", { opencode: { steps: [{ chunk: chunk("He") }, { chunk: chunk("llo") }, { chunk: chunk(null, "stop") }] } }, { path: "/opencode/chat/completions", body: chat });
await scenario("opencode whole", { opencode: { steps: [{ chunk: chunk("He") }, { chunk: chunk("llo") }, { chunk: chunk(null, "stop") }] } }, { path: "/opencode/chat/completions", body: { ...chat, stream: false } });
await scenario("opencode fails first", { opencode: { steps: [{ throw: { status: 503, type: "api_error", message: "down" } }] } }, { path: "/opencode/chat/completions", body: chat });
await scenario("opencode fails midway", { opencode: { steps: [{ chunk: chunk("He") }, { throw: { status: 502, type: "api_error", message: "cut" } }] } }, { path: "/opencode/chat/completions", body: chat });
await scenario("opencode whole fails", { opencode: { steps: [{ chunk: chunk("He") }, { throw: { status: 502, type: "api_error", message: "cut" } }] } }, { path: "/opencode/chat/completions", body: { ...chat, stream: false } });

write("gateway-scenarios-1", scenarios.splice(0));

// The Botkins harness: sessions, scrubbing, renaming, warming and timing.
const BRIDGE = "botkins-0123456789abcdef";
const tool = (name) => ({ type: "function", name, description: "d " + name, parameters: { type: "object", properties: {} } });
const bodyR = (extra = {}) => ({ model: "gpt-6", stream: true, instructions: "<<botkins-session-prompt>>", input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }], tools: [tool(BRIDGE + "_read"), tool("webfetch")], ...extra });
const bodyC = (extra = {}) => ({ model: "gpt-6", stream: true, messages: [{ role: "system", content: "<<botkins-session-prompt>>" }, { role: "user", content: "hello" }], ...extra });
const bodyM = (extra = {}) => ({ model: "claude-5", max_tokens: 9000, system: [{ type: "text", text: "<<botkins-session-prompt>>" }], messages: [{ role: "user", content: "hello" }], ...extra });
const SES = { "x-opencode-session-id": "ses_1" };
const own = { bridge: BRIDGE, routes: { chatgpt: "/chatgpt", openrouter: "/key/openrouter", copilot: "/copilot", opencode: "/opencode", claude: "/claude/s/chat9" } };
const answerWithTool = stream(sse({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "botkins", arguments: "{}" } }, { type: "response.completed", response: { id: "r", status: "completed", output: [], usage: { input_tokens: 9, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } } } }));
const botkins = (name, session, request, upstream = [], setup = {}) => scenario(name, { chatgpt: { tokens: ["tok-1"] }, keyed: { id: "openrouter" }, copilot: { lends: [lend("cop-1")] }, ...setup, session }, { headers: SES, ...request }, upstream);

await botkins("botkins responses via chatgpt", own, { path: "/botkins/c/chatgpt/responses", body: bodyR() }, [answerWithTool]);
await botkins("botkins prefix of the engine", own, { path: "/next/c/chatgpt/responses", body: bodyR() }, [answerWithTool]);
await botkins("botkins no session header", own, { path: "/botkins/c/chatgpt/responses", headers: {}, body: bodyR() });
await botkins("botkins unknown session", own, { path: "/botkins/c/chatgpt/responses", headers: { "x-opencode-session-id": "other" }, body: bodyR() });
await botkins("botkins unknown connection", own, { path: "/botkins/c/mystery/responses", body: bodyR() });
await botkins("botkins connection without route", { ...own, routes: { chatgpt: "/chatgpt" } }, { path: "/botkins/c/openrouter/chat/completions", body: bodyC() });
await botkins("botkins chat via keyed", own, { path: "/botkins/c/openrouter/chat/completions", body: bodyC() }, [stream(keyedChunks)]);
await botkins("botkins messages via copilot", own, { path: "/botkins/c/copilot/v1/messages", body: bodyM() }, [json(200, { type: "message" })]);
await botkins("botkins claude route", own, { path: "/botkins/c/claude/v1/messages", body: bodyM() }, []);
await botkins("botkins opencode route", { ...own }, { path: "/botkins/c/opencode/chat/completions", body: bodyC() }, [], { opencode: { steps: [{ chunk: chunk("ok") }, { chunk: chunk(null, "stop") }] } });
await botkins("botkins copilot responses key", own, { path: "/botkins/c/copilot/responses", body: bodyR() }, [json(200, {})]);
await botkins("botkins max output", { ...own, maxOutputTokens: 4000 }, { path: "/botkins/c/copilot/v1/messages", body: bodyM({ thinking: { type: "enabled", budget_tokens: 8000 } }) }, [json(200, {})]);
await botkins("botkins max output chat", { ...own, maxOutputTokens: 100 }, { path: "/botkins/c/openrouter/chat/completions", body: bodyC({ max_completion_tokens: 5000, max_tokens: 50 }) }, [json(200, {})]);
await botkins("botkins prompt of its own", { ...own, prompt: "You are the session's own prompt." }, { path: "/botkins/c/openrouter/chat/completions", body: bodyC() }, [json(200, {})]);
await botkins("botkins no prompt", { ...own, prompt: "  " }, { path: "/botkins/c/openrouter/chat/completions", body: bodyC() });
await botkins("botkins chat without messages", own, { path: "/botkins/c/openrouter/chat/completions", body: { model: "m" } });
await botkins("botkins not an object", own, { path: "/botkins/c/openrouter/chat/completions", body: "[1,2]" });
await botkins("botkins bridge route", { bridge: BRIDGE }, { path: "/botkins/b/" + BRIDGE + "/chatgpt/responses", headers: {}, body: bodyR() }, [answerWithTool]);
await botkins("botkins bridge route bad", { bridge: BRIDGE }, { path: "/botkins/b/nope/chatgpt/responses", headers: {}, body: bodyR() });
await botkins("botkins bridge route trusted", { bridge: BRIDGE }, { path: "/botkins/b/" + BRIDGE + "/chatgpt/responses", headers: {}, body: bodyR({ instructions: "You are Botkins, trusted." }) }, [answerWithTool], { trusted: ["You are Botkins, trusted."] });
await botkins("botkins bridge route trusted keyed", { bridge: BRIDGE }, { path: "/botkins/b/" + BRIDGE + "/key/openrouter/chat/completions", headers: {}, body: bodyC({ messages: [{ role: "system", content: "You are Botkins, trusted." }, { role: "user", content: "hi" }] }) }, [stream(keyedChunks)], { trusted: ["You are Botkins, trusted."] });
await botkins("botkins no connection no bridge", own, { path: "/botkins/other", headers: {}, body: bodyR() });
await botkins("botkins tool results unchecked", own, { path: "/botkins/c/chatgpt/responses", body: bodyR({ input: [{ role: "user", content: "hi" }, { type: "function_call", call_id: "c1", name: BRIDGE + "_read", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "secret text" }] }) });
await botkins("botkins tool results filtered", { ...own, filter: "upper" }, { path: "/botkins/c/chatgpt/responses", body: bodyR({ input: [{ role: "user", content: "hi" }, { type: "function_call", call_id: "c1", name: BRIDGE + "_read", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "secret text" }] }) }, [answerWithTool]);
await botkins("botkins warming off", { ...own, canWarm: false }, { path: "/botkins/c/chatgpt/responses", body: bodyR({ input: [{ role: "user", content: "Botkins cache keep-alive. Do no work and use no tools. Reply only with OK." }] }) });
await botkins("botkins warming without callback", own, { path: "/botkins/c/chatgpt/responses", body: bodyR({ input: [{ role: "user", content: "Botkins cache keep-alive. Do no work and use no tools. Reply only with OK." }] }) });
await botkins("botkins warming reports", { ...own, canWarm: true, onWarm: true }, { path: "/botkins/c/chatgpt/responses", body: bodyR({ input: [{ role: "user", content: "Botkins cache keep-alive. Do no work and use no tools. Reply only with OK." }] }) }, [stream(sse({ type: "response.completed", response: { id: "r", status: "completed", output: [], usage: { input_tokens: 9, output_tokens: 3, input_tokens_details: { cached_tokens: 4 } } } }))]);
await botkins("botkins warming failed upstream", { ...own, canWarm: true, onWarm: true }, { path: "/botkins/c/chatgpt/responses", body: bodyR({ input: [{ role: "user", content: "Botkins cache keep-alive. Do no work and use no tools. Reply only with OK." }] }) }, [json(500, {})]);
await botkins("botkins timing", { ...own, timing: true }, { path: "/botkins/c/chatgpt/responses", body: bodyR() }, [answerWithTool]);
await botkins("botkins timing failed", { ...own, timing: true }, { path: "/botkins/c/chatgpt/responses", body: bodyR() }, [{ reject: "fetch failed" }]);
await botkins("botkins timing cache writes", { ...own, timing: true }, { path: "/botkins/c/copilot/v1/messages", body: bodyM() }, [json(200, { type: "message", content: [], usage: { input_tokens: 5, cache_creation: { ephemeral_1h_input_tokens: 700, ephemeral_5m_input_tokens: 30 } } })]);
await botkins("botkins long cache messages", { ...own, retention: "long", timing: true }, { path: "/botkins/c/copilot/v1/messages", body: bodyM({ system: [{ type: "text", text: "<<botkins-session-prompt>>", cache_control: { type: "ephemeral" } }] }) }, [json(200, {})]);
await botkins("botkins long cache copilot responses", { ...own, retention: "long" }, { path: "/botkins/c/copilot/responses", body: bodyR() }, [json(200, {})]);
await botkins("botkins long cache chatgpt", { ...own, retention: "long" }, { path: "/botkins/c/chatgpt/responses", body: bodyR() }, [stream(completed)]);
await botkins("botkins code mode", { ...own, codeMode: true }, { path: "/botkins/c/chatgpt/responses", body: bodyR({ tools: [tool("execute"), tool(BRIDGE + "_read")] }) }, [answerWithTool]);
await botkins("botkins engine answer renamed", own, { path: "/botkins/c/openrouter/chat/completions", body: bodyC() }, [stream(sse({ id: "c", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "botkins_read", arguments: "{\"a\":1}" } }] } }] }, { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }))]);
await botkins("botkins engine json answer renamed", own, { path: "/botkins/c/openrouter/chat/completions", body: bodyC({ stream: false }) }, [json(200, { id: "c", choices: [{ index: 0, message: { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "botkins_read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })]);
await botkins("botkins error not renamed", own, { path: "/botkins/c/openrouter/chat/completions", body: bodyC() }, [json(429, { error: { message: "botkins_read slow" } })]);
write("gateway-scenarios-2", scenarios.splice(0));
