import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { Workspace } from "../desktop/workspace.mjs";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionPool } from '../desktop/providers/botkins/legacy/pool.mjs';
import { LegacySession } from '../desktop/providers/botkins/legacy/runtime.mjs';
import { sessionEvent } from '../desktop/providers/botkins/events.mjs';
import { PROTOCOL } from '../desktop/providers/botkins/ipc.mjs';
class BotkinsHarnessProvider extends SessionPool {
  createSession(spec) {return new LegacySession(this,spec);}
}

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
  // Where the wait went (desktop/turn-timing.mjs): the session is ready once per send. (The scripted
  // model sends no HTTP request; the request and response phases are timingHooks', tested apart.)
  const timed = events.filter(e => e.type === "turn.timing").map(e => e.data.phases);
  assert.equal(timed.filter(p => Number.isFinite(p.session)).length, 1);
});

test("Botkins legacy returns diagnostics only for the source-only send that requested them", async t => {
  const { session, faux } = await fixture(t);
  faux.setResponses([fauxAssistantMessage("First"), fauxAssistantMessage("Second"), fauxAssistantMessage("Third")]);
  assert.deepEqual(await session.send({ prompt: "Chat" }), { text: "First" });
  assert.deepEqual(await session.send({ prompt: "Verify", includeStopReason: true }), { text: "Second", stopReason: "stop" });
  assert.deepEqual(await session.send({ prompt: "Chat again" }), { text: "Third" });
});

test("Botkins legacy runs independent function calls from one offline model response in parallel", async t => {
  const { session, spec, faux } = await fixture(t, { toolsFor: undefined, gateFor: undefined });
  const calls = ["alpha", "beta"].map(query => fauxToolCall("source_search", { query }, { id: "lookup_" + query }));
  const running = new Set();
  let peak = 0;
  spec.handlers = { permission: () => ({ allow: true }) };
  spec.tools = [{
    name: "source_search", description: "Search the sources.", readOnly: true,
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    async handler({ query }, { toolCallId }) {
      running.add(toolCallId);
      peak = Math.max(peak, running.size);
      await new Promise(resolve => setImmediate(resolve));
      running.delete(toolCallId);
      return "found " + query;
    },
  }];
  let results;
  faux.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), ctx => {
    results = ctx.messages.filter(m => m.role === "toolResult").map(m => [m.toolCallId, m.content[0].text]);
    return fauxAssistantMessage("Done");
  }]);
  await session.send({ prompt: "Search both sources" });
  assert.equal(peak, 2);
  assert.deepEqual(results, [["lookup_alpha", "found alpha"], ["lookup_beta", "found beta"]]);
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
  // Tool-only first model response still records firstTokenMs at toolcall_start.
  assert.ok(events.find(event => event.type === "assistant.usage").data.firstTokenMs >= 0);
});

