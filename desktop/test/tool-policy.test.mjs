import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { defineTool } from "../desktop/providers/provider.mjs";
import { Workspace, seedBots } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { SqliteWorkspaceStore, WORKSPACE_DB_FILENAME, SCHEMA_VERSION } from "../desktop/workspace-sqlite.mjs";
import { DEFAULT_ALWAYS_TOOLS, DEFAULT_OFF_FAMILIES, TOOL_FAMILIES, familyForTool, normalizeFamilyId, normalizeToolSetting } from "../desktop/tool-policy.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { main as cliMain } from "../cli/main.mjs";
import { ControlError } from "../desktop/terminal/socket.mjs";
import { toolsApi } from "../desktop/terminal/control-tools.mjs";
import { paymentsApi } from "../desktop/terminal/control-payments.mjs";
import { LINK_WALLET_AUTO_REASON } from "../desktop/tool-policy.mjs";

function makeWorkspace(t, opts = {}) {
  const dir = tempDir(t);
  const ws = new Workspace(dir, () => fakeClient({}), () => {}, opts);
  t.after(() => ws.close());
  return { dir, ws };
}

test("default policy matches today's tool list and tags every session tool with a canonical family", (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-default", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const tools = ws.sessionTools(bot, chat, run);

  assert.ok(tools.length > 10, `expected sessionTools to return live tools, got ${tools.length}`);
  const validFamilies = new Set(TOOL_FAMILIES.map((f) => f.id));
  for (const tool of tools) {
    const fam = tool.family ?? familyForTool(tool.name);
    assert.ok(validFamilies.has(fam), `tool ${tool.name} has canonical family (${fam})`);
  }

  // Core tools resolve to "always"; non-core tools resolve to "deferred".
  for (const core of DEFAULT_ALWAYS_TOOLS) {
    const decision = ws.policyFor(bot, chat, run, null, core);
    assert.equal(decision, "always", `expected core tool ${core} to default to always, got ${decision}`);
  }
  for (const deferred of ["routine_list", "workflow_list", "today_publish", "board_post", "profile_read"]) {
    const decision = ws.policyFor(bot, chat, run, null, deferred);
    assert.equal(decision, "deferred", `expected ${deferred} to default to deferred, got ${decision}`);
  }

  // In PR 1, deferred tools remain in sessionTools so behavior matches today.
  const names = new Set(tools.map((tool) => tool.name));
  assert.ok(names.has("memory_read"));
  assert.ok(names.has("routine_list"));
  assert.ok(names.has("workflow_list"));
  assert.ok(names.has("today_publish"));
});

test("tool or family set to off is omitted from sessionTools, and per-tool override wins over family", (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-off", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  // Turn a single tool off.
  ws.setBotToolPolicy(bot.id, "routine_list", "off", { scope: "tool" });
  assert.equal(ws.policyFor(bot, chat, run, null, "routine_list"), "off");
  assert.equal(ws.policyFor(bot, chat, run, null, "routine_create"), "deferred");
  let names = new Set(ws.sessionTools(bot, chat, run).map((tool) => tool.name));
  assert.equal(names.has("routine_list"), false, "routine_list set to off should be absent");
  assert.equal(names.has("routine_create"), true, "sibling routine tool remains present");

  // Turn the whole routines family off; override routine_list back to always.
  ws.setBotToolPolicy(bot.id, "routines", "off", { scope: "family" });
  ws.setBotToolPolicy(bot.id, "routine_list", "always", { scope: "tool" });
  assert.equal(ws.policyFor(bot, chat, run, null, "routine_list"), "always");
  assert.equal(ws.policyFor(bot, chat, run, null, "routine_create"), "off");
  assert.equal(ws.policyFor(bot, chat, run, null, "routine_pause"), "off");
  names = new Set(ws.sessionTools(bot, chat, run).map((tool) => tool.name));
  assert.equal(names.has("routine_list"), true, "per-tool always override should beat family off");
  assert.equal(names.has("routine_create"), false, "family off removes routine_create");
  assert.equal(names.has("routine_pause"), false, "family off removes routine_pause");

  // Clear per-tool override -> falls back to family off.
  ws.setBotToolPolicy(bot.id, "routine_list", null, { scope: "tool" });
  assert.equal(ws.policyFor(bot, chat, run, null, "routine_list"), "off");
  names = new Set(ws.sessionTools(bot, chat, run).map((tool) => tool.name));
  assert.equal(names.has("routine_list"), false);
});

