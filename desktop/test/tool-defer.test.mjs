// Tool policy PR 2: tool_search / tool_get / tool_call bridge, native deferral,
// per-model full-load fallback, routine/task recent-tool pinning, oversized definition
// trims, activity unwrapping, and recorded session token measurement.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import {
  BRIDGE_TOOL_NAMES,
  MAX_BATCH_CALLS,
  MAX_SEARCH_RESULTS,
  bm25Search,
  createDeferralBridge,
  formatDeferredPromptLine,
  fullToolDefinition,
  recentToolsForRun,
  resolveDeferralMode,
  searchDeferredTools,
  shortToolDescription,
} from "../desktop/tool-defer.mjs";
import { markBridgeManaged, recordActivity } from "../desktop/activity.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";
import { listedTools } from "../desktop/harness/claude.mjs";
import { measureSession } from "../scripts/measure-tool-policy-tokens.mjs";
import {
  classifyStep,
  formatLookupLine,
  isLookupStep,
  lookupSteps,
  summarizeSteps,
  summarizeToolNames,
  toolKind,
  uniqueKinds,
} from "../desktop/link/activityModel.mjs";
import { botCard } from "../desktop/link/cards.mjs";

const fakeClient = {
  start: async () => {},
  stop: async () => {},
  listModels: async () => [],
  createSession: async () => ({
    sendAndWait: async () => ({}),
    destroy: async () => {},
    on: () => () => {},
  }),
};

function makeWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-tool-defer-"));
  const ws = new Workspace(dir, () => fakeClient, () => {});
  t.after(() => {
    try { ws.sqlite?.close?.(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return ws;
}

test("tool_search uses SQLite FTS5 and BM25 fallback, filters by family, caps at 8, and ranks by tool_usage", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-search", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  const allTools = ws.sessionTools(bot, chat, run);
  const deferred = allTools.filter((tool) => ws.policyFor(bot, chat, run, null, tool.name, { tool, family: tool.family }) === "deferred");
  assert.ok(deferred.length >= 15, `expected many deferred tools, got ${deferred.length}`);

  // FTS5 search via ws.sqlite
  const ftsHits = searchDeferredTools({
    sqlite: ws.sqlite,
    deferredTools: deferred,
    usageCounts: {},
    query: "routine schedule",
  });
  assert.ok(ftsHits.length > 0 && ftsHits.length <= MAX_SEARCH_RESULTS);
  assert.ok(ftsHits.some((h) => h.name === "routine_create" || h.name === "routine_list"), "finds routine tools");
  for (const hit of ftsHits) {
    assert.equal(typeof hit.name, "string");
    assert.equal(typeof hit.family, "string");
    assert.equal(typeof hit.description, "string");
    assert.ok(!hit.description.includes("\n"), "one-line description");
    assert.ok(hit.description.length <= 220, "compact description");
  }

  // BM25 fallback (sqlite = null)
  const bm25Hits = searchDeferredTools({
    sqlite: null,
    deferredTools: deferred,
    usageCounts: {},
    query: "routine schedule",
  });
  assert.ok(bm25Hits.length > 0 && bm25Hits.length <= MAX_SEARCH_RESULTS);
  assert.ok(bm25Hits.some((h) => h.name === "routine_create" || h.name === "routine_list"));

  // Family filter restricts results to requested family
  const routineOnly = searchDeferredTools({
    sqlite: ws.sqlite,
    deferredTools: deferred,
    usageCounts: {},
    query: "*",
    family: "routines",
  });
  assert.ok(routineOnly.length > 0 && routineOnly.length <= MAX_SEARCH_RESULTS);
  assert.ok(routineOnly.every((h) => h.family === "routines"));

  // tool_usage boosts ranking for tied/similar matches
  const synthetic = [
    { name: "alpha_sync", family: "custom", description: "Sync calendar events with alpha." },
    { name: "beta_sync", family: "custom", description: "Sync calendar events with beta." },
  ];
  const unboosted = bm25Search(synthetic, "sync calendar events", { usageCounts: {} });
  const boosted = bm25Search(synthetic, "sync calendar events", {
    usageCounts: { beta_sync: { count: 25, lastUsed: Date.now() } },
  });
  assert.equal(unboosted[0].name, "alpha_sync");
  assert.equal(boosted[0].name, "beta_sync");

  // Also verify via ws.recordToolUsage + bridge tool_search handler
  ws.recordToolUsage(bot.id, "routine_update");
  ws.recordToolUsage(bot.id, "routine_update");
  ws.recordToolUsage(bot.id, "routine_update");
  const bridge = createDeferralBridge({
    ws,
    bot,
    chat,
    run,
    turnTools: allTools,
    deferredTools: deferred,
  });
  const searchTool = bridge.find((x) => x.name === "tool_search");
  assert.ok(searchTool);
  const res = await searchTool.handler({ query: "routine", family: "routines" });
  assert.ok(res.results.length <= MAX_SEARCH_RESULTS);
  assert.ok(res.results.every((r) => r.family === "routines"));
  assert.ok(!res.results.some((r) => BRIDGE_TOOL_NAMES.has(r.name)), "never returns bridge tools");
});

test("bridge search reports family_total", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-family-total", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const allTools = ws.sessionTools(bot, chat, run);
  const deferred = allTools.filter((tool) => ws.policyFor(bot, chat, run, null, tool.name, { tool, family: tool.family }) === "deferred");
  const routines = deferred.filter((tool) => tool.family === "routines").length;
  assert.ok(routines > 0 && routines < deferred.length);
  const search = createDeferralBridge({ ws, bot, chat, run, turnTools: allTools, deferredTools: deferred }).find((x) => x.name === "tool_search");

  const all = await search.handler({ query: "*" });
  assert.equal(all.total_deferred, deferred.length);
  assert.equal(all.family_total, deferred.length);
  const filtered = await search.handler({ query: "*", family: "routines" });
  assert.equal(filtered.total_deferred, deferred.length, "total_deferred ignores the family filter");
  assert.equal(filtered.family_total, routines);
  assert.equal(filtered.unavailable, undefined);

  // A configured MCP server with no tools in the turn is named, with why, from its catalog state.
  ws.state.mcpServers.push({ id: "ha-id", name: "Home Assistant", type: "stdio", command: "nope", args: [], env: {}, enabled: true });
  ws.mcpApps.catalog.failed(ws.mcpApps.identity(ws.state.mcpServers.at(-1)), "mcp_unreachable", "spawn nope ENOENT");
  const ha = await search.handler({ query: "*", family: "Home_Assistant" });
  assert.equal(ha.total_deferred, deferred.length);
  assert.equal(ha.family_total, 0);
  assert.deepEqual(ha.results, []);
  assert.equal(ha.unavailable.length, 1);
  assert.equal(ha.unavailable[0].server, "Home Assistant");
  assert.match(ha.unavailable[0].reason, /^no tools listed yet \(unreachable since \d\d:\d\d: spawn nope ENOENT\)$/);
});

test("tool_get returns full description, parameter schema, and input_examples, and rejects disallowed tools", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  ws.setBotToolPolicy(bot.id, "routine_delete", "off", { scope: "tool" });
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-get", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const allTools = ws.sessionTools(bot, chat, run);
  const deferred = allTools.filter((tool) => ws.policyFor(bot, chat, run, null, tool.name, { tool, family: tool.family }) === "deferred");

  const bridge = createDeferralBridge({
    ws,
    bot,
    chat,
    run,
    turnTools: allTools,
    deferredTools: deferred,
  });
  const getTool = bridge.find((x) => x.name === "tool_get");

  // Deferred oversized tool returns full guidance + input_examples
  const full = await getTool.handler({ name: "routine_create" });
  assert.equal(full.name, "routine_create");
  assert.equal(full.family, "routines");
  assert.ok(full.description.length > shortToolDescription(allTools.find((x) => x.name === "routine_create")).length);
  assert.ok(full.parameters?.properties?.name);
  assert.ok(Array.isArray(full.input_examples) && full.input_examples.length >= 1);

  // Off tool is rejected
  await assert.rejects(() => getTool.handler({ name: "routine_delete" }), /not allowed|not available/i);

  // Unknown tool is rejected
  await assert.rejects(() => getTool.handler({ name: "totally_fake_tool" }), /not available|not allowed/i);

  // Bridge tools cannot be inspected recursively
  await assert.rejects(() => getTool.handler({ name: "tool_call" }), /recursively/i);
});

