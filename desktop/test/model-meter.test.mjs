// The model meter (desktop/providers/botkins/capabilities/meter.capability.mjs): a line about the turn
// at the end of the newest tool result the model is sent, after each tool round. Run against a real
// Pi session with a scripted model (as botkins-harness-core.test.mjs), reading what each request held.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionPool } from "../desktop/providers/botkins/host/pool.mjs";
import { BotkinsHarnessSession } from "../desktop/providers/botkins/host/runtime.mjs";
import { meterLine, meterOn, withMeter } from "../desktop/providers/botkins/capabilities/meter.capability.mjs";
import { shipped } from "../desktop/providers/botkins/capabilities/index.mjs";

class Provider extends SessionPool {
  createSession(spec) {
    return new BotkinsHarnessSession(this, spec);
  }
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-meter-"));
  // A model the price table knows, so the line has an API price.
  const faux = createFauxCore({ provider: "offline", models: [{ id: "claude-opus-5-5", contextWindow: 200_000 }], tokensPerSecond: 100000 });
  const tool = { name: "example", label: "Example", description: "Example.", parameters: { type: "object", properties: {} }, execute: () => ({ content: [{ type: "text", text: "Ran" }] }) };
  const provider = new Provider({ dataDir: dir, toolsFor: () => ({ tools: [tool] }), mcpFor: () => ({}),
    gateFor: () => ({ prompt: (prompt) => ({ prompt }), sessionStart() {}, agentStop() {}, errorOccurred() {}, before: () => true, after: () => null }) });
  t.after(async () => {
    await provider.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const spec = { sessionId: "chat", folder: dir, sourcesOnly: true, model: { model: "claude-opus-5-5", source: "offline" },
    inference: { providers: [{ name: "offline", config: { baseUrl: "https://invalid.invalid", apiKey: "test", api: faux.api, models: faux.models, streamSimple: faux.streamSimple } }] } };
  return { dir, faux, provider, spec, session: await provider.openSession(spec) };
}

/** Each request's tool results, as the model saw them. */
const seenResults = (contexts) => contexts.map((context) => context.messages.filter((m) => m.role === "toolResult").map((m) => m.content.map((c) => c.text ?? "").join("")));

test("the meter is a shipped capability", () => {
  assert.ok(shipped.includes("meter"));
});

test("on: the line goes at the end of the newest tool result only, and earlier requests stay byte-identical", async (t) => {
  const { faux, session, dir } = await fixture(t);
  const contexts = [];
  const record = (reply) => (context) => (contexts.push(structuredClone(context)), reply);
  faux.setResponses([
    record(fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })),
    record(fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })),
    record(fauxAssistantMessage("Done")),
  ]);
  const events = [];
  session.on((event) => events.push(event));
  assert.deepEqual(await session.send({ prompt: "Use example twice", meter: { on: true, chatApi: 1.5, chatPriced: true } }), { text: "Done" });
  const results = seenResults(contexts);
  // First request: no tool round yet, no meter.
  assert.deepEqual(results[0], []);
  // Second: one tool result, with the line at its end.
  assert.equal(results[1].length, 1);
  assert.match(results[1][0], /^Ran\n\n\[meter\] context .+ · turn 1 request · .+ in \(\d+% cached\) · .+ out · \$[\d.]+ API · chat \$1\.5\d · \d+s$/);
  // Third: the first result is sent exactly as before (the cache prefix holds); only the newest gets a new line.
  assert.equal(results[2].length, 2);
  assert.equal(results[2][0], results[1][0]);
  assert.match(results[2][1], /^Ran\n\n\[meter\] .* · turn 2 requests · /);
  // The person never sees it: not in any event the workspace gets, nor in the session's own file.
  assert.ok(!JSON.stringify(events).includes("[meter]"));
  const files = readdirSync(join(dir, "sessions"), { recursive: true }).filter((name) => String(name).endsWith(".jsonl"));
  assert.ok(files.length > 0);
  for (const file of files) assert.ok(!readFileSync(join(dir, "sessions", String(file)), "utf8").includes("[meter]"));
});

test("off: nothing is added", async (t) => {
  const { faux, session } = await fixture(t);
  const contexts = [];
  faux.setResponses([
    (context) => (contexts.push(structuredClone(context)), fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })),
    (context) => (contexts.push(structuredClone(context)), fauxAssistantMessage("Done")),
  ]);
  await session.send({ prompt: "Use example", meter: { on: false } });
  assert.deepEqual(seenResults(contexts)[1], ["Ran"]);
  // And a turn with no meter at all (another caller) is the same.
  contexts.length = 0;
  faux.setResponses([
    (context) => (contexts.push(structuredClone(context)), fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })),
    (context) => (contexts.push(structuredClone(context)), fauxAssistantMessage("Done")),
  ]);
  await session.send({ prompt: "Again" });
  assert.ok(seenResults(contexts)[1].every((text) => text === "Ran"));
});

