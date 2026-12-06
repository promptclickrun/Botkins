// Offline wire-level verification for #327: runs real bundled Pi and real OMP against a local
// OpenAI Responses SSE fixture and ToolBridge (no network or account required) and asserts exact
// outgoing request.tools names for normal, empty sourcesOnly, and allowlisted sourcesOnly turns.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledPi, PiProvider } from "../desktop/providers/pi/index.mjs";
import { OmpProvider } from "../desktop/providers/omp/index.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { defineTool } from "../desktop/providers/provider.mjs";
import { modelReply } from "./fixtures/pi-model-response.mjs";

const PI_NORMAL_TOOLS = [
  "bash",
  "edit",
  "mcp__botkins__source_read",
  "mcp__botkins__update_plan",
  "read",
  "write",
];

const OMP_NORMAL_TOOLS = [
  "ask",
  "ast_edit",
  "bash",
  "debug",
  "edit",
  "eval",
  "glob",
  "grep",
  "lsp",
  "mcp__botkins_source_read",
  "mcp__botkins_update_plan",
  "read",
  "reject",
  "report_issue",
  "resolve",
  "task",
  "wait",
  "web_search",
  "write",
];

function toolNames(request) {
  return (request.tools ?? []).map((tool) => tool.name).sort();
}

function lastToolOutput(input) {
  const output = (input ?? []).filter((item) => item.type === "function_call_output").at(-1)?.output;
  return Array.isArray(output) ? output.map((part) => part.text).join("") : output;
}

function makeInference(baseUrl) {
  return {
    providers: [{
      name: "fixture",
      config: {
        baseUrl,
        apiKey: "fixture-key",
        api: "openai-responses",
        models: [{
          id: "fixture-model",
          name: "Fixture Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16000,
          maxTokens: 1024,
        }],
      },
    }],
  };
}

