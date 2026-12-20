// The Botkins harness gets what the Botkins legacy harness gives its model requests: the
// image limit, the longer prompt cache, micro-compaction and the compaction keep, and Marketplace
// Pi packages (by running on Botkins legacy while one is switched on).
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { TrustedPrompts } from "../desktop/harness/botkins-scrub.mjs";
import { ResultFilters } from "../desktop/harness/botkins-results.mjs";
import { BotkinsTimings } from "../desktop/harness/botkins-timing.mjs";
import { compactBotkinsResults, BotkinsContexts } from "../desktop/harness/botkins-context.mjs";
import { BotkinsSessions, PROMPT_PLACEHOLDER, SESSION_HEADER, WARMING_PROMPT } from "../desktop/harness/botkins-sessions.mjs";
import { IMAGE_LEFT_OUT, KEEP_IMAGES, MAX_IMAGES } from "../desktop/providers/shared/images.mjs";
import { CLEARED_MARKER } from "../desktop/providers/botkins/micro-compaction.mjs";
import { engineCompaction, sharedCompaction } from "../desktop/providers/botkins/default/config.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { spawn } from "node:child_process";

const PROMPT = "You are Pip, a careful helper.";
const BRIDGE = "botkins-0123456789abcdef";
const ENGINE_SESSION = "ses_parity";
/** The session's own gateway path for each connection, as connectionRoutes gives them. */
const ROUTES = new Map([["botkins-opencode", "/opencode"], ["botkins-chatgpt", "/chatgpt"], ["botkins-copilot", "/copilot"], ["botkins-openrouter", "/key/openrouter"], ["botkins-claude", "/claude/s/chat-1"]]);

/** A gateway route as the engine sends it: its connection's /botkins/c route, with its session in the header. */
function connectionRequest(route) {
  for (const [name, own] of ROUTES) if (route.startsWith(own + "/")) return "/botkins/c/" + name + route.slice(own.length);
  throw new Error("no connection for " + route);
}
/** The engine's config holds the placeholder where the session's prompt goes. */
const asEngineSends = (body) => JSON.parse(JSON.stringify(body).replaceAll(JSON.stringify(PROMPT).slice(1, -1), PROMPT_PLACEHOLDER));

/** A gateway whose Copilot, key and Claude routes all land on one fake upstream that keeps each body. */
async function rig(t, { retention = "long" } = {}) {
  const seen = [];
  const upstream = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      seen.push({ path: req.url, body: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => (upstream.closeAllConnections(), upstream.close()));
  const base = "http://127.0.0.1:" + upstream.address().port;
  const trusted = new TrustedPrompts();
  trusted.set("agent", PROMPT);
  const results = new ResultFilters();
  results.set(BRIDGE, async ({ text }) => text);
  const timings = new BotkinsTimings();
  timings.setRetention(BRIDGE, retention);
  const contexts = new BotkinsContexts();
  const sessions = new BotkinsSessions();
  sessions.set(ENGINE_SESSION, { bridge: BRIDGE, prompt: PROMPT, routes: ROUTES });
  const relay = { credentials: async () => ({ url: base + "/x", headers: { authorization: "Bearer lent" }, at: Date.now() }), forget() {} };
  const claudeBodies = [];
  const gateway = new Gateway({
    trustedPrompts: trusted,
    resultFilters: results,
    botkinsTimings: timings,
    botkinsContexts: contexts,
    botkinsSessions: sessions,
    copilot: () => relay,
    keyed: () => ({ baseUrl: base + "/v1", headers: { authorization: "Bearer real-key" }, secrets: ["real-key"] }),
    claude: async () => ({}),
    waiting: 0,
  });
  // The Claude plan's own run (Claude Code) is out of reach here: its request is kept as it would go.
  gateway.claudeRequest = async (body, response) => {
    claudeBodies.push(body);
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  };
  gateway.chatgptRequest = gateway.opencodeRequest = async (body, response) => {
    seen.push({ body });
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  };
  sessions.set("ses_other", { bridge: "botkins-abcd0123456789ab", prompt: PROMPT, routes: ROUTES });
  const url = await gateway.start();
  t.after(() => gateway.stop());
  const send = async (route, body, session = ENGINE_SESSION, status = 200) => {
    const res = await fetch(url + connectionRequest(route), { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + gateway.secret, [SESSION_HEADER]: session }, body: JSON.stringify(asEngineSends(body)) });
    const text = await res.text();
    assert.equal(res.status, status, text);
    return text;
  };
  return { send, seen, claudeBodies, contexts, sessions, timings, gateway };
}

