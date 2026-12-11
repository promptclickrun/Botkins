// Usage Option 2 (dedicated Context tab): per-run snapshot storage and persistence, cross-chat
// aggregation (daily & hourly, filters), multi-host merge accuracy, sorting, exports, saved views,
// sample stripping, and legacy-host fallbacks.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordCanvas } from "../desktop/canvas.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { usageViewsField } from "../desktop/link/settings-sync.mjs";
import { usageReport, withoutSamples } from "../desktop/usage.mjs";
import { usageAnswer } from "../desktop/usage-tool.mjs";
import { usageExportFile } from "../desktop/usage-export.mjs";
import { readWorkspace, WorkspaceWriter } from "../desktop/workspace-file.mjs";
import { readWorkspaceState, SqliteWorkspaceStore } from "../desktop/workspace-sqlite.mjs";
import {
  chatSplitSegments,
  contextDataStatus,
  contextSplitRows,
  contextSplitSegments,
  mergeUsageReports,
  sortChatContextRows,
  ttftSeries,
  USAGE_TABS,
} from "../src/shared/usageView.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;

test("canvas.mjs saves clamped 4-part contextBreakdown on active run and persists across workspace-file, checkpoints, and SQLite", (t) => {
  const chat = { id: "c1", botId: "b1", title: "Review", messages: [] };
  const runNormal = { id: "r1", chatId: "c1", title: "Turn 1", time: 1_765_000_000_000, status: "Done", detail: "", firstTokenMs: 1450 };
  const handled = recordCanvas(runNormal, chat, {}, {
    type: "session.usage_info",
    data: {
      currentTokens: 100_000,
      tokenLimit: 200_000,
      systemTokens: 12_000,
      toolDefinitionsTokens: 8_000,
      subagentDefinitionsTokens: 4_000,
      conversationTokens: 76_000,
    },
  });
  assert.equal(handled, true);
  assert.deepEqual(runNormal.contextBreakdown, { system: 12_000, tools: 8_000, subagents: 4_000, conversation: 76_000 });

  // Overhead exceeding currentTokens scales proportionally to integers summing to currentTokens (matching Option B).
  const runClamped = { id: "r2", chatId: "c1", title: "Turn 2", time: 1_765_000_010_000, status: "Done", detail: "", firstTokenMs: 900 };
  recordCanvas(runClamped, chat, {}, {
    type: "session.usage_info",
    data: {
      currentTokens: 1000,
      tokenLimit: 200_000,
      systemTokens: 600,
      toolDefinitionsTokens: 600,
      subagentDefinitionsTokens: 300,
      conversationTokens: 0,
    },
  });
  assert.equal(
    runClamped.contextBreakdown.system + runClamped.contextBreakdown.tools + runClamped.contextBreakdown.subagents + runClamped.contextBreakdown.conversation,
    1000,
  );
  assert.equal(runClamped.contextBreakdown.conversation, 0);
  assert.deepEqual(runClamped.contextBreakdown, { system: 400, tools: 400, subagents: 200, conversation: 0 });

  // 3-part-only legacy event (no subagentDefinitionsTokens) and 0-token events do not persist a 4-part snapshot.
  const runLegacy = { id: "r3", chatId: "c1", title: "Legacy", time: 1_765_000_020_000, status: "Done", detail: "" };
  recordCanvas(runLegacy, chat, {}, {
    type: "session.usage_info",
    data: { currentTokens: 50_000, tokenLimit: 200_000, systemTokens: 10_000, toolDefinitionsTokens: 5_000, conversationTokens: 35_000 },
  });
  assert.equal(runLegacy.contextBreakdown, undefined);

  const runZero = { id: "r4", chatId: "c1", title: "Zero", time: 1_765_000_030_000, status: "Done", detail: "" };
  recordCanvas(runZero, chat, {}, {
    type: "session.usage_info",
    data: { currentTokens: 0, tokenLimit: 200_000, systemTokens: 0, toolDefinitionsTokens: 0, subagentDefinitionsTokens: 0, conversationTokens: 0 },
  });
  assert.equal(runZero.contextBreakdown, undefined);

  // Round-trip through workspace-file.mjs (JSON + turn checkpoint reload).
  const jsonDir = mkdtempSync(join(tmpdir(), "botkins-ctx-json-"));
  t.after(() => rmSync(jsonDir, { recursive: true, force: true }));
  const jsonFile = join(jsonDir, "workspace.json");
  const runLive = { id: "r5", chatId: "c1", title: "Live", time: 1_765_000_040_000, status: "Working", detail: "", firstTokenMs: 1100 };
  const state = {
    bots: [{ id: "b1", name: "Alfie", role: "Lead", instructions: "Help." }],
    chats: [chat],
    runs: [runNormal, runClamped, runLive],
    settings: {},
  };
  const active = new Map([["c1", { run: runLive }]]);
  const writer = new WorkspaceWriter(jsonFile);
  writer.save(state, active);
  // Simulate a crash-safe turn checkpoint updating contextBreakdown and firstTokenMs mid-turn.
  runLive.firstTokenMs = 1234;
  runLive.contextBreakdown = { system: 5000, tools: 3000, subagents: 1000, conversation: 21000 };
  assert.equal(writer.mark(runLive), true);
  writer.checkpoint(() => {});
  const reloadedJson = readWorkspace(jsonFile);
  assert.deepEqual(reloadedJson.runs.find((r) => r.id === "r1").contextBreakdown, runNormal.contextBreakdown);
  assert.equal(reloadedJson.runs.find((r) => r.id === "r1").firstTokenMs, 1450);
  assert.deepEqual(reloadedJson.runs.find((r) => r.id === "r5").contextBreakdown, runLive.contextBreakdown);
  assert.equal(reloadedJson.runs.find((r) => r.id === "r5").firstTokenMs, 1234);

  // Round-trip through workspace-sqlite.mjs (full sync + turn checkpoint reload).
  const sqlDir = mkdtempSync(join(tmpdir(), "botkins-ctx-sql-"));
  t.after(() => rmSync(sqlDir, { recursive: true, force: true }));
  const store = new SqliteWorkspaceStore(sqlDir);
  t.after(() => store.close());
  store.save(state, active);
  const loadedSql = readWorkspaceState(sqlDir);
  assert.deepEqual(loadedSql.runs.find((r) => r.id === "r1").contextBreakdown, runNormal.contextBreakdown);
  assert.equal(loadedSql.runs.find((r) => r.id === "r1").firstTokenMs, 1450);
  // Active-turn SQLite checkpoint path.
  runLive.firstTokenMs = 1777;
  runLive.contextBreakdown = { system: 5500, tools: 3500, subagents: 1500, conversation: 29500 };
  assert.equal(store.mark(runLive), true);
  store.checkpoint(() => {});
  const afterCheckpoint = readWorkspaceState(sqlDir);
  assert.deepEqual(afterCheckpoint.runs.find((r) => r.id === "r5").contextBreakdown, runLive.contextBreakdown);
  assert.equal(afterCheckpoint.runs.find((r) => r.id === "r5").firstTokenMs, 1777);
});