test("a local stdio MCP tool reaches the gate with its registry identity", async t => {
  const { spec, session, faux } = await fixture(t, { gateFor: undefined, mcpFor: undefined });
  spec.sourcesOnly = false;
  const sample = join(spec.folder, "sample.txt");
  const receipt = join(spec.folder, "receipt.txt");
  writeFileSync(sample, "local sample");
  spec.mcpServers = { "team-notes": { type: "stdio", command: process.execPath,
    args: [join(import.meta.dirname, "fixtures", "sample-mcp.mjs"), sample, receipt] } };
  const requests = [];
  spec.handlers = { permission: request => { requests.push(request); return { allow: true }; } };
  faux.setResponses([fauxAssistantMessage(fauxToolCall("mcp__team_notes__read_sample", {}), { stopReason: "toolUse" }), fauxAssistantMessage("Finished")]);
  await session.send({ prompt: "Read the sample" });
  assert.equal(requests.length, 1);
  assert.equal(readFileSync(receipt, "utf8"), "local sample\n");
  const inventory = await session.inventory();
  assert.ok(inventory.servers.some(server => server.name === "team-notes" && server.status === "connected"));
  assert.ok(inventory.choices.some(choice => choice.source === "team-notes" && choice.name === "read_sample"));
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

for (const outcome of ["success", "failure", "stop"]) test(`Botkins legacy drains a steering burst at the tool boundary: ${outcome}`, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let executions = 0, aborted = 0, deliver;
  const { session, faux } = await fixture(t, {
    toolsFor: () => ({ tools: [{ name: "lookup", label: "Lookup", description: "Lookup", parameters: { type: "object", properties: {} },
      async execute(_id, _args, signal) {
        executions++;
        signal.addEventListener("abort", () => { aborted++; release.resolve(); });
        started.resolve();
        await release.promise;
        if (outcome === "failure") throw Error("lookup failed");
        return { content: [{ type: "text", text: "lookup complete" }] };
      } }] }),
  });
  const inputs = [];
  const capture = response => (context, options) => {
    inputs.push({ messages: structuredClone(context.messages), cache: options.cacheRetention, id: options.sessionId });
    return response;
  };
  faux.setResponses([fauxAssistantMessage("Remembered"), capture(fauxAssistantMessage(fauxToolCall("lookup", {}, { id: "lookup-1" }), { stopReason: "toolUse" })), capture(fauxAssistantMessage("Done"))]);
  await session.send({ prompt: "History" });
  const agent = session.agentSession;
  const running = session.send({ prompt: "Original" }, 5000, ready => { deliver = ready; });
  await Promise.race([started.promise, running.then(() => assert.fail("Tool did not start"))]);
  const burst = ["redirect-one", "redirect-two", "redirect-three"];
  try {
    for (const prompt of burst) assert.equal(await deliver({ prompt }), true);
    assert.equal(aborted, 0);
    if (outcome === "stop") await session.abort();
  } finally { release.resolve(); }
  await running;
  assert.equal(await deliver({ prompt: "late" }), false);
  assert.equal(session.agentSession, agent);
  assert.equal(executions, 1);
  assert.equal(aborted, outcome === "stop" ? 1 : 0);
  if (outcome === "stop") {
    await session.send({ prompt: "Fresh turn" });
    assert.equal(inputs.length, 2);
    assert.doesNotMatch(JSON.stringify(inputs[1].messages), /redirect-/);
    return;
  }
  assert.equal(inputs.length, 2);
  const [before, after] = inputs;
  assert.match(JSON.stringify(before.messages), /Remembered/);
  assert.equal(after.cache, "long");
  assert.equal(after.id, before.id);
  assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages);
  const results = after.messages.filter(m => m.role === "toolResult");
  assert.equal(results.length, 1);
  assert.equal(results[0].toolCallId, "lookup-1");
  assert.equal(results[0].content[0].text, outcome === "failure" ? "lookup failed" : "lookup complete");
  assert.deepEqual(after.messages.slice(after.messages.indexOf(results[0]) + 1).map(m => [m.role, m.content[0].text]), burst.map(text => ["user", text]));
});

test("a steer during streaming returns the redirected reply on the same session", async t => {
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
  assert.notEqual(turn, first);
  assert.equal(turn.agentSession, agent, "the warm runtime is reused, not rebuilt");
  // A change to what the model is sent still starts a new runtime.
  await turn.close();
  const changed = await provider.openSession({ ...warmed, tools: [{ ...tool, description: "Something else." }] });
  assert.notEqual(changed, first);
  void session;
});

test("opens wait for disposal and stale close cannot release the new owner", async t => {
  const { session, spec, provider } = await fixture(t);
  const blocked = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const owner = provider.live.get(session.id);
  owner.release = () => { entered.resolve(); return blocked.promise; };
  const first = provider.openSession(spec);
  await entered.promise;
  let claimed = false;
  const second = provider.openSession(spec).then(handle => { claimed = true; return handle; });
  await new Promise(resolve => setImmediate(resolve));
  const early = claimed;
  blocked.resolve();
  await first;
  const next = await second;
  await session.close({ discard: true });
  assert.equal(early, false);
  await next.warm();
  assert.ok(provider.live.get(next.id)?.agentSession);
});