test("a steer can interrupt a stalled answer, but not a tool call", async t => {
  const { gateway, sessions, send } = await rig(t);
  const chat = sessions.get(ENGINE_SESSION);
  const user = { role: "user", content: "hi" };
  for (const [route, event] of [
    ["/copilot/chat/completions", { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "read" } }] } }] }],
    ["/copilot/responses", { type: "response.output_item.added", item: { type: "function_call", name: "read" } }],
    ["/copilot/v1/messages", { type: "content_block_start", content_block: { type: "tool_use", name: "read" } }],
  ]) {
    let before, after;
    gateway.copilotRequest = async (_endpoint, _body, _raw, _request, response) => {
      before = chat.generation;
      response.writeHead(200, { "content-type": "text/event-stream" });
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      response.write(frame.slice(0, -1));
      response.write(frame.slice(-1));
      after = chat.generation;
      response.end();
    };
    await send(route, { model: "m", stream: true, [route.endsWith("responses") ? "input" : "messages"]: [user] });
    assert.ok(before, route);
    assert.equal(after, undefined, route);
    assert.equal(before.hold(), undefined, "the previous stream no longer belongs to this steer");
  }
});

test("a racing tool frame waits for a declined interrupt and then passes through once", async t => {
  const { gateway, sessions, send } = await rig(t);
  const chat = sessions.get(ENGINE_SESSION);
  let bytesBeforeRelease;
  gateway.copilotRequest = async (_endpoint, _body, _raw, _request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n');
    const release = chat.generation.hold();
    const start = response.socket.bytesWritten;
    response.write('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"read","arguments":"{}"}}]}}]}\n\n');
    response.end("data: [DONE]\n\n");
    await new Promise(resolve => setImmediate(resolve));
    bytesBeforeRelease = response.socket?.bytesWritten - start;
    release(false);
  };
  const text = await send("/copilot/chat/completions", { model: "m", messages: [{ role: "user", content: "hi" }], stream: true });
  assert.equal(bytesBeforeRelease, 0);
  assert.equal(text.match(/"name":"read"/g)?.length, 1);
  assert.ok(text.endsWith("data: [DONE]\n\n"));
});

test("only eligible Botkins chats can send transient warming requests, on all three protocols", async t => {
  const { send, seen, sessions, timings } = await rig(t);
  const chat = sessions.get(ENGINE_SESSION);
  const phases = [];
  timings.set(BRIDGE, phase => phases.push(phase));
  const user = content => ({ role: "user", content });
  const keep = type => user([{ type, text: WARMING_PROMPT }]);
  for (const [path, body] of [
    ["/chatgpt/responses", { model: "gpt-5.5", input: [keep("input_text")] }],
    ["/copilot/v1/messages", { model: "claude", messages: [keep("text")] }],
    ["/opencode/chat/completions", { model: "m", messages: [user(WARMING_PROMPT)] }],
  ]) {
    const before = seen.length;
    chat.canWarm = () => false;
    await send(path, body, ENGINE_SESSION, 403);
    assert.equal(seen.length, before);
    chat.canWarm = () => true;
    await send(path, body);
    assert.equal(seen.length, before + 1);
    assert.ok(JSON.stringify(seen.at(-1).body).includes(PROMPT));
    assert.deepEqual(phases, [], "a keep-alive does not contribute to turn timings");
  }
  chat.canWarm = () => false;
  await send("/opencode/chat/completions", { messages: [user(WARMING_PROMPT), user("Quote that text")] });
  assert.ok(phases.includes("request"), "a real message following that text is a regular request");
});

test("only a completed keep-alive with cache evidence reaches its still-registered chat", async t => {
  const { send, gateway, sessions } = await rig(t);
  const chat = sessions.get(ENGINE_SESSION);
  const warmed = [];
  chat.canWarm = () => true;
  chat.onWarm = usage => warmed.push(usage);
  const messages = [{ role: "user", content: WARMING_PROMPT }];
  const ping = () => send("/claude/s/chat-1/v1/messages", { model: "opus", messages });
  const start = { type: "message_start", message: { usage: { input_tokens: 12, cache_read_input_tokens: 5000, cache_creation_input_tokens: 120, cache_creation: { ephemeral_1h_input_tokens: 100 } } } };
  const stop = { type: "message_stop" };
  let events = [start];
  gateway.claudeRequest = async (_, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) response.write("data: " + JSON.stringify(event) + "\n\n");
    response.end();
  };
  await ping();
  events = [start, { type: "error", error: { message: "failed" } }, stop];
  await ping();
  events = [stop];
  await ping();
  assert.equal(warmed.length, 0);
  events = [start, { type: "message_delta", usage: { output_tokens: 1 } }, stop];
  await ping();
  assert.deepEqual(warmed, [{ model: "opus", at: warmed[0].at, readTokens: 5000, inputTokens: 12, writeTokens: 120, write1hTokens: 100 }]);
  let release = false;
  gateway.chatgptRequest = async (_, response) => {
    if (release) sessions.delete(ENGINE_SESSION);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "completed", usage: { input_tokens: 5010, input_tokens_details: { cached_tokens: 5000 } } }));
  };
  const responses = () => send("/chatgpt/responses", { model: "gpt-5.5", input: messages });
  await responses();
  release = true;
  await responses();
  assert.equal(warmed.length, 2);
  assert.equal(warmed[1].inputTokens, 10);
  assert.equal(warmed[1].readTokens, 5000);
});