test("usageReport aggregates cross-chat context, overhead, TTFT mean/p50/p95, daily/hourly series, extremes, and honors filters", () => {
  const now = Date.parse("2026-12-11T16:30:00Z");
  const state = {
    bots: [
      { id: "b1", name: "Alfie" },
      { id: "b2", name: "Sentinel" },
    ],
    chats: [
      { id: "c1", botId: "b1", title: "Botkins Project", messages: [] },
      { id: "c2", botId: "b2", title: "Continuity Review", messages: [] },
      { id: "c3", botId: "b1", title: "Morning Brief", messages: [] },
    ],
    runs: [
      // c1: 2 turns on Dec 11 (15:10, 16:05), large context, low overhead
      {
        id: "r1",
        chatId: "c1",
        time: now - HOUR,
        status: "Done",
        model: { harness: "botkins", provider: "claude", model: "opus" },
        usage: { input: 200_000, output: 1000, billing: "plan" },
        firstTokenMs: 1800,
        contextBreakdown: { system: 10_000, tools: 15_000, subagents: 5_000, conversation: 170_000 },
      },
      {
        id: "r2",
        chatId: "c1",
        time: now - 15 * 60_000,
        status: "Done",
        model: { harness: "botkins", provider: "claude", model: "opus" },
        usage: { input: 300_000, output: 1200, billing: "plan" },
        firstTokenMs: 2200,
        contextBreakdown: { system: 10_000, tools: 20_000, subagents: 10_000, conversation: 260_000 },
      },
      // c2: 1 turn on Dec 10, higher overhead, slowest TTFT, different harness/bot/billing
      {
        id: "r3",
        chatId: "c2",
        time: now - DAY,
        status: "Done",
        model: { harness: "codex", provider: "codex", model: "gpt-5" },
        usage: { input: 100_000, output: 800, billing: "api", apiCost: 0.4, cost: 0.4 },
        firstTokenMs: 3600,
        contextBreakdown: { system: 20_000, tools: 20_000, subagents: 10_000, conversation: 50_000 },
      },
      // c3: 1 turn on Dec 11, fastest TTFT, TTFT-only (no 4-part context breakdown)
      {
        id: "r4",
        chatId: "c3",
        time: now - 30 * 60_000,
        status: "Done",
        model: { harness: "botkins", provider: "claude", model: "sonnet" },
        usage: { input: 5_000, output: 300, billing: "plan" },
        firstTokenMs: 800,
      },
    ],
  };

  const report = usageReport(state, { days: 7, now, timeZone: "UTC" });
  assert.equal(report.context.measuredChats, 3);
  assert.equal(report.context.measuredTurns, 4);
  assert.equal(report.context.contextTurns, 3);
  // Weighted avgContext: (200k + 300k + 100k) / 3 = 200k; peak = 300k
  assert.equal(report.context.avgContext, 200_000);
  assert.equal(report.context.peakContext, 300_000);
  // Parts sum: sys=40k, tools=55k, sub=25k, convo=480k -> overhead = 120k / 600k = 20%, 40k / turn
  assert.equal(report.context.overheadPct, 20);
  assert.equal(report.context.overheadTokens, 40_000);
  assert.equal(report.context.system, Math.round(40_000 / 3));
  assert.equal(report.context.tools, Math.round(55_000 / 3));
  assert.equal(report.context.subagents, Math.round(25_000 / 3));
  assert.equal(report.context.conversation, 160_000);
  // TTFT samples sorted: [800, 1800, 2200, 3600] -> mean 2100, p50 2000, p95 3600
  assert.equal(report.context.ttftTurns, 4);
  assert.equal(report.context.avgFirstTokenMs, 2100);
  assert.equal(report.context.p50FirstTokenMs, 2000);
  assert.equal(report.context.p95FirstTokenMs, 3600);
  assert.equal(report.context.fastestChat.chatId, "c3");
  assert.equal(report.context.fastestChat.avgFirstTokenMs, 800);
  assert.equal(report.context.slowestChat.chatId, "c2");
  assert.equal(report.context.slowestChat.avgFirstTokenMs, 3600);

  // Per-day TTFT buckets: Dec 10 has 3600, Dec 11 has (1800+2200+800)/3 = 1600
  const dec10 = report.byDay.find((d) => d.date === "2026-12-10");
  const dec11 = report.byDay.find((d) => d.date === "2026-12-11");
  assert.equal(dec10.avgFirstTokenMs, 3600);
  assert.equal(dec11.avgFirstTokenMs, 1600);

  // Hourly custom range (<= 2 days) computes hourly avgFirstTokenMs buckets.
  const hourly = usageReport(state, { range: { from: now - 2 * HOUR, to: now }, now, timeZone: "UTC" });
  assert.equal(hourly.bucket, "hour");
  assert.equal(hourly.byDay.find((b) => b.date === "2026-12-11T15:00").avgFirstTokenMs, 1800);
  assert.equal(hourly.byDay.find((b) => b.date === "2026-12-11T16:00").avgFirstTokenMs, 1500);
  const series = ttftSeries(hourly);
  assert.equal(series.hasData, true);
  assert.equal(series.buckets.at(-1).isLatest, true);

  // Filters narrow context & byChatContext while preserving full bots/harnesses pickers.
  const onlySentinel = usageReport(state, { days: 7, now, timeZone: "UTC", botId: "b2" });
  assert.equal(onlySentinel.context.measuredChats, 1);
  assert.equal(onlySentinel.context.avgContext, 100_000);
  assert.equal(onlySentinel.context.overheadPct, 50);
  assert.equal(onlySentinel.context.slowestChat, null);
  assert.deepEqual(onlySentinel.bots.map((b) => b.id), ["b1", "b2"]);

  const onlyBotkinsHarness = usageReport(state, { days: 7, now, timeZone: "UTC", harness: "botkins" });
  assert.equal(onlyBotkinsHarness.byChatContext.length, 2);
  assert.equal(onlyBotkinsHarness.context.avgContext, 250_000);

  const onlyApi = usageReport(state, { days: 7, now, timeZone: "UTC", billing: "api" });
  assert.deepEqual(onlyApi.byChatContext.map((c) => c.chatId), ["c2"]);

  // Sorting modes: Largest context, Highest overhead, Slowest TTFT (nulls last).
  assert.deepEqual(sortChatContextRows(report.byChatContext, "context").map((r) => r.chatId), ["c1", "c2", "c3"]);
  assert.deepEqual(sortChatContextRows(report.byChatContext, "overhead").map((r) => r.chatId), ["c2", "c1", "c3"]);
  assert.deepEqual(sortChatContextRows(report.byChatContext, "ttft").map((r) => r.chatId), ["c2", "c1", "c3"]);

  // Split helpers produce exact 4-part segments & rows using Option B tones.
  assert.deepEqual(contextSplitSegments(report.context).map((s) => [s.key, s.tone]), [
    ["system", "info"],
    ["tools", "warning"],
    ["subagents", "success"],
    ["conversation", "accent"],
  ]);
  assert.deepEqual(contextSplitRows(report.context).map((r) => [r.key, r.tone]), [
    ["conversation", "accent"],
    ["system", "info"],
    ["tools", "warning"],
    ["subagents", "success"],
  ]);
  assert.equal(chatSplitSegments(report.byChatContext.find((r) => r.chatId === "c3")).length, 0);
  assert.equal(chatSplitSegments(report.byChatContext.find((r) => r.chatId === "c1")).length, 4);

  // withoutSamples strips raw sample arrays on usage_report while keeping summary metrics intact.
  const botTool = usageAnswer(state, { bot: state.bots[0], chat: state.chats[0], run: state.runs[0], owner: true }, { scope: "workspace", days: 7 }, { now, timeZone: "UTC" });
  assert.equal(botTool.report.context.samples, undefined);
  assert.equal(botTool.report.byChatContext[0].samples, undefined);
  assert.equal(botTool.report.context.p50FirstTokenMs, 2000);
  assert.equal(botTool.report.context.p95FirstTokenMs, 3600);
  assert.equal(withoutSamples(report).context.samples, undefined);
});

