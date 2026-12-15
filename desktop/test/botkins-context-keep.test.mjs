// What the Botkins harness changed in a chat's requests stays changed after Botkins
// restarts: the tool output it cleared, the images it left out and the model meter's lines are
// kept with the chat (harness/botkins-context.mjs), so the start of every request stays the same and
// a cleared chat doesn't grow back.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fitBotkinsRequest, BotkinsContexts } from "../desktop/harness/botkins-context.mjs";
import { CLEARED_MARKER } from "../desktop/providers/botkins/micro-compaction.mjs";
import { IMAGE_LEFT_OUT, MAX_IMAGES } from "../desktop/providers/shared/images.mjs";
import { createServer } from "node:http";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { TrustedPrompts } from "../desktop/harness/botkins-scrub.mjs";
import { ResultFilters } from "../desktop/harness/botkins-results.mjs";
import { BotkinsTimings } from "../desktop/harness/botkins-timing.mjs";
import { BotkinsSessions, PROMPT_PLACEHOLDER, SESSION_HEADER } from "../desktop/harness/botkins-sessions.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { BRIDGE_PREFIX } from "../desktop/providers/opencode/index.mjs";
import { createHash } from "node:crypto";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { tempDir } from "./fake-copilot.mjs";

const BRIDGE = "botkins-0123456789abcdef";
const HOUR = 60 * 60 * 1000;

/** A Chat Completions conversation of `count` reads, each `size` characters. */
function chatWithReads(count, size = 40_000) {
  const messages = [{ role: "system", content: "You are Pip." }, { role: "user", content: "go" }];
  for (let i = 0; i < count; i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: "c" + i, type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: "/f" + i }) } }] });
    messages.push({ role: "tool", tool_call_id: "c" + i, content: String(i % 10).repeat(size) });
  }
  return { model: "gpt-x", messages };
}
/** A Messages conversation with `count` screenshots, each in its own tool result. */
function messagesWithImages(count) {
  const messages = [{ role: "user", content: [{ type: "text", text: "look" }] }];
  for (let i = 0; i < count; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "call-" + i, name: "read", input: { filePath: "/s" + i + ".png" } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "call-" + i, content: [{ type: "text", text: "Image read" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "img" + i } }] }] });
  }
  return { model: "claude-x", system: [{ type: "text", text: "You are Pip." }], messages };
}
const toolTexts = (body) => body.messages.filter((m) => m.role === "tool").map((m) => m.content);
const SETTINGS = { compaction: { triggerPercent: 50, keepPercent: 20 }, contextWindow: 200_000 };

/** One request of a chat through a registry, as the gateway fits it. */
function fit(contexts, body, api = "chat", now = Date.now()) {
  const fitted = fitBotkinsRequest(body, api, contexts.state(BRIDGE), { cacheRetention: "long", now });
  contexts.keep(BRIDGE, fitted.changed);
  return fitted;
}

test("the tool output Botkins cleared stays cleared after a restart, so the request starts as it did", (t) => {
  const dir = tempDir(t);
  const before = new BotkinsContexts({ dir });
  before.set(BRIDGE, SETTINGS);
  const first = chatWithReads(16);
  assert.ok(fit(before, first).cleared > 0, "old reads past the trigger are cleared");
  const cleared = toolTexts(first).filter((text) => text.startsWith(CLEARED_MARKER)).length;

  // Botkins restarts: a new registry on the same folder, and the chat's next request (one more read).
  const after = new BotkinsContexts({ dir });
  after.set(BRIDGE, SETTINGS);
  const second = chatWithReads(17);
  const fitted = fit(after, second);
  assert.equal(fitted.reapplied, cleared, "every result cleared before the restart is cleared again");
  assert.deepEqual(toolTexts(second).slice(0, 16), toolTexts(first), "the request starts byte for byte as the one before the restart");
});

