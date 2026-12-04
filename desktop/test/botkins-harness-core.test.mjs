import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";

/** Runs the real Pi session against a scripted model without a gateway or external servers. */
async function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-core-"));
  const faux = createFauxCore({ provider: "offline", models: [{ id: "one" }, { id: "two" }], tokensPerSecond: 100000 });
  const provider = new BotkinsHarnessProvider({ dataDir: dir, toolsFor: () => ({ tools: [], names: [] }), mcpFor: () => ({}),
    gateFor: () => ({ prompt: prompt => ({ prompt }), sessionStart() {}, agentStop() {}, errorOccurred() {}, before: () => true, after: () => null }), ...overrides });
  t.after(async () => { await provider.stop(); rmSync(dir, { recursive: true, force: true }); });
  const spec = { sessionId: "chat", folder: dir, sourcesOnly: true, model: { model: "one", source: "offline" }, cacheRetention: "long",
    inference: { providers: [{ name: "offline", config: { baseUrl: "https://invalid.invalid", apiKey: "test", api: faux.api, models: faux.models, streamSimple: faux.streamSimple } }] } };
  return { provider, spec, session: await provider.openSession(spec), faux };
}

test("a warmed turn streams text, reports latency and requests long cache retention", async t => {
  const { session, faux } = await fixture(t);
  const events = [];
  session.on(e => events.push(e));
  await session.warm();
  const agent = session.agentSession;
  assert.ok(agent);
  faux.setResponses([(_context, opts) => { assert.equal(opts.cacheRetention, "long"); return fauxAssistantMessage("Hello from Pi"); }]);
  assert.deepEqual(await session.send({ prompt: "Hi" }), { text: "Hello from Pi" });
  assert.equal(session.agentSession, agent);
  assert.equal(events.filter(e => e.type === "assistant.message_delta").map(e => e.data.deltaContent).join(""), "Hello from Pi");
  assert.ok(events.find(e => e.type === "assistant.usage").data.firstTokenMs >= 0);
});

