// The phone's Usage › Harnesses tab: each harness row shows first token, first prompt and tool
// schemas ("prompt-size-v1"), and "—" for a harness that recorded none (unavailable, not 0).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement as el } from "react";
import * as view from "../src/features/usage/view";
import { mount, phoneModule } from "./render-phone";

const stub = (name: string) => name;
const blank = { turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0, priced: 0 };
const perf = (extra: object) => ({ medianMs: 20_000, firstTokenMs: null, toolsPerTurn: 2, finished: 9, failed: 0, stopped: 0, interrupted: 0, ...extra });
const report = {
  days: 7,
  totals: { ...blank, turns: 20, performance: perf({}) },
  byDay: [],
  byModel: [],
  byBot: [],
  byHarness: [
    { ...blank, harness: "botkins", label: "Botkins", turns: 12, input: 800, performance: perf({ firstTokenMs: 5000, firstTokenSamples: 12, firstPromptTokens: 47_200, firstPromptSamples: 12, toolSchemaTokens: 9000, toolSchemaSamples: 12 }) },
    { ...blank, harness: "pi", label: "Pi", turns: 8, input: 200, performance: perf({ firstPromptTokens: null, firstPromptSamples: 0, toolSchemaTokens: null, toolSchemaSamples: 0 }) },
  ],
};

test("the Harnesses tab shows first token, first prompt and tool schemas per harness, — when unrecorded", async () => {
  const ui = new Proxy({ space: { md: 12 }, useTheme: () => ({ colors: {} }), useTextPrompt: () => () => {} } as Record<string, unknown>, {
    get: (target, key: string) => (key in target ? target[key] : stub(key)),
  });
  const { Breakdown } = phoneModule("../src/features/settings/Usage", {
    "@/features/chat/navigate": {},
    "@react-native-menu/menu": { MenuView: "MenuView" },
    "expo-router": { router: {} },
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": { ScrollView: "ScrollView", View: "View", Alert: { alert() {} } },
    "@/state/files": { shareFrom() {} },
    "@/state/hooks": { useBots: () => [], useCapability: () => false, useModels: () => [], useOnline: () => true, useSettings: () => ({}) },
    "@/features/usage/Cost": { BillingFigures: "BillingFigures", CostBreakdown: "CostBreakdown", DecisionFigures: "DecisionFigures", PriceChart: "PriceChart" },
    "@/state/link": { api: {}, attempt: (p: unknown) => p, callHost() {}, loadUnifiedUsage() {} },
    "@/state/prefs": { usePrefs: () => ({}) },
    "@/state/store": { useApp: () => ({}) },
    "@/state/unified": { exportBotIdForHost: () => "", parseScopedId: () => null },
    "@/ui": ui,
    "@/features/chat/useCacheClock": { useCacheVisible: () => true, useCacheClock: () => Date.now() },
    "@/features/usage/rangeStore": { useUsageRange: () => ({}) },
    "@/state/providerUsage": { useProviderUsage: () => ({}) },
    "@/features/usage/view": view,
    "./Limits": { Limits: "Limits" },
    "./computer": { botChips: () => [], harnessChips: () => [], tokens: view.tokens, usageDays: () => [] },
    "./shared": { Card: "Card" },
  }) as { Breakdown: (props: object) => unknown };
  const { root, unmount } = await mount(el(Breakdown as never, { report, grouping: "harnesses" }));
  const rows = root.root.findAll((node) => (node.type as unknown) === "Row");
  const byTitle = new Map(rows.map((row) => [row.props.title, row.props.subtitle as string]));
  assert.match(byTitle.get("Botkins")!, /5\.0 s first token · 47K first prompt · 9\.0K tool schemas/);
  assert.match(byTitle.get("Pi")!, /— first token · — first prompt · — tool schemas/);
  assert.ok(!/\b0 tool schemas/.test(byTitle.get("Pi")!), "unavailable, not 0");
  await unmount();
});