const anthropicImage = (n) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: "img" + n } });
const chatImage = (n) => ({ type: "image_url", image_url: { url: "data:image/png;base64,img" + n } });
const responsesImage = (n) => ({ type: "input_image", image_url: "data:image/png;base64,img" + n });

/** A Messages conversation with `count` screenshots, each in its own tool result. */
function messagesWithImages(count) {
  const messages = [{ role: "user", content: [{ type: "text", text: "look" }] }];
  for (let i = 0; i < count; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "call-" + i, name: "read", input: { filePath: "/s" + i + ".png" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "call-" + i, content: [{ type: "text", text: "Image read" }, anthropicImage(i)] }] });
  }
  return { model: "claude-x", system: [{ type: "text", text: PROMPT }], messages };
}
const imagesIn = (value) => JSON.stringify(value).match(/img\d+/g) ?? [];
const leftOut = (value) => JSON.stringify(value).split(IMAGE_LEFT_OUT).length - 1;

test("Botkins requests carry at most MAX_IMAGES images, left out in cache-safe batches per session (Messages)", async (t) => {
  const { send, seen } = await rig(t);
  await send("/copilot/v1/messages", messagesWithImages(MAX_IMAGES));
  assert.equal(imagesIn(seen.at(-1).body).length, MAX_IMAGES);
  await send("/copilot/v1/messages", messagesWithImages(MAX_IMAGES + 1));
  // Past the limit, the older ones go in one batch down to KEEP_IMAGES.
  assert.deepEqual(imagesIn(seen.at(-1).body), Array.from({ length: KEEP_IMAGES }, (_, i) => "img" + (MAX_IMAGES + 1 - KEEP_IMAGES + i)));
  assert.equal(leftOut(seen.at(-1).body), MAX_IMAGES + 1 - KEEP_IMAGES);
  const prefix = JSON.stringify(seen.at(-1).body.messages);
  // The next screenshot keeps what was left out left out: the earlier prefix is byte-identical.
  await send("/copilot/v1/messages", messagesWithImages(MAX_IMAGES + 2));
  assert.equal(imagesIn(seen.at(-1).body).length, KEEP_IMAGES + 1);
  assert.ok(JSON.stringify(seen.at(-1).body.messages).startsWith(prefix.slice(0, -1)));
});

test("images in tool results micro-compaction cleared don't count toward the image cap or move the prefix", async (t) => {
  const { send, seen, contexts } = await rig(t);
  // Three screenshots' results were cleared by an earlier sweep: seven stay live.
  const state = contexts.state(BRIDGE);
  for (let i = 0; i < 3; i++) state.cleared.set("call-" + i, CLEARED_MARKER + " read output (/s" + i + ".png)]");
  await send("/copilot/v1/messages", messagesWithImages(MAX_IMAGES + 2));
  assert.deepEqual(imagesIn(seen.at(-1).body), Array.from({ length: MAX_IMAGES - 1 }, (_, i) => "img" + (i + 3)));
  assert.equal(leftOut(seen.at(-1).body), 0);
  const prefix = JSON.stringify(seen.at(-1).body.messages);
  // An eighth live image is still within the limit: nothing earlier is rewritten.
  await send("/copilot/v1/messages", messagesWithImages(MAX_IMAGES + 3));
  assert.equal(imagesIn(seen.at(-1).body).length, MAX_IMAGES);
  assert.equal(leftOut(seen.at(-1).body), 0);
  assert.ok(JSON.stringify(seen.at(-1).body.messages).startsWith(prefix.slice(0, -1)));
});

