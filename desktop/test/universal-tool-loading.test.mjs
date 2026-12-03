// Universal toolLoading (always / deferred) + per-family policy (including MCP servers)
// across every provider/harness: copilot (Claude & non-Claude), claude, codex, pi, omp,
// opencode, acp, and keyed providers.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import {
  BRIDGE_TOOL_NAMES,
  formatDeferredPromptLine,
  resolveDeferralMode,
} from "../desktop/tool-defer.mjs";
import {
  mcpServerFamilyId,
  resolveMcpServerSetting,
} from "../desktop/tool-policy.mjs";
import { ClaudeDeferralRegistry } from "../desktop/harness/claude-defer.mjs";
import { proxyName } from "../desktop/mcp-apps.mjs";

const PLAIN_MCP_SCRIPT = `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.id === undefined) return;
  switch (req.method) {
    case "initialize":
      return send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "plain-mcp", version: "1.0.0" } } });
    case "tools/list":
      return send({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "echo", description: "Echo one local value", annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] } });
    case "tools/call":
      return send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "echo:" + String(req.params?.arguments?.value ?? "") }] } });
    default:
      return send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`;

/** Stub provider that captures every session spec passed to openSession() and replies cleanly. */
function makeStubProvider(id) {
  const specs = [];
  const makeSession = (spec) => {
    specs.push(spec);
    return {
      sessionId: spec.sessionId || `${id}-session`,
      send: async () => ({ text: "ok" }),
      abort: async () => {},
      disconnect: async () => {},
      setTools: async () => {},
      switchModel: async () => {},
    };
  };
  return {
    id,
    specs,
    openSession: async (spec) => makeSession(spec),
    delete: async () => {},
    models: async () => [],
  };
}