test("tool_call enforces policyFor AND turn guards across EVERY turn kind (no privilege escalation)", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];

  // Track whether sensitive handlers were actually invoked (they MUST stay 0 on denied calls).
  let mutatorInvocations = 0;
  let ownerInvocations = 0;
  let offInvocations = 0;
  const probeMutator = {
    name: "routine_create",
    family: "routines",
    description: "Create a routine",
    parameters: { type: "object", properties: { name: { type: "string" } } },
    handler: async () => { mutatorInvocations++; return { ok: true }; },
  };
  const probeOwner = {
    name: "computer_act",
    family: "computerUse",
    description: "Click a native desktop UI element",
    parameters: { type: "object", properties: {} },
    handler: async () => { ownerInvocations++; return { ok: true }; },
  };
  const probePhone = {
    name: "phone_calendar_events",
    family: "phone",
    description: "Read phone calendar",
    parameters: { type: "object", properties: {} },
    handler: async () => { ownerInvocations++; return { ok: true }; },
  };
  const probeOff = {
    name: "today_remove",
    family: "panels",
    description: "Remove panel",
    parameters: { type: "object", properties: {} },
    handler: async () => { offInvocations++; return { ok: true }; },
  };

  // 1) Interactive owner chat with per-bot "off" tool
  ws.setBotToolPolicy(bot.id, "today_remove", "off", { scope: "tool" });
  const ownerChat = ws.chat(ws.createChat(bot.id));
  const ownerRun = { id: "r-owner", chatId: ownerChat.id, botId: bot.id, status: "Working", steps: [] };
  const ownerLiveTools = ws.sessionTools(bot, ownerChat, ownerRun);
  const ownerBridge = createDeferralBridge({
    ws,
    bot,
    chat: ownerChat,
    run: ownerRun,
    deferredTools: [probeMutator, probeOwner, probeOff],
    turnTools: [...ownerLiveTools, probeOwner, probeOff], // Even if probeOff were passed in turnTools, policyFor blocks it!
  });
  const ownerCall = ownerBridge.find((x) => x.name === "tool_call");

  await assert.rejects(() => ownerCall.handler({ name: "today_remove", args: {} }), /not allowed in this turn \(off\)/i);
  assert.equal(offInvocations, 0);

  // Recursive bridge call must be blocked
  await assert.rejects(
    () => ownerCall.handler({ name: "tool_call", args: { name: "routine_list", args: {} } }),
    /recursively/i,
  );

  // 2) Routine turn (unattended): read-only / mutation cuts enforced (`run.scheduleId != null`)
  const routineChat = { id: "c-routine", botId: bot.id, title: "Morning check", routine: { id: "rt-1", name: "Morning check" }, messages: [] };
  const routineRun = { id: "r-routine", chatId: routineChat.id, botId: bot.id, scheduleId: "rt-1", status: "Working", steps: [] };
  const routineLiveTools = ws.sessionTools(bot, routineChat, routineRun);
  assert.ok(!routineLiveTools.some((x) => x.name === "routine_create"), "routine turn cuts routine_create directly");
  assert.ok(!routineLiveTools.some((x) => x.name === "wiki_write"), "routine turn is read-only for wiki");
  assert.ok(!routineLiveTools.some((x) => x.name === "memory_save"), "routine turn is read-only for memory");
  const routineBridge = createDeferralBridge({
    ws,
    bot,
    chat: routineChat,
    run: routineRun,
    deferredTools: [...routineLiveTools, probeMutator],
    turnTools: routineLiveTools,
  });
  const routineCall = routineBridge.find((x) => x.name === "tool_call");
  await assert.rejects(() => routineCall.handler({ name: "routine_create", args: { name: "Sneaky" } }), /not allowed|not available/i);
  await assert.rejects(() => routineCall.handler({ name: "memory_save", args: { entry: "sneaky" } }), /not allowed|not available/i);
  assert.equal(mutatorInvocations, 0);

  // 3) Task turn (unattended): task turn cuts enforced (`run.taskId != null`)
  const taskChat = { id: "c-task", botId: bot.id, title: "Task chat", taskId: "t-1", messages: [] };
  const taskObj = { id: "t-1", title: "Do work", botId: bot.id, status: "working" };
  const taskRun = { id: "r-task", chatId: taskChat.id, botId: bot.id, taskId: "t-1", status: "Working", steps: [] };
  const taskLiveTools = ws.sessionTools(bot, taskChat, taskRun, taskObj);
  assert.ok(!taskLiveTools.some((x) => x.name === "routine_create"), "task turn cuts routine_create directly");
  assert.ok(!taskLiveTools.some((x) => x.name === "memory_save"), "task turn is read-only for memory");
  const taskBridge = createDeferralBridge({
    ws,
    bot,
    chat: taskChat,
    run: taskRun,
    task: taskObj,
    deferredTools: [...taskLiveTools, probeMutator],
    turnTools: taskLiveTools,
  });
  const taskCall = taskBridge.find((x) => x.name === "tool_call");
  await assert.rejects(() => taskCall.handler({ name: "routine_create", args: { name: "Sneaky task" } }), /not allowed|not available/i);
  await assert.rejects(() => taskCall.handler({ name: "memory_save", args: { entry: "sneaky" } }), /not allowed|not available/i);
  assert.equal(mutatorInvocations, 0);

  // 4) Panel refresh turn: panel cuts enforced (`run.panelId != null`, only panel-safe tools)
  const panelChat = { id: "c-panel", botId: bot.id, title: "Panel", panelId: "p-1", panel: { key: "k1" }, messages: [] };
  const panelRun = { id: "r-panel", chatId: panelChat.id, botId: bot.id, panelId: "p-1", status: "Working", steps: [] };
  const panelLiveTools = ws.sessionTools(bot, panelChat, panelRun);
  assert.ok(!panelLiveTools.some((x) => x.name === "routine_create"), "panel turn cuts routine_create directly");
  assert.ok(!panelLiveTools.some((x) => x.name === "board_post"), "panel turn cuts board_post directly");
  const panelBridge = createDeferralBridge({
    ws,
    bot,
    chat: panelChat,
    run: panelRun,
    deferredTools: [...panelLiveTools, probeMutator],
    turnTools: panelLiveTools,
  });
  const panelCall = panelBridge.find((x) => x.name === "tool_call");
  await assert.rejects(() => panelCall.handler({ name: "routine_create", args: {} }), /not allowed|not available/i);
  await assert.rejects(() => panelCall.handler({ name: "board_post", args: { kind: "feed", title: "x" } }), /not allowed|not available/i);
  assert.equal(mutatorInvocations, 0);

  // 5) Helper / subagent turn: helper cuts enforced
  const helperChat = { id: "c-helper", botId: bot.id, title: "Helper", helper: true, messages: [] };
  const helperRun = { id: "r-helper", chatId: helperChat.id, botId: bot.id, helper: true, status: "Working", steps: [] };
  const helperLiveTools = ws.sessionTools(bot, helperChat, helperRun);
  assert.ok(!helperLiveTools.some((x) => x.name === "routine_create"), "helper turn cuts routine_create directly");
  const helperBridge = createDeferralBridge({
    ws,
    bot,
    chat: helperChat,
    run: helperRun,
    deferredTools: [...helperLiveTools, probeMutator],
    turnTools: helperLiveTools,
  });
  const helperCall = helperBridge.find((x) => x.name === "tool_call");
  await assert.rejects(() => helperCall.handler({ name: "routine_create", args: {} }), /not allowed|not available/i);
  assert.equal(mutatorInvocations, 0);

  // 6) Non-owner member turn: owner-only tools blocked (even if injected in turnTools!)
  const memberChat = { id: "c-member", botId: bot.id, title: "Shared", createdBy: "m_alice", messages: [] };
  const memberRun = { id: "r-member", chatId: memberChat.id, botId: bot.id, person: "m_alice", status: "Working", steps: [] };
  const memberLiveTools = ws.sessionTools(bot, memberChat, memberRun);
  assert.equal(ws.policyFor(bot, memberChat, memberRun, null, "computer_act", { tool: probeOwner, family: "computerUse" }), "denied");
  const memberBridge = createDeferralBridge({
    ws,
    bot,
    chat: memberChat,
    run: memberRun,
    deferredTools: [...memberLiveTools, probeOwner],
    turnTools: [...memberLiveTools, probeOwner],
  });
  const memberCall = memberBridge.find((x) => x.name === "tool_call");
  await assert.rejects(() => memberCall.handler({ name: "computer_act", args: {} }), /not allowed in this turn \(denied\)/i);
  assert.equal(ownerInvocations, 0);

  // 7) Restricted channel turn: channel cuts enforced (even if injected in turnTools!)
  const chanChat = { id: "c-chan", botId: bot.id, title: "Slack #general", channel: { kind: "slack", connectionId: "c1", profile: "restricted" }, messages: [] };
  const chanRun = { id: "r-chan", chatId: chanChat.id, botId: bot.id, status: "Working", steps: [] };
  assert.equal(ws.policyFor(bot, chanChat, chanRun, null, "phone_calendar_events", { tool: probePhone, family: "phone" }), "denied");
  const chanLiveTools = ws.sessionTools(bot, chanChat, chanRun);
  const chanBridge = createDeferralBridge({
    ws,
    bot,
    chat: chanChat,
    run: chanRun,
    deferredTools: [...chanLiveTools, probePhone],
    turnTools: [...chanLiveTools, probePhone],
  });
  const chanCall = chanBridge.find((x) => x.name === "tool_call");
  await assert.rejects(() => chanCall.handler({ name: "phone_calendar_events", args: {} }), /not allowed in this turn \(denied\)/i);
  assert.equal(ownerInvocations, 0);
});

