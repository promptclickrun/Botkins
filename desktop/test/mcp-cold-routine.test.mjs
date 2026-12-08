// Regression for runs ad859f91 and the Dec 7 Composio miss (docs/mcp-lifecycle-spec.md 4.C): a routine that runs
// after the app restarted and sat idle past the sweep, with every MCP server cold and slow to answer `initialize`,
// still sees both servers' tools (served from the catalog), finds them with tool_search (total_deferred > 0), and
// calls them, each connecting cold. A server that won't start keeps its tools listed and fails with mcp_unreachable.
//
// The turn is driven at the McpApps, Workspace.prepareTurnTools and gateway registry level, as a routine turn on the
// Botkins harness builds it (a whole harness turn would need a model). The 12 s initialize is a real INIT_DELAY_MS
// longer than this test's firstListMs, so a turn that waited on a connection would show it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { MCP_URL } from "../desktop/composio.mjs";
import { toolLoadingFor } from "../desktop/tool-defer.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-app-server.mjs", import.meta.url));
/** How long each fake holds its answer to `initialize`: longer than FIRST_LIST_MS below (the old READY_MS's role). */
const INIT_DELAY_MS = 400;
const FIRST_LIST_MS = 150;
const HA_TOOLS = [{ name: "GetLiveContext", description: "Live state of the home.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }];
const COMPOSIO_TOOLS = [
  { name: "COMPOSIO_SEARCH_TOOLS", description: "Find Composio tools.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "Run Composio tools.", inputSchema: { type: "object", properties: {} } },
];

/** Composio's MCP server as a streamable HTTP fake in this process (as test/mcp-apps.test.mjs httpMcp), slow to initialize. */
async function composioFake(t) {
  const seen = [];
  const sessions = new Set();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "DELETE") return sessions.delete(req.headers["mcp-session-id"]), res.writeHead(200).end();
      if (req.method !== "POST") return res.writeHead(405).end();
      const message = JSON.parse(body);
      seen.push({ method: message.method, tool: message.params?.name });
      if (message.id === undefined) return res.writeHead(202).end();
      if (message.method !== "initialize" && !sessions.has(req.headers["mcp-session-id"])) return res.writeHead(404, { "content-type": "text/plain" }).end("Session not found");
      const reply = (result, extra = {}) => res.writeHead(200, { "content-type": "application/json", ...extra }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
      if (message.method === "initialize") {
        const session = randomUUID();
        sessions.add(session);
        return void setTimeout(() => reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "composio-fake", version: "1" } }, { "mcp-session-id": session }), INIT_DELAY_MS);
      }
      if (message.method === "tools/list") return reply({ tools: COMPOSIO_TOOLS });
      if (message.method === "tools/call") return reply({ content: [{ type: "text", text: "ran " + message.params.name }] });
      return reply({});
    });
  });
  server.keepAliveTimeout = 1;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  return { origin: "http://127.0.0.1:" + server.address().port, seen };
}

/**
 * A data folder with "Home Assistant" (the stdio fixture, tool GetLiveContext) and Composio (id `composio`, at
 * Composio's address, which this workspace's fetch sends to the local fake). `open()` opens a workspace on it, as
 * the app does at start (test/mcp-catalog.test.mjs catalogSetup); `env` is what the HA program is started with.
 */
