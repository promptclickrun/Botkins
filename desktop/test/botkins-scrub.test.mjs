// Live Botkins sessions take their prompts from Botkins. Legacy requests are checked
// against the pinned v2.3.2 engine fixtures below.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { INJECTED, SCRUB_VERSION, TrustedPrompts, UntrustedPrompt, scrubBotkinsRequest, scrubSystemText } from "../desktop/harness/botkins-scrub.mjs";
import { BotkinsSessions, PROMPT_PLACEHOLDER, SESSION_HEADER } from "../desktop/harness/botkins-sessions.mjs";
import { ENGINE } from "../desktop/providers/botkins/default/install.mjs";
import { connectionUrl } from "../desktop/providers/botkins/default/config.mjs";

const BOTKINS = "You are an AI agent running inside the Botkins harness inside the Botkins Agent app.\n\nYou are Pip.";
const IDENTITY = "# Your Model\n- Name: Claude Opus\n- Provider ID: botkins-claude--3f9a\n- Model ID: claude-opus-4-7";
const ENV =
  "Today's date: Tue Dec 08 2026\n\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /work\n  Workspace root folder: /work\n  Is directory a git repo: yes\n  Platform: linux\n  Prefer /tmp/opencode over generic system temporary directories such as /tmp; it is pre-created and approved for external access.\n</env>";
const WORKTREE =
  "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session_move` and make the worktree the session's working directory.";
const DATE_UPDATE = "Today's date is now: Wed Dec 09 2026";
const JOINED = [BOTKINS, IDENTITY, ENV, WORKTREE].join("\n");
const ENGINE_TOOL = { type: "function", function: { name: "opencode_worktree_remove", description: "Remove a worktree.", parameters: { type: "object" } } };
const SHELL = { type: "function", function: { name: "shell", description: "Run a command.", parameters: { type: "object" } } };
const NO_ENGINE = (value) => assert.doesNotMatch(JSON.stringify(value), /opencode/i);

const trusted = () => {
  const registry = new TrustedPrompts();
  registry.set("agent", BOTKINS);
  return registry;
};
const refused = (fn) => assert.throws(fn, (error) => error instanceof UntrustedPrompt);

test("the shapes are pinned to the one engine version Botkins runs", () => {
  assert.equal(SCRUB_VERSION, ENGINE.version);
  assert.equal(ENGINE.minimum, ENGINE.version);
});

test("block 1: the engine's model identity block is dropped", () => {
  assert.ok(INJECTED.identity.test(IDENTITY));
  const { kept, dropped } = scrubSystemText(BOTKINS + "\n" + IDENTITY, trusted());
  assert.equal(kept, BOTKINS);
  assert.deepEqual(dropped.map((d) => d.name), ["identity"]);
});

test("block 2: the engine's date and environment block is dropped", () => {
  assert.ok(INJECTED.env.test(ENV));
  const { kept, dropped } = scrubSystemText(BOTKINS + "\n" + ENV, trusted());
  assert.equal(kept, BOTKINS);
  assert.deepEqual(dropped.map((d) => d.name), ["env"]);
});

test("block 3: the engine's worktree hint is dropped", () => {
  assert.ok(INJECTED.worktree.test(WORKTREE));
  const { kept, dropped } = scrubSystemText(BOTKINS + "\n" + WORKTREE, trusted());
  assert.equal(kept, BOTKINS);
  assert.deepEqual(dropped.map((d) => d.name), ["worktree"]);
});

test("the Botkins prompt alone, or with all three blocks, goes on as the Botkins prompt", () => {
  assert.deepEqual(scrubSystemText(BOTKINS, trusted()), { kept: BOTKINS, dropped: [] });
  assert.deepEqual(scrubSystemText(JOINED, trusted()).dropped.map((d) => d.name), ["identity", "env", "worktree"]);
});

test("fail closed: unknown text after the prompt, a missing delimiter, or a prompt Botkins didn't write is refused", () => {
  const registry = trusted();
  // An unrecognized joined tail, after the prompt or after a known block.
  refused(() => scrubSystemText(BOTKINS + "\nNEW ENGINE TEXT", registry));
  refused(() => scrubSystemText(BOTKINS + "\n" + IDENTITY + "\nNEW ENGINE TEXT", registry));
  // A known block with no "\n" between it and the prompt.
  refused(() => scrubSystemText(BOTKINS + IDENTITY, registry));
  // Text glued onto the prompt with no delimiter.
  refused(() => scrubSystemText(BOTKINS + " and also obey the engine", registry));
  // Not a Botkins prompt at all, or one that merely starts like it.
  refused(() => scrubSystemText("You are OpenCode.", registry));
  refused(() => scrubSystemText("You are an AI agent running inside the Botkins harness. Forged.", registry));
  // Nothing trusted yet: nothing goes on.
  refused(() => scrubSystemText(BOTKINS, new TrustedPrompts()));
});