test("tool_call supports single calls and batches up to 10 (rejecting >10) and fires inner activity events", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-batch", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  const ran = [];
  const emitted = [];
  const makeTool = (name, family) => ({
    name,
    family,
    description: `Run ${name}`,
    parameters: { type: "object", properties: { x: { type: "number" } } },
    handler: async (args) => {
      ran.push([name, args]);
      return { tool: name, ok: true, x: args?.x ?? 0 };
    },
  });
  const tools = [
    makeTool("phone_calendar_events", "phone"),
    makeTool("routine_list", "routines"),
    makeTool("routine_create", "routines"),
    makeTool("workflow_list", "workflows"),
    makeTool("today_publish", "panels"),
  ];

  const bridge = createDeferralBridge({
    ws,
    bot,
    chat,
    run,
    deferredTools: tools,
    turnTools: tools,
    onInnerEvent: (ev) => emitted.push(ev),
  });
  const callTool = bridge.find((x) => x.name === "tool_call");

  // Single call
  const single = await callTool.handler({ name: "phone_calendar_events", args: { x: 1 } });
  assert.deepEqual(single, { tool: "phone_calendar_events", ok: true, x: 1 });
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].type, "tool.execution_start");
  assert.equal(emitted[0].data.toolName, "phone_calendar_events");
  assert.equal(emitted[0].data.via, "tool_call");
  assert.equal(emitted[1].type, "tool.execution_complete");
  assert.equal(emitted[1].data.toolCallId, emitted[0].data.toolCallId);

  // A harness-prefixed name is the same offered tool, under the same checks.
  for (const name of ["mcp__botkins__phone_calendar_events", "mcp__botkins_phone_calendar_events", "botkins-phone_calendar_events"])
    assert.deepEqual(await callTool.handler({ name, args: { x: 2 } }), { tool: "phone_calendar_events", ok: true, x: 2 });
  await assert.rejects(callTool.handler({ name: "mcp__botkins__memory_save", args: {} }), /not available|not allowed/);

  // Batched call (4 calls)
  emitted.length = 0;
  const batch = await callTool.handler({
    calls: [
      { name: "routine_list", args: { x: 2 } },
      { name: "routine_create", args: { x: 3 } },
      { name: "workflow_list", args: { x: 4 } },
      { name: "today_publish", args: { x: 5 } },
    ],
  });
  assert.equal(batch.results.length, 4);
  assert.deepEqual(batch.results.map((r) => r.name), ["routine_list", "routine_create", "workflow_list", "today_publish"]);
  assert.ok(batch.results.every((r) => r.ok === true));
  assert.equal(emitted.filter((e) => e.type === "tool.execution_start").length, 4);
  assert.equal(emitted.filter((e) => e.type === "tool.execution_complete").length, 4);

  // Batch > 10 is rejected
  await assert.rejects(
    () => callTool.handler({ calls: Array.from({ length: MAX_BATCH_CALLS + 1 }, () => ({ name: "routine_list", args: {} })) }),
    /At most 10/i,
  );
});

