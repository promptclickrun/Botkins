// The Botkins harness's Next engine gets what the Standard engine gives its model requests: the
// image limit, the longer prompt cache, micro-compaction and the compaction keep, and Marketplace
// Pi packages (by running on Standard while one is switched on).
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { TrustedPrompts } from "../desktop/harness/next-scrub.mjs";
import { ResultFilters } from "../desktop/harness/next-results.mjs";
import { NextTimings } from "../desktop/harness/next-timing.mjs";
import { compactNextResults, NextContexts } from "../desktop/harness/next-context.mjs";
import { IMAGE_LEFT_OUT, KEEP_IMAGES, MAX_IMAGES } from "../desktop/providers/pi/extension-shared.mjs";
import { CLEARED_MARKER } from "../desktop/providers/botkins/micro-compaction.mjs";
import { engineCompaction } from "../desktop/providers/botkins/next/config.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { tempDir } from "./fake-copilot.mjs";

const PROMPT = "You are Pip, a careful helper.";
const BRIDGE = "botkins-0123456789abcdef";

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
  const timings = new NextTimings();
  timings.setRetention(BRIDGE, retention);
  const contexts = new NextContexts();
  const relay = { credentials: async () => ({ url: base + "/x", headers: { authorization: "Bearer lent" }, at: Date.now() }), forget() {} };
  const claudeBodies = [];
  const gateway = new Gateway({
    trustedPrompts: trusted,
    resultFilters: results,
    nextTimings: timings,
    nextContexts: contexts,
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
  const url = await gateway.start();
  t.after(() => gateway.stop());
  const send = async (route, body) => {
    const res = await fetch(url + "/next/b/" + BRIDGE + route, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + gateway.secret }, body: JSON.stringify(body) });
    const text = await res.text();
    assert.equal(res.status, 200, text);
  };
  return { send, seen, claudeBodies, contexts };
}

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

test("Next requests carry at most MAX_IMAGES images, left out in cache-safe batches per session (Messages)", async (t) => {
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

test("with the longer cache, Next asks every route that takes it for it, as Pi does on Standard", async (t) => {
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
  // A key provider keeps the default, as on Standard (keyCompat: supportsLongCacheRetention false).
  await send("/key/openrouter/chat/completions", { model: "gpt-x", messages: [{ role: "system", content: PROMPT }, { role: "user", content: "hi" }] });
  assert.equal(seen.at(-1).body.prompt_cache_retention, undefined);
});

test("with the short cache, Next leaves every route's cache as it came", async (t) => {
  const { send, seen, claudeBodies } = await rig(t, { retention: "short" });
  await send("/claude/s/chat-1/v1/messages", { model: "claude-x", system: [{ type: "text", text: PROMPT, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] });
  assert.equal(claudeBodies.at(-1).system[0].cache_control.ttl, undefined);
  await send("/copilot/chat/completions", { model: "gpt-x", messages: [{ role: "system", content: PROMPT }, { role: "user", content: "hi" }] });
  assert.equal(seen.at(-1).body.prompt_cache_retention, undefined);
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

test("Next clears stale tool output as Standard's micro-compaction does, and keeps it cleared so the prefix holds", async (t) => {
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

test("after the engine compacts, Next's micro-compaction sweeps again instead of waiting out the old count", async (t) => {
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

test("micro-compaction on Next reads every format and needs a session's state", () => {
  const big = "x".repeat(10_000);
  const state = new NextContexts().state(BRIDGE);
  // An idle gap past the cache's time to live: the cache is cold, so clearing is free.
  state.lastAt = 1;
  const messages = { messages: [{ role: "user", content: "go" }] };
  for (let i = 0; i < 8; i++) {
    messages.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "t" + i, name: "bash", input: { command: "ls " + i } }] });
    messages.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: [{ type: "text", text: big, cache_control: { type: "ephemeral" } }] }] });
  }
  const done = compactNextResults(messages, "messages", state, { now: 10 * 60 * 1000 });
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
  const fresh = new NextContexts().state(BRIDGE);
  fresh.lastAt = 1;
  assert.equal(compactNextResults(responses, "responses", fresh, { now: 10 * 60 * 1000 }).cleared, 2);
  assert.match(responses.input[2].output, /^\[Micro-compacted grep output \(pattern "p0"\)/);
  // No session, nothing to remember the sweep by: nothing is cleared.
  const untouched = structuredClone(responses);
  untouched.input[2].output = big;
  assert.equal(compactNextResults(untouched, "responses", null).cleared, 0);
  assert.equal(untouched.input[2].output, big);
});

test("the engine keeps keepPercent of the model's window verbatim when it compacts, as Standard's keepRecentTokens", () => {
  assert.deepEqual(engineCompaction({ triggerPercent: 70, keepPercent: 20, contextWindow: 200_000 }), { auto: true, buffer: "30%", keep: { tokens: 40_000 } });
  assert.deepEqual(engineCompaction({ triggerPercent: 70, keepPercent: 20 }), { auto: true, buffer: "30%" });
});

test("a Next session tells the gateway its model's window and compaction, and the engine its keep", async (t) => {
  const contexts = new NextContexts();
  const opened = [];
  const next = { openSession: async (spec) => (opened.push(spec), { bridgeName: BRIDGE }), releaseSession: async () => {}, deleteSession: async () => {}, sessions: new Map() };
  const provider = new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "next", next, contexts });
  const compaction = { triggerPercent: 50, keepPercent: 20 };
  await provider.openSession({ sessionId: "chat-1", compaction, model: { source: "c", model: "m" }, inference: { providers: [{ name: "c", config: { models: [{ id: "m", contextWindow: 100_000 }] } }] } });
  assert.deepEqual(opened[0].compaction, { ...compaction, contextWindow: 100_000 });
  assert.deepEqual(contexts.get(BRIDGE).settings, { compaction, contextWindow: 100_000 });
});

test("with a Marketplace Pi package switched on, the Next choice runs sessions on Standard, and back on Next once it is off", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  let active = [{ name: "@garden/pi-rose", version: "1.0.0", path: "/p" }];
  const next = { openSession: async () => ({ bridgeName: BRIDGE }), releaseSession: async () => {}, deleteSession: async () => {}, sessions: new Map() };
  const provider = new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "next", next, packages: { active: () => active } });
  assert.equal(provider.engineFor(), "standard");
  assert.equal(provider.engineFor(), "standard");
  // One warning, not one per session.
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /Standard engine/);
  active = [];
  assert.equal(provider.engineFor(), "next");
  // A sources-only turn gets no packages on Standard either, but the engine stays one per computer.
  assert.equal(new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "next", next, packages: { active: () => [] } }).engineFor(), "next");
});