test("the Context tab renders KPIs, 4-part split, TTFT card, sort menu, clickable chat rows, and legacy/empty states", async () => {
  const pushed: unknown[] = [];
  const ui = new Proxy(
    {
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      useTheme: () => ({ colors: { accent: "#fff", info: "#7bb8e0", warning: "#e0a960", success: "#6cc07e", ink: "#fff", muted: "#999", line: "#222", sunken: "#1a1a1a" } }),
      useTextPrompt: () => () => {},
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : stub(key)) },
  );
  const { ContextTab } = phoneModule("../src/features/settings/Usage", {
    "@/features/chat/navigate": { openChat: (id: string) => pushed.push(id) },
    "@react-native-menu/menu": { MenuView: "MenuView" },
    "expo-router": { router: { push: (route: unknown) => pushed.push(route) } },
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": { ScrollView: "ScrollView", View: "View", Alert: { alert() {} } },
    "@/state/files": { shareFrom() {} },
    "@/state/hooks": { useBots: () => [], useCapability: () => false, useModels: () => [], useOnline: () => true, useSettings: () => ({}) },
    "@/features/usage/Cost": { BillingFigures: "BillingFigures", CostBreakdown: "CostBreakdown", DecisionFigures: "DecisionFigures", PriceChart: "PriceChart" },
    "@/state/link": { api: {}, attempt: (p: unknown) => p, callHost() {}, loadUnifiedUsage() {} },
    "@/state/prefs": { usePrefs: () => ({}) },
    "@/state/store": { useApp: () => ({}) },
    "@/state/unified": { exportBotIdForHost: () => "", parseScopedId: () => null },
    "@/ui": ui,
    "@/features/chat/useCacheClock": { useCacheVisible: () => true, useCacheClock: () => Date.now() },
    "@/features/usage/rangeStore": { useUsageRange: () => ({}) },
    "@/state/providerUsage": { useProviderUsage: () => ({}) },
    "@/features/usage/view": view,
    "./Limits": { Limits: "Limits" },
    "./computer": { botChips: () => [], harnessChips: () => [], tokens: view.tokens, usageDays: () => [] },
    "./shared": { Card: "Card" },
  }) as { ContextTab: (props: object) => unknown };

  // Measured report with two chats (one scoped for a secondary host)
  const measured = {
    ...report,
    byDay: [{ ...blank, date: "2026-12-10", avgFirstTokenMs: 1200 }, { ...blank, date: "2026-12-11", avgFirstTokenMs: 1800 }],
    context: {
      measuredChats: 2,
      measuredTurns: 40,
      contextTurns: 40,
      avgContext: 118_000,
      peakContext: 274_000,
      system: 14_200,
      tools: 11_800,
      subagents: 4_700,
      conversation: 87_300,
      shares: { system: 0.12, tools: 0.1, subagents: 0.04, conversation: 0.74 },
      overheadPct: 26,
      overheadTokens: 30_700,
      ttftTurns: 40,
      avgFirstTokenMs: 1600,
      p50FirstTokenMs: 1300,
      p95FirstTokenMs: 3800,
      fastestChat: { chatId: "c1", title: "Morning Brief", botId: "b1", botName: "Alfie", avgFirstTokenMs: 900, ttftTurns: 18 },
      slowestChat: { chatId: "rh~mini~c2", title: "Continuity 14", botId: "rh~mini~b2", botName: "Sentinel", avgFirstTokenMs: 2400, ttftTurns: 22 },
    },
    byChatContext: [
      { chatId: "c1", title: "Morning Brief", botId: "b1", botName: "Alfie", turns: 18, contextTurns: 18, avgContext: 80_000, peakContext: 120_000, system: 10_000, tools: 8_000, subagents: 2_000, conversation: 60_000, overheadPct: 25, ttftTurns: 18, avgFirstTokenMs: 900, p50FirstTokenMs: 850 },
      { chatId: "rh~mini~c2", title: "Continuity 14", botId: "rh~mini~b2", botName: "Sentinel", turns: 22, contextTurns: 22, avgContext: 162_000, peakContext: 274_000, system: 20_000, tools: 22_000, subagents: 10_000, conversation: 110_000, overheadPct: 32, ttftTurns: 22, avgFirstTokenMs: 2400, p50FirstTokenMs: 2100 },
    ],
  };

  const rendered = await mount(el(ContextTab as never, { report: measured, days: 7 }));
  const text = rendered.root.root
    .findAll((node) => (node.type as unknown) === "T")
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join("") : String(n.props.children ?? "")))
    .join(" | ");
  assert.match(text, /118k/);
  assert.match(text, /26%/);
  assert.match(text, /1\.6s/);
  assert.match(text, /Conversation/);
  assert.match(text, /System prompt/);
  assert.match(text, /Tool definitions/);
  assert.match(text, /Subagent definitions/);
  assert.match(text, /Continuity 14/);
  assert.ok(!text.includes("NaN"));
  // Tap the first chat row (sorted by Largest context -> Continuity 14 first) and verify route navigation.
  const chatTaps = rendered.root.root.findAll((node) => (node.type as unknown) === "Tap" && typeof node.props.accessibilityLabel === "string" && node.props.accessibilityLabel.includes("Continuity 14"));
  assert.equal(chatTaps.length, 1);
  chatTaps[0]!.props.onPress();
  assert.deepEqual(pushed, ["rh~mini~c2"]);
  await rendered.unmount();

  // Legacy host (no context / byChatContext fields) renders clear update prompt without NaN or 0 metrics.
  const legacy = await mount(el(ContextTab as never, { report, days: 7 }));
  const emptyLegacy = legacy.root.root.find((node) => (node.type as unknown) === "EmptyState");
  assert.equal(emptyLegacy.props.title, "Update your computer");
  await legacy.unmount();

  // Empty range (contextTurns === 0 && ttftTurns === 0) renders clear empty state.
  const emptyReport = {
    ...report,
    context: { measuredChats: 0, measuredTurns: 0, contextTurns: 0, avgContext: null, peakContext: null, system: null, tools: null, subagents: null, conversation: null, shares: null, overheadPct: null, overheadTokens: null, ttftTurns: 0, avgFirstTokenMs: null, p50FirstTokenMs: null, p95FirstTokenMs: null, fastestChat: null, slowestChat: null },
    byChatContext: [],
  };
  const emptyView = await mount(el(ContextTab as never, { report: emptyReport, days: 7 }));
  const emptyNode = emptyView.root.root.find((node) => (node.type as unknown) === "EmptyState");
  assert.equal(emptyNode.props.title, "No context data yet");
  await emptyView.unmount();
});