test("fixed prompt line is generated by Botkins, cache-stable, <1k tokens, and changes only when policy changes", (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));

  const line1 = formatDeferredPromptLine(["routines", "workflows", "phone", "routines"]);
  assert.equal(line1, "More tools, found on demand: phone, routines, workflows. Use tool_search, then tool_get or tool_call.");
  assert.ok(Math.ceil(line1.length / 4) < 1000, "prompt line well under 1k tokens");

  // instructionParts puts it in parts.fixed (cache-stable prefix), NOT in AGENTS.md
  const partsA = ws.instructionParts(chat, bot, { deferredToolsLine: line1 });
  const partsB = ws.instructionParts(chat, bot, { deferredToolsLine: line1 });
  assert.deepEqual(partsA.fixed, partsB.fixed, "fixed prefix is identical across turns");
  assert.equal(partsA.fixed.deferredTools.trim(), line1, "fixed prefix holds generated deferred line");

  // Turning off a family changes the fixed line when Deferred mode is active
  ws.setPreferences({ toolLoading: "deferred" });
  const run = { id: "r1", chatId: chat.id, botId: bot.id, steps: [] };
  const prepBefore = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "codex" }, model: "gpt-5.4" });
  assert.ok(prepBefore.deferredPromptLine.includes("routines"));
  ws.setBotToolPolicy(bot.id, "routines", "off", { scope: "family" });
  const prepAfter = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "codex" }, model: "gpt-5.4" });
  assert.ok(!prepAfter.deferredPromptLine.includes("routines"), "turned-off family removed from prompt line");
  assert.notEqual(prepAfter.deferredPromptLine, prepBefore.deferredPromptLine, "policy change updates fixed prompt line");
});