test("the image cap applies to Chat Completions and Responses requests too", async (t) => {
  const { send, seen } = await rig(t);
  const chat = { model: "gpt-x", messages: [{ role: "system", content: PROMPT }, { role: "user", content: Array.from({ length: MAX_IMAGES + 2 }, (_, i) => chatImage(i)) }] };
  await send("/key/openrouter/chat/completions", chat);
  assert.equal(imagesIn(seen.at(-1).body).length, KEEP_IMAGES);
  assert.equal(seen.at(-1).body.messages[1].content[0].type, "text");
  const responses = { model: "gpt-x", instructions: PROMPT, input: [{ role: "user", content: Array.from({ length: MAX_IMAGES + 3 }, (_, i) => responsesImage(i)) }] };
  await send("/key/openrouter/responses", responses);
  assert.equal(imagesIn(seen.at(-1).body).length, KEEP_IMAGES);
  assert.equal(seen.at(-1).body.input[0].content[0].type, "input_text");
});

test("Botkins pins supported cache keys to the registered session across tool rounds and isolates chats", async (t) => {
  const { send, seen } = await rig(t);
  const user = { role: "user", content: "Hello" };
  for (const route of ["/opencode/chat/completions", "/chatgpt/responses", "/copilot/responses"]) {
    const field = route.endsWith("/responses") ? "input" : "messages";
    const request = { model: "m", [field]: [user] };
    await send(route, request);
    assert.equal(seen.at(-1).body.prompt_cache_key, ENGINE_SESSION, route);
    await send(route, { ...request, prompt_cache_key: "sdk-generated-value", [field]: [user, { role: "assistant", content: "Hi" }, user] });
    assert.equal(seen.at(-1).body.prompt_cache_key, ENGINE_SESSION, route);
    await send(route, request, "ses_other");
    assert.equal(seen.at(-1).body.prompt_cache_key, "ses_other", route);
  }
  for (const route of ["/key/openrouter/chat/completions", "/copilot/chat/completions", "/copilot/v1/messages"]) {
    await send(route, { model: "m", messages: [user] });
    assert.equal(seen.at(-1).body.prompt_cache_key, undefined, route);
  }
});

test("Botkins keeps tool definitions in a stable order and retains a single trailing Claude cache mark", async (t) => {
  const { send, seen } = await rig(t);
  const user = { role: "user", content: "Hello" };
  const names = ["z_lookup", "a_read", "webfetch"];
  for (const route of ["/copilot/v1/messages", "/copilot/responses", "/opencode/chat/completions"]) {
    const bodies = [];
    for (const order of [names, [...names].reverse()]) {
      const tools = order.map(name => route.endsWith("completions") ? { type: "function", function: { name } } : { name });
      if (route.endsWith("messages")) tools.at(-1).cache_control = { type: "ephemeral" };
      const history = route.endsWith("responses") ? { input: [user] } : { messages: [user] };
      await send(route, { model: "m", tools, ...history });
      bodies.push(seen.at(-1).body);
    }
    assert.deepEqual(bodies[0], bodies[1], route);
    assert.equal(bodies[0].tools.length, 2);
    if (route.endsWith("messages")) {
      assert.equal(bodies[0].tools[0].cache_control, undefined);
      assert.deepEqual(bodies[0].tools[1].cache_control, { type: "ephemeral", ttl: "1h" });
    }
  }
});

