import assert from "node:assert/strict";
import test from "node:test";
import { createReviewChat } from "./openrouter.mjs";

const api = "https://openrouter.ai/api/v1";
const free = { id: "vendor/model:free", supported_parameters: ["tools"], pricing: { prompt: "0", completion: "0", discount: 0 } };
const second = { ...free, id: "other/model:free" };
const messages = [{ role: "user", content: "What is on my list?" }];
const tools = [{ type: "function", function: { name: "list", parameters: { type: "object", properties: {} } } }];
/** @param {BodyInit} body */
const sse = (body) => new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "x-upstream": "private" } });
const done = "data: [DONE]\n\n";

/** @param {unknown} models @param {(init: RequestInit) => Response | Promise<Response>} respond */
function fixture(models, respond, requestBudget = 10) {
  /** @type {Array<{ url: string, method: string, headers: Headers, body: ReturnType<typeof JSON.parse>, redirect?: string }>} */
  const calls = [];
  const chat = createReviewChat({
    apiKey: "fixture", requestBudget,
    async fetch(url, init = {}) {
      const { method = "GET", headers, body, redirect } = init;
      calls.push({ url: String(url), method, headers: new Headers(headers), body: typeof body === "string" ? JSON.parse(body) : null, redirect });
      if (url === api + "/models") return Response.json({ data: models });
      return respond(init);
    },
  });
  return { chat, calls };
}