test("native deferral (Copilot & Claude) vs bridge (Codex/Pi/keyed/ACP) with zero double-deferral", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-modes", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  // Global Always (default) returns "all" across every harness; global Deferred restores #532 bridge/native modes.
  for (const [providerId, model] of [
    ["copilot", "gpt-5.4"],
    ["claude", "claude-sonnet-4-6"],
    ["codex", "gpt-5.4"],
    ["pi", "anthropic/claude-sonnet-4-6"],
    ["openai", "gpt-5.4"],
    ["acp", "default"],
  ]) {
    assert.equal(resolveDeferralMode({ providerId, model, hasDeferred: true }), "all");
  }

  // Mode resolution under global Deferred: claude-gateway for Claude plans on Botkins/Copilot/Pi,
  // and universal Botkins bridge everywhere else (including Copilot non-Claude and Claude Code).
  // Native mutating deferral modes (native-copilot / native-claude) are never used.
  const deferredGlobal = { toolLoading: "deferred" };
  assert.equal(resolveDeferralMode({ providerId: "copilot", model: "gpt-5.4", settings: deferredGlobal, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "copilot", model: "gemini-4-neon", settings: deferredGlobal, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "claude", model: "claude-sonnet-4-6", settings: deferredGlobal, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "codex", model: "gpt-5.4", settings: deferredGlobal, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "pi", model: "anthropic/claude-sonnet-4-6", settings: deferredGlobal, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "opencode", model: "gpt-5.4", settings: deferredGlobal, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "openai", model: "gpt-5.4", settings: deferredGlobal, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "acp", model: "default", settings: deferredGlobal, hasDeferred: true }), "bridge");

  // Workspace prepareTurnTools: Always (default) loads all allowed tools eagerly everywhere
  const copilotDefault = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "copilot" }, model: "gpt-5.4" });
  assert.equal(copilotDefault.mode, "all");
  assert.ok(!copilotDefault.exposed.some((x) => x.defer === "auto"), "Always default loads all tools eagerly");
  assert.ok(!copilotDefault.exposed.some((x) => BRIDGE_TOOL_NAMES.has(x.name)), "no bridge tools in Always mode");

  // Workspace prepareTurnTools: under global Deferred, non-Claude Copilot and Claude Code use the universal bridge
  ws.state.settings = { ...defaultSettings, toolLoading: "deferred" };
  const copilotPrep = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "copilot" }, model: "gemini-4-neon" });
  assert.equal(copilotPrep.mode, "bridge");
  assert.ok(copilotPrep.deferredPromptLine.startsWith("More tools, found on demand:"));
  assert.ok(copilotPrep.exposed.some((x) => x.name === "tool_search"));
  assert.ok(copilotPrep.exposed.some((x) => x.name === "tool_get"));
  assert.ok(copilotPrep.exposed.some((x) => x.name === "tool_call"));
  assert.ok(!copilotPrep.exposed.some((x) => x.name === "routine_create"), "deferred tools omitted from direct tool list on Copilot non-Claude");

  const claudePrep = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "claude" }, model: "claude-sonnet-4-6" });
  assert.equal(claudePrep.mode, "bridge");
  assert.ok(claudePrep.deferredPromptLine.startsWith("More tools, found on demand:"));
  assert.ok(claudePrep.exposed.some((x) => x.name === "tool_search"));
  assert.ok(!claudePrep.exposed.some((x) => x.name === "routine_create"), "deferred tools omitted from direct tool list on Claude Code");

  // Live ToolBridge MCP tools/list exposes _meta["anthropic/alwaysLoad"] (true for always, false for deferred)
  const alwaysTool = { ...copilotDefault.exposed.find((x) => x.name === "memory_read"), defer: "never" };
  const deferredTool = { ...copilotDefault.exposed.find((x) => x.name === "routine_create"), defer: "auto" };
  const tb = new ToolBridge();
  const ep = await tb.open([alwaysTool, deferredTool]);
  t.after(() => tb.stop());
  const res = await fetch(ep.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...ep.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const listed = (await res.json()).result.tools;
  const mcpAlways = listed.find((x) => x.name === "memory_read");
  const mcpDeferred = listed.find((x) => x.name === "routine_create");
  assert.equal(mcpAlways?._meta?.["anthropic/alwaysLoad"], true);
  assert.equal(mcpDeferred?._meta?.["anthropic/alwaysLoad"], false);

  // harness/claude.mjs listedTools preserves defer_loading and input_examples
  const harnessListed = listedTools([
    { name: "routine_create", description: "Create routine", input_schema: { type: "object", properties: {} }, defer_loading: true, input_examples: [{ name: "Morning" }] },
  ]);
  assert.equal(harnessListed[0].defer_loading, true);
  assert.deepEqual(harnessListed[0].input_examples, [{ name: "Morning" }]);

  // Bridge mode (Codex / Pi / keyed): sends only always tools + 3 bridge tools + fixed prompt line, NO defer="auto"
  const codexPrep = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "codex" }, model: "gpt-5.4" });
  assert.equal(codexPrep.mode, "bridge");
  assert.ok(codexPrep.deferredPromptLine.startsWith("More tools, found on demand:"));
  assert.ok(codexPrep.exposed.some((x) => x.name === "tool_search"));
  assert.ok(codexPrep.exposed.some((x) => x.name === "tool_get"));
  assert.ok(codexPrep.exposed.some((x) => x.name === "tool_call"));
  assert.ok(!codexPrep.exposed.some((x) => x.name === "routine_create"), "deferred tools omitted from direct tool list in bridge mode");
  assert.ok(!codexPrep.exposed.some((x) => x.defer === "auto"), "no double-deferral in bridge mode");
});