test("the images Botkins left out stay left out after a restart", (t) => {
  const dir = tempDir(t);
  const before = new BotkinsContexts({ dir });
  assert.ok(fit(before, messagesWithImages(MAX_IMAGES + 1), "messages").imagesLeftOut > 0, "past the limit, the oldest images are left out");
  // A few more screenshots: under the limit again, so the same ones stay out and no more.
  const first = messagesWithImages(MAX_IMAGES + 4);
  fit(before, first, "messages");
  const gone = JSON.stringify(first).split(IMAGE_LEFT_OUT).length - 1;

  // After a restart the same conversation is sent the same: counted afresh, more would be left out.
  const after = new BotkinsContexts({ dir });
  const second = messagesWithImages(MAX_IMAGES + 4);
  fit(after, second, "messages");
  assert.equal(JSON.stringify(second).split(IMAGE_LEFT_OUT).length - 1, gone, "the same images are left out");
  assert.deepEqual(second.messages, first.messages);
});

test("a long pause that spans a restart is still a cold cache: stale output is cleared for free", (t) => {
  const dir = tempDir(t);
  const start = 1_800_000_000_000;
  const before = new BotkinsContexts({ dir });
  before.set(BRIDGE, { compaction: { triggerPercent: 90, keepPercent: 20 }, contextWindow: 1_000_000 });
  // Well under the trigger: nothing is cleared while the cache is warm.
  assert.equal(fit(before, chatWithReads(10, 8_000), "chat", start).cleared, 0);
  before.flush();

  const after = new BotkinsContexts({ dir });
  after.set(BRIDGE, { compaction: { triggerPercent: 90, keepPercent: 20 }, contextWindow: 1_000_000 });
  const fitted = fit(after, chatWithReads(10, 8_000), "chat", start + 2 * HOUR);
  assert.equal(fitted.reason, "cache_cold");
  assert.ok(fitted.cleared > 0);
});

test("a deleted chat's kept state goes with it, a one-off session keeps none, and old files are swept", (t) => {
  const dir = tempDir(t);
  const contexts = new BotkinsContexts({ dir });
  contexts.set(BRIDGE, SETTINGS);
  fit(contexts, chatWithReads(16));
  assert.deepEqual(readdirSync(dir), [BRIDGE + ".json"]);
  contexts.delete(BRIDGE);
  assert.deepEqual(readdirSync(dir), []);

  // A helper or a title: its session ends with its turn, and nothing is written for it.
  contexts.set("botkins-temporary0000001", { ...SETTINGS, temporary: true });
  const body = chatWithReads(16);
  const fitted = fitBotkinsRequest(body, "chat", contexts.state("botkins-temporary0000001"), { cacheRetention: "long" });
  contexts.keep("botkins-temporary0000001", fitted.changed);
  contexts.flush();
  assert.deepEqual(readdirSync(dir), []);

  // A chat nobody used for a month: its provider cache is long gone. The next start removes its file.
  contexts.set(BRIDGE, SETTINGS);
  fit(contexts, chatWithReads(16));
  const old = new Date(Date.now() - 40 * 24 * HOUR);
  utimesSync(join(dir, BRIDGE + ".json"), old, old);
  const restarted = new BotkinsContexts({ dir });
  assert.ok(!existsSync(join(dir, BRIDGE + ".json")));
  assert.equal(restarted.state(BRIDGE).cleared.size, 0);
});

test("a name that is no file name is kept in memory only", (t) => {
  const dir = tempDir(t);
  const contexts = new BotkinsContexts({ dir });
  const state = contexts.state("../escape");
  state.cleared.set("c0", "stub");
  contexts.keep("../escape", true);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(contexts.state("../escape").cleared.get("c0"), "stub");
});