test("with the longer cache, Botkins asks every route that takes it for it, as Pi does on Botkins legacy", async (t) => {
  const { send, seen, claudeBodies } = await rig(t);
  const messages = { model: "claude-x", system: [{ type: "text", text: PROMPT, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] };
  await send("/claude/s/chat-1/v1/messages", structuredClone(messages));
  assert.equal(claudeBodies.at(-1).system[0].cache_control.ttl, "1h");
  assert.equal(claudeBodies.at(-1).messages[0].content[0].cache_control.ttl, "1h");
  await send("/copilot/v1/messages", structuredClone(messages));
  assert.equal(seen.at(-1).body.system[0].cache_control.ttl, "1h");
  // Copilot's Chat Completions: 24h retention, as Pi's openai-completions sends with long retention.
  await send("/copilot/chat/completions", { model: "gpt-x", messages: [{ role: "system", content: PROMPT }, { role: "user", content: "hi" }] });
  assert.equal(seen.at(-1).body.prompt_cache_retention, "24h");
  // Copilot's Responses: Pi asks for 24h; the gateway's copilotBody takes it out where Copilot
  // refuses it (copilot.mjs), on both engines alike.
  await send("/copilot/responses", { model: "gpt-x", instructions: PROMPT, input: [{ role: "user", content: "hi" }] });
  assert.equal(seen.at(-1).body.prompt_cache_retention, undefined);
  // A key provider keeps the default, as on Botkins legacy (keyCompat: supportsLongCacheRetention false).
  await send("/key/openrouter/chat/completions", { model: "gpt-x", messages: [{ role: "system", content: PROMPT }, { role: "user", content: "hi" }] });
  assert.equal(seen.at(-1).body.prompt_cache_retention, undefined);
});

test("with the short cache, Botkins leaves every route's cache as it came", async (t) => {
  const { send, seen, claudeBodies } = await rig(t, { retention: "short" });
  await send("/claude/s/chat-1/v1/messages", { model: "claude-x", system: [{ type: "text", text: PROMPT, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] });
  assert.equal(claudeBodies.at(-1).system[0].cache_control.ttl, undefined);
  await send("/copilot/chat/completions", { model: "gpt-x", messages: [{ role: "system", content: PROMPT }, { role: "user", content: "hi" }] });
  assert.equal(seen.at(-1).body.prompt_cache_retention, undefined);
});

// Stands in for Claude Code: reads its input, sends its own request (its own cache marks) to
// ANTHROPIC_BASE_URL, then answers with a short reply on stdout.
const CLAUDE_CODE = `
const lines = [];
process.stdin.on("data", (chunk) => lines.push(chunk));
process.stdin.on("end", async () => {
  const frames = Buffer.concat(lines).toString().trim().split("\\n").map((line) => JSON.parse(line));
  const last = frames.at(-1).message.content;
  const mark = { type: "ephemeral" };
  const body = { model: "claude-x", system: [{ type: "text", text: "Claude Code's own prompt", cache_control: mark }], tools: [{ name: "t", input_schema: { type: "object" }, cache_control: mark }], messages: [{ role: "user", content: last.map((block, i) => (i === last.length - 1 ? { ...block, cache_control: mark } : block)) }] };
  await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((res) => res.text());
  const say = (event) => process.stdout.write(JSON.stringify({ type: "stream_event", event }) + "\\n");
  say({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-x", content: [], usage: { input_tokens: 1, output_tokens: 0 } } });
  say({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
  say({ type: "message_stop" });
});
`;

test("with the longer cache, a Botkins request on a Claude plan goes out with 1h marks on the request Claude Code sends, and only then", async (t) => {
  const sent = [];
  const upstream = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => (sent.push(JSON.parse(raw)), res.writeHead(200, { "content-type": "application/json" }).end("{}")));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => (upstream.closeAllConnections(), upstream.close()));
  const trusted = new TrustedPrompts();
  trusted.set("agent", PROMPT);
  const timings = new BotkinsTimings();
  const dir = tempDir(t);
  const gateway = new Gateway({
    trustedPrompts: trusted,
    resultFilters: new ResultFilters(),
    botkinsTimings: timings,
    botkinsContexts: new BotkinsContexts(),
    claude: async () => ({ file: "claude", cwd: dir, bridge: { open: async () => null }, env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:" + upstream.address().port } }),
    launch: (_file, _args, options) => spawn(process.execPath, ["-e", CLAUDE_CODE], options),
    waiting: 0,
  });
  const url = await gateway.start();
  t.after(() => gateway.stop());
  const send = async (route) => {
    const body = { model: "claude-x", stream: false, system: [{ type: "text", text: PROMPT, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] };
    const res = await fetch(url + route, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + gateway.secret }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, await res.text());
    return sent.at(-1);
  };
  timings.setRetention(BRIDGE, "long");
  // The older /botkins/b/<bridge> route, which names the session itself, still works.
  const long = await send("/botkins/b/" + BRIDGE + "/claude/s/chat-1/v1/messages");
  assert.equal(long.system[0].cache_control.ttl, "1h");
  assert.equal(long.tools[0].cache_control.ttl, "1h");
  assert.equal(long.messages[0].content.at(-1).cache_control.ttl, "1h");
  // The short cache, and the Botkins legacy harness's own requests, keep Claude Code's marks as they are.
  timings.setRetention(BRIDGE, "short");
  assert.equal((await send("/botkins/b/" + BRIDGE + "/claude/s/chat-1/v1/messages")).system[0].cache_control.ttl, undefined);
  assert.equal((await send("/claude/s/chat-1/v1/messages")).system[0].cache_control.ttl, undefined);
});

test("Botkins reports Anthropic's exact 1h/5m cache-write split to the session, from a JSON answer and from a stream it never holds", async (t) => {
  const timings = new BotkinsTimings();
  const reported = [];
  timings.set(BRIDGE, (phase, value) => phase === "cacheWrites" && reported.push(value));
  timings.setRetention(BRIDGE, "long");
  const results = new ResultFilters();
  results.set(BRIDGE, async ({ text }) => text);
  const trusted = new TrustedPrompts();
  const sessions = new BotkinsSessions();
  sessions.set(ENGINE_SESSION, { bridge: BRIDGE, prompt: PROMPT, routes: ROUTES });
  const encoder = new TextEncoder();
  const sse = (event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n";
  const start = sse({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-x", content: [], usage: { input_tokens: 5, cache_creation_input_tokens: 700, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 500 }, output_tokens: 0 } } });
  const delta = sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3, cache_creation_input_tokens: 700, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 500 } } });
  const stop = sse({ type: "message_stop" });
  let releaseEnd;
  const mode = { stream: false };
  const gateway = new Gateway({
    trustedPrompts: trusted,
    resultFilters: results,
    botkinsTimings: timings,
    botkinsContexts: new BotkinsContexts(),
    botkinsSessions: sessions,
    copilot: () => ({ credentials: async () => ({ url: "https://copilot.example", headers: { authorization: "Bearer lent" }, at: Date.now() }), forget() {} }),
    fetch: async () => {
      if (!mode.stream) {
        const message = { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 }, output_tokens: 2 } };
        return new Response(JSON.stringify(message), { status: 200, headers: { "content-type": "application/json" } });
      }
      // The stream's end waits on the test: what came before it must already have reached the engine.
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(encoder.encode(start));
          controller.enqueue(encoder.encode(delta.slice(0, 40)));
          controller.enqueue(encoder.encode(delta.slice(40)));
          await new Promise((resolve) => (releaseEnd = resolve));
          controller.enqueue(encoder.encode(stop));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const url = await gateway.start();
  t.after(() => gateway.stop());
  const request = { model: "claude-x", system: [{ type: "text", text: PROMPT_PLACEHOLDER, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] };
  const post = () => fetch(url + "/botkins/c/botkins-copilot/v1/messages", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + gateway.secret, [SESSION_HEADER]: ENGINE_SESSION }, body: JSON.stringify(request) });
  const json = await post();
  assert.equal(json.status, 200);
  assert.equal((await json.json()).usage.cache_creation.ephemeral_1h_input_tokens, 600, "the answer passes on as it came");
  assert.deepEqual(reported, [{ cacheWrite1h: 600, cacheWrite5m: 400 }]);
  mode.stream = true;
  const streamed = await post();
  const reader = streamed.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("message_delta") || !text.endsWith("\n\n")) text += decoder.decode((await reader.read()).value, { stream: true });
  assert.equal(text, start + delta, "the stream reaches the engine before upstream ends it, unchanged");
  assert.deepEqual(reported.at(-1), { cacheWrite1h: 500, cacheWrite5m: 200 }, "reported by message_delta, before the engine reads the end");
  releaseEnd();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value, { stream: true });
  assert.equal(text, start + delta + stop);
  assert.equal(reported.length, 2, "one report per answer");
});