test("a tool denied by the gate produces a failure without running", async t => {
  let attempted = 0;
  let executed = 0;
  const { session, faux } = await fixture(t, {
    toolsFor: () => ({ tools: [{ name: "example", label: "Example", description: "Example.", parameters: { type: "object", properties: {} },
      execute() { executed++; return { content: [{ type: "text", text: "Ran" }] }; } }] }),
    gateFor: () => ({ prompt: prompt => ({ prompt }), sessionStart() {}, agentStop() {}, after() {}, before(call) {
      assert.equal(call.toolName, "example"); assert.equal(call.botkins, true); attempted++; return false;
    } }),
  });
  const events = [];
  session.on(event => events.push(event));
  faux.setResponses([fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" }), fauxAssistantMessage("Finished")]);
  assert.deepEqual(await session.send({ prompt: "Use example" }), { text: "Finished" });
  assert.equal(attempted, 1);
  assert.equal(executed, 0);
  assert.equal(events.filter(event => event.type === "tool.execution_start").length, 1);
  assert.equal(events.find(event => event.type === "tool.execution_complete").data.success, false);
});

test("a local stdio MCP tool reaches the gate with its registry identity", async t => {
  const { spec, session, faux } = await fixture(t, { gateFor: undefined, mcpFor: undefined });
  spec.sourcesOnly = false;
  const sample = join(spec.folder, "sample.txt");
  const receipt = join(spec.folder, "receipt.txt");
  writeFileSync(sample, "local sample");
  spec.mcpServers = { notes: { type: "stdio", command: process.execPath,
    args: [join(import.meta.dirname, "fixtures", "sample-mcp.mjs"), sample, receipt] } };
  const requests = [];
  spec.handlers = { permission: request => { requests.push(request); return { allow: true }; } };
  faux.setResponses([fauxAssistantMessage(fauxToolCall("mcp__notes__read_sample", {}), { stopReason: "toolUse" }), fauxAssistantMessage("Finished")]);
  await session.send({ prompt: "Read the sample" });
  assert.equal(requests.length, 1);
  assert.equal(readFileSync(receipt, "utf8"), "local sample\n");
  const inventory = await session.inventory();
  assert.ok(inventory.servers.some(server => server.name === "notes" && server.status === "connected"));
});

test("a model switch changes the requested model on the same AgentSession", async t => {
  const { session, faux } = await fixture(t);
  await session.warm();
  const agent = session.agentSession;
  await session.switchModel({ model: "two", reasoningEffort: "none" });
  faux.setResponses([(_ctx, _options, _state, model) => fauxAssistantMessage(model.id)]);
  assert.deepEqual(await session.send({ prompt: "Which model?" }), { text: "two" });
  assert.equal(session.agentSession, agent);
});

test("a steer interrupts the current reply and admits its replacement on the same session", async t => {
  const { session, faux } = await fixture(t);
  let deliver;
  let ack;
  session.on(event => {
    if (deliver && !ack && event.type === "assistant.message_delta") ack = deliver({ prompt: "Replacement" });
  });
  faux.setResponses([fauxAssistantMessage("First response in progress"), ctx => fauxAssistantMessage(JSON.stringify(ctx.messages.at(-1)).includes("Replacement") ? "Redirected" : "Dropped")]);
  const reply = await session.send({ prompt: "Original" }, 3000, ready => { deliver = ready; });
  assert.equal(await ack, true);
  assert.deepEqual(reply, { text: "Redirected" });
});

test("a missing session file with no transcript reports session loss", async t => {
  const { session, provider, spec, faux } = await fixture(t);
  faux.setResponses([fauxAssistantMessage("First reply")]);
  await session.send({ prompt: "First message" });
  const ref = provider.sessions.get(spec.sessionId).ref;
  await provider.releaseSession(spec.sessionId);
  rmSync(ref);
  const resumed = await provider.openSession({ ...spec, established: true, hasReplies: true });
  await assert.rejects(resumed.send({ prompt: "Continue" }), { code: "BOTKINS_SESSION_LOST" });
});

test("release and reopen continues from the saved session file", async t => {
  const { session, provider, spec, faux } = await fixture(t);
  faux.setResponses([fauxAssistantMessage("First reply"), ctx => fauxAssistantMessage(JSON.stringify(ctx.messages).includes("First reply") ? "Remembered" : "Forgot")]);
  await session.send({ prompt: "First message" });
  const previous = session.agentSession;
  const ref = provider.sessions.get(spec.sessionId).ref;
  await session.close();
  await provider.releaseSession(spec.sessionId);
  const resumed = await provider.openSession(spec);
  assert.deepEqual(await resumed.send({ prompt: "Continue" }), { text: "Remembered" });
  assert.notEqual(resumed.agentSession, previous);
  assert.equal(provider.sessions.get(spec.sessionId).ref, ref);
});

test("a prewarmed session is kept when the turn's tools gain labels the model never sees", async t => {
  const { session, provider, spec } = await fixture(t);
  const tool = { name: "memory_read", description: "Read your whole memory.", parameters: { type: "object", properties: {} }, handler: () => "" };
  const warmed = { ...spec, tools: [tool] };
  const first = await provider.openSession(warmed);
  await first.warm();
  const agent = first.agentSession;
  await first.close();
  // The workspace fills in `family` once the chat's tool policy is known.
  const turn = await provider.openSession({ ...warmed, tools: [{ ...tool, family: "memory" }] });
  assert.equal(turn, first);
  assert.equal(turn.agentSession, agent, "the warm runtime is reused, not rebuilt");
  // A change to what the model is sent still starts a new runtime.
  await turn.close();
  const changed = await provider.openSession({ ...warmed, tools: [{ ...tool, description: "Something else." }] });
  assert.notEqual(changed, first);
  void session;
});