test("the model meter's lines stay on their tool results after the session is opened again or Botkins restarts", async (t) => {
  const dir = tempDir(t);
  const data = tempDir(t);
  const spec = {
    sessionId: "meter-chat", established: false, hasReplies: false, temporary: false, folder: "/work", coding: true,
    model: { model: "claude-opus-4-7", source: "botkins-claude" },
    inference: { providers: [{ name: "botkins-claude", config: { name: "Claude", baseUrl: "http://127.0.0.1:9/claude/s/chat-1", api: "anthropic-messages", apiKey: "secret", models: [{ id: "claude-opus-4-7", contextWindow: 200000, maxTokens: 32000 }] } }] },
    approval: "all", instructions: "You are Pip.", context: "", tools: [], mcpServers: {}, history: () => [], handlers: null,
  };
  const turn = () => ({ started: Date.now() - 5000, meterSpec: { on: true, chatApi: 0.1, chatPriced: true }, meter: { requests: 1, input: 1000, cacheRead: 500, cacheWrite: 0, output: 200, apiCost: 0.02, priced: true, startedAt: Date.now() - 5000, context: { current: 1700, limit: 200000 } } });
  const open = async () => {
    const bridge = new ToolBridge();
    t.after(() => bridge.stop());
    const engine = new BotkinsEngine({ dataDir: data, bridge, contexts: new BotkinsContexts({ dir }) });
    return { engine, session: await engine.openSession(spec) };
  };
  const { engine, session: first } = await open();
  first.turn = turn();
  const sent = await first.filterResult({ id: "t1", text: "ok", isLast: true });
  assert.match(sent, /\[meter\] context 1\.7k\/200k/);
  // The session object is let go while idle (15 minutes) and the chat's next turn makes a new one.
  first.turn = null;
  await first.close({ discard: true });
  const again = await engine.openSession(spec);
  assert.equal(await again.filterResult({ id: "t1", text: "ok", isLast: false }), sent, "a new session object sends the line again");
  await again.close({ discard: true });

  // Botkins stops and starts again: a new engine and registry on the same folder, in a later turn.
  await engine.stop();
  const { session: second } = await open();
  second.turn = { ...turn(), meter: { ...turn().meter, requests: 7, input: 90_000 } };
  assert.equal(await second.filterResult({ id: "t1", text: "ok", isLast: false }), sent, "the earlier result carries the line it was sent with");
  // The meter switched off: no new line, and the ones sent stay.
  second.turn = { ...turn(), meterSpec: { on: false } };
  assert.equal(await second.filterResult({ id: "t1", text: "ok", isLast: false }), sent);
  assert.equal(await second.filterResult({ id: "t2", text: "ok", isLast: true }), "ok");
});

test("the gateway keeps what it cleared: a new gateway on the same folder sends the conversation as the old one did", async (t) => {
  const dir = tempDir(t);
  const seen = [];
  const upstream = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      seen.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => (upstream.closeAllConnections(), upstream.close()));
  const base = "http://127.0.0.1:" + upstream.address().port;
  const PROMPT = "You are Pip.";
  /** One run of Botkins: its gateway and registries, with the chat's Botkins session registered. */
  const run = async () => {
    const contexts = new BotkinsContexts({ dir });
    contexts.set(BRIDGE, SETTINGS);
    const trusted = new TrustedPrompts();
    const results = new ResultFilters();
    results.set(BRIDGE, async ({ text }) => text);
    const timings = new BotkinsTimings();
    timings.setRetention(BRIDGE, "long");
    const sessions = new BotkinsSessions();
    sessions.set("ses_1", { bridge: BRIDGE, prompt: PROMPT, routes: new Map([["botkins-openrouter", "/key/openrouter"]]) });
    const gateway = new Gateway({ trustedPrompts: trusted, resultFilters: results, botkinsTimings: timings, botkinsContexts: contexts, botkinsSessions: sessions, keyed: () => ({ baseUrl: base + "/v1", headers: { authorization: "Bearer k" }, secrets: ["k"] }) });
    const url = await gateway.start();
    const send = async (body) => {
      // The engine's config holds the placeholder where the session's prompt goes.
      body.messages[0].content = PROMPT_PLACEHOLDER;
      const res = await fetch(url + "/botkins/c/botkins-openrouter/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + gateway.secret, [SESSION_HEADER]: "ses_1" }, body: JSON.stringify(body) });
      assert.equal(res.status, 200, await res.text());
      return seen.at(-1);
    };
    return { send, stop: () => gateway.stop() };
  };
  const before = await run();
  const first = await before.send(chatWithReads(16));
  assert.ok(toolTexts(first).some((text) => text.startsWith(CLEARED_MARKER)), "old reads past the trigger are cleared");
  await before.stop();
  assert.deepEqual(readdirSync(dir), [BRIDGE + ".json"], "the gateway kept the chat's state as it changed");

  const after = await run();
  t.after(() => after.stop());
  const second = await after.send(chatWithReads(17));
  assert.deepEqual(toolTexts(second).slice(0, 16), toolTexts(first), "the conversation starts byte for byte as before the restart");
});