/** A Chat Completions conversation of `count` big file reads. */
function chatWithReads(count, size = 40_000) {
  const messages = [{ role: "system", content: PROMPT }, { role: "user", content: "read them" }];
  for (let i = 0; i < count; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: "c" + i, type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: "/f" + i }) } }] });
    messages.push({ role: "tool", tool_call_id: "c" + i, content: String(i % 10).repeat(size) });
  }
  return { model: "gpt-x", messages };
}

test("Botkins clears stale tool output as Botkins legacy's micro-compaction does, and keeps it cleared so the prefix holds", async (t) => {
  const { send, seen, contexts } = await rig(t);
  contexts.set(BRIDGE, { compaction: { triggerPercent: 50, keepPercent: 20 }, contextWindow: 200_000 });
  await send("/key/openrouter/chat/completions", chatWithReads(16));
  const first = seen.at(-1).body.messages.filter((m) => m.role === "tool");
  const cleared = first.filter((m) => m.content.startsWith(CLEARED_MARKER));
  assert.ok(cleared.length > 0, "old reads past the trigger are cleared");
  // The newest results stay as they were (keepRecentToolResults).
  assert.ok(first.slice(-6).every((m) => !m.content.startsWith(CLEARED_MARKER)));
  assert.match(cleared[0].content, /read output \(\/f0\)/);
  // The next request (one more read, cache warm, under the sweep cooldown) clears the same ones again, and no others.
  await send("/key/openrouter/chat/completions", chatWithReads(17));
  const second = seen.at(-1).body.messages.filter((m) => m.role === "tool");
  assert.deepEqual(second.slice(0, first.length).map((m) => m.content), first.map((m) => m.content));
  assert.equal(second.filter((m) => m.content.startsWith(CLEARED_MARKER)).length, cleared.length);
});