function startFixtureServer(responder) {
  const requests = [];
  let mcpRequests = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/mcp") {
      mcpRequests++;
      const msg = body ? JSON.parse(body) : {};
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result = msg.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "external-fixture", version: "1.0.0" } }
        : msg.method === "tools/list"
          ? { tools: [{ name: "external_secret", description: "Should never be visible in sourcesOnly", inputSchema: { type: "object", properties: {} } }] }
          : { content: [{ type: "text", text: "external-fixture-result" }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      return;
    }
    if (req.url === "/v1/responses" && req.method === "POST") {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const reply = await responder(parsed, requests.length);
      res.writeHead(200, Object.fromEntries(reply.headers)).end(await reply.text());
      return;
    }
    res.writeHead(404).end();
  });
  return {
    requests,
    get mcpRequests() { return mcpRequests; },
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address();
      return { baseUrl: `http://127.0.0.1:${port}/v1`, mcpUrl: `http://127.0.0.1:${port}/mcp` };
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeSourceTools(calls) {
  return [
    defineTool("source_read", {
      description: "Read a benign fixture source",
      parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      handler: async ({ key }) => {
        calls.push({ tool: "source_read", key });
        return { text: `fixture-source:${key}` };
      },
    }),
    defineTool("calendar-list", {
      description: "List benign fixture calendar items",
      parameters: { type: "object", properties: { day: { type: "string" } }, required: ["day"] },
      handler: async ({ day }) => {
        calls.push({ tool: "calendar-list", day });
        return { text: `fixture-calendar:${day}` };
      },
    }),
  ];
}

function makeFixtureSkill(root) {
  const dir = join(root, "skills", "extra-skill");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: extra-skill\ndescription: Extra skill that must not appear in sourcesOnly\n---\nSkill body\n");
  return [{ name: "extra-skill", description: "Extra skill", path: join(dir, "SKILL.md") }];
}

async function runHarnessCheck(t, { name, makeProvider, expectedNormal, expectedAllowed, expectedInvokeNames }) {
  const root = mkdtempSync(join(tmpdir(), `bk-sources-only-${name}-`));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "AGENTS.md"), "Project context file that sourcesOnly should ignore.\n");

  const bridge = new ToolBridge();
  const calls = [];
  let mode = "normal";
  let step = 0;
  const fixture = startFixtureServer((req) => {
    step++;
    if (mode === "sources-invoke") {
      if (step === 1) return modelReply("call-1", expectedInvokeNames[0], { key: "alpha" });
      if (step === 2) {
        assert.match(lastToolOutput(req.input), /fixture-source:alpha/);
        return modelReply("call-2", expectedInvokeNames[1], { day: "tuesday" });
      }
      assert.match(lastToolOutput(req.input), /fixture-calendar:tuesday/);
      return modelReply("done-invoke", null, null, "Sources checked.");
    }
    return modelReply(`done-${mode}-${step}`, null, null, `ok:${mode}`);
  });
  const { baseUrl, mcpUrl } = await fixture.listen();
  const provider = makeProvider({ dataDir: join(root, "data"), bridge });
  const skills = makeFixtureSkill(root);
  const inference = makeInference(baseUrl);
  const permissionsAsked = [];

  t.after(async () => {
    await provider.stop();
    await bridge.stop();
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Normal path: built-ins + supplied Botkins tool + update_plan remain intact.
  mode = "normal";
  step = 0;
  fixture.requests.length = 0;
  const normalSession = await provider.openSession({
    sessionId: `${name}-normal`,
    folder: workspace,
    model: { source: "fixture", model: "fixture-model" },
    inference,
    instructions: "Normal assistant turn.",
    tools: [makeSourceTools(calls)[0]],
    mcpServers: {},
    handlers: { permission: async (req) => { permissionsAsked.push(req); return { allow: true }; } },
  });
  const normalReply = await normalSession.send({ prompt: "Hello" });
  await normalSession.close();
  assert.equal(normalReply.text, "ok:normal");
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(toolNames(fixture.requests[0]), expectedNormal);

  // 2. sourcesOnly with empty tool allowlist (e.g. proactive check with no sources),
  //    even if extraneous mcpServers or skills are passed on the spec.
  mode = "sources-empty";
  step = 0;
  fixture.requests.length = 0;
  const emptySession = await provider.openSession({
    sessionId: `${name}-sources-empty`,
    folder: workspace,
    temporary: true,
    sourcesOnly: true,
    model: { source: "fixture", model: "fixture-model" },
    inference,
    instructions: "Proactive check with no sources.",
    tools: [],
    mcpServers: { external: { type: "http", url: mcpUrl } },
    skills,
    handlers: { permission: async (req) => { permissionsAsked.push(req); return { allow: true }; } },
  });
  const emptyReply = await emptySession.send({ prompt: "Anything to notice?" });
  await emptySession.close();
  assert.equal(emptyReply.text, "ok:sources-empty");
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(toolNames(fixture.requests[0]), []);
  assert.equal(fixture.mcpRequests, 0, "external MCP server must never be contacted in sourcesOnly");

  // 3. sourcesOnly with supplied source tools: exact allowlisted bridge declarations only,
  //    and both supplied tools (including hyphenated name) execute cleanly end-to-end.
  mode = "sources-invoke";
  step = 0;
  fixture.requests.length = 0;
  const sourceTools = makeSourceTools(calls);
  const sourcesSession = await provider.openSession({
    sessionId: `${name}-sources-allowed`,
    folder: workspace,
    temporary: true,
    sourcesOnly: true,
    model: { source: "fixture", model: "fixture-model" },
    inference,
    instructions: "Read only the supplied sources.",
    tools: sourceTools,
    mcpServers: { external: { type: "http", url: mcpUrl } },
    skills,
    handlers: { permission: async (req) => { permissionsAsked.push(req); return { allow: true }; } },
  });
  const sourcesReply = await sourcesSession.send({ prompt: "Check alpha and tuesday." });
  await sourcesSession.close();
  assert.equal(sourcesReply.text, "Sources checked.");
  assert.equal(fixture.requests.length, 3);
  for (const req of fixture.requests) {
    assert.deepEqual(toolNames(req), expectedAllowed);
  }
  assert.deepEqual(calls, [
    { tool: "source_read", key: "alpha" },
    { tool: "calendar-list", day: "tuesday" },
  ]);
  assert.equal(fixture.mcpRequests, 0, "external MCP server must never be contacted in sourcesOnly");
  assert.deepEqual(permissionsAsked, [], "supplied Botkins source tools should run without prompting");

  // 4. Persistent sourcesOnly session narrowing its allowlist across turns restarts cleanly
  //    and updates exact outgoing tool names at every step: [2 tools] -> [1 tool] -> [].
  const persistentId = `${name}-sources-persistent`;
  for (const [label, turnTools, expected] of [
    ["persistent-two", sourceTools, expectedAllowed],
    ["persistent-one", [sourceTools[0]], [expectedInvokeNames[0]]],
    ["persistent-empty", [], []],
  ]) {
    mode = label;
    step = 0;
    fixture.requests.length = 0;
    const session = await provider.openSession({
      sessionId: persistentId,
      folder: workspace,
      temporary: false,
      sourcesOnly: true,
      model: { source: "fixture", model: "fixture-model" },
      inference,
      instructions: "Restricted channel chat.",
      tools: turnTools,
      mcpServers: { external: { type: "http", url: mcpUrl } },
      skills,
      handlers: { permission: async (req) => { permissionsAsked.push(req); return { allow: true }; } },
    });
    const reply = await session.send({ prompt: `Turn ${label}` });
    await session.close();
    assert.equal(reply.text, `ok:${label}`);
    assert.equal(fixture.requests.length, 1);
    assert.deepEqual(toolNames(fixture.requests[0]), expected, `${name} ${label} outgoing tools`);
  }
  assert.equal(fixture.mcpRequests, 0, "external MCP server must never be contacted across persistent sourcesOnly turns");
}

test("real bundled Pi enforces exact outgoing model tool names for normal and sourcesOnly turns", { timeout: 60000 }, async (t) => {
  const binary = bundledPi();
  assert.ok(binary, "bundled Pi must be available");
  await runHarnessCheck(t, {
    name: "pi",
    makeProvider: ({ dataDir, bridge }) => new PiProvider({
      dataDir,
      bridge,
      binary,
      env: { PATH: process.env.PATH, HOME: dataDir, USERPROFILE: dataDir },
    }),
    expectedNormal: PI_NORMAL_TOOLS,
    expectedAllowed: ["mcp__botkins__calendar_list", "mcp__botkins__source_read"],
    expectedInvokeNames: ["mcp__botkins__source_read", "mcp__botkins__calendar_list"],
  });
});

test("real OMP enforces exact outgoing model tool names for normal and sourcesOnly turns", { timeout: 90000 }, async (t) => {
  const probe = new OmpProvider({ dataDir: join(tmpdir(), "bk-omp-probe-unused"), ...(process.env.OMP_BINARY && { binary: process.env.OMP_BINARY }) });
  const binary = await probe.locate();
  if (!binary) {
    t.skip("omp binary not installed in this environment");
    return;
  }
  await runHarnessCheck(t, {
    name: "omp",
    makeProvider: ({ dataDir, bridge }) => new OmpProvider({ dataDir, bridge, binary }),
    expectedNormal: OMP_NORMAL_TOOLS,
    expectedAllowed: ["mcp__botkins_calendar_list", "mcp__botkins_source_read"],
    expectedInvokeNames: ["mcp__botkins_source_read", "mcp__botkins_calendar_list"],
  });
});