/** Build an isolated Workspace with two real local stdio MCP servers (HiveAttic and Home_Assistant). */
function makeMcpWorkspace(t, { providers = [], pluginServers = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-universal-tool-loading-"));
  const serverScript = join(dir, "plain-mcp.mjs");
  writeFileSync(serverScript, PLAIN_MCP_SCRIPT, "utf8");
  const ws = new Workspace(dir, async () => ({}), () => {});
  const byId = new Map(providers.map((p) => [p.id, p]));
  ws.runnerFor = async (choice) => {
    const pid = typeof choice === "object" && choice?.provider ? choice.provider : providers[0]?.id;
    return { provider: byId.get(pid) || providers[0], hosted: false, via: null };
  };
  ws.state.mcpServers.push(
    {
      id: "hiveattic-id",
      name: "HiveAttic",
      type: "stdio",
      command: process.execPath,
      args: [serverScript],
      enabled: true,
    },
    {
      id: "home-assistant-id",
      name: "Home_Assistant",
      type: "stdio",
      command: process.execPath,
      args: [serverScript],
      enabled: true,
    },
  );
  if (Object.keys(pluginServers).length) {
    const resolved = Object.fromEntries(
      Object.entries(pluginServers).map(([name, cfg]) => [
        name,
        cfg === "plain" ? { type: "stdio", command: process.execPath, args: [serverScript] } : cfg,
      ]),
    );
    ws.plugins.session = async () => ({ directories: [], mcpServers: { ...resolved }, hooks: undefined, ids: [] });
  }
  t.after(async () => {
    ws.mcpApps.close();
    ws.connects?.close?.();
    await new Promise((r) => setTimeout(r, 40));
    rmSync(dir, { recursive: true, force: true });
  });
  const bot = ws.state.bots[0];
  const openFor = async (chat, model, run) => {
    chat.model = model;
    const task = { stopped: false, run };
    ws.active.set(chat.id, task);
    return ws.openSession(chat, bot, run, task);
  };
  return { ws, bot, dir, openFor };
}

test("provider matrix x {always, deferred}: exact mode, exposed tools, and MCP server policy enforcement", async (t) => {
  const matrix = [
    { label: "copilot (Claude)", providerId: "copilot", model: { model: "claude-opus-4-7", source: "claude", provider: "copilot" }, expectedDeferred: "claude-gateway" },
    { label: "copilot (gemini-4-neon)", providerId: "copilot", model: { model: "gemini-4-neon", source: "copilot", provider: "copilot" }, expectedDeferred: "bridge" },
    { label: "claude", providerId: "claude", model: { model: "claude-sonnet-4-6", source: "claude", provider: "claude" }, expectedDeferred: "bridge" },
    { label: "codex", providerId: "codex", model: { model: "gpt-5.4", source: "chatgpt", provider: "codex" }, expectedDeferred: "bridge" },
    { label: "pi (Claude plan)", providerId: "pi", model: { model: "claude-sonnet-4-6", source: "botkins-claude", provider: "pi" }, expectedDeferred: "claude-gateway" },
    { label: "pi (non-Claude)", providerId: "pi", model: { model: "gpt-5.4", source: "openai", provider: "pi" }, expectedDeferred: "bridge" },
    { label: "omp (Claude plan)", providerId: "omp", model: { model: "claude-sonnet-4-6", source: "botkins-claude", provider: "omp" }, expectedDeferred: "claude-gateway" },
    { label: "omp (non-Claude)", providerId: "omp", model: { model: "gemini-4-neon", source: "copilot", provider: "omp" }, expectedDeferred: "bridge" },
    { label: "opencode", providerId: "opencode", model: { model: "gpt-5.4", source: "openai", provider: "opencode" }, expectedDeferred: "bridge" },
    { label: "acp", providerId: "acp", model: { model: "default", source: "acp", provider: "acp" }, expectedDeferred: "bridge" },
    { label: "keyed (openai)", providerId: "openai", model: { model: "gpt-4.1-nano", source: "openai", provider: "openai" }, expectedDeferred: "bridge" },
    { label: "keyed (ollama small)", providerId: "ollama", model: { model: "llama3.2:3b", source: "ollama", provider: "ollama" }, expectedDeferred: "bridge" },
  ];

  const stubProviders = [...new Set(matrix.map((m) => m.providerId))].map(makeStubProvider);
  const { ws, bot, openFor } = makeMcpWorkspace(t, { providers: stubProviders });

  for (const entry of matrix) {
    // 1. Always mode (default)
    ws.setPreferences({ toolLoading: "always" });
    ws.setBotToolPolicy(bot.id, "HiveAttic", "default", { scope: "family" });
    ws.setBotToolPolicy(bot.id, "Home_Assistant", "default", { scope: "family" });

    assert.equal(
      resolveDeferralMode({ providerId: entry.providerId, model: entry.model, settings: ws.state.settings, hasDeferred: true }),
      "all",
      `${entry.label} under always`,
    );

    const chatAlways = ws.chat(ws.createChat(bot.id));
    const runAlways = { id: `r-always-${entry.label}`, chatId: chatAlways.id, botId: bot.id, status: "Working", steps: [] };
    const provider = stubProviders.find((p) => p.id === entry.providerId);
    await openFor(chatAlways, entry.model, runAlways);
    const specAlways = provider.specs.at(-1);

    const alwaysToolNames = new Set((specAlways.tools || []).map((x) => x.name));
    assert.ok(alwaysToolNames.has("routine_create"), `${entry.label} always includes On demand built-in tools eagerly`);
    assert.ok(!alwaysToolNames.has("tool_search"), `${entry.label} always omits bridge tool_search`);
    assert.ok(!alwaysToolNames.has("tool_call"), `${entry.label} always omits bridge tool_call`);
    assert.ok(
      specAlways.mcpServers && Object.hasOwn(specAlways.mcpServers, "HiveAttic") && Object.hasOwn(specAlways.mcpServers, "Home_Assistant"),
      `${entry.label} always attaches enabled MCP servers eagerly`,
    );

    // Setting Home_Assistant to Off omits it even under Always mode.
    ws.setBotToolPolicy(bot.id, "Home_Assistant", "off", { scope: "family" });
    const chatOff = ws.chat(ws.createChat(bot.id));
    const runOff = { id: `r-off-${entry.label}`, chatId: chatOff.id, botId: bot.id, status: "Working", steps: [] };
    await openFor(chatOff, entry.model, runOff);
    const specOff = provider.specs.at(-1);
    assert.ok(!Object.hasOwn(specOff.mcpServers || {}, "Home_Assistant"), `${entry.label} always respects Home_Assistant=off`);
    assert.ok(Object.hasOwn(specOff.mcpServers || {}, "HiveAttic"), `${entry.label} always keeps HiveAttic when Home_Assistant=off`);
    ws.setBotToolPolicy(bot.id, "Home_Assistant", "default", { scope: "family" });

    // 2. Deferred mode
    ws.setPreferences({ toolLoading: "deferred" });
    assert.equal(
      resolveDeferralMode({ providerId: entry.providerId, model: entry.model, settings: ws.state.settings, hasDeferred: true }),
      entry.expectedDeferred,
      `${entry.label} under deferred`,
    );

    const chatDef = ws.chat(ws.createChat(bot.id));
    const runDef = { id: `r-def-${entry.label}`, chatId: chatDef.id, botId: bot.id, status: "Working", steps: [] };
    await openFor(chatDef, entry.model, runDef);
    const specDef = provider.specs.at(-1);
    const defToolNames = new Set((specDef.tools || []).map((x) => x.name));

    // Under Deferred, harness-attached MCP servers are routed through Botkins (never handed raw to harness).
    assert.equal(Object.hasOwn(specDef.mcpServers || {}, "HiveAttic"), false, `${entry.label} deferred routes HiveAttic through Botkins`);
    assert.equal(Object.hasOwn(specDef.mcpServers || {}, "Home_Assistant"), false, `${entry.label} deferred routes Home_Assistant through Botkins`);

    // Deferred prompt line names actual MCP servers on both claude-gateway and bridge.
    assert.match(specDef.instructions, /HiveAttic/, `${entry.label} prompt line names HiveAttic`);
    assert.match(specDef.instructions, /Home_Assistant/, `${entry.label} prompt line names Home_Assistant`);

    if (entry.expectedDeferred === "bridge") {
      assert.ok(defToolNames.has("tool_search"), `${entry.label} deferred bridge exposes tool_search`);
      assert.ok(defToolNames.has("tool_get"), `${entry.label} deferred bridge exposes tool_get`);
      assert.ok(defToolNames.has("tool_call"), `${entry.label} deferred bridge exposes tool_call`);
      assert.ok(!defToolNames.has("routine_create"), `${entry.label} deferred bridge hides deferred built-in tools`);
      assert.ok(!defToolNames.has(proxyName("HiveAttic", "echo")), `${entry.label} deferred bridge hides deferred HiveAttic tools`);
      assert.ok(!defToolNames.has(proxyName("Home_Assistant", "echo")), `${entry.label} deferred bridge hides deferred Home_Assistant tools`);
    } else {
      // claude-gateway: tools passed to harness with defer: "never", gateway marks deferred tools with defer_loading: true.
      assert.ok(defToolNames.has("tool_search"), `${entry.label} claude-gateway exposes tool_search`);
      assert.ok(!defToolNames.has("tool_call"), `${entry.label} claude-gateway does not expose tool_call`);
      assert.ok(defToolNames.has(proxyName("HiveAttic", "echo")), `${entry.label} claude-gateway includes routed HiveAttic tool for gateway deferral`);
    }
  }
});

test("regression: Always-pinned MCP server (HiveAttic) loads eagerly under Deferred on non-Claude Copilot (gemini-4-neon)", async (t) => {
  const copilot = makeStubProvider("copilot");
  const { ws, bot, openFor } = makeMcpWorkspace(t, { providers: [copilot] });
  const model = { model: "gemini-4-neon", source: "copilot", provider: "copilot" };

  ws.setPreferences({ toolLoading: "deferred" });
  ws.setBotToolPolicy(bot.id, "HiveAttic", "always", { scope: "family" });

  // Bot tools summary shows both MCP servers as families with accurate settings.
  const summary = ws.botTools(bot.id);
  const hiveFam = summary.families.find((f) => f.id === mcpServerFamilyId("HiveAttic"));
  const haFam = summary.families.find((f) => f.id === mcpServerFamilyId("Home_Assistant"));
  assert.equal(hiveFam?.label, "HiveAttic");
  assert.equal(hiveFam?.setting, "always");
  assert.equal(haFam?.label, "Home_Assistant");
  assert.equal(haFam?.setting, "deferred");

  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-hive-eager", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  await openFor(chat, model, run);
  const spec = copilot.specs.at(-1);
  const toolNames = new Set(spec.tools.map((x) => x.name));

  // HiveAttic loads eagerly on turn 1; Home_Assistant stays deferred behind tool_search!
  const hiveEcho = proxyName("HiveAttic", "echo");
  const haEcho = proxyName("Home_Assistant", "echo");
  assert.ok(toolNames.has(hiveEcho), "Always-pinned HiveAttic tool loads eagerly under Deferred on Copilot gemini-4-neon");
  assert.ok(!toolNames.has(haEcho), "Unpinned Home_Assistant tool stays deferred under Deferred");
  assert.ok(toolNames.has("tool_search"), "Bridge tool_search is present for remaining deferred tools");

  // Deferred prompt line names Home_Assistant (deferred) and NOT HiveAttic (already loaded eagerly).
  const deferredLine = spec.instructions.split("\n").find((l) => l.startsWith("More tools, found on demand:"));
  assert.ok(deferredLine, "deferred prompt line is present");
  assert.match(deferredLine, /Home_Assistant/);
  assert.doesNotMatch(deferredLine, /HiveAttic/);

  // Searching via bridge tool_search by MCP server name or umbrella "mcp" finds Home_Assistant tools and executes them via tool_call.
  const searchTool = spec.tools.find((x) => x.name === "tool_search");
  const callTool = spec.tools.find((x) => x.name === "tool_call");
  const byServer = await searchTool.handler({ family: "Home_Assistant" });
  assert.ok(byServer.results.some((m) => m.name === haEcho), "tool_search finds Home_Assistant tools by server name");
  const byUmbrella = await searchTool.handler({ family: "mcp" });
  assert.ok(byUmbrella.results.some((m) => m.name === haEcho), "tool_search finds deferred MCP tools by umbrella 'mcp' family");
  const called = await callTool.handler({ name: haEcho, args: { value: "hi-ha" } });
  const calledText = typeof called === "string" ? called : JSON.stringify(called);
  assert.match(calledText, /echo:hi-ha/);

  // Umbrella "mcp" Off blocks unpinned servers while explicit per-server Always still wins.
  ws.setBotToolPolicy(bot.id, "mcp", "off", { scope: "family" });
  const chatUmbrella = ws.chat(ws.createChat(bot.id));
  await openFor(chatUmbrella, model, { id: "r-mcp-off", chatId: chatUmbrella.id, botId: bot.id, status: "Working", steps: [] });
  const specUmbrella = copilot.specs.at(-1);
  const umbrellaNames = new Set(specUmbrella.tools.map((x) => x.name));
  assert.ok(umbrellaNames.has(hiveEcho), "per-server HiveAttic=always beats umbrella mcp=off");
  assert.ok(!umbrellaNames.has(haEcho), "Home_Assistant blocked by umbrella mcp=off");
  const searchAfterOff = specUmbrella.tools.find((x) => x.name === "tool_search");
  const offSearch = await searchAfterOff.handler({ query: "echo" });
  assert.ok(!offSearch.results.some((m) => m.name === haEcho), "Off MCP server is excluded from tool_search");
});

test("plugin MCP servers obey Always / Deferred / Off family policy", async (t) => {
  const copilot = makeStubProvider("copilot");
  const { ws, bot, openFor } = makeMcpWorkspace(t, { providers: [copilot], pluginServers: { plugin_notes: "plain" } });
  const model = { model: "gemini-4-neon", source: "copilot", provider: "copilot" };

  // Under Always: plugin MCP server is attached unless set to Off.
  ws.setPreferences({ toolLoading: "always" });
  const chat1 = ws.chat(ws.createChat(bot.id));
  await openFor(chat1, model, { id: "r-p1", chatId: chat1.id, botId: bot.id, status: "Working", steps: [] });
  assert.ok(Object.hasOwn(copilot.specs.at(-1).mcpServers, "plugin_notes"));

  ws.setBotToolPolicy(bot.id, "mcp:plugin_notes", "off", { scope: "family" });
  const chat2 = ws.chat(ws.createChat(bot.id));
  await openFor(chat2, model, { id: "r-p2", chatId: chat2.id, botId: bot.id, status: "Working", steps: [] });
  assert.equal(Object.hasOwn(copilot.specs.at(-1).mcpServers || {}, "plugin_notes"), false, "plugin MCP server respects Off");

  // Under Deferred: plugin MCP server routes through Botkins and stays deferred behind tool_search.
  ws.setBotToolPolicy(bot.id, "mcp:plugin_notes", "default", { scope: "family" });
  ws.setPreferences({ toolLoading: "deferred" });
  const chat3 = ws.chat(ws.createChat(bot.id));
  await openFor(chat3, model, { id: "r-p3", chatId: chat3.id, botId: bot.id, status: "Working", steps: [] });
  const spec3 = copilot.specs.at(-1);
  assert.equal(Object.hasOwn(spec3.mcpServers || {}, "plugin_notes"), false, "deferred plugin MCP server is routed through Botkins");
  assert.match(spec3.instructions, /plugin_notes/, "deferred prompt line names plugin MCP server");
  const search3 = spec3.tools.find((x) => x.name === "tool_search");
  const found = await search3.handler({ family: "plugin_notes" });
  assert.ok(found.results.some((m) => m.name === proxyName("plugin_notes", "echo")));
});

test("ClaudeDeferralRegistry respects alwaysMcpServers and MCP family search filters", () => {
  const registry = new ClaudeDeferralRegistry();
  registry.setPolicy("s-mcp", {
    active: true,
    alwaysTools: ["memory_read"],
    alwaysMcpServers: ["HiveAttic"],
  });
  const body = {
    model: "claude-opus-4-7",
    tools: [
      { name: "tool_search", description: "Search deferred tools", input_schema: { type: "object", properties: { query: { type: "string" } } } },
      { name: "memory_read", description: "Read memory", input_schema: { type: "object", properties: {} } },
      { name: "HiveAttic__vault_search", description: "Search HiveAttic vault", input_schema: { type: "object", properties: {} } },
      { name: "Home_Assistant__turn_on", description: "Turn on light", input_schema: { type: "object", properties: {} } },
    ],
    messages: [{ role: "user", content: "hi" }],
  };
  const prepared = registry.prepareRequest("s-mcp", body);
  const hive = prepared.body.tools.find((x) => x.name === "HiveAttic__vault_search");
  const ha = prepared.body.tools.find((x) => x.name === "Home_Assistant__turn_on");
  assert.equal(hive.defer_loading, undefined, "Always-pinned MCP server stays eager on Claude gateway");
  assert.equal(ha.defer_loading, true, "Unpinned MCP server is deferred on Claude gateway");

  const foundHa = registry.search("s-mcp", { family: "Home_Assistant" });
  assert.deepEqual(foundHa.matches.map((m) => m.name), ["Home_Assistant__turn_on"]);
  const foundMcp = registry.search("s-mcp", { family: "mcp" });
  assert.deepEqual(foundMcp.matches.map((m) => m.name), ["Home_Assistant__turn_on"]);
});

test("cache safety: switching toolLoading resets prompt once and bridge tool list stays byte-stable across turns", async (t) => {
  const copilot = makeStubProvider("copilot");
  const { ws, bot, openFor } = makeMcpWorkspace(t, { providers: [copilot] });
  const model = { model: "gemini-4-neon", source: "copilot", provider: "copilot" };
  const chat = ws.chat(ws.createChat(bot.id));

  // Turn 1 & Turn 2 under Deferred: exact same tool list and prompt (0 cache busts).
  ws.setPreferences({ toolLoading: "deferred" });
  await openFor(chat, model, { id: "r-c1", chatId: chat.id, botId: bot.id, status: "Working", steps: [] });
  const turn1Tools = copilot.specs.at(-1).tools.map((x) => x.name);
  const turn1Prompt = copilot.specs.at(-1).instructions;

  await openFor(chat, model, { id: "r-c2", chatId: chat.id, botId: bot.id, status: "Working", steps: [] });
  const turn2Tools = copilot.specs.at(-1).tools.map((x) => x.name);
  const turn2Prompt = copilot.specs.at(-1).instructions;
  assert.deepEqual(turn2Tools, turn1Tools, "bridge tool list is byte-identical across turns");
  assert.equal(turn2Prompt, turn1Prompt, "system prompt is byte-identical across turns");

  // Switch Deferred -> Always: exactly one predictable reset on next turn, then byte-stable again.
  ws.setPreferences({ toolLoading: "always" });
  await openFor(chat, model, { id: "r-c3", chatId: chat.id, botId: bot.id, status: "Working", steps: [] });
  const turn3Tools = copilot.specs.at(-1).tools.map((x) => x.name);
  const turn3Prompt = copilot.specs.at(-1).instructions;
  assert.ok(!turn3Tools.includes("tool_search"), "switching to Always removes bridge tools");
  assert.ok(turn3Tools.includes("routine_create"), "switching to Always restores full eager tool list");
  assert.notEqual(turn3Prompt, turn2Prompt, "switching mode updates prompt once");

  await openFor(chat, model, { id: "r-c4", chatId: chat.id, botId: bot.id, status: "Working", steps: [] });
  assert.deepEqual(copilot.specs.at(-1).tools.map((x) => x.name), turn3Tools, "Always tool list stays stable after switch");
  assert.equal(copilot.specs.at(-1).instructions, turn3Prompt, "Always prompt stays stable after switch");
});

test("formatDeferredPromptLine and resolveMcpServerSetting handle MCP server precedence cleanly", () => {
  assert.equal(resolveMcpServerSetting({ families: {}, tools: {} }, "HiveAttic").setting, "deferred");
  assert.equal(resolveMcpServerSetting({ families: { mcp: "off" }, tools: {} }, "HiveAttic").setting, "off");
  assert.equal(
    resolveMcpServerSetting({ families: { mcp: "off", "mcp:hiveattic": "always" }, tools: {} }, "HiveAttic").setting,
    "always",
  );
  assert.equal(
    resolveMcpServerSetting({ families: {}, tools: {} }, "HiveAttic", { families: { mcp: { setting: "always", auto: false } } }).setting,
    "always",
  );

  const gwLine = formatDeferredPromptLine(["routines", "workflows"], {
    mode: "claude-gateway",
    mcpServers: ["Home_Assistant", "HiveAttic"],
  });
  assert.match(gwLine, /routines, workflows/);
  assert.match(gwLine, /MCP servers: HiveAttic, Home_Assistant/);
  assert.doesNotMatch(gwLine, /tool_call/);

  const bridgeLine = formatDeferredPromptLine(["routines"], {
    mode: "bridge",
    mcpServers: ["HiveAttic"],
  });
  assert.match(bridgeLine, /routines/);
  assert.match(bridgeLine, /MCP servers: HiveAttic/);
  assert.match(bridgeLine, /tool_call/);
});