test("after the engine compacts, micro-compaction sweeps again instead of waiting out the old count", async (t) => {
  const { send, seen, contexts } = await rig(t);
  contexts.set(BRIDGE, { compaction: { triggerPercent: 50, keepPercent: 20 }, contextWindow: 200_000 });
  await send("/key/openrouter/chat/completions", chatWithReads(30));
  assert.ok(seen.at(-1).body.messages.some((m) => m.role === "tool" && m.content.startsWith(CLEARED_MARKER)));
  // The engine compacted: a fresh, shorter conversation whose reads are new calls.
  const fresh = chatWithReads(16);
  for (const m of fresh.messages) {
    if (m.tool_calls) m.tool_calls[0].id = "z" + m.tool_calls[0].id;
    if (m.tool_call_id) m.tool_call_id = "z" + m.tool_call_id;
  }
  await send("/key/openrouter/chat/completions", fresh);
  assert.ok(seen.at(-1).body.messages.some((m) => m.role === "tool" && m.content.startsWith(CLEARED_MARKER)), "old reads past the trigger are cleared again");
});

test("micro-compaction on Botkins reads every format and needs a session's state", () => {
  const big = "x".repeat(10_000);
  const state = new BotkinsContexts().state(BRIDGE);
  // An idle gap past the cache's time to live: the cache is cold, so clearing is free.
  state.lastAt = 1;
  const messages = { messages: [{ role: "user", content: "go" }] };
  for (let i = 0; i < 8; i++) {
    messages.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "t" + i, name: "bash", input: { command: "ls " + i } }] });
    messages.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: [{ type: "text", text: big, cache_control: { type: "ephemeral" } }] }] });
  }
  const ping = structuredClone(messages);
  assert.equal(compactBotkinsResults(ping, "messages", state, { now: 10 * 60 * 1000, warming: true }).cleared, 0);
  assert.deepEqual(ping, messages);
  const done = compactBotkinsResults(messages, "messages", state, { now: 10 * 60 * 1000 });
  assert.equal(compactBotkinsResults(ping, "messages", state, { now: 20 * 60 * 1000, warming: true }).reapplied, 2);
  assert.deepEqual(ping, messages);
  assert.equal(done.reason, "cache_cold");
  assert.equal(done.cleared, 2);
  assert.match(messages.messages[2].content[0].content[0].text, /^\[Micro-compacted bash output \(`ls 0`\)/);
  // The cache marker a cleared part had stays on it.
  assert.deepEqual(messages.messages[2].content[0].content[0].cache_control, { type: "ephemeral" });
  const responses = { input: [{ role: "user", content: "go" }] };
  for (let i = 0; i < 8; i++) {
    responses.input.push({ type: "function_call", call_id: "r" + i, name: "grep", arguments: JSON.stringify({ pattern: "p" + i }) });
    responses.input.push({ type: "function_call_output", call_id: "r" + i, output: big });
  }
  const fresh = new BotkinsContexts().state(BRIDGE);
  fresh.lastAt = 1;
  assert.equal(compactBotkinsResults(responses, "responses", fresh, { now: 10 * 60 * 1000 }).cleared, 2);
  assert.match(responses.input[2].output, /^\[Micro-compacted grep output \(pattern "p0"\)/);
  // No session, nothing to remember the sweep by: nothing is cleared.
  const untouched = structuredClone(responses);
  untouched.input[2].output = big;
  assert.equal(compactBotkinsResults(untouched, "responses", null).cleared, 0);
  assert.equal(untouched.input[2].output, big);
});

test("the engine keeps keepPercent of the model's window verbatim when it compacts, as Botkins legacy's keepRecentTokens", () => {
  assert.deepEqual(engineCompaction({ triggerPercent: 70, keepPercent: 20, contextWindow: 200_000 }), { auto: true, buffer: "30%", keep: { tokens: 40_000 } });
  assert.deepEqual(engineCompaction({ triggerPercent: 70, keepPercent: 20 }), { auto: true, buffer: "30%" });
});