test("policyFor denies tools removed by turn kind, member role, or channel profile even when bot setting is always", (t) => {
  const team = {
    members: [
      { id: "m-1", name: "Guest", groupId: "g-guest", status: "active" },
    ],
    groups: [
      { id: "g-guest", name: "Guests", roleId: "r-guest" },
    ],
    roles: [
      { id: "r-guest", name: "Guest", perms: { agents: ["view", "chat"], today: [], skills: [], mcp: [], plugins: [], settings: [] } },
    ],
  };
  const { ws } = makeWorkspace(t, { team: () => team });
  const bot = ws.state.bots[0];

  // Explicitly force tools to "always" for this bot.
  for (const name of [
    "task_create",
    "routine_create",
    "profile_write",
    "memory_save",
    "ask_user",
    "ask_teammate",
    "browser_click",
    "computer_apps",
    "today_publish",
    "note_add",
    "script_command_create",
    "search_plugins",
    "node_exec",
  ]) {
    ws.setBotToolPolicy(bot.id, name, "always", { scope: "tool" });
  }

  // 1. Helper chat (`chat.helper = true`): non-personal record tools only (personal memory/profile excluded by §6.1).
  const helperChat = { id: "c-helper", botId: bot.id, helper: true, messages: [] };
  const helperRun = { id: "r-helper", chatId: helperChat.id, botId: bot.id };
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "task_create"), "denied");
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "routine_create"), "denied");
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "ask_user"), "denied");
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "memory_read"), "denied");
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "wiki_read"), "always");

  // 2. Panel refresh (`run.panelId`): denies teamwork, routines, tasks, ask_user, profile_write, memory_save.
  const panelChat = { id: "c-panel", botId: bot.id, messages: [] };
  const panelRun = { id: "r-panel", chatId: panelChat.id, botId: bot.id, panelId: "panel-weather" };
  assert.equal(ws.policyFor(bot, panelChat, panelRun, null, "task_create"), "denied");
  assert.equal(ws.policyFor(bot, panelChat, panelRun, null, "routine_create"), "denied");
  assert.equal(ws.policyFor(bot, panelChat, panelRun, null, "ask_teammate"), "denied");
  assert.equal(ws.policyFor(bot, panelChat, panelRun, null, "ask_user"), "denied");
  assert.equal(ws.policyFor(bot, panelChat, panelRun, null, "today_publish"), "always");

  // 3. Routine run (`run.scheduleId`): unattended — denies ask_user, profile_write, memory_save, routine_create.
  const routineChat = { id: "c-routine", botId: bot.id, messages: [] };
  const routineRun = { id: "r-routine", chatId: routineChat.id, botId: bot.id, scheduleId: "sched-1" };
  assert.equal(ws.policyFor(bot, routineChat, routineRun, null, "ask_user"), "denied");
  assert.equal(ws.policyFor(bot, routineChat, routineRun, null, "profile_write"), "denied");
  assert.equal(ws.policyFor(bot, routineChat, routineRun, null, "memory_save"), "denied");
  assert.equal(ws.policyFor(bot, routineChat, routineRun, null, "routine_create"), "denied");

  // 4. Task run (`run.taskId`): unattended — denies ask_user, profile_write, memory_save, routine_create.
  const taskChat = { id: "c-task", botId: bot.id, messages: [] };
  const taskRun = { id: "r-task", chatId: taskChat.id, botId: bot.id, taskId: "task-1" };
  assert.equal(ws.policyFor(bot, taskChat, taskRun, { id: "t-1" }, "ask_user"), "denied");
  assert.equal(ws.policyFor(bot, taskChat, taskRun, { id: "t-1" }, "profile_write"), "denied");
  assert.equal(ws.policyFor(bot, taskChat, taskRun, { id: "t-1" }, "routine_create"), "denied");

  // 5. Team member turn (`chat.createdBy` -> `turnAccess`): denies owner-only & role-restricted tools.
  const memberChat = { id: "c-member", botId: bot.id, createdBy: "m-1", messages: [] };
  const memberRun = { id: "r-member", chatId: memberChat.id, botId: bot.id };
  const memberTask = { author: { memberId: "m-1", name: "Guest" } };
  assert.equal(ws.policyFor(bot, memberChat, memberRun, memberTask, "browser_click"), "denied");
  assert.equal(ws.policyFor(bot, memberChat, memberRun, memberTask, "computer_apps"), "denied");
  assert.equal(ws.policyFor(bot, memberChat, memberRun, memberTask, "note_add"), "denied");
  assert.equal(ws.policyFor(bot, memberChat, memberRun, memberTask, "script_command_create"), "denied");
  assert.equal(ws.policyFor(bot, memberChat, memberRun, memberTask, "search_plugins"), "denied");
  assert.equal(ws.policyFor(bot, memberChat, memberRun, memberTask, "node_exec"), "denied");

  // 6. Channel restricted profile denies mutating tools and owner-personal memory/profile tools (§6.1) even if set to always.
  const channelChat = {
    id: "c-chan",
    botId: bot.id,
    messages: [],
    channel: { id: "slack", connectionId: "conn-1", conversationId: "C123" },
  };
  const channelRun = { id: "r-chan", chatId: channelChat.id, botId: bot.id };
  assert.equal(ws.policyFor(bot, channelChat, channelRun, null, "task_create"), "denied");
  assert.equal(ws.policyFor(bot, channelChat, channelRun, null, "routine_create"), "denied");
  assert.equal(ws.policyFor(bot, channelChat, channelRun, null, "memory_read"), "denied");
  assert.equal(ws.policyFor(bot, channelChat, channelRun, null, "wiki_read"), "always");
});