test("through the provider: a one-off session keeps nothing, and a deleted chat's state stays deleted while its last turn ends", async (t) => {
  const dir = tempDir(t);
  const contexts = new BotkinsContexts({ dir });
  const bridgeOf = (id) => BRIDGE_PREFIX + createHash("sha256").update(id).digest("hex").slice(0, 16);
  // The engine's side of a session, as far as the provider and the registry go.
  const mainEngine = {
    sessions: new Map(),
    openSession: async (spec) => ({ bridgeName: bridgeOf(spec.sessionId) }),
    releaseSession: async () => {},
    // A turn still ending when the chat is deleted: its last tool result and request reach the registry.
    deleteSession: async (id) => {
      contexts.meterLine(bridgeOf(id), "late", () => "[meter] late");
      contexts.keep(bridgeOf(id), true);
    },
  };
  const provider = new BotkinsHarnessProvider({ dataDir: tempDir(t), engine: () => "botkins", mainEngine, contexts });
  // The Botkins legacy harness's host process is no part of this: its copy of a chat is deleted without it.
  provider.deleteRemote = async () => {};
  const spec = (over) => ({ compaction: SETTINGS.compaction, model: { source: "c", model: "m" }, inference: { providers: [{ name: "c", config: { models: [{ id: "m", contextWindow: 200_000 }] } }] }, ...over });
  const request = (id) => {
    const fitted = fitBotkinsRequest(chatWithReads(16), "chat", contexts.state(bridgeOf(id)), { cacheRetention: "long" });
    contexts.keep(bridgeOf(id), fitted.changed);
    return fitted;
  };

  // A helper's session ends with its turn: its requests are fitted, and nothing of it is written.
  await provider.openSession(spec({ sessionId: "helper-1", temporary: true }));
  assert.ok(request("helper-1").cleared > 0);
  contexts.meterLine(bridgeOf("helper-1"), "t1", () => "[meter] one");
  contexts.flush();
  assert.deepEqual(readdirSync(dir), []);

  // A chat's is written, and goes when the chat is deleted, whatever its ending turn still did.
  await provider.openSession(spec({ sessionId: "chat-1" }));
  assert.ok(request("chat-1").cleared > 0);
  assert.deepEqual(readdirSync(dir), [bridgeOf("chat-1") + ".json"]);
  await provider.deleteSession("chat-1");
  contexts.flush();
  assert.deepEqual(readdirSync(dir), []);
});

test("a folder that can't be written is said once, and a folder that went is made again", (t) => {
  const dir = tempDir(t);
  const said = t.mock.method(console, "error", () => {});
  const contexts = new BotkinsContexts({ dir });
  contexts.set(BRIDGE, SETTINGS);
  fit(contexts, chatWithReads(16));
  // The data folder was cleaned up while Botkins ran: the next change makes it again.
  rmSync(dir, { recursive: true, force: true });
  contexts.state(BRIDGE).cleared.set("more", "stub");
  contexts.keep(BRIDGE, true);
  assert.deepEqual(readdirSync(dir), [BRIDGE + ".json"]);
  assert.equal(said.mock.callCount(), 0);
  // A folder that can't be written (here: a file is in its place): said once, and the chat goes on from memory.
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, "not a folder");
  t.after(() => rmSync(dir, { force: true }));
  contexts.keep(BRIDGE, true);
  contexts.keep(BRIDGE, true);
  assert.equal(said.mock.callCount(), 1);
  assert.ok(contexts.state(BRIDGE).cleared.has("more"));
});