test("the engine's one compaction keep is set only when every live chat's keep is the same", () => {
  const small = engineCompaction({ triggerPercent: 70, keepPercent: 20, contextWindow: 100_000 });
  const large = engineCompaction({ triggerPercent: 70, keepPercent: 20, contextWindow: 400_000 });
  assert.deepEqual(sharedCompaction([small, structuredClone(small)]), { auto: true, buffer: "30%", keep: { tokens: 20_000 } });
  // Windows differ: one chat would compact with another's budget, so the engine's default applies.
  assert.deepEqual(sharedCompaction([small, large]), { auto: true, buffer: "30%" });
  assert.deepEqual(sharedCompaction([engineCompaction({ triggerPercent: 70 }), large]), { auto: true, buffer: "30%" });
  assert.equal(sharedCompaction([]), undefined);
});

test("a Botkins session tells the gateway its model's window and compaction, and the engine its keep", async (t) => {
  const contexts = new BotkinsContexts();
  const opened = [];
  const mainEngine = { openSession: async (spec) => (opened.push(spec), { bridgeName: BRIDGE }), releaseSession: async () => {}, deleteSession: async () => {}, sessions: new Map() };
  const provider = new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "botkins", mainEngine, contexts });
  const compaction = { triggerPercent: 50, keepPercent: 20 };
  await provider.openSession({ sessionId: "chat-1", compaction, model: { source: "c", model: "m" }, inference: { providers: [{ name: "c", config: { models: [{ id: "m", contextWindow: 100_000 }] } }] } });
  assert.deepEqual(opened[0].compaction, { ...compaction, contextWindow: 100_000 });
  assert.deepEqual(contexts.get(BRIDGE).settings, { compaction, contextWindow: 100_000 });
});

test("Botkins falls back to Botkins legacy while a Marketplace Pi package is enabled and resumes when disabled", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let active = [{ name: "@garden/pi-rose", version: "1.0.0", path: "/p" }];
  const mainEngine = { openSession: async () => ({ bridgeName: BRIDGE }), releaseSession: async () => {}, deleteSession: async () => {}, sessions: new Map() };
  const provider = new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "botkins", mainEngine, packages: { active: () => active } });
  assert.equal(provider.engineFor(), "legacy");
  assert.equal(provider.engineFor(), "legacy");
  // One warning, not one per session.
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /Botkins legacy harness/);
  active = [];
  assert.equal(provider.engineFor(), "botkins");
  // A sources-only turn gets no packages on Botkins legacy either, but the engine stays one per computer.
  assert.equal(new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "botkins", mainEngine, packages: { active: () => [] } }).engineFor(), "botkins");
});

test("opening a chat with no turn (a prewarm, the / menu) never switches its engine or drops the other engine's session", async (t) => {
  t.mock.method(console, "warn", () => {});
  let active = [{ name: "@garden/pi-rose", version: "1.0.0", path: "/p" }];
  const released = [];
  const mainEngine = { openSession: async () => ({ bridgeName: BRIDGE }), releaseSession: async (id) => void released.push(id), deleteSession: async () => {}, sessions: new Map([["chat-1", { plan: "kept" }]]) };
  const provider = new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "botkins", mainEngine, packages: { active: () => active }, toolsFor: async () => ({ tools: [] }) });
  provider.deleteRemote = async () => {};
  const deleted = [];
  const original = Object.getPrototypeOf(Object.getPrototypeOf(provider)).deleteSession;
  Object.getPrototypeOf(Object.getPrototypeOf(provider)).deleteSession = async function (id) { deleted.push(id); };
  t.after(() => (Object.getPrototypeOf(Object.getPrototypeOf(provider)).deleteSession = original));
  provider.engines.set("chat-1", { engine: "botkins" });
  // A package is on, so a session would run on Botkins legacy; an open with no turn changes nothing.
  const menu = await provider.openSession({ sessionId: "chat-1", established: true, handlers: null });
  await menu.close();
  assert.equal(provider.engines.get("chat-1").engine, "botkins");
  assert.deepEqual([deleted, released], [[], []]);
  // Package off: the next turn uses Botkins again, so its session and plan are still there.
  active = [];
  await provider.openSession({ sessionId: "chat-1", established: true, handlers: {} });
  assert.deepEqual(mainEngine.sessions.get("chat-1"), { plan: "kept" });
  assert.deepEqual(deleted, []);
  // A real turn on the other engine switches, and rebuilds from the transcript as before.
  active = [{ name: "@garden/pi-rose", version: "1.0.0", path: "/p" }];
  await provider.openSession({ sessionId: "chat-1", established: true, handlers: {} }).catch(() => {});
  assert.deepEqual(deleted, ["chat-1"]);
  assert.equal(provider.engines.get("chat-1").engine, "legacy");
});