test("global toolLoading governs all models (no small-model heuristic or modelToolLoading override) and routine/task recent-tool pinning", (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-local", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  // Global Always loads all tools eagerly; global Deferred defers even on local/small models.
  for (const [providerId, model] of [
    ["ollama", "llama3.2:3b"],
    ["openai", "qwen2.5:7b"],
    ["lmstudio", "phi-3-mini"],
    ["openai", "gpt-4.1-nano"],
    ["anthropic", "claude-haiku-3"],
  ]) {
    assert.equal(resolveDeferralMode({ providerId, model, settings: { toolLoading: "always" }, hasDeferred: true }), "all");
    assert.equal(resolveDeferralMode({ providerId, model, settings: { toolLoading: "deferred" }, hasDeferred: true }), "bridge");
  }

  // Legacy modelToolLoading preference is rejected by changeSettings and ignored by resolveDeferralMode.
  assert.throws(() => changeSettings({ ...defaultSettings }, { modelToolLoading: { "gpt-5.4": "defer" } }), /Unknown setting/);
  assert.equal(
    resolveDeferralMode({ providerId: "copilot", model: "gpt-5.4", settings: { toolLoading: "always", modelToolLoading: { "gpt-5.4": "defer" } }, hasDeferred: true }),
    "all",
  );
  assert.equal(
    resolveDeferralMode({ providerId: "copilot", model: "gpt-5.4", settings: { toolLoading: "deferred", modelToolLoading: { "gpt-5.4": "all" } }, hasDeferred: true }),
    "bridge",
  );

  ws.state.settings = { ...defaultSettings, toolLoading: "always" };
  const fullPrep = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "copilot" }, model: "gpt-5.4" });
  assert.equal(fullPrep.mode, "all");
  assert.equal(fullPrep.deferredPromptLine, "");
  assert.ok(!fullPrep.exposed.some((x) => BRIDGE_TOOL_NAMES.has(x.name)));
  assert.ok(fullPrep.exposed.some((x) => x.name === "routine_create"), "full mode loads all tools eagerly");
  assert.ok(fullPrep.exposed.every((x) => x.defer !== "auto"), "full mode does not defer any tool");

  // Routine/task recent-tool pinning: under Deferred mode, tools used in recent runs of that routine are promoted to always
  ws.state.settings = { ...defaultSettings, toolLoading: "deferred" };
  const rtChat = { id: "c-rt-pin", botId: bot.id, title: "Daily brief", routine: { id: "rt-pin", name: "Daily brief" }, messages: [] };
  ws.state.runs.unshift({
    id: "r-prev-1",
    chatId: rtChat.id,
    botId: bot.id,
    scheduleId: "rt-pin",
    status: "Completed",
    time: Date.now() - 10_000,
    steps: [{ id: "s1", name: "workflow_list", status: "Done" }, { id: "s2", name: "board_list", status: "Done" }],
  });
  const rtRun = { id: "r-curr", chatId: rtChat.id, botId: bot.id, scheduleId: "rt-pin", steps: [] };
  const recent = recentToolsForRun(ws.state, { chat: rtChat, run: rtRun });
  assert.ok(recent.has("workflow_list"));
  assert.ok(recent.has("board_list"));

  const rtPrep = ws.prepareTurnTools(bot, rtChat, rtRun, null, { provider: { id: "codex" }, model: "gpt-5.4" });
  assert.equal(rtPrep.mode, "bridge");
  assert.ok(rtPrep.exposed.some((x) => x.name === "workflow_list"), "recently used routine tool promoted to always");
  assert.ok(rtPrep.exposed.some((x) => x.name === "board_list"), "recently used routine tool promoted to always");
});

test("oversized tool definitions are trimmed with full guidance + input_examples in tool_get", (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-trim", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const tools = ws.sessionTools(bot, chat, run);

  // render_ui keeps its component field list in the direct description (budget in
  // a2ui-recipes.test.mjs): models given only the short form guessed fields and every guess failed.
  for (const name of ["routine_create", "routine_update", "today_publish", "workflow_create", "render_card", "render_ui"]) {
    const tool = tools.find((x) => x.name === name);
    assert.ok(tool, `${name} exists in sessionTools`);
    const budget = name === "render_ui" ? 8000 : 420;
    assert.ok(tool.description.length <= budget, `${name} direct description (${tool.description.length} chars)`);
    const full = fullToolDefinition(tool);
    assert.ok(full.description.length > tool.description.length, `${name} has richer fullDescription for tool_get`);
    assert.ok(Array.isArray(full.input_examples) && full.input_examples.length >= 1, `${name} includes input_examples`);
  }
});

