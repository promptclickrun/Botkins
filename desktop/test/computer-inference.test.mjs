import assert from "node:assert/strict";
import test from "node:test";
import { checkComputerModel, streamComputerModel } from "../desktop/computer-inference.mjs";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { Harness } from "../desktop/harness/index.mjs";
import { ModelProvider, Providers } from "../desktop/providers/index.mjs";
import { KeyedProvider } from "../desktop/providers/keyed/index.mjs";
import { setProviderBilling } from "../desktop/pricing/index.mjs";

const selection = { provider: "openrouter", model: "openai/gpt-4o", reasoningEffort: "low" };
const request = { system: "System", prompt: "Question", chatId: "chat", botId: "bot" };
const image = { data: "/9j/2Q==", mimeType: "image/jpeg" };
const event = (value) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const text = (content) => event({ choices: [{ index: 0, delta: { content } }] });
const done = "data: [DONE]\n\n";

// Real registry and loopback gateway. Its only upstream is a script controlled by the test.
function fixture(t, { provider = selection.provider, model = selection.model, entry, relay, chatgpt, opencode, keyed } = {}) {
  const offered = { id: model, available: true, efforts: ["low"], vision: true, api: "completions", ...entry };
  const owner = keyed ?? Object.assign(new ModelProvider(), { id: provider, models: async () => [offered], relay: () => relay });
  const other = Object.assign(new ModelProvider(), { id: "foundry", models: async () => [{ ...offered, available: true }] });
  const providers = new Providers([other, owner]);
  providers.configure({ enabled: () => true });
  const sent = [];
  let scriptController;
  const script = new ReadableStream({ start(controller) { scriptController = controller; } });
  function send(chunk) {
    scriptController.enqueue(Buffer.from(chunk));
  }
  const cancelled = Promise.withResolvers();
  const gateway = new Gateway({
    chatgpt, copilot: () => relay, opencode: () => opencode,
    keyed: (id) => keyed ? keyed.connection() : { baseUrl: `https://${id}.invalid/v1`, headers: { authorization: "Bearer fixture" } },
    fetch: async (url, options) => {
      sent.push({ url: String(url), body: JSON.parse(options.body), headers: options.headers });
      options.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
      return new Response(script, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const harness = new Harness({ providers, gateway });
  t.after(() => harness.stop());
  const run = { id: "turn", botId: request.botId, chatId: request.chatId, model: { provider: "claude", model: "opus" }, usage: { input: 2, output: 1, billing: "plan" } };
  const ws = {
    providers, harness, state: { settings: {}, runs: [run] }, active: new Map([[request.chatId, { run }]]),
    chat: (id) => ({ id, model: selection }), effectiveModel: (chat) => chat.model, saveSoon: t.mock.fn(),
  };
  return { ws, sent, send, finish: () => scriptController.close(), cancelled: cancelled.promise, run, gateway, owner };
}

test("the selected gateway streams JPEG input and yields text before the provider can finish", { timeout: 5000 }, async (t) => {
  const { ws, send, sent, finish, run } = fixture(t);
  const choice = { ...selection, baseUrl: "https://ignored.invalid", apiKey: "ignored", api: "responses" };
  assert.deepEqual(await checkComputerModel(ws, choice, { vision: true }), selection);
  const reply = streamComputerModel(ws, choice, { ...request, images: [image] });
  send(": ping\r\n\r\n" + event({ choices: [{ delta: { reasoning_content: "hidden" } }] }));
  const first = Buffer.from(text("caf\u00e9"));
  const cut = first.indexOf(0xc3) + 1;
  send(first.subarray(0, cut));
  send(first.subarray(cut));
  assert.deepEqual(await reply.next(), { done: false, value: "caf\u00e9" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://openrouter.invalid/v1/chat/completions");
  assert.equal(sent[0].headers.authorization, "Bearer fixture");
  const { body } = sent[0];
  assert.equal(body.model, selection.model);
  assert.equal(body.stream, true);
  assert.deepEqual(body.reasoning, { effort: "low" });
  assert.deepEqual(body.messages, [
    { role: "system", content: request.system },
    { role: "user", content: [{ type: "text", text: request.prompt }, { type: "image_url", image_url: { url: "data:image/jpeg;base64," + image.data } }] },
  ]);
  assert.equal(body.tools, undefined);
  send(text("!") + event({ choices: [{ delta: {}, finish_reason: "stop" }] }));
  send(event({ choices: [], usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens: 3, cost: 0.002 } }) + done);
  finish();
  assert.deepEqual(await Array.fromAsync(reply), ["!"]);
  assert.equal(ws.state.runs.length, 1);
  assert.equal(run.usage.billing, "plan");
  assert.equal(run.usage.input, 8);
  assert.equal(run.usage.cacheRead, 4);
  assert.equal(run.usage.output, 4);
  assert.equal(run.usage.requests[0].model, selection.model);
  assert.equal(run.usage.workers.api.cost, 0.002);
  assert.equal(ws.saveSoon.mock.callCount(), 1);
});

test("a missing, disabled, held or incompatible choice never reaches a substitute provider", async (t) => {
  const { ws, owner, sent } = fixture(t, { entry: { vision: false } });
  assert.deepEqual(await checkComputerModel(ws, selection), selection);
  await assert.rejects(checkComputerModel(ws, selection, { vision: true }), /images/);
  await assert.rejects(streamComputerModel(ws, selection, { ...request, images: [image] }).next(), /images/);
  await assert.rejects(checkComputerModel(ws, { ...selection, provider: "removed" }), /unavailable/);
  await assert.rejects(checkComputerModel(ws, { ...selection, reasoningEffort: "high" }), /unavailable/);
  await assert.rejects(checkComputerModel(ws, { ...selection, model: "not-listed" }), /unavailable/);
  ws.holds = { heldFor: () => ({ kind: "quota" }) };
  await assert.rejects(checkComputerModel(ws, selection), /hold/);
  delete ws.holds;
  ws.providers.configure({ enabled: (p) => p !== owner });
  ws.state.settings.computerUseModel = selection;
  ws.effectiveModel = () => ({ provider: "foundry", model: selection.model });
  await assert.rejects(streamComputerModel(ws, null, request).next(), /unavailable/);
  ws.providers.configure({ enabled: () => true });
  ws.providers.invalidate(owner.id);
  owner.models = async () => [{ id: selection.model, available: false }];
  await assert.rejects(streamComputerModel(ws, selection, request).next(), /unavailable/);
  ws.providers.invalidate(owner.id);
  owner.models = async () => [{ id: "alias", available: true, resolvedModel: selection.model, efforts: ["low"] }];
  await assert.rejects(checkComputerModel(ws, selection), /unavailable/);
  assert.equal(sent.length, 0);
});

test("abort stops waiting for catalog discovery without sending late input", { timeout: 5000 }, async (t) => {
  const { ws, sent, owner } = fixture(t);
  const started = Promise.withResolvers();
  const catalog = Promise.withResolvers();
  owner.models = () => {
    started.resolve();
    return catalog.promise;
  };
  const stop = new AbortController();
  const first = streamComputerModel(ws, selection, { ...request, signal: stop.signal }).next();
  await started.promise;
  stop.abort();
  try {
    const outcome = await Promise.race([first.catch((e) => e.name), new Promise((resolve) => setImmediate(resolve, "waiting"))]);
    assert.equal(outcome, "AbortError");
  } finally {
    catalog.resolve([{ id: selection.model, available: true, efforts: ["low"] }]);
  }
  await ws.providers.models();
  assert.equal(sent.length, 0);
});

test("abort interrupts a pending read and cancels the upstream request", { timeout: 5000 }, async (t) => {
  const { ws, send, sent, cancelled } = fixture(t);
  const stop = new AbortController();
  const reply = streamComputerModel(ws, undefined, { ...request, signal: stop.signal });
  send(text("start"));
  assert.equal((await reply.next()).value, "start");
  const pending = reply.next();
  stop.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await cancelled;
  await assert.rejects(streamComputerModel(ws, selection, { ...request, signal: stop.signal }).next(), { name: "AbortError" });
  assert.equal(sent.length, 1);
});

test("leaving a stream early closes the gateway request without another read", { timeout: 5000 }, async (t) => {
  const { ws, send, cancelled } = fixture(t);
  const reply = streamComputerModel(ws, selection, request);
  send(text("start"));
  await reply.next();
  await reply.return();
  await cancelled;
});

test("a truncated or errored stream never completes successfully or echoes provider text", async (t) => {
  for (const end of ["", event({ error: { message: "private" } }) + done, "data: private\n\n"]) {
    const { ws, send, finish, sent } = fixture(t);
    send(text("first") + end);
    finish();
    const reply = streamComputerModel(ws, selection, request);
    assert.equal((await reply.next()).value, "first");
    await assert.rejects(reply.next(), (error) => /computer-use model/.test(error.message) && !error.message.includes("private"));
    assert.equal(sent.length, 1);
  }
});

test("a local Responses model with unspecified vision accepts images and accounts once outside a chat turn", async (t) => {
  const choice = { provider: "openai-api", model: "local-vision", reasoningEffort: "low" };
  const keyed = new KeyedProvider({ id: choice.provider, dataDir: import.meta.dirname, vault: () => null, fetch: async () => Response.json({ data: [] }) });
  keyed.saved = { baseUrl: "http://127.0.0.1:11434/v1", api: "responses", models: [{ id: choice.model, efforts: ["low"] }] };
  t.after(() => setProviderBilling(choice.provider, null));
  const { ws, send, sent, finish } = fixture(t, { ...choice, keyed });
  ws.active.clear();
  ws.state.settings.computerUseModel = choice;
  send(event({ type: "response.reasoning_summary_text.delta", delta: "hidden" }));
  send(event({ type: "response.output_text.delta", delta: "first" }));
  send(event({ type: "response.output_text.done", text: "first" }));
  send(event({ type: "response.completed", response: { usage: { input_tokens: 12, input_tokens_details: { cached_tokens: 7 }, output_tokens: 2 } } }));
  finish();
  assert.deepEqual(await Array.fromAsync(streamComputerModel(ws, null, { ...request, images: [image] })), ["first"]);
  assert.equal(sent[0].url, "http://127.0.0.1:11434/v1/responses");
  const { body } = sent[0];
  assert.equal(body.instructions, request.system);
  assert.equal(body.store, false);
  assert.deepEqual(body.reasoning, { effort: "low" });
  assert.deepEqual(body.input[0].content[1], { type: "input_image", image_url: "data:image/jpeg;base64," + image.data });
  const saved = ws.state.runs.find((run) => run.model.provider === choice.provider);
  assert.equal(saved.chatId, request.chatId);
  assert.equal(saved.botId, request.botId);
  assert.equal(saved.usage.input, 5);
  assert.equal(saved.usage.output, 2);
  assert.equal(saved.usage.billing, "local");
  assert.equal(saved.usage.cost, undefined);
  assert.equal(saved.usage.requestCount, 1);
});

test("ChatGPT plan uses the gateway's Responses adapter without retrying rejected authentication", async (t) => {
  const choice = { provider: "codex", model: "gpt-5" };
  const chatgpt = { signIn: () => ({ token: "fixture" }), renew: t.mock.fn(async () => {}) };
  const { ws, gateway } = fixture(t, { ...choice, chatgpt });
  gateway.fetch = t.mock.fn(async () => new Response("private", { status: 401 }));
  await assert.rejects(streamComputerModel(ws, choice, request).next(), (error) => /401/.test(error.message) && !error.message.includes("private"));
  assert.equal(gateway.fetch.mock.callCount(), 1);
  assert.equal(chatgpt.renew.mock.callCount(), 0);
  const body = JSON.parse(gateway.fetch.mock.calls[0].arguments[1].body);
  assert.equal(body.input[0].role, "developer");
  assert.equal(body.model, choice.model);
});

test("Copilot uses the listed Messages API, ignores thinking and combines start and final usage", async (t) => {
  const choice = { provider: "copilot", model: "listed-model", reasoningEffort: "low" };
  const relay = {
    endpoints: async () => new Map([[choice.model, "messages"]]),
    credentials: async () => ({ url: "https://copilot.invalid/responses", headers: { authorization: "Bearer fixture" }, at: 0 }),
  };
  const { ws, send, sent, finish, run } = fixture(t, { ...choice, relay, entry: { adaptiveThinking: true } });
  send(event({ type: "message_start", message: { usage: { input_tokens: 11, cache_read_input_tokens: 4, cache_creation_input_tokens: 3, output_tokens: 1 } } }));
  send(event({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hidden" } }));
  send(event({ type: "content_block_delta", delta: { type: "text_delta", text: "answer" } }));
  send(event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) + event({ type: "message_stop" }));
  finish();
  assert.deepEqual(await Array.fromAsync(streamComputerModel(ws, choice, { ...request, images: [image] })), ["answer"]);
  assert.equal(sent[0].url, "https://copilot.invalid/v1/messages");
  const { body } = sent[0];
  assert.deepEqual(body.messages[0].content[1], { type: "image", source: { type: "base64", data: image.data, media_type: image.mimeType } });
  assert.equal(body.output_config.effort, "low");
  assert.equal(body.thinking.type, "adaptive");
  assert.equal(run.usage.requests[0].billing, "credits");
  assert.equal(run.usage.requests[0].input, 11);
  assert.equal(run.usage.requests[0].cacheWrite, 3);
  assert.equal(run.usage.requests[0].output, 3);
  assert.equal(run.usage.requestCount, 1);
});

test("Copilot never sends a runtime-only source to GitHub or retries a rejected request", async (t) => {
  const choice = { provider: "copilot", model: "gpt-5" };
  const relay = {
    endpoints: async () => new Map([[choice.model, "responses"]]),
    credentials: t.mock.fn(async () => ({ url: "https://copilot.invalid/responses", headers: {}, at: 0 })),
    forget: t.mock.fn(),
  };
  const custom = fixture(t, { ...choice, relay, entry: { source: "work" } });
  await assert.rejects(checkComputerModel(custom.ws, { ...choice, source: "work" }), /unavailable/);
  const { ws, gateway } = fixture(t, { ...choice, relay, entry: { source: "copilot" } });
  gateway.fetch = t.mock.fn(async () => new Response("private", { status: 403 }));
  await assert.rejects(streamComputerModel(ws, choice, request).next(), /HTTP 403/);
  assert.equal(gateway.fetch.mock.callCount(), 1);
  assert.equal(relay.credentials.mock.callCount(), 1);
  assert.equal(relay.forget.mock.callCount(), 1);
});

test("Claude and OpenCode use the plan routes without starting an agent turn", async (t) => {
  const claude = { provider: "claude", model: "opus", reasoningEffort: "low" };
  const { ws, gateway } = fixture(t, claude);
  gateway.claude = () => assert.fail("no live Claude login");
  const messages = t.mock.method(gateway, "claudeRequest", async (body, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(event({ type: "content_block_delta", delta: { type: "text_delta", text: "Claude" } }) + event({ type: "message_stop" }));
  });
  assert.deepEqual(await Array.fromAsync(streamComputerModel(ws, claude, request)), ["Claude"]);
  const [body] = messages.mock.calls[0].arguments;
  assert.equal(body.model, "opus");
  assert.equal(body.system, request.system);
  assert.equal(body.tools, undefined);

  const turn = t.mock.fn(async (_body, { emit }) => emit({ choices: [{ delta: { content: "OpenCode" }, finish_reason: "stop" }] }));
  const choice = { provider: "opencode", model: "example/model", reasoningEffort: "low" };
  const other = fixture(t, { ...choice, opencode: { turn } });
  assert.deepEqual(await Array.fromAsync(streamComputerModel(other.ws, choice, request)), ["OpenCode"]);
  const [input] = turn.mock.calls[0].arguments;
  assert.equal(input.model, choice.model);
  assert.equal(input.reasoning_effort, "low");
  assert.equal(input.tools, undefined);
});
