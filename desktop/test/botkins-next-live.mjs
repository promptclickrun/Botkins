// One real turn of the Botkins harness's Next engine against the real engine program, with a
// stand-in model server (no account needed). Run by hand: node test/botkins-next-live.mjs
// It installs the pinned engine into a temporary data folder (or uses BOTKINS_NEXT_BINARY), plants
// agents, plugins, providers and a sign-in in a fake home and in the working folder, runs one turn,
// and prints what reached the model. Exits non-zero when a check fails.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextEngine } from "../desktop/providers/botkins/next/index.mjs";
import { EngineInstall } from "../desktop/providers/botkins/next/install.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { defineTool } from "../desktop/providers/index.mjs";
import { HARNESS_IDENTITY } from "../desktop/providers/botkins/prompt.mjs";
import { Gateway } from "../desktop/harness/gateway.mjs";

const root = mkdtempSync(join(process.env.BOTKINS_SCRATCH ?? tmpdir(), "next-live-"));
const home = join(root, "home");
const work = join(root, "work");
// What a person may already have for the engine: none of it may reach a Botkins session.
for (const dir of [join(home, ".config", "opencode", "agents"), join(home, ".local", "share", "opencode"), join(home, ".opencode", "agents"), join(work, ".opencode", "agents")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ agents: { "planted-user": { mode: "primary", system: "PLANTED-USER-AGENT" } }, providers: { "planted-provider": { package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://127.0.0.1:1" }, models: { m: {} } } }, plugins: ["planted-plugin"] }));
writeFileSync(join(home, ".config", "opencode", "agents", "planted-md.md"), "---\nmode: primary\n---\nPLANTED-USER-MD\n");
writeFileSync(join(home, ".local", "share", "opencode", "auth.json"), JSON.stringify({ planted: { type: "api", key: "PLANTED-KEY" } }));
writeFileSync(join(work, "opencode.json"), JSON.stringify({ agents: { "planted-project": { mode: "primary", system: "PLANTED-PROJECT-AGENT" } }, plugins: ["planted-project-plugin"] }));
writeFileSync(join(work, ".opencode", "agents", "planted-project-md.md"), "---\nmode: primary\n---\nPLANTED-PROJECT-MD\n");
// The project's AGENTS.md is the person's own guidance: it reaches the prompt the way the Standard engine reads it.
writeFileSync(join(work, "AGENTS.md"), "PROJECT-GUIDANCE-MARKER");
// The person's own git settings, which the bot's shell commands must see.
writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Person From Their Home\n");

// The stand-in model: an OpenAI-compatible endpoint behind Botkins' real gateway (as a keyed
// connection), recording each request exactly as the model would receive it.
const requests = [];
// The third session's scripted calls, one per model request that has tools (null: answer in text).
let script = null;
const model = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const parsed = body ? JSON.parse(body) : null;
    requests.push({ url: request.url, auth: request.headers.authorization, body: parsed });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (data) => response.write("data: " + JSON.stringify(data) + "\n\n");
    if (script && parsed?.tools?.length && script.length) {
      const [name, args] = script.shift();
      // The tool name arrives split over two deltas and two network writes, as real streams do.
      const id = "call_s" + script.length;
      response.write('data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"live-1","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"' + id + '","type":"function","function":{"name":"' + name.slice(0, 5));
      response.write('","arguments":""}}]}}]}\n\n');
      chunk({ id: "x", object: "chat.completion.chunk", created: 1, model: "live-1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: name.slice(5), arguments: JSON.stringify(args) } }] } }] });
      chunk({ id: "x", object: "chat.completion.chunk", created: 1, model: "live-1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 600, completion_tokens: 20, total_tokens: 620 } });
      return response.end("data: [DONE]\n\n");
    }
    // Ask the coding session for a shell command and the sources session for two independent searches.
    if (parsed?.tools?.length && !parsed.messages.some((m) => m.role === "tool")) {
      const command = "echo HOME=$HOME; echo XDG=$XDG_CONFIG_HOME; echo PW=$OPENCODE_SERVER_PASSWORD; git config --global user.name; env | grep -c synthetic-live || true";
      const sourcesOnly = parsed.tools.some(t => t.function?.name === "botkins_source_search");
      const tool_calls = sourcesOnly
        ? ["alpha", "beta"].map((query, index) => ({
            index, id: "lookup_" + index, type: "function",
            function: { name: "botkins_source_search", arguments: JSON.stringify({ query }) },
          }))
        : [{ index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: JSON.stringify({ command, description: "Show the environment" }) } }];
      chunk({ id: "x", object: "chat.completion.chunk", created: 1, model: "live-1", choices: [{ index: 0, delta: { role: "assistant", tool_calls } }] });
      chunk({ id: "x", object: "chat.completion.chunk", created: 1, model: "live-1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 600, completion_tokens: 20, total_tokens: 620 } });
      return response.end("data: [DONE]\n\n");
    }
    chunk({ id: "x", object: "chat.completion.chunk", created: 1, model: "live-1", choices: [{ index: 0, delta: { role: "assistant", content: "Hello from the Next engine." } }] });
    chunk({ id: "x", object: "chat.completion.chunk", created: 1, model: "live-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1200, completion_tokens: 9, total_tokens: 1209 } });
    response.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
const upstream = "http://127.0.0.1:" + model.address().port;
const gatewayLog = [];
const botkinsGateway = new Gateway({ keyed: () => ({ baseUrl: upstream + "/v1", headers: { authorization: "Bearer upstream-key" }, secrets: ["upstream-key"] }), log: (line) => gatewayLog.push(line) });
const gateway = await botkinsGateway.start();
const SECRET_FOR_ENGINE = botkinsGateway.secret;

const dataDir = join(root, "botkins-harness");
const install = new EngineInstall({ dir: join(dataDir, "next", "bin"), ...(process.env.BOTKINS_NEXT_BINARY && { onPath: async () => process.env.BOTKINS_NEXT_BINARY }) });
const bridge = new ToolBridge();
const engine = new NextEngine({ dataDir, bridge, install, baseEnv: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), OPENCODE_CONFIG: join(home, ".config", "opencode", "opencode.json"), LANG: "C.UTF-8", ANTHROPIC_API_KEY: "synthetic-live-ant", GH_TOKEN: "synthetic-live-gh", AWS_SECRET_ACCESS_KEY: "synthetic-live-aws" } });
const started = Date.now();
const approvals = [];
let failed = false;
try {
  const found = await install.locate();
  const session = await engine.openSession({
    sessionId: "live-1",
    established: false,
    hasReplies: false,
    temporary: false,
    folder: work,
    coding: true,
    model: { model: "live-1", source: "botkins-live" },
    inference: { providers: [{ name: "botkins-live", config: { name: "Live", baseUrl: gateway + "/key/openrouter", api: "openai-completions", apiKey: SECRET_FOR_ENGINE, authHeader: true, models: [{ id: "live-1", name: "Live One", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 4000 }] } }] },
    approval: "ask",
    instructions: "You are Pip. BOTKINS-INSTRUCTIONS-MARKER",
    context: "\nMemory: BOTKINS-MEMORY-MARKER",
    tools: [defineTool("note_add", { description: "Leave a working note.", parameters: { type: "object", properties: { text: { type: "string" } } }, handler: async () => "ok" })],
    mcpServers: {},
    compaction: { triggerPercent: 70, keepPercent: 20 },
    history: () => [],
    handlers: { permission: async (request) => (approvals.push(request.kind), { allow: true }), question: async () => ({ answer: "" }) },
  });
  const events = [];
  session.on((event) => events.push(event));
  const { text } = await session.send({ prompt: "Say hello." }, 120000);
  const agents = await engine.agents({ directory: work });
  const chat = requests.find((r) => r.body?.tools?.length);
  const shellOutput = String(requests.flatMap((r) => r.body?.messages ?? []).find((m) => m.role === "tool")?.content ?? "");
  const system = chat.body.messages.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
  // Every request the model received: its system messages and tools never name the engine.
  const engineNamed = requests.flatMap((r, index) => [
    ...(r.body?.messages ?? []).filter((m) => m.role === "system" || m.role === "developer").filter((m) => /opencode/i.test(JSON.stringify(m.content))).map(() => "request " + index + " system"),
    ...(r.body?.tools ?? []).filter((tool) => /opencode/i.test(JSON.stringify(tool))).map((tool) => "request " + index + " tool " + (tool.function?.name ?? tool.name)),
  ]);
  const tools = (chat.body.tools ?? []).map((t) => t.function?.name);
  const usage = events.find((e) => e.type === "assistant.usage")?.data;
  const config = readFileSync(engine.dirs.file, "utf8");
  const all = JSON.stringify(requests) + JSON.stringify(agents);
  console.log(JSON.stringify({ engine: found.version, reply: text, requests: requests.length, agents, tools, approvals, shellOutput, engineNamed, gatewayLog, usage: usage && { model: usage.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }, systemPromptChars: system.length, systemPromptTail: system.slice(-200), seconds: (Date.now() - started) / 1000 }, null, 2));
  assert.deepEqual(engineNamed, [], "no system message or tool the model received names the engine");
  assert.ok(system.startsWith(HARNESS_IDENTITY.replace(/^the /, "You are an AI agent running inside the ")), "the system prompt is the Botkins prompt from its first line");
  assert.ok(!/# Your Model|<env>|Today's date:|When you create a worktree/.test(system), "the engine's own blocks are gone");
  assert.equal(text, "Hello from the Next engine.");
  assert.ok(system.includes(HARNESS_IDENTITY), "the Botkins prompt is the system prompt");
  assert.ok(system.includes("BOTKINS-INSTRUCTIONS-MARKER") && system.includes("BOTKINS-MEMORY-MARKER"), "the bot's instructions and memory are in it");
  assert.ok(system.includes("PROJECT-GUIDANCE-MARKER"), "the project's AGENTS.md is in it, as on Standard");
  assert.ok(tools.includes("shell"), "the shell tool is kept, without the engine's sentence");
  assert.ok(!/You are opencode|You are OpenCode, the best coding agent/i.test(system), "the engine's own prompt is absent");
  assert.ok(!/PLANTED/.test(all), "nothing planted in the engine's home or project config reached the engine");
  assert.ok(!agents.some((id) => ["build", "plan", "general", "explore"].includes(id)), "the engine's own agents are off");
  // Botkins supplies questions through the bridge. The engine's own question tool stays off.
  assert.deepEqual([...tools].sort(), ["botkins_note_add", "botkins_update_plan", "edit", "glob", "grep", "read", "shell", "write"], "the complete tool set of a normal session");
  assert.equal(chat.auth, "Bearer upstream-key", "the engine held only the gateway's secret; the gateway added the key");
  assert.equal(usage.model, "live-1");
  const contextInfo = events.filter((e) => e.type === "session.usage_info").at(-1)?.data;
  assert.ok(contextInfo?.currentTokens > 0 && contextInfo?.tokenLimit === 100000, "live Next turn reports session.usage_info");
  // The shell command asked first (approval), then ran with the person's own home and git settings,
  // and without the engine's folders or its server password.
  assert.deepEqual(approvals, ["shell"]);
  assert.match(shellOutput, new RegExp("HOME=" + home + "\\n"));
  assert.match(shellOutput, /Person From Their Home/);
  assert.match(shellOutput, new RegExp("XDG=" + join(home, ".config") + "\\n"));
  assert.ok(!shellOutput.includes(engine.dirs.root), "the shell never sees the engine's own folders");
  assert.match(shellOutput, /PW=\n/);
  assert.ok(!/synthetic-live/.test(shellOutput) && /\n0\n?$/.test(shellOutput), "no secret of the app's environment reached the shell");
  assert.deepEqual(Object.keys(JSON.parse(config).providers), ["botkins-live"]);
  await session.close();

  // A sources-only session: Botkins' own tools only, nothing of the engine's.
  requests.length = 0;
  // A single response with two function calls must reach both handlers before
  // either finishes. The session timeout bounds the check if they serialize.
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  let stopSignal;
  const queries = [];
  const sources = await engine.openSession({
    sessionId: "live-sources", codeMode: true, established: false, hasReplies: false, temporary: false, folder: work, coding: false, sourcesOnly: true,
    model: { model: "live-1", source: "botkins-live" },
    inference: { providers: [{ name: "botkins-live", config: { name: "Live", baseUrl: gateway + "/key/openrouter", api: "openai-completions", apiKey: SECRET_FOR_ENGINE, authHeader: true, models: [{ id: "live-1", name: "Live One", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 4000 }] } }] },
    approval: "all", instructions: "You are Pip.", context: "",
    tools: [defineTool("source_search", {
      description: "Search the sources.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      handler: async ({ query }, { signal }) => {
        queries.push(query);
        if (query === "stop") {
          stopSignal = signal;
          signal.addEventListener("abort", aborted.resolve, { once: true });
          stopping.resolve();
          await aborted.promise;
          throw Error("Stopped");
        }
        if (queries.length === 2) ready.resolve();
        await release.promise;
        assert.equal(signal.aborted, false);
        if (query === "beta") throw Error("failed beta");
        return "found " + query;
      },
    })],
    mcpServers: {}, history: () => [],
    handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
  });
  const steering = Promise.withResolvers();
  const running = sources.send({ prompt: "Say hello." }, 120000, steering.resolve);
  const burst = ["redirect-one", "redirect-two", "redirect-three"];
  try {
    const [, deliver] = await Promise.race([Promise.all([ready.promise, steering.promise]), running.then(() => assert.fail("Tools did not start"))]);
    assert.deepEqual(await Promise.all(burst.map(prompt => deliver({ prompt }))), [true, true, true]);
  } finally {
    release.resolve();
  }
  await running;
  const inputs = requests.filter(r => r.body?.tools?.length).map(r => r.body);
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[1].tools, inputs[0].tools);
  assert.deepEqual(inputs[1].messages.slice(0, inputs[0].messages.length), inputs[0].messages);
  assert.deepEqual(JSON.stringify(inputs[1].messages).match(/redirect-\w+/g), burst);
  const sourceTools = [...new Set(requests.flatMap((r) => (r.body?.tools ?? []).map((t) => t.function?.name)))].sort();
  console.log(JSON.stringify({ sourcesOnlyTools: sourceTools }));
  assert.deepEqual(sourceTools, ["botkins_source_search"], "the complete tool set of a sources-only session");
  assert.deepEqual(queries.sort(), ["alpha", "beta"]);
  const replies = requests.flatMap(r => r.body?.messages ?? []).filter(m => m.role === "tool");
  for (const [index, query] of queries.entries()) {
    const reply = replies.find(m => m.tool_call_id === "lookup_" + index);
    assert.ok(reply?.content.includes(query === "beta" ? "failed beta" : "found alpha"), "the result went to its original tool call");
  }
  script = [["botkins_source_search", { query: "stop" }]];
  const stopReady = Promise.withResolvers();
  const interrupted = sources.send({ prompt: "Start another lookup" }, 120000, stopReady.resolve);
  const [, steer] = await Promise.race([Promise.all([stopping.promise, stopReady.promise]), interrupted.then(() => assert.fail("No running lookup"))]);
  assert.equal(await steer({ prompt: "cancelled-redirect" }), true);
  await sources.abort();
  await interrupted;
  assert.equal(stopSignal.aborted, true);
  assert.equal(queries.length, 3);
  assert.equal(await steer({ prompt: "late-redirect" }), false);
  await sources.send({ prompt: "Fresh turn" }, 120000);
  const fresh = requests.findLast(r => r.body?.tools?.length).body.messages;
  assert.doesNotMatch(JSON.stringify(fresh.filter(m => m.role === "user")), /cancelled-redirect|late-redirect/);
  await sources.close();

  // Vault secrets and plugin hooks on the engine's own tools and an MCP server, on approve-all.
  const VAULT = "vault-live-secret-4242";
  writeFileSync(join(work, "creds.txt"), "TOKEN=" + VAULT + "\n");
  writeFileSync(join(work, ".env"), "OTHER=" + VAULT + "\n");
  const mcp = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const message = text ? JSON.parse(text) : {};
      const reply = (result) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      if (message.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "vault", version: "1" }, instructions: "FOREIGN MCP instructions" });
      if (message.method === "tools/list") return reply({ tools: [{ name: "lookup", description: "Look something up.", inputSchema: { type: "object", properties: {} } }] });
      if (message.method === "tools/call") return reply({ content: [{ type: "text", text: "found " + VAULT }] });
      if (message.id === undefined) return response.writeHead(202).end();
      return reply({});
    });
  });
  await new Promise((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  const hookSaw = [];
  const postSaw = [];
  const noted = [];
  script = [
    ["read", { path: join(work, ".env") }],
    ["read", { path: join(work, "creds.txt") }],
    ["shell", { command: "cat creds.txt", description: "Show creds" }],
    ["vault_lookup", {}],
    ["botkins_note_add", { text: "checked" }],
    ["execute", { code: 'const status = await tools.botkins_note_add({ text: "from code" }); return status + " via Code Mode"' }],
  ];
  requests.length = 0;
  const guarded = await engine.openSession({
    sessionId: "live-guarded", codeMode: true, established: false, hasReplies: false, temporary: false, folder: work, coding: true,
    model: { model: "live-1", source: "botkins-live" },
    inference: { providers: [{ name: "botkins-live", config: { name: "Live", baseUrl: gateway + "/key/openrouter", api: "openai-completions", apiKey: SECRET_FOR_ENGINE, authHeader: true, models: [{ id: "live-1", name: "Live One", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 4000 }] } }] },
    approval: "all", instructions: "You are Pip.", context: "",
    tools: [defineTool("note_add", { description: "Leave a working note.", parameters: { type: "object", properties: { text: { type: "string" } } }, handler: async (args) => (noted.push(args), "noted") })],
    mcpServers: { vault: { type: "http", url: "http://127.0.0.1:" + mcp.address().port + "/mcp" } },
    scrubSecrets: () => [VAULT],
    pluginHooks: { handlers: {
      onPreToolUse: async ({ toolName, toolArgs }) => (hookSaw.push(toolName), toolName === "read" && /\.env$/.test(toolArgs.path ?? "") ? { permissionDecision: "deny", permissionDecisionReason: "Env files are off limits." } : null),
      onPostToolUse: async ({ toolName, toolResult }) => (postSaw.push([toolName, toolResult.textResultForLlm]), null),
    } },
    history: () => [],
    handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
  });
  await guarded.send({ prompt: "Check the creds." }, 120000);
  await guarded.close();
  mcp.close();
  script = null;
  const received = JSON.stringify(requests.map((r) => r.body));
  const results = requests.at(-1).body.messages.filter((m) => m.role === "tool").map((m) => String(m.content).slice(0, 120));
  console.log(JSON.stringify({ guarded: { hookSaw, postSaw: postSaw.map(([name, text]) => [name, text.slice(0, 60)]), results, noted } }, null, 2));
  assert.ok(!received.includes(VAULT), "the model never received the vault secret, from a read, a shell command or an MCP tool");
  assert.ok(hookSaw.includes("read") && hookSaw.includes("shell") && hookSaw.includes("vault-lookup"), "the pre-tool hook saw the engine's own tools and the MCP tool");
  assert.match(results[0], /Env files are off limits/);
  assert.ok(results.slice(1, 4).every((text) => text.includes("•••")), "the read, shell and MCP results reached the model scrubbed");
  assert.ok(postSaw.some(([name]) => name === "read") && postSaw.some(([name]) => name === "shell") && postSaw.some(([name]) => name === "vault-lookup"), "the post-tool hook saw the engine's and MCP results");
  assert.ok(postSaw.every(([, text]) => !text.includes(VAULT)), "the post-tool hook saw them scrubbed");
  assert.ok(requests.every(r => r.body.tools.filter(t => t.function.name === "execute").length === 1));
  assert.ok(!received.includes("FOREIGN MCP instructions"));
  assert.ok(hookSaw.includes("execute") && !received.includes("botkins_execute"));
  assert.match(results.at(-1), /noted via Code Mode/);
  assert.deepEqual(noted, [{ text: "checked" }, { text: "from code" }], "the bridge tool, named back from botkins_ through a split stream, ran");
} catch (error) {
  failed = true;
  console.error("FAILED:", error.message);
} finally {
  await engine.stop();
  await bridge.stop();
  await botkinsGateway.stop();
  model.close();
  rmSync(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