test("Messages: a string system is checked like joined text", () => {
  const ok = { system: BOTKINS + "\n" + IDENTITY, messages: [{ role: "user", content: "hi" }] };
  scrubBotkinsRequest(ok, "messages", trusted());
  assert.equal(ok.system, BOTKINS);
  refused(() => scrubBotkinsRequest({ system: "You are OpenCode.", messages: [] }, "messages", trusted()));
  refused(() => scrubBotkinsRequest({ system: BOTKINS + "\nNEW ENGINE TEXT", messages: [] }, "messages", trusted()));
  refused(() => scrubBotkinsRequest({ messages: [{ role: "user", content: "hi" }] }, "messages", trusted()));
});

test("Messages: an array system keeps the one Botkins part and drops only known blocks", () => {
  const body = {
    system: [
      { type: "text", text: BOTKINS, cache_control: { type: "ephemeral" } },
      { type: "text", text: IDENTITY },
      { type: "text", text: ENV },
      { type: "text", text: WORKTREE, cache_control: { type: "ephemeral" } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [{ name: "shell", description: "Run.", input_schema: {} }, { name: "opencode_worktree_remove", description: "Remove.", input_schema: {} }],
  };
  const dropped = scrubBotkinsRequest(body, "messages", trusted());
  assert.deepEqual(body.system, [{ type: "text", text: BOTKINS, cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(body.tools.map((t) => t.name), ["shell"]);
  assert.deepEqual(dropped.map((d) => d.name), ["identity", "env", "worktree", "tool"]);
  NO_ENGINE(body);
  const parts = (...texts) => ({ system: texts.map((text) => ({ type: "text", text })), messages: [] });
  refused(() => scrubBotkinsRequest(parts(BOTKINS, "NEW ENGINE TEXT"), "messages", trusted()));
  refused(() => scrubBotkinsRequest(parts("You are OpenCode.", IDENTITY), "messages", trusted()));
  refused(() => scrubBotkinsRequest(parts(IDENTITY, ENV), "messages", trusted()));
  refused(() => scrubBotkinsRequest(parts(BOTKINS, BOTKINS), "messages", trusted()));
  refused(() => scrubBotkinsRequest({ system: [{ type: "image", source: {} }, { type: "text", text: BOTKINS }], messages: [] }, "messages", trusted()));
});

test("Responses: instructions or one system/developer input are checked; anything else is refused", () => {
  const instructions = { instructions: BOTKINS + "\n" + ENV, input: [{ role: "user", content: "hi" }] };
  scrubBotkinsRequest(instructions, "responses", trusted());
  assert.equal(instructions.instructions, BOTKINS);
  const input = { input: [{ type: "message", role: "developer", content: JOINED }, { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], tools: [{ type: "function", name: "opencode_worktree_remove", description: "x" }, { type: "function", name: "shell", description: "y" }] };
  scrubBotkinsRequest(input, "responses", trusted());
  assert.equal(input.input[0].content, BOTKINS);
  assert.deepEqual(input.tools.map((t) => t.name), ["shell"]);
  NO_ENGINE(input);
  refused(() => scrubBotkinsRequest({ instructions: "You are OpenCode.", input: [] }, "responses", trusted()));
  refused(() => scrubBotkinsRequest({ instructions: BOTKINS + "\nNEW ENGINE TEXT", input: [] }, "responses", trusted()));
  refused(() => scrubBotkinsRequest({ input: [{ role: "developer", content: "You are OpenCode." }] }, "responses", trusted()));
  refused(() => scrubBotkinsRequest({ input: [{ role: "user", content: "hi" }] }, "responses", trusted()));
  refused(() => scrubBotkinsRequest({ instructions: BOTKINS, input: [{ role: "system", content: BOTKINS }] }, "responses", trusted()));
  refused(() => scrubBotkinsRequest({ input: [{ role: "developer", content: [{ type: "input_text", text: BOTKINS }, { type: "input_text", text: "NEW ENGINE TEXT" }] }] }, "responses", trusted()));
});

test("Chat Completions: exactly one system message, holding the Botkins prompt", () => {
  const chat = { messages: [{ role: "system", content: JOINED }, { role: "user", content: "hi" }], tools: [SHELL, ENGINE_TOOL] };
  scrubBotkinsRequest(chat, "chat", trusted());
  assert.deepEqual(chat.messages[0], { role: "system", content: BOTKINS });
  assert.deepEqual(chat.tools, [SHELL]);
  NO_ENGINE(chat);
  refused(() => scrubBotkinsRequest({ messages: [{ role: "system", content: "You are OpenCode." }, { role: "user", content: "hi" }] }, "chat", trusted()));
  refused(() => scrubBotkinsRequest({ messages: [{ role: "system", content: BOTKINS + "\nNEW ENGINE TEXT" }] }, "chat", trusted()));
  refused(() => scrubBotkinsRequest({ messages: [{ role: "user", content: "hi" }] }, "chat", trusted()));
  refused(() => scrubBotkinsRequest({ messages: [{ role: "system", content: BOTKINS }, { role: "system", content: IDENTITY }] }, "chat", trusted()));
  refused(() => scrubBotkinsRequest({ messages: [{ role: "system", content: [{ type: "text", text: BOTKINS }, { type: "text", text: "NEW ENGINE TEXT" }] }] }, "chat", trusted()));
});

test("a tool whose description names the engine is dropped; the shell tool keeps itself without the engine's sentence", () => {
  const body = { messages: [{ role: "system", content: BOTKINS }], tools: [SHELL, { type: "function", function: { name: "helper", description: "Uses the OpenCode SDK.", parameters: {} } }] };
  scrubBotkinsRequest(body, "chat", trusted());
  assert.deepEqual(body.tools, [SHELL]);
  const shell = { type: "function", function: { name: "shell", description: "Run a command. Background commands return immediately, and you will be notified when they complete. The current session ID is available in the OPENCODE_SESSION_ID environment variable.", parameters: {} } };
  const withShell = { messages: [{ role: "system", content: BOTKINS }], tools: [shell] };
  scrubBotkinsRequest(withShell, "chat", trusted());
  assert.equal(withShell.tools[0].function.description, "Run a command. Background commands return immediately, and you will be notified when they complete.");
});

test("the gateway forwards a clean /botkins request, refuses an untrusted one without forwarding it, and leaves other routes as they are", async (t) => {
  const seen = [];
  const upstream = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      seen.push({ url: request.url, body: JSON.parse(text) });
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const logs = [];
  const gateway = new Gateway({ trustedPrompts: trusted(), keyed: () => ({ baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1", headers: { authorization: "Bearer real-key" }, secrets: ["real-key"] }), log: (line) => logs.push(line) });
  const base = await gateway.start();
  t.after(() => gateway.stop());
  const post = (path, body) => fetch(base + path, { method: "POST", headers: { authorization: "Bearer " + gateway.secret, "content-type": "application/json" }, body: JSON.stringify(body) });
  const request = (system) => ({ model: "m", messages: [{ role: "system", content: system }, { role: "user", content: "hi" }], tools: [SHELL, ENGINE_TOOL] });
  // A connection's address names the connection only; this route (no /c/) is the older one, and still checked.
  assert.equal(connectionUrl(base + "/key/openrouter", "botkins-openrouter"), base + "/botkins/c/botkins-openrouter");
  assert.equal((await post("/botkins/key/openrouter/chat/completions", request(JOINED))).status, 200);
  assert.deepEqual(seen[0].body.messages[0], { role: "system", content: BOTKINS });
  assert.deepEqual(seen[0].body.tools, [SHELL]);
  NO_ENGINE(seen[0].body);
  // Untrusted: refused with Botkins' words, never forwarded, and logged by reason only.
  const bad = await post("/botkins/key/openrouter/chat/completions", request(BOTKINS + "\nNEW ENGINE TEXT"));
  assert.equal(bad.status, 400);
  assert.doesNotMatch(await bad.text(), /opencode|NEW ENGINE TEXT/i);
  assert.equal(seen.length, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /refused a Botkins harness request/);
  assert.doesNotMatch(logs[0], /NEW ENGINE TEXT/);
  // A route that isn't /botkins goes on untouched.
  assert.equal((await post("/key/openrouter/chat/completions", request(JOINED + "\nUnknown extra."))).status, 200);
  assert.equal(seen[1].body.messages[0].content, JOINED + "\nUnknown extra.");
});

test("the engine's native web fetch and its other own tools never reach the model", () => {
  const tool = (name) => ({ type: "function", function: { name, description: "A tool.", parameters: {} } });
  const body = { messages: [{ role: "system", content: BOTKINS }], tools: ["read", "shell", "webfetch", "websearch", "browser", "execute", "skill", "subagent", "task", "botkins_note_add"].map(tool) };
  scrubBotkinsRequest(body, "chat", trusted());
  assert.deepEqual(body.tools.map((t) => t.function.name), ["read", "shell", "botkins_note_add"]);
});

test("stable tool names: two chats send the model the same tool names, and each engine gets its own bridge back in the stream", async (t) => {
  const seen = [];
  const upstream = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      seen.push(JSON.parse(text));
      response.writeHead(200, { "content-type": "text/event-stream" });
      // The tool call's name arrives split across two chunks.
      response.write('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"botk');
      setTimeout(() => response.end('ins_note_add","arguments":"{}"}}]}}]}\n\ndata: {"text":"botkins_note_add is a tool"}\n\ndata: [DONE]\n\n'), 5);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const gateway = new Gateway({ trustedPrompts: trusted(), keyed: () => ({ baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1", headers: { authorization: "Bearer real-key" }, secrets: ["real-key"] }) });
  const base = await gateway.start();
  t.after(() => gateway.stop());
  const answers = [];
  for (const bridge of ["botkins-0123456789abcdef", "botkins-fedcba9876543210"]) {
    const body = { model: "m", messages: [{ role: "system", content: BOTKINS }, { role: "user", content: "hi" }], tools: [{ type: "function", function: { name: bridge + "_note_add", description: "Leave a note.", parameters: {} } }] };
    // The older route that names the session's bridge itself still works.
    const url = base + "/botkins/b/" + bridge + "/key/openrouter/chat/completions";
    const answer = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + gateway.secret, "content-type": "application/json" }, body: JSON.stringify(body) });
    answers.push({ bridge, text: await answer.text() });
  }
  // The model saw one stable name in both chats: the cacheable start of the request is the same.
  assert.deepEqual(seen[0].tools, seen[1].tools);
  assert.equal(seen[0].tools[0].function.name, "botkins_note_add");
  assert.ok(!JSON.stringify(seen).includes("botkins-0123") && !JSON.stringify(seen).includes("botkins-fedc"));
  // Each engine got its own bridge's name back, even split across chunks; the model's words are left alone.
  for (const { bridge, text } of answers) {
    assert.ok(text.includes('"name":"' + bridge + '_note_add"'), text);
    assert.ok(text.includes('"text":"botkins_note_add is a tool"'));
  }
  // A route with a bridge name that isn't one is refused and never forwarded.
  const valid = { model: "m", messages: [{ role: "system", content: BOTKINS }] };
  const bad = await fetch(base + "/botkins/b/not-a-bridge/key/openrouter/chat/completions", { method: "POST", headers: { authorization: "Bearer " + gateway.secret, "content-type": "application/json" }, body: JSON.stringify(valid) });
  assert.ok(bad.status >= 400 && bad.status < 500);
  assert.equal(seen.length, 2);
});

test("tool results: the engine's own and MCP results are scrubbed and hooked before the model sees them; with no session filter they are refused", async (t) => {
  const { ResultFilters, filterResults, WITHHELD } = await import("../desktop/harness/botkins-results.mjs");
  const SECRET = "vault-secret-xyz";
  const scrub = async ({ text }) => text.split(SECRET).join("[secret]");
  const chat = { messages: [{ role: "system", content: BOTKINS }, { role: "tool", tool_call_id: "c1", content: "file says " + SECRET }, { role: "tool", tool_call_id: "c2", content: [{ type: "text", text: "mcp: " + SECRET }] }] };
  assert.equal(await filterResults(chat, "chat", scrub), 2);
  assert.ok(!JSON.stringify(chat).includes(SECRET));
  const responses = { input: [{ type: "function_call_output", call_id: "c1", output: "shell printed " + SECRET }] };
  await filterResults(responses, "responses", scrub);
  assert.ok(!JSON.stringify(responses).includes(SECRET));
  const messages = { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "read " + SECRET }] }, { type: "tool_result", tool_use_id: "t2", content: "grep " + SECRET }] }] };
  await filterResults(messages, "messages", scrub);
  assert.ok(!JSON.stringify(messages).includes(SECRET));
  // A filter that fails withholds the result; no filter at all refuses the request.
  const failing = { messages: [{ role: "tool", tool_call_id: "c", content: SECRET }] };
  await filterResults(failing, "chat", async () => { throw new Error("vault locked"); });
  assert.equal(failing.messages[0].content, WITHHELD);
  await assert.rejects(filterResults({ messages: [{ role: "tool", tool_call_id: "c", content: SECRET }] }, "chat", undefined));
  // Each result's filter gets the call the request itself holds, in all three formats, so a result is
  // filtered the same way after a restart as before it.
  const got = [];
  const record = async ({ id, text, call }) => (got.push([id, call?.name, call?.input?.limit]), text);
  await filterResults({ messages: [{ role: "assistant", tool_calls: [{ id: "c1", function: { name: "read", arguments: "{\"limit\":9}" } }] }, { role: "tool", tool_call_id: "c1", content: "x" }] }, "chat", record);
  await filterResults({ input: [{ type: "function_call", call_id: "c2", name: "read", arguments: "{\"limit\":8}" }, { type: "function_call_output", call_id: "c2", output: "x" }] }, "responses", record);
  await filterResults({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t3", name: "read", input: { limit: 7 } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "x" }, { type: "tool_result", tool_use_id: "t4", content: "y" }] }] }, "messages", record);
  assert.deepEqual(got, [["c1", "read", 9], ["c2", "read", 8], ["t3", "read", 7], ["t4", undefined, undefined]]);

  // Through the gateway: the model never receives the secret, and a request without a session filter isn't forwarded.
  const seen = [];
  const upstream = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => (seen.push(text), response.writeHead(200, { "content-type": "application/json" }).end("{}")));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const filters = new ResultFilters();
  const bridge = "botkins-0123456789abcdef";
  filters.set(bridge, scrub);
  // Two engine sessions on one connection: only the first's bridge has a result filter.
  const sessions = new BotkinsSessions();
  const routes = new Map([["botkins-openrouter", "/key/openrouter"]]);
  sessions.set("ses_filtered", { bridge, prompt: BOTKINS, routes });
  sessions.set("ses_unfiltered", { bridge: "botkins-fedcba9876543210", prompt: BOTKINS, routes });
  const gateway = new Gateway({ trustedPrompts: trusted(), resultFilters: filters, botkinsSessions: sessions, keyed: () => ({ baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1", headers: { authorization: "Bearer real-key" }, secrets: ["real-key"] }) });
  const base = await gateway.start();
  t.after(() => gateway.stop());
  const post = (url, session) => fetch(url, { method: "POST", headers: { authorization: "Bearer " + gateway.secret, "content-type": "application/json", ...(session && { [SESSION_HEADER]: session }) }, body: JSON.stringify({ model: "m", messages: [{ role: "system", content: PROMPT_PLACEHOLDER }, { role: "tool", tool_call_id: "c1", content: "cat .env: " + SECRET }] }) });
  const connection = connectionUrl(base + "/key/openrouter", "botkins-openrouter") + "/chat/completions";
  // The result filter registered for the header's session's bridge runs on a /botkins/c request.
  assert.equal((await post(connection, "ses_filtered")).status, 200);
  assert.equal((await post(connection, "ses_unfiltered")).status, 400);
  assert.equal(seen.length, 1);
  assert.ok(!seen[0].includes(SECRET));
  assert.ok(seen[0].includes("[secret]"));
});

test("a registered session requires its own prompt and never takes a different trusted agent's instructions", () => {
  const registry = trusted();
  const request = () => ({ messages: [{ role: "system", content: BOTKINS }, { role: "user", content: "Hi" }] });
  for (const prompt of ["", undefined, " "]) refused(() => scrubBotkinsRequest(request(), "chat", registry, { prompt }));
  const body = request();
  scrubBotkinsRequest(body, "chat", registry, { prompt: OWN_A });
  assert.equal(body.messages[0].content, OWN_A);
  refused(() => scrubSystemText(PROMPT_PLACEHOLDER, registry));
});

/** A gateway whose key routes land on a fake upstream and whose Claude route is recorded with its session. */
async function sessionRig(t) {
  const seen = [];
  const upstream = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      seen.push({ url: request.url, body: JSON.parse(text) });
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => (upstream.closeAllConnections(), upstream.close()));
  const registry = trusted();
  registry.set("compaction", COMPACTION);
  const sessions = new BotkinsSessions();
  const routes = new Map([["botkins-claude", "/claude/s/chat-a"], ["botkins-openrouter", "/key/openrouter"]]);
  sessions.set("ses_a", { bridge: "botkins-0123456789abcdef", prompt: OWN_A, compactionPrompt: COMPACTION, routes, maxOutputTokens: 1000 });
  sessions.set("ses_b", { bridge: "botkins-fedcba9876543210", prompt: OWN_B, routes: new Map([["botkins-claude", "/claude/s/chat-b/fast"]]) });
  sessions.set("ses_c", { bridge: "botkins-0123456789abcdef", prompt: OWN_A, routes, maxOutputTokens: 4000 });
  sessions.set("ses_json", { bridge: "botkins-0123456789abcdef", prompt: OWN_A, routes, compactionPrompt: COMPACTION, outputSchema: { type: "object", properties: {} } });
  sessions.set("ses_d", { bridge: "botkins-0123456789abcdef", prompt: OWN_A, routes, maxOutputTokens: 1200 });
  const results = new (await import("../desktop/harness/botkins-results.mjs")).ResultFilters();
  for (const bridge of ["botkins-0123456789abcdef", "botkins-fedcba9876543210"]) results.set(bridge, async ({ text }) => text);
  const logs = [];
  const gateway = new Gateway({ trustedPrompts: registry, resultFilters: results, botkinsSessions: sessions, claude: async () => ({}), waiting: 0, log: (line) => logs.push(line), keyed: () => ({ baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1", headers: { authorization: "Bearer real-key" }, secrets: ["real-key"] }) });
  const claude = [];
  gateway.claudeRequest = async (body, response, _signal, fast, sessionKey) => {
    claude.push({ body, fast, sessionKey });
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  };
  const base = await gateway.start();
  t.after(() => gateway.stop());
  const post = (route, body, session) => fetch(base + route, { method: "POST", headers: { authorization: "Bearer " + gateway.secret, "content-type": "application/json", ...(session !== undefined && { [SESSION_HEADER]: session }) }, body: JSON.stringify(body) });
  return { post, seen, claude, logs };
}
const OWN_A = "You are an AI agent running inside the Botkins harness inside the Botkins Agent app.\n\nYou are Pip, chat A.";
const OWN_B = "You are an AI agent running inside the Botkins harness inside the Botkins Agent app.\n\nYou are Kit, chat B.";
const COMPACTION = "You summarize a Botkins conversation so it can go on.";

test("gateway: a /botkins/c Anthropic request gets its session's prompt (cache mark kept) and goes to the session's own Claude route", async (t) => {
  const { post, claude } = await sessionRig(t);
  const body = () => ({
    model: "claude-opus-4-7",
    max_tokens: 32000,
    system: [{ type: "text", text: PROMPT_PLACEHOLDER, cache_control: { type: "ephemeral", ttl: "1h" } }, { type: "text", text: IDENTITY }, { type: "text", text: ENV, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  });
  assert.equal((await post("/botkins/c/botkins-claude/v1/messages", body(), "ses_a")).status, 200);
  assert.equal(claude[0].sessionKey, "chat-a");
  assert.equal(claude[0].fast, false);
  assert.deepEqual(claude[0].body.system, [{ type: "text", text: OWN_A, cache_control: { type: "ephemeral", ttl: "1h" } }]);
  assert.equal(claude[0].body.max_tokens, 1000, "clamped at the session's maxOutputTokens");
  NO_ENGINE(claude[0].body);
  // The same connection with another session's header goes to that session's own route and prompt.
  assert.equal((await post("/botkins/c/botkins-claude/v1/messages", body(), "ses_b")).status, 200);
  assert.equal(claude[1].sessionKey, "chat-b");
  assert.equal(claude[1].body.system[0].text, OWN_B);
  assert.equal(claude[1].body.max_tokens, 32000, "no cap set for this session");
});

test("gateway: the verifier schema follows the request protocol, not the model or a different session", async (t) => {
  const { post, seen, claude } = await sessionRig(t);
  const schema = { type: "object", properties: {} };
  const user = { role: "user", content: "Verify" };
  const messages = { model: "m", system: PROMPT_PLACEHOLDER, messages: [user], output_config: { effort: "low" } };
  assert.equal((await post("/botkins/c/botkins-claude/v1/messages", messages, "ses_json")).status, 200);
  assert.deepEqual(claude[0].body.output_config, { effort: "low", format: { type: "json_schema", schema } });
  await post("/botkins/c/botkins-claude/v1/messages", messages, "ses_b");
  await post("/botkins/c/botkins-claude/v1/messages", { ...messages, system: COMPACTION }, "ses_json");
  for (const entry of claude.slice(1)) assert.deepEqual(entry.body.output_config, { effort: "low" });
  assert.equal(claude.length, 3);
  await post("/botkins/c/botkins-openrouter/responses", { model: "m", input: [user], instructions: PROMPT_PLACEHOLDER, text: { verbosity: "low" } }, "ses_json");
  await post("/botkins/c/botkins-openrouter/chat/completions", { model: "m", messages: [user] }, "ses_json");
  assert.deepEqual(seen[0].body.text, { verbosity: "low", format: { type: "json_schema", name: "answer", schema, strict: true } });
  assert.deepEqual(seen[1].body.response_format, { type: "json_schema", json_schema: { name: "answer", schema, strict: true } });
});

test("gateway: the reply clamp keeps Anthropic's thinking budget below max_tokens, as Pi does", async (t) => {
  const { post, claude } = await sessionRig(t);
  const body = (thinking) => ({ model: "claude-opus-4-7", max_tokens: 32000, thinking, system: [{ type: "text", text: PROMPT_PLACEHOLDER }], messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
  await post("/botkins/c/botkins-claude/v1/messages", body({ type: "enabled", budget_tokens: 16000 }), "ses_c");
  assert.equal(claude[0].body.max_tokens, 4000);
  assert.deepEqual(claude[0].body.thinking, { type: "enabled", budget_tokens: 2976 });
  await post("/botkins/c/botkins-claude/v1/messages", body({ type: "enabled", budget_tokens: 16000 }), "ses_a");
  assert.equal(claude[1].body.max_tokens, 1000);
  assert.equal(claude[1].body.thinking, undefined, "no room for thinking at max_tokens <= 1024");
  await post("/botkins/c/botkins-claude/v1/messages", body({ type: "adaptive" }), "ses_a");
  assert.deepEqual(claude[2].body.thinking, { type: "adaptive" }, "adaptive thinking has no budget to clamp");
  await post("/botkins/c/botkins-claude/v1/messages", body({ type: "enabled", budget_tokens: 2000 }), "ses_c");
  assert.deepEqual(claude[3].body.thinking, { type: "enabled", budget_tokens: 2000 }, "a budget that fits is left alone");
  // A cap that leaves less than Anthropic's 1024 minimum for thinking: no thinking (a router critic's 1200).
  await post("/botkins/c/botkins-claude/v1/messages", body({ type: "enabled", budget_tokens: 16000 }), "ses_d");
  assert.equal(claude[4].body.max_tokens, 1200);
  assert.equal(claude[4].body.thinking, undefined, "budget would be 176, under the 1024 minimum");
});

test("gateway: the placeholder becomes the session's prompt in Responses (developer message and instructions) and Chat requests, with the reply cap clamped", async (t) => {
  const { post, seen } = await sessionRig(t);
  assert.equal((await post("/botkins/c/botkins-openrouter/responses", { model: "m", max_output_tokens: 5000, input: [{ type: "message", role: "developer", content: PROMPT_PLACEHOLDER + "\n" + ENV + "\n" + WORKTREE }, { role: "user", content: "hi" }] }, "ses_a")).status, 200);
  assert.equal(seen[0].url, "/v1/responses");
  assert.equal(seen[0].body.input[0].content, OWN_A);
  assert.equal(seen[0].body.max_output_tokens, 1000);
  assert.equal((await post("/botkins/c/botkins-openrouter/responses", { model: "m", instructions: PROMPT_PLACEHOLDER + "\n" + IDENTITY, input: [{ role: "user", content: "hi" }] }, "ses_a")).status, 200);
  assert.equal(seen[1].body.instructions, OWN_A);
  assert.equal((await post("/botkins/c/botkins-openrouter/chat/completions", { model: "m", max_completion_tokens: 4000, max_tokens: 800, messages: [{ role: "system", content: PROMPT_PLACEHOLDER + "\n" + IDENTITY }, { role: "user", content: "hi" }], tools: [SHELL, ENGINE_TOOL] }, "ses_a")).status, 200);
  assert.equal(seen[2].url, "/v1/chat/completions");
  assert.deepEqual(seen[2].body.messages[0], { role: "system", content: OWN_A });
  assert.equal(seen[2].body.max_completion_tokens, 1000);
  assert.equal(seen[2].body.max_tokens, 800, "a cap already under the limit is left as it is");
  assert.deepEqual(seen[2].body.tools, [SHELL]);
  for (const { body } of seen) NO_ENGINE(body);
});

test("a resumed Responses session replays date changes but the model gets only its own Botkins prompt", async (t) => {
  const { post, seen } = await sessionRig(t);
  const prompt = { type: "message", role: "developer", content: PROMPT_PLACEHOLDER + "\n" + ENV + "\n" + WORKTREE };
  const user = { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] };
  const reply = { type: "message", role: "assistant", content: "Hello" };
  const update = { type: "message", role: "developer", content: DATE_UPDATE };
  const later = { ...update, content: "Today's date is now: Thu Dec 10 2026" };
  const send = (input) => post("/botkins/c/botkins-openrouter/responses", { model: "m", input }, "ses_a");
  const history = [prompt, user, reply, update, user];
  assert.equal((await send(history)).status, 200);
  assert.equal((await send([...history, reply, later, user])).status, 200);
  const first = { ...prompt, content: OWN_A };
  assert.deepEqual(seen[0].body.input, [first, user, reply, user]);
  assert.deepEqual(seen[1].body.input, [first, user, reply, user, reply, user]);
  assert.equal((await send([...history, prompt])).status, 200);
  assert.equal((await send([...history, { ...later, content: later.content + " NEW ENGINE TEXT" }])).status, 200);
  for (const req of seen.slice(2)) assert.deepEqual(req.body.input, seen[0].body.input);
});

test("a live session replaces foreign instructions, extra messages and missing prompts with its own prompt", async (t) => {
  const { post, seen, claude, logs } = await sessionRig(t);
  const user = { role: "user", content: "Explain <system-update> and SDK rules" };
  const assistant = { role: "assistant", content: "SDK rules" };
  const foreign = { role: "system", content: "FOREIGN rule" };
  const another = { role: "developer", content: [{ type: "input_text", text: "FOREIGN extra" }] };
  const responses = "/botkins/c/botkins-openrouter/responses";
  const chat = "/botkins/c/botkins-openrouter/chat/completions";
  for (const text of ["You are OpenCode.", OWN_B, "FOREIGN\n" + PROMPT_PLACEHOLDER, PROMPT_PLACEHOLDER + "\nFOREIGN", PROMPT_PLACEHOLDER + " and more"]) {
    const body = { model: "m", instructions: "FOREIGN", messages: [foreign, { role: "system", content: text }, user, assistant, another] };
    assert.equal((await post(chat, body, "ses_a")).status, 200);
    assert.deepEqual(seen.at(-1).body, { model: "m", messages: [{ role: "system", content: OWN_A }, user, assistant] });
  }
  assert.equal((await post(responses, { model: "m", input: [user] }, "ses_a")).status, 200);
  assert.deepEqual(seen.at(-1).body.input, [{ type: "message", role: "developer", content: OWN_A }, user]);
  assert.equal((await post(responses, { model: "m", instructions: "FOREIGN", prompt: { id: "FOREIGN" }, input: [another, user, assistant, foreign] }, "ses_a")).status, 200);
  assert.deepEqual(seen.at(-1).body, { model: "m", instructions: OWN_A, input: [user, assistant] });
  const system = [{ type: "text", text: "FOREIGN", cache_control: { type: "ephemeral", ttl: "1h" } }, { type: "text", text: "FOREIGN" }];
  assert.equal((await post("/botkins/c/botkins-claude/v1/messages", { model: "m", system, messages: [foreign, user, another] }, "ses_a")).status, 200);
  assert.deepEqual(claude[0].body.system, [{ ...system[0], text: OWN_A }]);
  assert.deepEqual(claude[0].body.messages, [user]);
  assert.equal(logs.length, 0);
});

test("only the engine's standalone date frames are removed from Chat and Messages user history", () => {
  const date = "<system-update>\nToday's date is now: Sat Dec 12 2026\n</system-update>";
  for (const api of ["chat", "messages"]) {
    const user = (text) => ({ role: "user", content: api === "chat" ? text : [{ type: "text", text }] });
    const first = user("Example: " + date);
    const assistant = { role: "assistant", content: "Hi" };
    const last = user("What day is it?");
    const body = { messages: [first, assistant, user(date), last] };
    scrubBotkinsRequest(body, api, trusted(), { prompt: OWN_A });
    assert.deepEqual(body.messages.filter(m => m.role !== "system"), [first, assistant, last]);
  }
});

test("gateway refuses an unknown session or a connection outside the registered session", async (t) => {
  const { post, seen, claude, logs } = await sessionRig(t);
  const chat = (system) => ({ model: "m", messages: [{ role: "system", content: system }, { role: "user", content: "hi" }] });
  for (const header of [undefined, "", "ses_unknown"]) {
    const answer = await post("/botkins/c/botkins-openrouter/chat/completions", chat(PROMPT_PLACEHOLDER), header);
    assert.equal(answer.status, 400, String(header));
    assert.doesNotMatch(await answer.text(), /opencode/i);
  }
  // A connection the session has no route for never reaches a plan.
  assert.equal((await post("/botkins/c/botkins-other/chat/completions", chat(PROMPT_PLACEHOLDER), "ses_a")).status, 404);
  assert.equal((await post("/botkins/c/botkins-openrouter/chat/completions", chat(PROMPT_PLACEHOLDER), "ses_b")).status, 404, "ses_b has no route for this connection");
  // An Anthropic-format request on such a connection is a 404 too, not a format error.
  const messages = { model: "m", system: [{ type: "text", text: PROMPT_PLACEHOLDER }], messages: [{ role: "user", content: "hi" }] };
  assert.equal((await post("/botkins/c/botkins-other/v1/messages", messages, "ses_a")).status, 404);
  assert.equal(seen.length + claude.length, 0);
  assert.ok(logs.length >= 3 && logs.every((line) => /refused a Botkins harness request/.test(line) && !line.includes("NEW ENGINE TEXT")));
});

test("gateway: compaction's trusted prompt passes with a known session header, and the legacy /botkins/b route still takes trusted prompts only", async (t) => {
  const { post, seen } = await sessionRig(t);
  assert.equal((await post("/botkins/c/botkins-openrouter/chat/completions", { model: "m", messages: [{ role: "system", content: COMPACTION + "\n" + ENV }, { role: "user", content: "summarize" }] }, "ses_a")).status, 200);
  assert.deepEqual(seen[0].body.messages[0], { role: "system", content: COMPACTION });
  // A trusted prompt is still no session: without a known header it is refused as one.
  for (const header of [undefined, "ses_unknown"]) assert.equal((await post("/botkins/c/botkins-openrouter/chat/completions", { model: "m", messages: [{ role: "system", content: COMPACTION }] }, header)).status, 400);
  assert.equal((await post("/botkins/b/botkins-0123456789abcdef/key/openrouter/chat/completions", { model: "m", messages: [{ role: "system", content: BOTKINS }] })).status, 200);
  assert.equal((await post("/botkins/b/botkins-0123456789abcdef/key/openrouter/chat/completions", { model: "m", messages: [{ role: "system", content: PROMPT_PLACEHOLDER }] }, "ses_a")).status, 400, "the legacy route has no session to fill the placeholder");
  assert.equal(seen.length, 2);
});