test("streams tool deltas before the reply ends and accepts the tool result on the next call", async () => {
  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const { chat, calls } = fixture([free], () => sse(calls.length === 2 ? stream.readable : done));
  const answer = await chat({ messages, tools, tool_choice: "auto" });
  assert.equal(answer.status, 200);
  assert.match(answer.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.equal(answer.headers.has("x-upstream"), false);
  assert.equal(calls[0].headers.has("authorization"), false);
  assert.equal(calls[1].url, api + "/chat/completions");
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].headers.get("authorization"), "Bearer fixture");
  assert.ok(calls.every(call => call.redirect === "error"));
  const { model, stream: streaming, messages: sent, tools: offered, tool_choice } = calls[1].body;
  assert.equal(model, free.id);
  assert.equal(streaming, true);
  assert.deepEqual(sent, messages);
  assert.deepEqual(offered, tools);
  assert.equal(tool_choice, "auto");

  const call = { id: "one", type: "function", function: { name: "list", arguments: "{}" } };
  const first = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, ...call }] } }] })}\n\n`;
  assert.ok(answer.body);
  const reader = answer.body.pipeThrough(new TextDecoderStream()).getReader();
  const read = reader.read();
  await writer.write(new TextEncoder().encode(first));
  assert.equal((await read).value, first);
  const end = 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n' + done;
  const rest = reader.read();
  await writer.write(new TextEncoder().encode(end));
  await writer.close();
  assert.equal((await rest).value, end);
  assert.ok((await reader.read()).done);

  const history = [...messages, { role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: "one", content: "Milk" }];
  await chat({ messages: history, tools });
  assert.deepEqual(calls.at(-1)?.body.messages, history);
});

/** @param {Response} answer */
async function unavailable(answer) {
  assert.equal(answer.status, 503);
  const { error } = await answer.json();
  assert.equal(error.code, "review_unavailable");
  assert.match(error.message, /temporarily unavailable/i);
  assert.doesNotMatch(error.message, /fixture|private/);
}

test("rejects ambiguous, paid and tool-less entries without trying a completion", async () => {
  const invalid = [
    null, {}, { ...free, id: "vendor/model" }, { ...free, id: "vendor/model:online:free" },
    { ...free, id: "openrouter/free" }, { ...free, id: "vendor/model:free:online" },
    { ...free, id: "vendor/one:free", supported_parameters: ["tool_choice"] },
    { ...free, id: "vendor/two:free", supported_parameters: "tools" },
    ...[undefined, {}, { prompt: "0" }, { completion: "0" },
      ...["", " ", false, null, "-1", "1e-9999", [], "0 USD"].map(prompt => ({ prompt, completion: "0" })),
      { ...free.pricing, completion: "0.0000001" }, { ...free.pricing, request: "0.5" },
      { ...free.pricing, image: null }, { ...free.pricing, input_cache_read: "0.1" },
      { ...free.pricing, overrides: [{ min_prompt_tokens: 1, prompt: "1" }] },
    ].map((pricing, i) => ({ ...free, id: `vendor/m${i}:free`, pricing })),
    free, { ...free, pricing: { prompt: "0", completion: "1" } },
  ];
  const { chat, calls } = fixture(invalid, () => sse(done));
  await unavailable(await chat({ messages }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, api + "/models");
});

test("builds a zero-price request even when the caller supplies paid routing and plugins", async () => {
  const model = { ...free, pricing: { prompt: "0.0", completion: "0", request: "0", web_search: "0" } };
  const { chat, calls } = fixture([{ ...free, id: "vendor/paid" }, model], () => sse(done));
  const body = {
    messages, stream: false, model: "other/paid:online", models: ["other/paid"],
    provider: { allow_fallbacks: true, max_price: { prompt: 5 } },
    plugins: [{ id: "web" }], web_search_options: {}, preset: "paid", modalities: ["image"],
    extra_body: { model: "other/paid" }, service_tier: "priority", n: 10,
  };
  assert.equal((await chat(body)).status, 200);
  const sent = calls[1].body;
  assert.deepEqual(Object.keys(sent).sort(), ["messages", "model", "plugins", "provider", "stream"]);
  assert.equal(sent.model, model.id);
  assert.equal(sent.stream, true);
  assert.deepEqual(sent.provider, {
    allow_fallbacks: false, require_parameters: true,
    max_price: { prompt: 0, completion: 0, request: 0, image: 0 },
  });
  assert.deepEqual(sent.plugins, [{ id: "web", enabled: false }, { id: "file-parser", enabled: false }]);
});

test("refuses server tools and files before discovery, even mixed with local functions", async () => {
  const { chat, calls } = fixture([free], () => sse(done));
  for (const body of [
    { messages, tools: [...tools, { type: "openrouter:web_search" }] },
    { messages, tools, tool_choice: { type: "web_search" } },
    { messages: [{ role: "user", content: [{ type: "file", file: { filename: "paid.pdf" } }] }] },
    { messages: [{ role: "assistant", tool_calls: [{ type: "openrouter:subagent" }] }] },
    { messages: [{ role: "tool", content: "no call ID" }] },
    null,
  ]) {
    const response = await chat(body);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.type, "invalid_request_error");
  }
  assert.equal(calls.length, 0);
});

test("accepts text parts without passing through media or plugin fields on messages", async () => {
  const { chat, calls } = fixture([free], () => sse(done));
  const parts = [{ type: "text", text: "Hi", cache_control: { type: "ephemeral" } }];
  const message = { role: "user", content: parts, audio: { id: "audio" }, plugins: [{ id: "web" }] };
  const answer = await chat({ messages: [message] });
  assert.ok(answer.ok);
  assert.deepEqual(calls[1].body.messages, [{ role: "user", content: [{ type: "text", text: "Hi" }] }]);
});

test("a rate limit retries on a different verified free model and spends both requests", async () => {
  const paid = { ...free, id: "vendor/paid:free", pricing: { ...free.pricing, request: "1" } };
  const text = 'data: {"choices":[{"delta":{"content":"Milk"}}]}\n\n' + done;
  let cancelled = false;
  const busy = new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 429 });
  const { chat, calls } = fixture([free, paid, second], () => cancelled ? sse(text) : busy, 2);
  const answer = await chat({ messages });
  assert.equal(cancelled, true);
  assert.equal(await answer.text(), text);
  assert.deepEqual(calls.slice(1).map(c => c.body.model), [free.id, second.id]);
  assert.deepEqual(calls[2].body, { ...calls[1].body, model: second.id });
  await unavailable(await chat({ messages }));
  assert.equal(calls.length, 3);
});

test("a route that refuses the request is retried elsewhere and skipped afterwards", async () => {
  const text = 'data: {"choices":[{"delta":{"content":"Milk"}}]}\n\n' + done;
  const { chat, calls } = fixture([free, second], init => JSON.parse(String(init.body)).model === free.id
    ? Response.json({ error: "private" }, { status: 400 }) : sse(text));
  assert.equal(await (await chat({ messages })).text(), text);
  assert.deepEqual(calls.filter(c => c.method === "POST").map(c => c.body.model), [free.id, second.id]);
  assert.equal(await (await chat({ messages })).text(), text);
  assert.deepEqual(calls.filter(c => c.method === "POST").map(c => c.body.model), [free.id, second.id, second.id]);
});

test("the final slot cannot fund a retry or a concurrent completion", async () => {
  const { chat, calls } = fixture([free, second], () => new Response("private", { status: 502 }), 1);
  const answers = await Promise.all([chat({ messages }), chat({ messages })]);
  for (const answer of answers) await unavailable(answer);
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
});

test("the daily budget resets at midnight UTC and cannot be overridden per call", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T23:59:59Z") });
  const { chat, calls } = fixture([free], () => sse(done), 1);
  assert.ok((await chat({ messages })).ok);
  const override = { messages, requestBudget: 10 };
  await unavailable(await chat(override));
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1000);
  assert.ok((await chat({ messages })).ok);
});

test("invalid budgets and missing keys fail closed, and zero disables all traffic", async () => {
  for (const requestBudget of [-1, 0.5, NaN, Infinity]) {
    assert.throws(() => createReviewChat({ apiKey: "fixture", requestBudget }), /requestBudget/);
  }
  assert.throws(() => createReviewChat({ apiKey: " " }), /apiKey/);
  const { chat, calls } = fixture([free], () => sse(done), 0);
  await unavailable(await chat({ messages }));
  assert.equal(calls.length, 0);
});

test("an invalid or failed catalog cannot reuse an earlier free route", async () => {
  let posts = 0;
  const catalog = [Response.json({ data: [free] }), new Response("private"), Response.json({ data: null }), Response.json({ data: [free] }, { status: 500 })];
  const chat = createReviewChat({ apiKey: "fixture", async fetch(url) {
    if (url === api + "/chat/completions") {
      posts++;
      return sse(done);
    }
    const next = catalog.shift();
    if (!next) throw new Error("private");
    return next;
  } });
  assert.ok((await chat({ messages })).ok);
  for (let i = 0; i < 4; i++) await unavailable(await chat({ messages }));
  assert.equal(posts, 1);
});

test("never relays diagnostic bodies or retries credential, billing or non-streaming responses", async () => {
  for (const status of [401, 402, 403, 200, 204]) {
    const { chat, calls } = fixture([free, second], () => status === 204 ? new Response(null, { status }) : Response.json({ error: "private" }, { status }));
    await unavailable(await chat({ messages }));
    assert.equal(calls.length, 2);
  }
});

test("a broken error stream still gives a clean unavailable response", async () => {
  const { chat, calls } = fixture([free, second], () => new Response(new ReadableStream({
    start(stream) { stream.error(new Error("private")); },
  }), { status: 401 }));
  await unavailable(await chat({ messages }));
  assert.equal(calls.length, 2);
});

test("network and capacity failures stop after two attempts, even with more routes", async () => {
  const { chat, calls } = fixture([free, second, { ...free, id: "more/routes:free" }], () => {
    if (calls.length === 2) throw new TypeError("private");
    return new Response("private", { status: 503 });
  });
  await unavailable(await chat({ messages }));
  assert.equal(calls.length, 3);
});

test("cancellation before or during discovery makes no completion request", async () => {
  const controller = new AbortController();
  const { signal } = controller;
  let calls = 0;
  const chat = createReviewChat({ apiKey: "fixture", async fetch(url, init) {
    calls++;
    controller.abort();
    init?.signal?.throwIfAborted();
    return Response.json({ data: [free] });
  } });
  await assert.rejects(chat({ messages }, { signal }), { name: "AbortError" });
  await assert.rejects(chat({ messages }, { signal }), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("aborting an in-flight request never retries or refunds its quota", async () => {
  const controller = new AbortController();
  const { chat, calls } = fixture([free, second], ({ signal }) => {
    controller.abort();
    signal?.throwIfAborted();
    return sse(done);
  }, 2);
  await assert.rejects(chat({ messages }, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(calls.length, 2);
  assert.ok((await chat({ messages })).ok);
  await unavailable(await chat({ messages }));
});

test("stopping an open stream reaches the provider without replaying tool calls", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const { chat, calls } = fixture([free, second], ({ signal }) => sse(new ReadableStream({
    start(stream) {
      signal?.addEventListener("abort", () => stream.error(signal.reason), { once: true });
    },
    cancel() { cancelled = true; },
  })));
  const answer = await chat({ messages }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(answer.text(), { name: "AbortError" });
  const next = await chat({ messages });
  await next.body?.cancel();
  assert.ok(cancelled);
  assert.equal(calls.filter(c => c.method === "POST").length, 2);
});