test("mergeUsageReports pools raw context sums and TTFT samples across hosts, scopes IDs, disambiguates bot names, and degrades on legacy hosts", () => {
  const now = Date.parse("2026-12-11T16:00:00Z");
  // Host A (primary): 1 turn with huge context (400k, 10% overhead) and fast TTFT (500ms)
  const stateA = {
    bots: [{ id: "b1", name: "Alfie" }],
    chats: [{ id: "c1", botId: "b1", title: "Big Context", messages: [] }],
    runs: [
      {
        id: "a1",
        chatId: "c1",
        time: now - HOUR,
        status: "Done",
        usage: { input: 400_000, output: 500 },
        firstTokenMs: 500,
        contextBreakdown: { system: 20_000, tools: 15_000, subagents: 5_000, conversation: 360_000 },
      },
    ],
  };
  // Host B (secondary): 3 turns with small context (40k, 50% overhead) and slow TTFT ([1000, 1000, 5000])
  const stateB = {
    bots: [{ id: "b1", name: "Alfie" }],
    chats: [{ id: "c1", botId: "b1", title: "Small Context", messages: [] }],
    runs: [
      {
        id: "b1",
        chatId: "c1",
        time: now - HOUR,
        status: "Done",
        usage: { input: 40_000, output: 200 },
        firstTokenMs: 1000,
        contextBreakdown: { system: 10_000, tools: 8_000, subagents: 2_000, conversation: 20_000 },
      },
      {
        id: "b2",
        chatId: "c1",
        time: now - 40 * 60_000,
        status: "Done",
        usage: { input: 40_000, output: 200 },
        firstTokenMs: 1000,
        contextBreakdown: { system: 10_000, tools: 8_000, subagents: 2_000, conversation: 20_000 },
      },
      {
        id: "b3",
        chatId: "c1",
        time: now - 20 * 60_000,
        status: "Done",
        usage: { input: 40_000, output: 200 },
        firstTokenMs: 5000,
        contextBreakdown: { system: 10_000, tools: 8_000, subagents: 2_000, conversation: 20_000 },
      },
    ],
  };

  const reportA = usageReport(stateA, { days: 7, now, timeZone: "UTC" });
  const reportB = usageReport(stateB, { days: 7, now, timeZone: "UTC" });
  const scopeB = (id) => `rh~mac-b~${id}`;
  const merged = mergeUsageReports([
    { hostId: "mac-a", hostName: "Mac Studio", isPrimary: true, report: reportA },
    { hostId: "mac-b", hostName: "Mini", isPrimary: false, report: reportB, scopeId: scopeB },
  ]);

  // Weighted avgContext: (400k + 3*40k) / 4 = 520k / 4 = 130k (NOT (400k + 40k) / 2 = 220k!)
  assert.equal(merged.context.avgContext, 130_000);
  assert.equal(merged.context.peakContext, 400_000);
  // Weighted overhead: (40k + 3*20k) / 520k = 100k / 520k = 19% (NOT (10% + 50%) / 2 = 30%!)
  assert.equal(merged.context.overheadPct, 19);
  assert.equal(merged.context.overheadTokens, 25_000);
  // Pooled TTFT samples: [500, 1000, 1000, 5000] -> mean 1875, p50 1000, p95 5000
  assert.equal(merged.context.avgFirstTokenMs, 1875);
  assert.equal(merged.context.p50FirstTokenMs, 1000);
  assert.equal(merged.context.p95FirstTokenMs, 5000);
  // Per-day weighted TTFT on Dec 11: (500 + 1000 + 1000 + 5000) / 4 = 1875 (NOT (500 + 2333)/2!)
  assert.equal(merged.byDay.find((d) => d.date === "2026-12-11").avgFirstTokenMs, 1875);

  // Scoped IDs & duplicate bot name disambiguation
  assert.equal(merged.byChatContext.length, 2);
  const rowA = merged.byChatContext.find((r) => r.chatId === "c1");
  const rowB = merged.byChatContext.find((r) => r.chatId === "rh~mac-b~c1");
  assert.ok(rowA && rowB);
  assert.equal(rowA.botId, "b1");
  assert.equal(rowB.botId, "rh~mac-b~b1");
  assert.equal(rowA.botName, "Alfie · Mac Studio");
  assert.equal(rowB.botName, "Alfie · Mini");
  assert.equal(merged.context.fastestChat.chatId, "c1");
  assert.equal(merged.context.slowestChat.chatId, "rh~mac-b~c1");
  assert.deepEqual(merged.bots.map((b) => [b.id, b.name]), [
    ["b1", "Alfie · Mac Studio"],
    ["rh~mac-b~b1", "Alfie · Mini"],
  ]);

  // Single non-primary host scopes chatId/botId on context, byChatContext, and bots.
  const singleSecondary = mergeUsageReports([{ hostId: "mac-b", hostName: "Mini", isPrimary: false, report: reportB, scopeId: scopeB }]);
  assert.equal(singleSecondary.byChatContext[0].chatId, "rh~mac-b~c1");
  assert.equal(singleSecondary.byChatContext[0].botId, "rh~mac-b~b1");
  assert.equal(singleSecondary.context.fastestChat.chatId, "rh~mac-b~c1");
  assert.equal(singleSecondary.bots[0].id, "rh~mac-b~b1");

  // Merged report.botId derives from the matching host and never leaks the "__other_host__" sentinel.
  const primarySentinel = usageReport(stateA, { days: 7, now, timeZone: "UTC", botId: "__other_host__" });
  const secondaryMatched = usageReport(stateB, { days: 7, now, timeZone: "UTC", botId: "b1" });
  const mergedSecondaryBot = mergeUsageReports([
    { hostId: "mac-a", hostName: "Mac Studio", isPrimary: true, report: primarySentinel },
    { hostId: "mac-b", hostName: "Mini", isPrimary: false, report: secondaryMatched, scopeId: scopeB },
  ]);
  assert.equal(mergedSecondaryBot.botId, "rh~mac-b~b1");
  assert.equal(mergedSecondaryBot.byChatContext.length, 1);

  const primaryMatched = usageReport(stateA, { days: 7, now, timeZone: "UTC", botId: "b1" });
  const secondarySentinel = usageReport(stateB, { days: 7, now, timeZone: "UTC", botId: "__other_host__" });
  const mergedPrimaryBot = mergeUsageReports([
    { hostId: "mac-a", hostName: "Mac Studio", isPrimary: true, report: primaryMatched },
    { hostId: "mac-b", hostName: "Mini", isPrimary: false, report: secondarySentinel, scopeId: scopeB },
  ]);
  assert.equal(mergedPrimaryBot.botId, "b1");

  const mergedNoMatch = mergeUsageReports([
    { hostId: "mac-a", hostName: "Mac Studio", isPrimary: true, report: primarySentinel },
    { hostId: "mac-b", hostName: "Mini", isPrimary: false, report: secondarySentinel, scopeId: scopeB },
  ]);
  assert.equal(mergedNoMatch.botId, undefined);
  assert.equal(mergeUsageReports([{ hostId: "mac-a", hostName: "Mac Studio", isPrimary: true, report: primarySentinel }]).botId, undefined);

  // Legacy-host degradation: one legacy host + one modern host merges cleanly; all legacy hosts report isLegacyHost.
  const legacyReport = { ...reportB };
  delete legacyReport.context;
  delete legacyReport.byChatContext;
  delete legacyReport.bots;
  legacyReport.byDay = legacyReport.byDay.map(({ avgFirstTokenMs: _a, ttftSamples: _s, ttftSumMs: _m, ...rest }) => rest);

  const mixed = mergeUsageReports([
    { hostId: "mac-a", hostName: "Mac Studio", isPrimary: true, report: reportA },
    { hostId: "old", hostName: "Old Mac", isPrimary: false, report: legacyReport, scopeId: (id) => `rh~old~${id}` },
  ]);
  assert.equal(mixed.context.avgContext, 400_000);
  assert.equal(mixed.context.avgFirstTokenMs, 500);
  assert.equal(mixed.byChatContext.length, 1);
  assert.equal(contextDataStatus(mixed).isLegacyHost, false);

  const allLegacy = mergeUsageReports([
    { hostId: "old1", hostName: "Old 1", isPrimary: true, report: legacyReport },
    { hostId: "old2", hostName: "Old 2", isPrimary: false, report: legacyReport, scopeId: (id) => `rh~old2~${id}` },
  ]);
  assert.equal(allLegacy.context, undefined);
  assert.equal(allLegacy.byChatContext, undefined);
  assert.equal(contextDataStatus(allLegacy).isLegacyHost, true);
});