test("a line once sent is sent again in later turns, so the prefix stays the same", async (t) => {
  const { faux, session } = await fixture(t);
  const contexts = [];
  const record = (reply) => (context) => (contexts.push(structuredClone(context)), reply);
  faux.setResponses([record(fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })), record(fauxAssistantMessage("Done"))]);
  await session.send({ prompt: "First", meter: { on: true, chatApi: 0, chatPriced: true } });
  const first = seenResults(contexts)[1][0];
  contexts.length = 0;
  // The next turn has the meter off: the old line is still sent, unchanged, and no new one is made.
  faux.setResponses([record(fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })), record(fauxAssistantMessage("Done"))]);
  await session.send({ prompt: "Second", meter: { on: false } });
  const later = seenResults(contexts);
  assert.equal(later[0][0], first);
  assert.deepEqual(later[1], [first, "Ran"]);
});

test("a line once sent is sent again after the idle session was let go, and after the chat is deleted nothing of it is left", async (t) => {
  const { faux, session, provider, spec, dir } = await fixture(t);
  const contexts = [];
  const record = (reply) => (context) => (contexts.push(structuredClone(context)), reply);
  faux.setResponses([record(fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })), record(fauxAssistantMessage("Done"))]);
  await session.send({ prompt: "First", meter: { on: true, chatApi: 0, chatPriced: true } });
  const first = seenResults(contexts)[1][0];
  assert.match(first, /\[meter\]/);
  await session.close();
  // Fifteen idle minutes later the pool lets the session go; the chat's next turn opens a new one from its file.
  await provider.releaseSession("chat");
  const again = await provider.openSession({ ...spec, established: true, hasReplies: true });
  assert.notEqual(again, session);
  contexts.length = 0;
  faux.setResponses([record(fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" })), record(fauxAssistantMessage("Done"))]);
  await again.send({ prompt: "Second", meter: { on: false } });
  const later = seenResults(contexts);
  assert.equal(later[0][0], first, "the first request of the new session starts as the last one of the old did");
  assert.deepEqual(later[1], [first, "Ran"]);
  // The lines are kept beside the session's file, never in it, and go with the chat.
  const files = () => readdirSync(join(dir, "sessions"), { recursive: true }).map(String);
  assert.ok(files().some((name) => name.endsWith(".meter.json")));
  for (const file of files().filter((name) => name.endsWith(".jsonl"))) assert.ok(!readFileSync(join(dir, "sessions", file), "utf8").includes("[meter]"));
  await again.close();
  await provider.deleteSession("chat");
  assert.deepEqual(files().filter((name) => name.endsWith(".meter.json")), []);
});

test("the line's words, and when auto is on", () => {
  const turn = { requests: 4, input: 6_400, cacheRead: 74_000, cacheWrite: 0, output: 2_000, apiCost: 0.08, priced: true, startedAt: 0, context: { current: 76_000, limit: 200_000 } };
  assert.equal(meterLine({ turn, chat: { apiCost: 1.86, priced: true }, now: 72_000 }), "[meter] context 76k/200k (38%) · turn 4 requests · 80.4k in (92% cached) · 2.0k out · $0.08 API · chat $1.94 · 1m12s");
  assert.match(meterLine({ turn: { ...turn, priced: false }, chat: { apiCost: 1, priced: true }, now: 5000 }), / · – API · 5s$/);
  assert.equal(meterOn("auto", { efforts: ["low", "high", "xhigh"] }), true);
  assert.equal(meterOn("auto", { efforts: ["low", "max"] }), true);
  assert.equal(meterOn("auto", { frontier: true, efforts: [] }), true);
  assert.equal(meterOn("auto", { efforts: ["low", "high"] }), false);
  assert.equal(meterOn("auto", null), false);
  assert.equal(meterOn("on", null), true);
  assert.equal(meterOn("off", { efforts: ["max"] }), false);
});

test("withMeter never changes the messages it is given", () => {
  const messages = [{ role: "user", content: "hi" }, { role: "toolResult", toolCallId: "a", content: [{ type: "text", text: "out" }] }];
  const before = structuredClone(messages);
  const lines = new Map();
  const out = withMeter(messages, lines, "[meter] x");
  assert.deepEqual(messages, before);
  assert.equal(out[1].content[0].text, "out\n\n[meter] x");
  // A result with a picture last gets its own text part.
  const pic = [{ role: "toolResult", toolCallId: "b", content: [{ type: "image", data: "", mimeType: "image/png" }] }];
  assert.deepEqual(withMeter(pic, new Map(), "[meter] y")[0].content.at(-1), { type: "text", text: "[meter] y" });
  // A newest message that is not a tool result gets nothing.
  assert.equal(withMeter([{ role: "user", content: "hi" }], new Map(), "[meter] z"), null);
});
