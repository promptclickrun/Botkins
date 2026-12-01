import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { Workspace, seedBots } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { SqliteWorkspaceStore, WORKSPACE_DB_FILENAME, SCHEMA_VERSION } from "../desktop/workspace-sqlite.mjs";
import { DEFAULT_ALWAYS_TOOLS, DEFAULT_OFF_FAMILIES, TOOL_FAMILIES, familyForTool, normalizeFamilyId, normalizeToolSetting } from "../desktop/tool-policy.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { main as cliMain } from "../cli/main.mjs";
import { ControlError } from "../desktop/terminal/socket.mjs";
import { toolsApi } from "../desktop/terminal/control-tools.mjs";

function makeWorkspace(t, opts = {}) {
  const dir = tempDir(t);
  const ws = new Workspace(dir, () => fakeClient({}), () => {}, opts);
  t.after(() => ws.close());
  return { dir, ws };
}

test("default policy matches today's tool list and tags every session tool with a canonical family", (t) => {
  const { ws } = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.createChat(bot.id);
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
  const chat = ws.createChat(bot.id);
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

  // 1. Helper chat (`chat.helper = true`): only record tools.
  const helperChat = { id: "c-helper", botId: bot.id, helper: true, messages: [] };
  const helperRun = { id: "r-helper", chatId: helperChat.id, botId: bot.id };
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "task_create"), "denied");
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "routine_create"), "denied");
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "ask_user"), "denied");
  assert.equal(ws.policyFor(bot, helperChat, helperRun, null, "memory_read"), "always");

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

  // 6. Channel restricted profile denies mutating tools even if set to always.
  const channelChat = {
    id: "c-chan",
    botId: bot.id,
    messages: [],
    channel: { id: "slack", connectionId: "conn-1", conversationId: "C123" },
  };
  const channelRun = { id: "r-chan", chatId: channelChat.id, botId: bot.id };
  assert.equal(ws.policyFor(bot, channelChat, channelRun, null, "task_create"), "denied");
  assert.equal(ws.policyFor(bot, channelChat, channelRun, null, "routine_create"), "denied");
  assert.equal(ws.policyFor(bot, channelChat, channelRun, null, "memory_read"), "always");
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
    const chat = ws2.createChat(bot.id);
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
    const chat = ws.createChat(bot.id);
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