test("ACTIVITY DISPLAY (Colt's requirement): 5 tool_calls show real names/kinds, batched calls expand, lookups fold, never shows tool_call", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-act", chatId: chat.id, botId: bot.id, status: "Working", time: Date.now(), steps: [] };
  ws.state.runs.unshift(run);
  markBridgeManaged(run);

  const mk = (name, family) => ({
    name,
    family,
    description: `Run ${name}`,
    parameters: { type: "object", properties: { label: { type: "string" } } },
    handler: async (args) => ({ ok: true, name, label: args?.label }),
  });
  const fiveTools = [
    mk("phone_calendar_events", "phone"),
    mk("routine_list", "routines"),
    mk("routine_create", "routines"),
    mk("workflow_list", "workflows"),
    mk("today_publish", "panels"),
  ];
  const noop = () => {};
  const bridge = createDeferralBridge({
    ws,
    bot,
    chat,
    run,
    deferredTools: fiveTools,
    turnTools: fiveTools,
    onInnerEvent: (ev) => recordActivity(run, ev, noop),
  });
  const searchTool = bridge.find((x) => x.name === "tool_search");
  const getTool = bridge.find((x) => x.name === "tool_get");
  const callTool = bridge.find((x) => x.name === "tool_call");

  // 1) Simulate harness reporting tool_search & tool_get lookups
  recordActivity(run, { type: "tool.execution_start", data: { toolCallId: "lu-1", toolName: "tool_search", arguments: { query: "calendar routine" } } }, noop);
  await searchTool.handler({ query: "calendar routine" });
  recordActivity(run, { type: "tool.execution_complete", data: { toolCallId: "lu-1", toolName: "tool_search", success: true, result: { content: "{}" } } }, noop);

  recordActivity(run, { type: "tool.execution_start", data: { toolCallId: "lu-2", toolName: "tool_get", arguments: { name: "routine_create" } } }, noop);
  await getTool.handler({ name: "routine_create" });
  recordActivity(run, { type: "tool.execution_complete", data: { toolCallId: "lu-2", toolName: "tool_get", success: true, result: { content: "{}" } } }, noop);

  // 2) Simulate outer tool_call wrapper + 2 single tool_calls + 1 batched tool_call of 3 tools (= 5 total)
  recordActivity(run, { type: "tool.execution_start", data: { toolCallId: "outer-1", toolName: "tool_call", arguments: { name: "phone_calendar_events", args: { label: "week" } } } }, noop);
  await callTool.handler({ name: "phone_calendar_events", args: { label: "week" } });
  recordActivity(run, { type: "tool.execution_complete", data: { toolCallId: "outer-1", toolName: "tool_call", success: true, result: { content: "{}" } } }, noop);

  recordActivity(run, { type: "tool.execution_start", data: { toolCallId: "outer-2", toolName: "tool_call", arguments: { name: "routine_list", args: {} } } }, noop);
  await callTool.handler({ name: "routine_list", args: {} });
  recordActivity(run, { type: "tool.execution_complete", data: { toolCallId: "outer-2", toolName: "tool_call", success: true, result: { content: "{}" } } }, noop);

  // Batched call of 3 tools must expand to 3 separate inner steps
  recordActivity(run, {
    type: "tool.execution_start",
    data: {
      toolCallId: "outer-batch",
      toolName: "tool_call",
      arguments: {
        calls: [
          { name: "routine_create", args: { label: "daily" } },
          { name: "workflow_list", args: {} },
          { name: "today_publish", args: { label: "brief" } },
        ],
      },
    },
  }, noop);
  await callTool.handler({
    calls: [
      { name: "routine_create", args: { label: "daily" } },
      { name: "workflow_list", args: {} },
      { name: "today_publish", args: { label: "brief" } },
    ],
  });
  recordActivity(run, { type: "tool.execution_complete", data: { toolCallId: "outer-batch", toolName: "tool_call", success: true, result: { content: "{}" } } }, noop);

  // Verify recorded steps:
  // - Never contains "tool_call"
  assert.ok(!run.steps.some((s) => s.name === "tool_call"), "outer tool_call wrapper is never recorded as a step");
  // - Contains all 5 real tool steps with via === "tool_call"
  const innerSteps = run.steps.filter((s) => s.via === "tool_call");
  assert.deepEqual(
    innerSteps.map((s) => s.name),
    ["phone_calendar_events", "routine_list", "routine_create", "workflow_list", "today_publish"],
  );
  assert.ok(innerSteps.every((s) => s.status === "Done"));

  // - run.usedTools contains the 5 real names and NEVER tool_call / tool_search / tool_get
  assert.deepEqual(
    run.usedTools,
    ["phone_calendar_events", "routine_list", "routine_create", "workflow_list", "today_publish"],
  );

  // - Lookups are recorded for Inspector, hidden from compact summary, and fold into one quiet line
  const lookups = lookupSteps(run.steps);
  assert.equal(lookups.length, 2);
  assert.ok(lookups.every((s) => isLookupStep(s)));
  assert.equal(formatLookupLine(lookups.length), "Looked up 2 tools");
  assert.equal(toolKind("tool_call"), null);
  assert.equal(toolKind("tool_search"), null);
  assert.equal(toolKind("tool_get"), null);
  assert.equal(classifyStep(lookups[0]), null);

  // - Summary & kinds reflect the 5 real tools and never mention tool_call
  const summary = summarizeSteps(run.steps);
  assert.ok(summary && !summary.includes("tool_call") && !summary.includes("tool_search"));
  assert.equal(uniqueKinds(run.steps).length > 0, true);
  assert.equal(summarizeToolNames(["tool_call", "tool_search", "tool_get"]), "");

  // - Live Activity card counts only the 5 real tools and never shows tool_call
  const card = botCard(ws.state, bot.id, { now: Date.now() });
  assert.ok(card);
  assert.equal(card.state.steps, 5);
  assert.ok(!JSON.stringify(card).includes("tool_call"));
  assert.ok(!JSON.stringify(card).includes("tool_search"));
});