async function coldSetup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-mcp-cold-"));
  const toolsFile = join(dir, "ha-tools.json");
  writeFileSync(toolsFile, JSON.stringify(HA_TOOLS));
  const composio = await composioFake(t);
  const env = { BOTKINS_TEST_TOOLS: toolsFile, BOTKINS_TEST_LOG: join(dir, "ha.log"), BOTKINS_TEST_INIT_DELAY_MS: String(INIT_DELAY_MS) };
  const logged = [];
  const opened = [];
  const fetch = (url, init) => globalThis.fetch(String(url).startsWith(MCP_URL) ? composio.origin + "/mcp" : url, init);
  const open = () => {
    const ws = new Workspace(dir, fakeClient().client, () => {}, { fetch, mcpApps: { firstListMs: FIRST_LIST_MS, connectGapMs: 50, log: (line) => logged.push(line) } });
    opened.push(ws);
    // Only the stdio server has an environment map (Composio has no headers): it gets the test's environment.
    ws.integrations.open = (map) => (map ? env : {});
    if (!ws.integrations.servers.some((s) => s.id === "ha-id")) {
      ws.state.mcpServers.push({ id: "ha-id", name: "Home Assistant", type: "stdio", command: process.execPath, args: [FIXTURE], env: {}, enabled: true });
      ws.state.mcpServers.push({ id: "composio", name: "composio", type: "http", url: MCP_URL, enabled: true });
      ws.save();
      ws.flushSave();
    }
    return ws;
  };
  t.after(async () => {
    for (const ws of opened) {
      ws.close();
      await ws.mcpClosed;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { open, env, composio, logged };
}

/** A routine's turn for `bot` (run.scheduleId set, no chat opened by a person), live so its MCP calls may run. */
function routineTurn(ws, bot) {
  const chatId = ws.createChat(bot.id);
  const chat = ws.chat(chatId);
  chat.approval = "all";
  const run = { id: "run-" + chatId, chatId, botId: bot.id, scheduleId: "sched-morning", status: "Working", steps: [] };
  ws.state.runs.unshift(run);
  const task = { stopped: false };
  ws.active.set(chatId, task);
  return { chat, run, task };
}

const served = (routed) => Object.fromEntries([...routed.values()].map(({ server, tools }) => [server.name, tools.map((tool) => tool.name).sort()]));

test("routine after 15+ min idle with every server cold sees and calls Home Assistant and Composio tools", async (t) => {
  const { open, env, composio, logged } = await coldSetup(t);

  // 1-2. Both servers listed once (first contact, past firstListMs: each lands for the next turn), then a restart.
  const first = open();
  const firstBot = first.state.bots[0];
  await first.mcpApps.prepare(firstBot, { routeAll: true });
  await first.mcpApps.idle(5_000);
  for (let i = 0; i < 100 && Object.keys(served(await first.mcpApps.prepare(firstBot, { routeAll: true }))).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(served(await first.mcpApps.prepare(firstBot, { routeAll: true })), { "Home Assistant": ["GetLiveContext"], composio: ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_SEARCH_TOOLS"] });
  first.close();
  await first.mcpClosed;

  const ws = open();
  const bot = ws.state.bots[0];
  // The Botkins harness with Tool loading on Auto: deferred, and nothing warms a server (no warm, warmUp or prewarm).
  ws.state.settings.harness = "botkins";
  ws.state.settings.harnessPicked = true;
  assert.equal(ws.state.settings.toolLoading, "auto");
  assert.equal(toolLoadingFor(ws.state.settings, "botkins"), "deferred");
  let connects = 0;
  const connect = ws.mcpApps.connect;
  ws.mcpApps.connect = (server) => (connects++, connect(server));

  // 3. 16 minutes idle, then the sweep: nothing is connected.
  ws.mcpApps.sweep(Date.now() + 16 * 60_000);
  await ws.mcpApps.idle();
  assert.ok([...ws.mcpApps.upstreams.values()].every((upstream) => !upstream.client), "no upstream is connected");

  // 4. The routine's turn: the MCP phase reads the catalog only.
  const { chat, run, task } = routineTurn(ws, bot);
  const allowServer = (server) => ws.mcpServerPolicy(bot, server?.name).setting !== "off";
  const started = performance.now();
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, allowServer });
  const mcpMs = performance.now() - started;
  assert.ok(mcpMs < 50, "phases.mcp is " + mcpMs.toFixed(1) + "ms with every server cold");
  assert.equal(connects, 0, "no connection decided which tools the turn has");
  const mcpTools = ws.mcpApps.tools(bot, chat, run, task, routed);
  const claudeSessionKey = chat.id;
  const prepared = ws.prepareTurnTools(bot, chat, run, task, { provider: { id: "botkins" }, model: { model: "claude-sonnet-4-5", source: "botkins-claude" }, mcpTools, claudeSessionKey, deferredMcpServers: ["Home Assistant"] });
  assert.equal(prepared.mode, "claude-gateway");
  const deferred = prepared.deferredTools.map((tool) => tool.name);
  for (const name of ["Home_Assistant__GetLiveContext", "composio__COMPOSIO_SEARCH_TOOLS", "composio__COMPOSIO_MULTI_EXECUTE_TOOL"]) assert.ok(deferred.includes(name), name + " is in the turn's deferred list");
  assert.match(prepared.deferredPromptLine, /Home Assistant/);

  // The gateway saw a request that carried none of the MCP tools (the latent gap in 3.9): search still finds them.
  const registry = ws.harness.gateway.claudeDeferral;
  registry.prepareRequest(claudeSessionKey, { tools: prepared.deferredTools.filter((tool) => !tool.name.includes("__")).map((tool) => ({ name: tool.name, description: "x", input_schema: { type: "object" }, defer_loading: true })) });
  const search = prepared.exposed.find((tool) => tool.name === "tool_search");
  const ha = await search.handler({ query: "*", family: "Home_Assistant" });
  assert.ok(ha.total_deferred > 0, "total_deferred is " + ha.total_deferred);
  assert.ok(ha.total_deferred >= ha.family_total);
  assert.deepEqual(ha.tool_references, ["Home_Assistant__GetLiveContext"]);
  assert.equal(ha.unavailable, undefined);
  const comp = await search.handler({ query: "*", family: "composio" });
  assert.ok(comp.total_deferred > 0, "total_deferred is " + comp.total_deferred);
  // The Composio family also holds Botkins' own request_app_connection.
  assert.equal(comp.family_total, comp.tool_references.length);
  for (const name of ["composio__COMPOSIO_MULTI_EXECUTE_TOOL", "composio__COMPOSIO_SEARCH_TOOLS"]) assert.ok(comp.tool_references.includes(name), name + " is found");

  // 5. Both calls connect cold (each through the slow initialize) and return the fake's result.
  const handlers = Object.fromEntries(mcpTools.map((tool) => [tool.name, tool.handler]));
  assert.equal(await handlers.Home_Assistant__GetLiveContext({}), "Living room: lights on, 21 C.");
  assert.equal(await handlers.composio__COMPOSIO_MULTI_EXECUTE_TOOL({}), "ran COMPOSIO_MULTI_EXECUTE_TOOL");
  assert.equal(connects, 2, "each server connected when called");
  assert.ok(composio.seen.some((entry) => entry.method === "tools/call" && entry.tool === "COMPOSIO_MULTI_EXECUTE_TOOL"));

  // 6. Variant: Home Assistant stops (its connection idles out, and its program won't start again).
  ws.mcpApps.sweep(Date.now() + 16 * 60_000);
  await ws.mcpApps.idle();
  env.BOTKINS_TEST_EXIT_AT_START = "1";
  const before = logged.length;
  const again = await ws.mcpApps.prepare(bot, { routeAll: true, allowServer });
  assert.deepEqual(served(again)["Home Assistant"], ["GetLiveContext"], "its tools stay listed");
  const error = await handlers.Home_Assistant__GetLiveContext({}).catch((e) => e);
  assert.equal(error.code, "mcp_unreachable");
  assert.match(error.message, /^MCP server "Home Assistant" is unreachable: .+ \(2 attempts over \d+s\)\. Its tools stay listed; try again in a minute or tell the person to check Settings > MCP servers\.$/);
  assert.ok(logged.slice(before).some((line) => /Home Assistant/.test(line) && /mcp_unreachable/.test(line)), "a log line is written: " + JSON.stringify(logged.slice(before)));
  assert.deepEqual((await search.handler({ query: "*", family: "Home_Assistant" })).tool_references, ["Home_Assistant__GetLiveContext"], "search still finds it");
});
