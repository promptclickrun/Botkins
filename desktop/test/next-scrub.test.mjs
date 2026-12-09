// The gateway's clean-up of the Botkins harness's Next engine requests (harness/next-scrub.mjs).
// The fixtures are the engine's own text, copied from requests the pinned v2.3.2 engine sent.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { INJECTED, SCRUB_VERSION, scrubNextRequest, scrubSystemText } from "../desktop/harness/next-scrub.mjs";
import { ENGINE } from "../desktop/providers/botkins/next/install.mjs";
import { nextRoute } from "../desktop/providers/botkins/next/config.mjs";

const BOTKINS = "You are an AI agent running inside the Botkins harness inside the Botkins Agent app.\n\nYou are Pip.";
const IDENTITY = "# Your Model\n- Name: Claude Opus\n- Provider ID: botkins-claude--3f9a\n- Model ID: claude-opus-4-7";
const ENV =
  "Today's date: Tue Dec 08 2026\n\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /work\n  Workspace root folder: /work\n  Is directory a git repo: yes\n  Platform: linux\n  Prefer /tmp/opencode over generic system temporary directories such as /tmp; it is pre-created and approved for external access.\n</env>";
const WORKTREE =
  "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session_move` and make the worktree the session's working directory.";
const JOINED = [BOTKINS, IDENTITY, ENV, WORKTREE].join("\n");
const ENGINE_TOOL = { type: "function", function: { name: "opencode_worktree_remove", description: "Remove a worktree.", parameters: { type: "object" } } };
const SHELL = { type: "function", function: { name: "shell", description: "Run a command.", parameters: { type: "object" } } };
const NO_ENGINE = (value) => assert.doesNotMatch(JSON.stringify(value), /opencode/i);

test("the shapes are pinned to the engine version Botkins installs", () => {
  assert.equal(SCRUB_VERSION, ENGINE.version);
});

test("block 1: the engine's model identity block is dropped", () => {
  assert.ok(INJECTED.identity.test(IDENTITY));
  const { kept, dropped } = scrubSystemText(BOTKINS + "\n" + IDENTITY);
  assert.equal(kept, BOTKINS);
  assert.deepEqual(dropped.map((d) => d.name), ["identity"]);
});

test("block 2: the engine's date and environment block is dropped", () => {
  assert.ok(INJECTED.env.test(ENV));
  const { kept, dropped } = scrubSystemText(BOTKINS + "\n" + ENV);
  assert.equal(kept, BOTKINS);
  assert.deepEqual(dropped.map((d) => d.name), ["env"]);
});

test("block 3: the engine's worktree hint is dropped", () => {
  assert.ok(INJECTED.worktree.test(WORKTREE));
  const { kept, dropped } = scrubSystemText(BOTKINS + "\n" + WORKTREE);
  assert.equal(kept, BOTKINS);
  assert.deepEqual(dropped.map((d) => d.name), ["worktree"]);
});

test("fail closed: text after the Botkins prompt that isn't Botkins' own is dropped and named unknown", () => {
  const { kept, dropped } = scrubSystemText(BOTKINS + "\n" + IDENTITY + "\nSomething new the engine added in a later version.");
  assert.equal(kept, BOTKINS);
  assert.deepEqual(dropped.map((d) => d.name), ["identity", "unknown"]);
  // A chat system message that isn't the Botkins prompt at all is dropped whole.
  const body = { messages: [{ role: "system", content: "You are OpenCode." }, { role: "user", content: "hi" }] };
  assert.deepEqual(scrubNextRequest(body, "chat").map((d) => d.name), ["unknown"]);
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
});