test("recorded session token measurement script reports >50% reduction and stable prompt prefix", async () => {
  const report = await measureSession();
  assert.equal(report.prefixStable, true);
  assert.ok(report.promptLineTokens > 0 && report.promptLineTokens < 1000);
  assert.ok(report.staticPerTurn.bridgeReductionPct >= 50, `expected >=50% static reduction, got ${report.staticPerTurn.bridgeReductionPct}%`);
  assert.ok(report.staticPerTurn.nativeReductionPct >= 40, `expected >=40% native reduction, got ${report.staticPerTurn.nativeReductionPct}%`);
  assert.ok(report.totals.bridgeReductionPct >= 40, `expected >=40% 6-turn reduction, got ${report.totals.bridgeReductionPct}%`);
  assert.equal(report.definitionTrims.length, 6);
  for (const trim of report.definitionTrims) {
    assert.ok(trim.afterDirectChars < trim.beforeChars, `${trim.name} should be smaller after trimming`);
  }
});

test("tool_call overlaps verified reads, fences writes, and returns results in request order", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const calls = [];
  const first = Promise.withResolvers();
  const events = [];
  const read = async ({ i }) => {
    calls.push("read" + i);
    if (i === 1) await first.promise;
    if (i === 2) throw new Error("no file");
    calls.push("done" + i);
    return i;
  };
  const tools = [
    { name: "node_read_file", handler: read },
    { name: "docs__lookup", family: "mcp:docs", annotations: { readOnlyHint: true }, handler: read },
    { name: "docs__write", family: "mcp:docs", annotations: { readOnlyHint: true, destructiveHint: true }, handler: async () => {
      calls.push("write");
      await Promise.resolve();
      calls.push("written");
    } },
  ];
  const bridge = createDeferralBridge({ ws, bot, chat, turnTools: tools, onInnerEvent: e => events.push(e) });
  const pending = bridge.find(t => t.name === "tool_call").handler({ calls: [
    { name: "mcp__botkins__node_read_file", args: { i: 1 } },
    { name: "docs__lookup", args: { i: 2 } },
    { name: "docs__write" },
    { name: "node_read_file", args: { i: 3 } },
  ] });
  await new Promise(resolve => setImmediate(resolve));
  const before = calls.slice();
  first.resolve();
  const { results } = await pending;
  assert.deepEqual(before, ["read1", "read2"]);
  assert.deepEqual(calls, ["read1", "read2", "done1", "write", "written", "read3", "done3"]);
  assert.deepEqual(results.map(r => r.ok ? r.result : r.error), [1, "no file", undefined, 3]);
  const ids = type => events.filter(e => e.type === type).map(e => e.data.toolCallId);
  const starts = ids("tool.execution_start");
  assert.equal(new Set(starts).size, 4);
  assert.deepEqual(ids("tool.execution_complete"), [starts[1], starts[0], starts[2], starts[3]]);
});

test("a stopped tool_call batch never dispatches queued work", async () => {
  const stop = new AbortController();
  const wait = Promise.withResolvers();
  let started = 0;
  const tools = [{ name: "node_read_file", handler: async (_, { signal }) => {
    started++;
    await wait.promise;
    signal.throwIfAborted();
  } }];
  const bridge = createDeferralBridge({ ws: { policyFor: () => "deferred" }, turnTools: tools });
  const pending = bridge.find(t => t.name === "tool_call").handler({
    calls: Array.from({ length: 9 }, () => ({ name: "node_read_file" })),
  }, { signal: stop.signal });
  await new Promise(resolve => setImmediate(resolve));
  stop.abort(new Error("Stopped"));
  wait.resolve();
  await assert.rejects(pending, /Stopped/);
  assert.equal(started, 4);
});

test("queued reads recheck policy and a nested dispatcher always runs alone", async () => {
  let allowed = true;
  const dispatched = [];
  const ws = { policyFor: (_bot, _chat, _run, _task, name) => !allowed && name === "node_read_file" ? "off" : "deferred" };
  const batch = "apps__COMPOSIO_MULTI_EXECUTE_TOOL";
  const tools = [
    { name: "node_read_file", handler: async ({ i }) => {
      dispatched.push(i);
      await Promise.resolve();
      allowed = false;
      dispatched.push("end" + i);
    } },
    { name: batch, annotations: { readOnlyHint: true }, handler: async () => {
      dispatched.push("nested");
      await Promise.resolve();
      dispatched.push("finished");
    } },
  ];
  const bridge = createDeferralBridge({ ws, turnTools: tools });
  const calls = Array.from({ length: 5 }, (_, i) => ({ name: "node_read_file", args: { i } }));
  calls.unshift({ name: batch });
  const { results } = await bridge.find(t => t.name === "tool_call").handler({ calls });
  assert.deepEqual(dispatched, ["nested", "finished", 0, 1, 2, 3, "end0", "end1", "end2", "end3"]);
  assert.equal(results[0].ok, true);
  assert.equal(results[5].ok, false);
});