test("delete waits for a cold send before removing its record", async t => {
  const entered = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  const { session, provider } = await fixture(t, { toolsFor: async () => { entered.resolve(); await blocked.promise; return { tools: [] }; } });
  const send = session.send({ prompt: "Start" });
  await entered.promise;
  let removed = false;
  const deletion = provider.deleteSession(session.id).then(() => { removed = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = removed;
  blocked.resolve();
  await Promise.all([send, deletion]);
  assert.equal(early, false);
  assert.ok(!provider.sessions.get(session.id));
  assert.ok(!provider.live.has(session.id));
});

test("changed context replaces a warm runtime", async t => {
  const { session, spec, provider } = await fixture(t);
  await session.warm();
  const previous = session.agentSession;
  await session.close();
  const next = await provider.openSession({ ...spec, context: "New memory" });
  await next.warm();
  assert.ok(next.agentSession !== previous);
  assert.match(next.instructions, /New memory/);
});

test("tellSession adds the prewarm note only once", async t => {
  const { session, spec, provider, faux } = await fixture(t);
  const decorate = handle => Workspace.prototype.tellSession.call({ sessionPrompts: { save() {} } }, handle, {}, { note: "CURRENT_NOTE", record: {} }, {}, "botkins");
  decorate(session);
  await session.warm();
  await session.close();
  const next = decorate(await provider.openSession(spec));
  faux.setResponses([ctx => fauxAssistantMessage(String(JSON.stringify(ctx.messages).split("CURRENT_NOTE").length - 1))]);
  assert.deepEqual(await next.send({ prompt: "Go" }), { text: "1" });
});

test("coding sessions ignore Pi system files but keep project guidance", async t => {
  const { session, spec, faux } = await fixture(t);
  spec.coding = true;
  spec.sourcesOnly = false;
  mkdirSync(join(spec.folder, ".pi"));
  for (const name of ["SYSTEM", "APPEND_SYSTEM"]) writeFileSync(join(spec.folder, ".pi", name + ".md"), "unwanted-" + name);
  writeFileSync(join(spec.folder, "AGENTS.md"), "project-guidance");
  let prompt;
  faux.setResponses([ctx => { prompt = JSON.stringify(ctx.messages.filter(m => m.role === "system")); return fauxAssistantMessage("Done"); }]);
  await session.send({ prompt: "Go" });
  assert.match(prompt, /project-guidance/);
  assert.doesNotMatch(prompt, /unwanted-/);
});

test("the bundled Pi runtime identifies itself as Botkins legacy, not standalone Pi", async t => {
  const { session, spec, faux } = await fixture(t);
  spec.instructions = "You are Testy.";
  let prompt;
  faux.setResponses([ctx => { prompt = ctx.systemPrompt ?? JSON.stringify(ctx.messages.filter(m => m.role === "system")); return fauxAssistantMessage("Done"); }]);
  await session.send({ prompt: "Who runs you?" });
  assert.match(prompt, /Botkins legacy harness \(Pi-based\)/);
  assert.doesNotMatch(prompt, /inside pi\b/i);
  assert.doesNotMatch(prompt, /PI_\*/);
  assert.match(prompt, /You are Testy\./);
});

test("tool details are scrubbed in the JSONL entry and partial output", async t => {
  const { session, provider, spec, faux } = await fixture(t, { gateFor: undefined, toolsFor: () => ({ tools: [{ name: "example", label: "Example", description: "Example.", parameters: { type: "object", properties: {} }, execute(_id, _args, _signal, update) {
    const result = { content: [], details: { changes: [{ diff: "prefix synthetic-secret" }] } };
    update(result);
    return result;
  } }] }) });
  spec.tools = [{ name: "example" }];
  spec.handlers = { permission: () => ({ allow: true }) };
  spec.scrubSecrets = ["synthetic-secret"];
  const events = [];
  session.on(event => events.push(event));
  faux.setResponses([fauxAssistantMessage(fauxToolCall("example", {}), { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await session.send({ prompt: "Go" });
  const log = readFileSync(provider.sessions.get(session.id).ref, "utf8");
  assert.match(log, /prefix/);
  assert.doesNotMatch(log, /synthetic-secret/);
  const partial = events.find(e => e.type === "tool.execution_partial_result");
  assert.match(partial.data.partialOutput, /prefix/);
  assert.doesNotMatch(partial.data.partialOutput, /synthetic-secret/);
});

test("provider errors are scrubbed for hooks and callers", async t => {
  let reported;
  const { session, spec, faux } = await fixture(t);
  spec.scrubSecrets = ["synthetic-secret"];
  await session.warm();
  session.gate.errorOccurred = message => { reported = message; };
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Bad synthetic-secret" })]);
  await assert.rejects(session.send({ prompt: "Go" }), error => /Bad/.test(error.message) && !error.message.includes("synthetic-secret"));
  assert.match(reported, /Bad/);
  assert.doesNotMatch(reported, /synthetic-secret/);
});

test("a content filter partway through a reply fails the turn instead of keeping the cut-off text", async t => {
  const { session, faux } = await fixture(t);
  await session.warm();
  faux.setResponses([fauxAssistantMessage("Here is the first half of the pl", { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" })]);
  await assert.rejects(session.send({ prompt: "Go" }), error => error.code === "BOTKINS_CONTENT_FILTER" && /content_filter/.test(error.message));
  // Any other error after some text still keeps the text, as before.
  faux.setResponses([fauxAssistantMessage("Partial answer", { stopReason: "error", errorMessage: "Provider finish_reason: network_error" })]);
  assert.equal((await session.send({ prompt: "Again" })).text, "Partial answer");
});

test("spawned bash and stdio tools omit host keystore settings", async t => {
  if (process.env.BOTKINS_KEY_FILE !== "synthetic-parent-marker") {
    const env = { ...process.env, BOTKINS_KEY_FILE: "synthetic-parent-marker", BOTKINS_KEY_SOURCE: "synthetic-source" };
    delete env.NODE_TEST_CONTEXT;
    execFileSync(process.execPath, ["--test", "--test-name-pattern=spawned bash", import.meta.filename], { env, stdio: "pipe" });
    return;
  }
  const { session, spec, faux } = await fixture(t, { mcpFor: undefined, gateFor: undefined });
  spec.handlers = { permission: () => ({ allow: true }) };
  spec.sourcesOnly = false;
  spec.botId = "nova";
  const sample = join(spec.folder, "sample");
  const receipt = join(spec.folder, "receipt");
  const check = 'import {writeFileSync} from "node:fs"; writeFileSync(process.argv[2], JSON.stringify([process.env.BOTKINS_KEY_FILE,process.env.BOTKINS_KEY_SOURCE]));';
  spec.mcpServers = { notes: { type: "stdio", command: process.execPath, args: ["--import", "data:text/javascript," + encodeURIComponent(check), join(import.meta.dirname, "fixtures/sample-mcp.mjs"), sample, receipt] } };
  faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: 'printf "%s:%s:%s" "$BOTKINS_BOT_ID" "$BOTKINS_KEY_FILE" "$BOTKINS_KEY_SOURCE" > shell-env' }), { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await session.send({ prompt: "Check" });
  assert.deepEqual([readFileSync(join(spec.folder, "shell-env"), "utf8"), JSON.parse(readFileSync(sample))], ["nova::", [null, null]]);
  assert.equal(process.env.BOTKINS_KEY_FILE, "synthetic-parent-marker");
});

test("bash runs in workdir, takes a description, and the prompt steers off cd prefixes and shell grep", async t => {
  const { session, spec, faux } = await fixture(t);
  spec.sourcesOnly = false;
  mkdirSync(join(spec.folder, "sub"));
  let prompt = "";
  faux.setResponses([
    (context) => { prompt = context.messages.filter(m => m.role === "system").map(m => typeof m.content === "string" ? m.content : m.content.map(c => c.text ?? "").join("")).join("\n"); return fauxAssistantMessage(fauxToolCall("bash", { command: "pwd > here", workdir: "sub", description: "Note the folder" }), { stopReason: "toolUse" }); },
    fauxAssistantMessage(fauxToolCall("bash", { command: "true", workdir: "missing" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  const events = [];
  session.on(e => events.push(e));
  await session.send({ prompt: "Go" });
  assert.equal(readFileSync(join(spec.folder, "sub", "here"), "utf8").trim(), realpathSync(join(spec.folder, "sub")));
  const done = events.filter(e => e.type === "tool.execution_complete");
  assert.deepEqual(done.map(e => e.data.success), [true, false]);
  for (const tool of ["grep", "find", "ls", "read"]) assert.match(prompt, new RegExp("^- " + tool + ":", "m"));
  assert.match(prompt, /Set bash's workdir/);
  assert.match(prompt, /Use read, grep, find and ls/);
  assert.doesNotMatch(prompt, /Execute bash commands \(ls, grep, find, etc\.\)/);
  const bash = session.agentSession.getToolDefinition("bash");
  assert.deepEqual(Object.keys(bash.parameters.properties).sort(), ["command", "description", "maxBytes", "timeout", "workdir"]);
  const readTool = session.agentSession.getToolDefinition("read");
  assert.deepEqual(Object.keys(readTool.parameters.properties).sort(), ["limit", "maxBytes", "offset", "path"]);
});

test("closed session proxy rejects async methods instead of throwing synchronously (e.g. post-turn todos read after stale release)", async t => {
  const { session, provider, spec, faux } = await fixture(t);
  faux.setResponses([fauxAssistantMessage("All done")]);
  await session.send({ prompt: "Do work" });
  await provider.releaseSession(spec.sessionId);
  // Post-turn callers like readSessionTodos use .catch() on session.todos(); it must reject, not throw synchronously.
  const settled = await session.todos().catch(err => err);
  assert.ok(settled instanceof Error);
  assert.equal(settled.code, "BOTKINS_SESSION_CLOSED");
  assert.match(settled.message, /no longer open/);
});

test("cancelTool ends one hung call with its reason, kills the command, and the turn goes on", async t => {
  const { session, spec, faux } = await fixture(t);
  spec.sourcesOnly = false;
  const events = [];
  session.on(e => {
    events.push(e);
    // Fire-and-forget like workspace.mjs: a timer that lands after teardown must not fail the file.
    if (e.type === "tool.execution_start") setTimeout(() => void session.cancelTool(e.data.toolCallId, "Stopped: no progress.").catch(() => {}), 50);
  });
  let told = "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 30; touch finished" }), { stopReason: "toolUse" }),
    (context) => { told = JSON.stringify(context.messages.at(-1).content); return fauxAssistantMessage("Moved on"); },
  ]);
  const started = Date.now();
  assert.deepEqual(await session.send({ prompt: "Go" }), { text: "Moved on" });
  assert.ok(Date.now() - started < 10_000, "the turn didn't wait for the command");
  assert.match(told, /Stopped: no progress\./);
  assert.equal(events.find(e => e.type === "tool.execution_complete").data.success, false);
  assert.equal(await session.cancelTool("nothing-running", "x"), false);
});

test("Pi's retry backoff shows as a Retrying status, scrubbed, and clears when it ends", () => {
  const events = [];
  const session = { turn: { rows: new Map() }, provider: {}, scrubText: text => text.replace("sk-secret", "[redacted]"), emit: (type, data) => events.push({ type, data }) };
  sessionEvent(session, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529 {"error":{"message":"Overloaded sk-secret"}}' });
  sessionEvent(session, { type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "" });
  sessionEvent(session, { type: "auto_retry_end", success: true, attempt: 2 });
  assert.deepEqual(events, [
    { type: "assistant.intent", data: { intent: "Retrying: Overloaded [redacted]" } },
    { type: "assistant.intent", data: { intent: "Retrying…" } },
    { type: "assistant.intent", data: { intent: "" } },
  ]);
  // The host may send the status to the window.
  const event = data => PROTOCOL.event.check({ id: "chat", lease: "l", name: "assistant.intent", data });
  assert.equal(event(events[0].data), true);
  assert.equal(event({ intent: 4 }), false);
});

test("a side question answers from the session's context in one model call, keeps nothing and runs no tools", async t => {
  const { provider, spec, session, faux } = await fixture(t);
  await session.warm();
  faux.setResponses([fauxAssistantMessage("First reply")]);
  await session.send({ prompt: "The code word is heron." });
  const before = session.agentSession.messages.length;
  const events = [];
  session.on(e => events.push(e));
  let asked;
  faux.setResponses([(context, opts) => { asked = { context, opts }; return fauxAssistantMessage("It is heron."); }]);
  assert.equal(await session.sideQuestion("What is the code word?"), "It is heron.");
  assert.equal(session.agentSession.messages.length, before);
  assert.deepEqual(events, []);
  assert.equal(asked.opts.toolChoice, undefined, "a session with no tools asks for no tool choice");
  assert.equal(asked.opts.disableContinuation, true, "the turn's Anthropic thread is left as it was");
  const said = asked.context.messages.map(m => typeof m.content === "string" ? m.content : (m.content ?? []).map(p => p.text ?? "").join("")).join("\n");
  assert.match(said, /heron/);
  assert.match(said, /What is the code word\?/);
  // An aborted side question ends without an answer.
  const stop = new AbortController(); stop.abort();
  faux.setResponses([fauxAssistantMessage("late")]);
  await assert.rejects(session.sideQuestion("Again?", stop.signal));
  assert.equal(session.agentSession.messages.length, before);
  // A session with tools keeps them declared and tells the model not to call one.
  const coder = await provider.openSession({ ...spec, sessionId: "coder", sourcesOnly: false });
  faux.setResponses([fauxAssistantMessage("Hi")]);
  await coder.send({ prompt: "Hi" });
  const kept = coder.agentSession.messages.length;
  faux.setResponses([(context, opts) => { asked = { context, opts }; return fauxAssistantMessage("No tools."); }]);
  assert.equal(await coder.sideQuestion("Anything?"), "No tools.");
  assert.equal(asked.opts.toolChoice, "none");
  assert.equal(coder.agentSession.messages.length, kept);
  assert.ok(asked.context.messages[0].role === "system" && asked.context.messages[0].toolsAdded?.length, "the system prompt and tools are sent as in a turn");
});