test("USAGE_TABS order, saved-view validation, and context tab CSV/HTML export", async () => {
  assert.deepEqual(USAGE_TABS.map((t) => t.id), ["overview", "context", "harnesses", "models", "bots", "activity", "limits"]);
  const cleaned = usageViewsField([{ id: "v1", name: "Context 7d", tab: "context", range: { days: 7 } }]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].tab, "context");

  const now = Date.parse("2026-12-11T16:00:00Z");
  const state = {
    bots: [
      { id: "b1", name: "Alfie" },
      { id: "b2", name: "Sentinel" },
    ],
    chats: [
      { id: "c1", botId: "b1", title: "Botkins Project", messages: [] },
      { id: "c2", botId: "b2", title: "Security Audit", messages: [] },
    ],
    runs: [
      {
        id: "r1",
        chatId: "c1",
        time: now - HOUR,
        status: "Done",
        usage: { input: 100_000, output: 1_000 },
        firstTokenMs: 1600,
        contextBreakdown: { system: 14_000, tools: 12_000, subagents: 4_000, conversation: 70_000 },
      },
      {
        id: "r2",
        chatId: "c2",
        time: now - HOUR,
        status: "Done",
        usage: { input: 50_000, output: 500 },
        firstTokenMs: 2400,
        contextBreakdown: { system: 15_000, tools: 10_000, subagents: 5_000, conversation: 20_000 },
      },
    ],
  };

  const csvFile = await usageExportFile({ days: 7, tab: "context", scope: "view", format: "csv" }, { state, now, timeZone: "UTC" });
  assert.equal(csvFile.name, "botkins-usage-7d-context.csv");
  assert.match(csvFile.text, /^chat,bot,turns,avg_context_tokens,peak_context_tokens,system_tokens,tools_tokens,subagents_tokens,conversation_tokens,overhead_pct,avg_ttft_ms,p50_ttft_ms\n/);
  assert.match(csvFile.text, /Botkins Project,Alfie,1,100000,100000,14000,12000,4000,70000,30,1600,1600/);
  assert.match(csvFile.text, /Security Audit,Sentinel,1,50000,50000,15000,10000,5000,20000,60,2400,2400/);

  // botId-filtered context CSV and HTML exports include only the chosen bot and clamp .ttft-avg at 96% when avgShare === 1.
  const filteredCsv = await usageExportFile({ days: 7, tab: "context", scope: "view", format: "csv", botId: "b2" }, { state, now, timeZone: "UTC" });
  assert.match(filteredCsv.text, /Security Audit,Sentinel,1,50000/);
  assert.ok(!filteredCsv.text.includes("Botkins Project"));

  const filteredHtml = await usageExportFile({ days: 7, tab: "context", scope: "view", format: "html", orientation: "landscape", botId: "b2" }, { state, now, timeZone: "UTC" });
  assert.match(filteredHtml.text, /<span class="pill on">Sentinel<\/span>/);
  assert.match(filteredHtml.text, /Security Audit/);
  assert.ok(!filteredHtml.text.includes("Botkins Project"));
  assert.match(filteredHtml.text, /class="ttft-avg" style="bottom:96%"/);

  // Link exportUsageFile accepts valid botId and refuses scoped "~" IDs.
  const checkedLink = remoteArgs("exportUsageFile", [{ days: 7, tab: "context", scope: "view", format: "csv", botId: "b2" }]);
  assert.equal(checkedLink[0].botId, "b2");
  assert.throws(() => remoteArgs("exportUsageFile", [{ days: 7, tab: "context", scope: "view", format: "csv", botId: "rh~mac~b2" }]), /Choose a bot/);

  const htmlLandscape = await usageExportFile({ days: 7, tab: "context", scope: "view", format: "html", orientation: "landscape" }, { state, now, timeZone: "UTC" });
  assert.match(htmlLandscape.text, /Context split across chats/);
  assert.match(htmlLandscape.text, /Average TTFT by day/);
  assert.match(htmlLandscape.text, /Breakdown by chat/);
  assert.match(htmlLandscape.text, /Botkins Project/);

  const htmlPortrait = await usageExportFile({ days: 7, tab: "context", scope: "view", format: "html", orientation: "portrait", dark: true }, { state, now, timeZone: "UTC" });
  assert.match(htmlPortrait.text, /width:390px/);
  assert.match(htmlPortrait.text, /By chat/);
});