test("each API's request keeps only the Botkins prompt and Botkins' tools", () => {
  const chat = { messages: [{ role: "system", content: JOINED }, { role: "user", content: "hi" }], tools: [SHELL, ENGINE_TOOL] };
  scrubNextRequest(chat, "chat");
  assert.deepEqual(chat.messages[0], { role: "system", content: BOTKINS });
  assert.deepEqual(chat.tools, [SHELL]);
  NO_ENGINE(chat);

  const responses = { input: [{ type: "message", role: "developer", content: JOINED }, { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], tools: [{ type: "function", name: "opencode_worktree_remove", description: "x" }, { type: "function", name: "shell", description: "y" }] };
  scrubNextRequest(responses, "responses");
  assert.equal(responses.input[0].content, BOTKINS);
  assert.deepEqual(responses.tools.map((t) => t.name), ["shell"]);
  NO_ENGINE(responses);

  // Messages: the engine sends each block as its own part, the last one cache-marked.
  const messages = {
    system: [
      { type: "text", text: BOTKINS, cache_control: { type: "ephemeral" } },
      { type: "text", text: IDENTITY },
      { type: "text", text: ENV },
      { type: "text", text: WORKTREE, cache_control: { type: "ephemeral" } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [{ name: "shell", description: "Run.", input_schema: {} }, { name: "opencode_worktree_remove", description: "Remove.", input_schema: {} }],
  };
  const dropped = scrubNextRequest(messages, "messages");
  assert.deepEqual(messages.system, [{ type: "text", text: BOTKINS, cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(messages.tools.map((t) => t.name), ["shell"]);
  assert.deepEqual(dropped.map((d) => d.name), ["identity", "env", "worktree", "tool"]);
  NO_ENGINE(messages);
});

test("a tool whose description names the engine is dropped too", () => {
  const body = { messages: [{ role: "user", content: "hi" }], tools: [SHELL, { type: "function", function: { name: "helper", description: "Uses the OpenCode SDK.", parameters: {} } }] };
  scrubNextRequest(body, "chat");
  assert.deepEqual(body.tools, [SHELL]);
});

test("the gateway cleans /next requests before they reach the plan or key, and leaves other routes as they are", async (t) => {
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
  const gateway = new Gateway({ keyed: () => ({ baseUrl: "http://127.0.0.1:" + upstream.address().port + "/v1", headers: { authorization: "Bearer real-key" }, secrets: ["real-key"] }), log: (line) => logs.push(line) });
  const base = await gateway.start();
  t.after(() => gateway.stop());
  const post = (path, body) => fetch(base + path, { method: "POST", headers: { authorization: "Bearer " + gateway.secret, "content-type": "application/json" }, body: JSON.stringify(body) });
  const request = () => ({ model: "m", messages: [{ role: "system", content: JOINED + "\nUnknown extra." }, { role: "user", content: "hi" }], tools: [SHELL, ENGINE_TOOL] });
  assert.equal(nextRoute(base + "/key/openrouter"), base + "/next/key/openrouter");
  assert.equal((await post("/next/key/openrouter/chat/completions", request())).status, 200);
  assert.equal((await post("/key/openrouter/chat/completions", request())).status, 200);
  assert.equal(seen[0].url, "/v1/chat/completions");
  assert.deepEqual(seen[0].body.messages[0], { role: "system", content: BOTKINS });
  assert.deepEqual(seen[0].body.tools, [SHELL]);
  NO_ENGINE(seen[0].body);
  // The unknown text is logged by its size only, never its content.
  assert.equal(logs.length, 1);
  assert.match(logs[0], /dropped \d+ characters of unknown system text/);
  assert.doesNotMatch(logs[0], /Unknown extra/);
  // A route that isn't /next goes on untouched.
  assert.equal(seen[1].body.messages[0].content, JOINED + "\nUnknown extra.");
});

test("the shell tool is kept, without the engine's sentence about its session id", () => {
  const shell = { type: "function", function: { name: "shell", description: "Run a command. Background commands return immediately, and you will be notified when they complete. The current session ID is available in the OPENCODE_SESSION_ID environment variable.", parameters: {} } };
  const body = { messages: [{ role: "user", content: "hi" }], tools: [shell] };
  scrubNextRequest(body, "chat");
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].function.description, "Run a command. Background commands return immediately, and you will be notified when they complete.");
});