test("SQLite migrates v1 to v2, rebuilds tool_catalog at startup and on version change, and increments tool_usage", (t) => {
  const dir = tempDir(t);
  seedBots(dir);

  // Initialize a workspace DB, then roll it back to a v1 state (drop v2 tables + set __schema_version = 1).
  const initWs = new Workspace(dir, () => fakeClient({}), () => {}, { version: "0.9.0" });
  initWs.close();

  const dbPath = join(dir, WORKSPACE_DB_FILENAME);
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    DROP TABLE IF EXISTS tool_catalog;
    DROP TABLE IF EXISTS bot_tool_policy;
    DROP TABLE IF EXISTS tool_usage;
    INSERT OR REPLACE INTO kv (key, value) VALUES ('__schema_version', '1');
  `);
  raw.close();

  const ws = new Workspace(dir, () => fakeClient({}), () => {}, { version: "1.0.0" });
  try {
    assert.equal(ws.storage, "sqlite");
    const verRow = ws.sqlite.db.prepare("SELECT value FROM kv WHERE key = '__schema_version'").get();
    assert.equal(Number(verRow?.value), SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 2);

    // Catalog was built at startup.
    const catalog = ws.sqlite.listToolCatalog();
    assert.ok(catalog.length >= 25, `expected populated tool_catalog, got ${catalog.length}`);
    const mem = catalog.find((row) => row.name === "memory_read");
    assert.ok(mem, "memory_read is in tool_catalog");
    assert.equal(mem.family, "memory");
    assert.ok(mem.short_description.length > 0);
    assert.ok(mem.hash.length >= 16);
    assert.ok(JSON.parse(mem.full_definition_json).name === "memory_read");

    // Inject a stale catalog row and bump app version -> startup rebuild removes stale row and refreshes version.
    ws.sqlite.db.prepare(
      "INSERT INTO tool_catalog (name, family, short_description, full_definition_json, hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("stale_ghost_tool", "memory", "stale", "{}", "deadbeef", 1);
    assert.ok(ws.sqlite.listToolCatalog().some((row) => row.name === "stale_ghost_tool"));
  } finally {
    ws.close();
  }

  // Reopen with a new version -> catalog rebuilds cleanly.
  const ws2 = new Workspace(dir, () => fakeClient({}), () => {}, { version: "1.0.1" });
  try {
    const catalog2 = ws2.sqlite.listToolCatalog();
    assert.equal(catalog2.some((row) => row.name === "stale_ghost_tool"), false, "stale row removed on version rebuild");
    assert.ok(catalog2.some((row) => row.name === "memory_read"));

    // Usage counter increments when a wrapped tool runs.
    const bot = ws2.state.bots[0];
    const chat = ws2.chat(ws2.createChat(bot.id));
    const run = { id: "r-usage", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
    const activeTask = { stopped: false };
    ws2.active.set(chat.id, activeTask);
    const tools = ws2.sessionTools(bot, chat, run, activeTask);
    const memoryRead = tools.find((tool) => tool.name === "memory_read");
    assert.ok(memoryRead, "memory_read tool available");

    const before = ws2.sqlite.getToolUsage(bot.id);
    assert.equal(before.memory_read?.count ?? 0, 0);

    memoryRead.handler({});
    memoryRead.handler({});

    const after = ws2.sqlite.getToolUsage(bot.id);
    assert.equal(after.memory_read?.count, 2);
    assert.ok(after.memory_read?.lastUsed > 0);

    const summary = ws2.botTools(bot.id);
    const memFamily = summary.families.find((f) => f.id === "memory");
    const memTool = memFamily?.tools.find((item) => item.name === "memory_read");
    assert.equal(memTool?.usageCount, 2);
    assert.ok((memTool?.lastUsed ?? 0) > 0);
  } finally {
    ws2.close();
  }
});

test("JSON workspace backend stores tool policies and usage in workspace state and never writes to AGENTS.md", (t) => {
  const dir = tempDir(t);
  seedBots(dir);
  const ws = new Workspace(dir, () => fakeClient({}), () => {}, { storage: "json" });
  try {
    assert.equal(ws.storage, "json");
    const bot = ws.state.bots[0];
    writeProfile(ws, bot.id, { file: "AGENTS.md", previous: "", text: "# Original AGENTS\nDo not modify.\n" });

    ws.setBotToolPolicy(bot.id, "phone", "off", { scope: "family" });
    ws.setBotToolPolicy(bot.id, "routine_list", "always", { scope: "tool" });

    // Execute a tool to verify JSON usage tracking.
    const chat = ws.chat(ws.createChat(bot.id));
    const run = { id: "r-json", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
    const activeTask = { stopped: false };
    ws.active.set(chat.id, activeTask);
    const tools = ws.sessionTools(bot, chat, run, activeTask);
    const memRead = tools.find((item) => item.name === "memory_read");
    assert.ok(memRead);
    memRead.handler({});
    ws.save();

    // AGENTS.md is completely untouched.
    assert.equal(readProfile(ws, bot.id, "AGENTS.md"), "# Original AGENTS\nDo not modify.\n");
  } finally {
    ws.close();
  }

  // Reopen JSON workspace and verify persistence.
  const ws2 = new Workspace(dir, () => fakeClient({}), () => {}, { storage: "json" });
  try {
    assert.equal(ws2.storage, "json");
    const summary = ws2.botTools("pip");
    assert.equal(summary.families.find((f) => f.id === "phone")?.explicitSetting, "off");
    const routineTool = summary.families.find((f) => f.id === "routines")?.tools.find((item) => item.name === "routine_list");
    assert.equal(routineTool?.setting, "always");
    assert.equal(routineTool?.source, "tool");
    const memTool = summary.families.find((f) => f.id === "memory")?.tools.find((item) => item.name === "memory_read");
    assert.equal(memTool?.usageCount, 1);

    // Persisted workspace.json contains toolPolicies and toolUsage.
    const raw = JSON.parse(readFileSync(join(dir, "workspace.json"), "utf8"));
    assert.equal(raw.toolPolicies?.pip?.families?.phone, "off");
    assert.equal(raw.toolPolicies?.pip?.tools?.routine_list, "always");
    assert.equal(raw.toolUsage?.pip?.memory_read?.count, 1);
  } finally {
    ws2.close();
  }
});

test("bot duplicate copies tool policies and bot delete removes them", async (t) => {
  const { ws } = makeWorkspace(t);
  ws.setBotToolPolicy("pip", "workflows", "off", { scope: "family" });
  ws.setBotToolPolicy("pip", "routine_list", "always", { scope: "tool" });

  const copyId = ws.agents.duplicateBot("pip");
  const copySummary = ws.botTools(copyId);
  assert.equal(copySummary.families.find((f) => f.id === "workflows")?.explicitSetting, "off");
  const copyRoutine = copySummary.families.find((f) => f.id === "routines")?.tools.find((item) => item.name === "routine_list");
  assert.equal(copyRoutine?.setting, "always");
  assert.equal(copyRoutine?.source, "tool");

  await ws.agents.deleteBot(copyId);
  const rows = ws.sqlite.getBotToolPolicy(copyId);
  assert.deepEqual(rows.families, {});
  assert.deepEqual(rows.tools, {});
});

test("CLI bots tools list and set work end-to-end against control-tools handlers", async (t) => {
  const { ws } = makeWorkspace(t);
  const handlers = {
    botTools: (botId) => ws.botTools(botId),
    setBotToolPolicy: (botId, target, setting, opts) => ws.setBotToolPolicy(botId, target, setting, opts),
  };
  const findBot = (ref) => {
    const lower = String(ref ?? "").toLowerCase();
    const match = ws.state.bots.find((b) => b.id.toLowerCase() === lower || b.name.toLowerCase() === lower);
    if (!match) throw new ControlError(`No bot named ${ref}.`, "NOT_FOUND");
    return match;
  };
  const api = toolsApi({ workspace: ws, handlers, bot: findBot, signIns: new Map(), log: () => {} });
  const serviceClient = {
    running: async () => true,
    hello: async () => ({ app: "botkins", api: 1, version: "9.9.9", pid: 1 }),
    async call(method, ...args) {
      if (!Object.hasOwn(api, method)) throw new ControlError("Unknown method " + method, "UNKNOWN_METHOD");
      return api[method](args);
    },
  };

  async function runCli(argv) {
    let out = "";
    let err = "";
    const exit = await cliMain(argv, {
      stdout: { write: (s) => void (out += s), isTTY: false },
      stderr: { write: (s) => void (err += s), isTTY: false },
      stdin: Readable.from([]),
      env: { BOTKINS_DATA_DIR: ws.dir },
      client: serviceClient,
    });
    return { exit, out, err };
  }

  // List JSON.
  const listRes = await runCli(["bots", "tools", "list", "Pip", "--json"]);
  assert.equal(listRes.exit, 0, listRes.err);
  const listed = JSON.parse(listRes.out);
  assert.equal(listed.botId, "pip");
  assert.ok(Array.isArray(listed.families) && listed.families.length > 5);

  // Set family off via alias ("today" -> "panels").
  assert.equal(normalizeFamilyId("today"), "panels");
  assert.equal(normalizeToolSetting("deferred"), "deferred");
  const setFamilyRes = await runCli(["bots", "tools", "set", "Pip", "today", "off", "--json"]);
  assert.equal(setFamilyRes.exit, 0, setFamilyRes.err);
  const afterFamily = JSON.parse(setFamilyRes.out);
  assert.equal(afterFamily.families.find((f) => f.id === "panels")?.explicitSetting, "off");

  // Set individual tool to always.
  const setToolRes = await runCli(["bots", "tools", "set", "Pip", "today_publish", "always"]);
  assert.equal(setToolRes.exit, 0, setToolRes.err);
  assert.match(setToolRes.out, /today_publish.*always/i);

  // Verify persisted on workspace.
  const final = ws.botTools("pip");
  assert.equal(final.families.find((f) => f.id === "panels")?.explicitSetting, "off");
  const pubTool = final.families.find((f) => f.id === "panels")?.tools.find((item) => item.name === "today_publish");
  assert.equal(pubTool?.setting, "always");
  assert.equal(pubTool?.source, "tool");

  // Text list includes family IDs, counts header, and override sources.
  const textList = await runCli(["bots", "tools", "list", "Pip"]);
  assert.equal(textList.exit, 0, textList.err);
  assert.match(textList.out, /Pip:\s+\d+ tools \([1-9]\d* always, [1-9]\d* deferred, [1-9]\d* off\)/);
  assert.match(textList.out, /memory\s+memory_read\s+always\s+default/i);
  assert.match(textList.out, /panels\s+today_publish\s+always\s+tool/i);
  assert.match(textList.out, /panels\s+today_list\s+off\s+family/i);
});

test("payments family defaults to off and is denied in all non-private/non-interactive contexts even when set to always (Crit #4)", (t) => {
  assert.equal(DEFAULT_OFF_FAMILIES.has("payments"), true);

  let peopleResponse = { invited: [] };
  let peopleThrows = false;
  const { ws } = makeWorkspace(t, {
    people: () => {
      if (peopleThrows) throw new Error("team snapshot expired");
      return peopleResponse;
    },
  });
  const bot = ws.state.bots[0];
  const chatId = ws.createChat(bot.id);
  const chat = ws.state.chats.find((c) => c.id === chatId);
  const run = { id: "r-pay", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const task = { stopped: false, ended: false };
  ws.active.set(chat.id, task);

  // 1. Ships OFF by default in private owner chats
  for (const name of ["payment_request", "payment_status", "payment_cancel", "payment_fill"]) {
    assert.equal(ws.policyFor(bot, chat, run, task, name), "off", `${name} must default to off`);
  }
  const defaultNames = new Set(ws.sessionTools(bot, chat, run, task).map((tool) => tool.name));
  assert.equal(defaultNames.has("payment_request"), false, "payment_request omitted until opted in");

  // 2. Opt in to payments -> allowed ONLY in interactive private owner chat
  ws.setBotToolPolicy(bot.id, "payments", "always", { scope: "family" });
  assert.equal(ws.policyFor(bot, chat, run, task, "payment_request"), "always");
  const optedInNames = new Set(ws.sessionTools(bot, chat, run, task).map((tool) => tool.name));
  assert.equal(optedInNames.has("payment_request"), true, "payment_request offered once opted in");

  // 3. Even when opted in ("always"), denied across ALL non-interactive / non-private contexts
  assert.equal(ws.policyFor(bot, chat, { ...run, reaction: true }, task, "payment_request"), "denied", "reaction turn");
  assert.equal(ws.policyFor(bot, chat, { ...run, proactive: true }, task, "payment_request"), "denied", "proactive turn");
  assert.equal(ws.policyFor(bot, chat, { ...run, recovery: { proactiveCheck: true } }, task, "payment_request"), "denied", "proactiveCheck turn");
  assert.equal(ws.policyFor(bot, { ...chat, subagent: true }, run, task, "payment_request"), "denied", "subagent chat");
  assert.equal(ws.policyFor(bot, { ...chat, temporary: true }, run, task, "payment_request"), "denied", "temporary chat");
  assert.equal(ws.policyFor(bot, { ...chat, helper: true }, run, task, "payment_request"), "denied", "helper chat");
  assert.equal(ws.policyFor(bot, chat, { ...run, scheduleId: "s1" }, task, "payment_request"), "denied", "routine");
  assert.equal(ws.policyFor(bot, chat, { ...run, taskId: "t1" }, task, "payment_request"), "denied", "task");
  assert.equal(ws.policyFor(bot, chat, { ...run, workflowRunId: "w1" }, task, "payment_request"), "denied", "workflow");
  assert.equal(ws.policyFor(bot, chat, { ...run, panelId: "p1" }, task, "payment_request"), "denied", "panel refresh");

  // Channel chats: denied for BOTH restricted AND standard profiles
  const origChannels = ws.channels;
  ws.channels = { toolProfileForChat: () => "standard" };
  assert.equal(ws.policyFor(bot, { ...chat, channel: { id: "ch1" } }, run, task, "payment_request"), "denied", "standard channel chat");
  ws.channels = { toolProfileForChat: () => "restricted" };
  assert.equal(ws.policyFor(bot, { ...chat, channel: { id: "ch1" } }, run, task, "payment_request"), "denied", "restricted channel chat");
  ws.channels = origChannels;

  // Shared chat / fail-closed when peopleOf returns invited, null, or throws
  peopleResponse = { invited: ["member-1"] };
  assert.equal(ws.policyFor(bot, chat, run, task, "payment_request"), "denied", "shared chat with invited member");
  peopleResponse = null;
  assert.equal(ws.policyFor(bot, chat, run, task, "payment_request"), "denied", "null peopleOf fails closed");
  peopleThrows = true;
  assert.equal(ws.policyFor(bot, chat, run, task, "payment_request"), "denied", "throwing peopleOf fails closed");
});

test("phone family is denied on routine and proactive turns even when set to always", (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chatId = ws.createChat(bot.id);
  const chat = ws.state.chats.find((c) => c.id === chatId);
  const run = { id: "r-phone", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const task = { stopped: false, ended: false };
  ws.active.set(chat.id, task);

  ws.setBotToolPolicy(bot.id, "phone", "always", { scope: "family" });
  assert.equal(ws.policyFor(bot, chat, run, task, "phone_calendar_events", { family: "phone" }), "always", "interactive chat allows phone tools");
  assert.equal(ws.policyFor(bot, chat, { ...run, scheduleId: "s1" }, task, "phone_calendar_events", { family: "phone" }), "denied", "routine run denies phone tools");
  assert.equal(ws.policyFor(bot, chat, { ...run, proactive: true }, task, "phone_calendar_events", { family: "phone" }), "denied", "proactive run denies phone tools");
  assert.equal(ws.policyFor(bot, chat, { ...run, recovery: { proactiveCheck: { sweep: true } } }, task, "phone_calendar_events", { family: "phone" }), "denied", "proactiveCheck run denies phone tools");
  assert.equal(ws.policyFor(bot, { ...chat, schedules: [{ id: "s1", routine: true }] }, run, task, "phone_calendar_events", { family: "phone" }), "denied", "routine chat denies phone tools");
  assert.equal(ws.policyFor(bot, chat, { ...run, taskId: "t1" }, task, "phone_calendar_events", { family: "phone" }), "always", "non-routine task run still allows read-only phone tools via policy");
});

function makeLinkFetch(overrides = {}) {
  let tokenPolls = 0;
  return async (url) => {
    const href = String(url);
    if (href.endsWith("/device/code")) {
      return new Response(
        JSON.stringify({
          device_code: "dev_code_1",
          user_code: "LINK-1234",
          verification_uri: "https://login.link.com/device",
          verification_uri_complete: "https://login.link.com/device?user_code=LINK-1234",
          expires_in: 600,
          interval: 1,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (href.endsWith("/device/token")) {
      tokenPolls++;
      if (typeof overrides.onToken === "function") return overrides.onToken(tokenPolls);
      return new Response(
        JSON.stringify({
          access_token: `liwltoken_${tokenPolls}`,
          refresh_token: `liwlrefresh_${tokenPolls}`,
          expires_in: 3600,
          scope: "userinfo:read payment_methods.agentic",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (href.endsWith("/userinfo")) {
      return new Response(
        JSON.stringify({
          email: "owner@example.com",
          name: "Owner",
          agent_wallet_spend_limits: { default_currency: "usd" },
          agent_wallet_verification_requirement: { status: "complete" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (href.endsWith("/device/revoke")) {
      return new Response("", { status: 200 });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
}

test("connecting Link sets host payments default to deferred automatically, and disconnect reverts only automatic changes", async (t) => {
  const { ws } = makeWorkspace(t, { linkFetch: makeLinkFetch() });
  const botA = ws.state.bots[0];
  const botB = ws.state.bots[1] ?? ws.bot(ws.agents.duplicateBot(botA.id));
  const chatA = ws.createChat(botA.id);
  const runA = { id: "r-link-a", chatId: chatA.id, botId: botA.id, status: "Working", steps: [] };
  const taskA = { stopped: false, ended: false };
  ws.active.set(chatA.id, taskA);

  // Before connect: shipped default is off.
  assert.equal(ws.hostToolPolicyForFamily("payments").setting, "off");
  assert.equal(ws.hostToolPolicyForFamily("payments").source, "default");
  assert.equal(ws.policyFor(botA, chatA, runA, taskA, "payment_request"), "off");

  // Connect Link via OAuth device flow.
  const started = await ws.linkWallet.startConnect();
  const polled = await ws.linkWallet.pollConnect(started.id);
  assert.equal(polled.status, "connected");
  assert.equal(polled.wallet.toolPolicy.setting, "deferred");
  assert.equal(polled.wallet.toolPolicy.source, "host");
  assert.equal(polled.wallet.toolPolicy.auto, true);
  assert.equal(polled.wallet.toolPolicy.reason, LINK_WALLET_AUTO_REASON);

  // All payment tools on bots still on the shipped default now resolve to deferred ("On demand").
  for (const name of ["payment_request", "payment_status", "payment_cancel", "payment_fill"]) {
    assert.equal(ws.policyFor(botA, chatA, runA, taskA, name), "deferred", `${name} should switch to deferred`);
  }
  const summaryA = ws.botTools(botA.id);
  const payFamA = summaryA.families.find((f) => f.id === "payments");
  assert.equal(payFamA?.setting, "deferred");
  assert.equal(payFamA?.explicitSetting, null);
  assert.equal(payFamA?.hostSetting, "deferred");
  assert.equal(payFamA?.hostAuto, true);
  assert.equal(payFamA?.autoEnabledByLink, true);
  assert.equal(payFamA?.tools.every((tool) => tool.setting === "deferred" && tool.source === "host" && tool.auto === true), true);

  const summaryB = ws.botTools(botB.id);
  assert.equal(summaryB.families.find((f) => f.id === "payments")?.autoEnabledByLink, true);

  // Disconnect Link -> automatic host setting reverts cleanly to shipped default ("off").
  const disc = await ws.linkWallet.disconnect();
  assert.equal(disc.disconnected, true);
  assert.equal(disc.toolPolicy.setting, "off");
  assert.equal(disc.toolPolicy.source, "default");
  assert.equal(disc.toolPolicy.auto, false);
  assert.equal(ws.policyFor(botA, chatA, runA, taskA, "payment_request"), "off");
  const afterDiscSummary = ws.botTools(botA.id);
  assert.equal(afterDiscSummary.families.find((f) => f.id === "payments")?.setting, "off");
  assert.equal(afterDiscSummary.families.find((f) => f.id === "payments")?.autoEnabledByLink, false);
});

test("manual per-bot and host payment choices survive Link connect and disconnect", async (t) => {
  const { ws } = makeWorkspace(t, { linkFetch: makeLinkFetch() });
  const botOff = ws.state.bots[0];
  const botAlways = ws.bot(ws.agents.duplicateBot(botOff.id));
  const botToolOverride = ws.bot(ws.agents.duplicateBot(botOff.id));
  const botDefault = ws.bot(ws.agents.duplicateBot(botOff.id));

  // Explicit per-bot choices set BEFORE Link connects.
  ws.setBotToolPolicy(botOff.id, "payments", "off", { scope: "family" });
  ws.setBotToolPolicy(botAlways.id, "payments", "always", { scope: "family" });
  ws.setBotToolPolicy(botToolOverride.id, "payment_fill", "off", { scope: "tool" });

  // Connect Link.
  const started = await ws.linkWallet.startConnect();
  const polled = await ws.linkWallet.pollConnect(started.id);
  assert.equal(polled.status, "connected");

  // Default bot switches to deferred; manual per-bot choices survive untouched.
  const makeCtx = (bot) => {
    const chat = ws.createChat(bot.id);
    const run = { id: `r-${bot.id}`, chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
    const task = { stopped: false, ended: false };
    ws.active.set(chat.id, task);
    return { chat, run, task };
  };

  const ctxOff = makeCtx(botOff);
  const ctxAlways = makeCtx(botAlways);
  const ctxTool = makeCtx(botToolOverride);
  const ctxDefault = makeCtx(botDefault);

  assert.equal(ws.policyFor(botOff, ctxOff.chat, ctxOff.run, ctxOff.task, "payment_request"), "off");
  assert.equal(ws.botTools(botOff.id).families.find((f) => f.id === "payments")?.autoEnabledByLink, false);

  assert.equal(ws.policyFor(botAlways, ctxAlways.chat, ctxAlways.run, ctxAlways.task, "payment_request"), "always");
  assert.equal(ws.botTools(botAlways.id).families.find((f) => f.id === "payments")?.autoEnabledByLink, false);

  assert.equal(ws.policyFor(botToolOverride, ctxTool.chat, ctxTool.run, ctxTool.task, "payment_fill"), "off");
  assert.equal(ws.policyFor(botToolOverride, ctxTool.chat, ctxTool.run, ctxTool.task, "payment_request"), "deferred");

  assert.equal(ws.policyFor(botDefault, ctxDefault.chat, ctxDefault.run, ctxDefault.task, "payment_request"), "deferred");

  // Disconnect Link -> only automatic host change reverts; manual per-bot always/off remain intact.
  await ws.linkWallet.disconnect();
  assert.equal(ws.policyFor(botDefault, ctxDefault.chat, ctxDefault.run, ctxDefault.task, "payment_request"), "off");
  assert.equal(ws.policyFor(botAlways, ctxAlways.chat, ctxAlways.run, ctxAlways.task, "payment_request"), "always");
  assert.equal(ws.policyFor(botOff, ctxOff.chat, ctxOff.run, ctxOff.task, "payment_request"), "off");
  assert.equal(ws.policyFor(botToolOverride, ctxTool.chat, ctxTool.run, ctxTool.task, "payment_fill"), "off");

  // Manual host choice ("off") set BEFORE connect survives connect.
  ws.setHostToolPolicy("payments", "off");
  assert.equal(ws.hostToolPolicyForFamily("payments").auto, false);
  const started2 = await ws.linkWallet.startConnect();
  const polled2 = await ws.linkWallet.pollConnect(started2.id);
  assert.equal(polled2.status, "connected");
  assert.equal(ws.hostToolPolicyForFamily("payments").setting, "off");
  assert.equal(ws.hostToolPolicyForFamily("payments").auto, false);
  assert.equal(ws.policyFor(botDefault, ctxDefault.chat, ctxDefault.run, ctxDefault.task, "payment_request"), "off");

  // Manual host choice ("always") set AFTER connect survives disconnect.
  ws.setHostToolPolicy("payments", "always");
  assert.equal(ws.hostToolPolicyForFamily("payments").auto, false);
  await ws.linkWallet.disconnect();
  assert.equal(ws.hostToolPolicyForFamily("payments").setting, "always");
  assert.equal(ws.hostToolPolicyForFamily("payments").source, "host");
  assert.equal(ws.hostToolPolicyForFamily("payments").auto, false);
  assert.equal(ws.policyFor(botDefault, ctxDefault.chat, ctxDefault.run, ctxDefault.task, "payment_request"), "always");

  // Manual host choice ("deferred") set explicitly also survives disconnect.
  ws.setHostToolPolicy("payments", "deferred");
  await ws.linkWallet.disconnect();
  assert.equal(ws.hostToolPolicyForFamily("payments").setting, "deferred");
  assert.equal(ws.hostToolPolicyForFamily("payments").auto, false);
});

test("automatic Link deferred setting still enforces unattended, non-owner, channel, and shared-chat denials", async (t) => {
  const team = {
    members: [{ id: "m-1", name: "Member", groupId: "g-1", status: "active" }],
    groups: [{ id: "g-1", name: "Members", roleId: "r-1" }],
    roles: [{ id: "r-1", name: "Member", perms: { agents: ["view", "chat"], today: [], skills: [], mcp: [], plugins: [], settings: [] } }],
  };
  let peopleResponse = { invited: [] };
  const { ws } = makeWorkspace(t, {
    linkFetch: makeLinkFetch(),
    team: () => team,
    people: () => peopleResponse,
  });

  // Connect Link so payments is automatically set to "deferred" at host level.
  ws.setPreferences({ toolLoading: "deferred" });
  const started = await ws.linkWallet.startConnect();
  const polled = await ws.linkWallet.pollConnect(started.id);
  assert.equal(polled.status, "connected");
  assert.equal(ws.hostToolPolicyForFamily("payments").setting, "deferred");

  const bot = ws.state.bots[0];
  const chat = ws.createChat(bot.id);
  const run = { id: "r-priv", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const task = { stopped: false, ended: false };
  ws.active.set(chat.id, task);

  // Interactive private owner chat: allowed as deferred.
  assert.equal(ws.policyFor(bot, chat, run, task, "payment_request"), "deferred");
  const privPrepared = ws.prepareTurnTools(bot, chat, run, task, { provider: { id: "codex" }, model: "gpt-5" });
  assert.ok(privPrepared.deferredTools.some((tool) => tool.name === "payment_request"), "private owner turn defers payment_request");
  assert.ok(ws.deferredFamiliesForBot(bot, chat, privPrepared.deferredTools, run, task).includes("payments"), "private owner turn advertises payments in deferredFamilies");
  assert.match(privPrepared.deferredPromptLine, /\bpayments\b/, "private owner bridge prompt mentions payments family");

  // Unattended: routine, task, workflow, panel refresh, helper -> all denied & omitted from deferredFamilies.
  const unattendedCases = [
    ["routine", chat, { ...run, scheduleId: "sched-1" }, task],
    ["task", chat, { ...run, taskId: "task-1" }, task],
    ["workflow", chat, { ...run, workflowRunId: "wf-1" }, task],
    ["panel refresh", chat, { ...run, panelId: "panel-1" }, task],
    ["helper", { ...chat, helper: true }, run, task],
    ["proactive", chat, { ...run, proactive: true }, task],
    ["reaction", chat, { ...run, reaction: true }, task],
    ["subagent", { ...chat, subagent: true }, run, task],
    ["channel", { ...chat, channel: { id: "slack", connectionId: "c1", conversationId: "C1" } }, run, task],
  ];
  for (const [label, c, r, tk] of unattendedCases) {
    assert.equal(ws.policyFor(bot, c, r, tk, "payment_request"), "denied", `${label} must deny payment_request`);
    const prepared = ws.prepareTurnTools(bot, c, r, tk, { provider: { id: "codex" }, model: "gpt-5" });
    assert.equal(prepared.allTurnTools.some((tool) => tool.name === "payment_request"), false, `${label} must not offer payment_request`);
    assert.equal(ws.deferredFamiliesForBot(bot, c, prepared.deferredTools, r, tk).includes("payments"), false, `${label} must not list payments in deferredFamilies`);
    assert.doesNotMatch(prepared.deferredPromptLine, /\bpayments\b/, `${label} prompt must not mention payments`);
  }

  // Non-owner (team member) turn -> denied & omitted.
  const memberChat = { id: "c-member-pay", botId: bot.id, createdBy: "m-1", messages: [] };
  const memberRun = { id: "r-member-pay", chatId: memberChat.id, botId: bot.id };
  const memberTask = { author: { memberId: "m-1", name: "Member" } };
  assert.equal(ws.policyFor(bot, memberChat, memberRun, memberTask, "payment_request"), "denied", "non-owner must be denied");
  const memberPrepared = ws.prepareTurnTools(bot, memberChat, memberRun, memberTask, { provider: { id: "codex" }, model: "gpt-5" });
  assert.equal(memberPrepared.allTurnTools.some((tool) => tool.name === "payment_request"), false, "non-owner must not see payment_request");
  assert.equal(ws.deferredFamiliesForBot(bot, memberChat, memberPrepared.deferredTools, memberRun, memberTask).includes("payments"), false, "non-owner must not see payments in deferredFamilies");

  // Group / shared chat -> denied & omitted.
  peopleResponse = { invited: ["m-1"] };
  assert.equal(ws.policyFor(bot, chat, run, task, "payment_request"), "denied", "group/shared chat must be denied");
  const sharedPrepared = ws.prepareTurnTools(bot, chat, run, task, { provider: { id: "codex" }, model: "gpt-5" });
  assert.equal(sharedPrepared.allTurnTools.some((tool) => tool.name === "payment_request"), false, "shared chat must not see payment_request");
  assert.equal(ws.deferredFamiliesForBot(bot, chat, sharedPrepared.deferredTools, run, task).includes("payments"), false, "shared chat must not see payments in deferredFamilies");
});

test("host payments policy persists across SQLite restart and works via botkins payments policy CLI", async (t) => {
  const dir = tempDir(t);
  seedBots(dir);
  const ws = new Workspace(dir, () => fakeClient({}), () => {}, { linkFetch: makeLinkFetch() });
  try {
    const started = await ws.linkWallet.startConnect();
    await ws.linkWallet.pollConnect(started.id);
    assert.equal(ws.hostToolPolicyForFamily("payments").setting, "deferred");
    assert.equal(ws.hostToolPolicyForFamily("payments").auto, true);
  } finally {
    ws.close();
  }

  // Reopen workspace from SQLite and verify automatic host policy persisted.
  const ws2 = new Workspace(dir, () => fakeClient({}), () => {}, { linkFetch: makeLinkFetch() });
  t.after(() => ws2.close());
  assert.equal(ws2.hostToolPolicyForFamily("payments").setting, "deferred");
  assert.equal(ws2.hostToolPolicyForFamily("payments").auto, true);
  assert.equal(ws2.hostToolPolicyForFamily("payments").reason, LINK_WALLET_AUTO_REASON);

  // CLI `botkins payments policy` reads and overrides manually (auto -> false).
  const handlers = {
    linkWalletStatus: (opts) => ws2.linkWallet.status(opts),
    linkWalletConnectStart: () => ws2.linkWallet.startConnect(),
    linkWalletConnectPoll: (id) => ws2.linkWallet.pollConnect(id),
    linkWalletConnectCancel: () => ws2.linkWallet.cancelConnect(),
    linkWalletDisconnect: () => ws2.linkWallet.disconnect(),
    linkWalletList: (opts) => ws2.linkWallet.listSpendRequests(opts),
    linkWalletCancel: (id) => ws2.linkWallet.cancelSpendRequest(id),
    linkWalletAudit: (opts) => ws2.linkWallet.auditEntries(opts),
    hostToolPolicy: (family) => (family ? ws2.hostToolPolicyForFamily(family) : ws2.getHostToolPolicy()),
    setHostToolPolicy: (family, setting) => ws2.setHostToolPolicy(family, setting),
  };
  const api = paymentsApi({ handlers });
  const client = {
    running: async () => true,
    hello: async () => ({ app: "botkins", api: 1, version: "9.9.9", pid: 1 }),
    async call(method, ...args) {
      if (!Object.hasOwn(api, method)) throw new ControlError("Unknown method " + method, "UNKNOWN_METHOD");
      return api[method](args);
    },
  };
  async function runCli(argv) {
    let out = "";
    let err = "";
    const exit = await cliMain(argv, {
      stdout: { write: (s) => void (out += s), isTTY: false },
      stderr: { write: (s) => void (err += s), isTTY: false },
      stdin: Readable.from([]),
      env: { BOTKINS_DATA_DIR: ws2.dir },
      client,
    });
    return { exit, out, err };
  }

  const showRes = await runCli(["payments", "policy"]);
  assert.equal(showRes.exit, 0, showRes.err);
  assert.match(showRes.out, /On demand \(turned on automatically when Link connected\)/);

  const setOffRes = await runCli(["payments", "policy", "off", "--json"]);
  assert.equal(setOffRes.exit, 0, setOffRes.err);
  const parsed = JSON.parse(setOffRes.out);
  assert.equal(parsed.setting, "off");
  assert.equal(parsed.source, "host");
  assert.equal(parsed.auto, false);
});

test("tool preparation reads each policy once and never reuses it at dispatch or on the next turn", async (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  chat.spaceId = "space";
  const run = { id: "setup", botId: bot.id, chatId: chat.id, status: "Working", steps: [] };
  const botReads = t.mock.method(ws.sqlite, "getBotToolPolicy");
  const scopeReads = t.mock.method(ws.sqlite, "getScopeToolPolicy");
  const catalogReads = t.mock.method(ws.sqlite, "listToolCatalog");
  const prepare = () => ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "botkins" } });
  const listing = prepare();
  const routine = listing.allTurnTools.find(t => t.name === "routine_list");
  const bridge = listing.exposed.find(t => t.name === "tool_call");
  assert.ok(routine && bridge);
  assert.equal(botReads.mock.callCount(), 1);
  assert.equal(scopeReads.mock.callCount(), 1);
  assert.equal(catalogReads.mock.callCount(), 0, "the prompt already has the in-memory catalog");

  ws.sqlite.setScopeToolPolicy("space", chat.spaceId, "routines", "off");
  assert.throws(() => routine.handler({}), /disabled/);
  await assert.rejects(bridge.handler({ name: "routine_list" }), /not allowed/);
  assert.ok(!prepare().allTurnTools.some(t => t.name === "routine_list"));
  ws.sqlite.setScopeToolPolicy("space", chat.spaceId, "routines", null);
  ws.setBotToolPolicy(bot.id, "routine_list", "off", { scope: "tool" });
  assert.throws(() => routine.handler({}), /turned off/);
  assert.ok(!prepare().allTurnTools.some(t => t.name === "routine_list"));
});

test("usage tracking keeps private connector metadata for read-only checks", (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const sourceMeta = { connector: "private", readOnly: false };
  const tool = defineTool("routine_list", { sourceMeta, handler: () => [] });
  const [wrapped] = ws.wrapToolsForUsage(bot, [tool]);
  assert.equal(wrapped.sourceMeta, sourceMeta);
  assert.ok(!Object.keys(wrapped).includes("sourceMeta"));
});
