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
    "@/ui": ui,
    "@/features/usage/rangeStore": { useUsageRange: () => ({}) },
    "@/state/providerUsage": { useProviderUsage: () => ({}) },
    "@/features/usage/view": view,
    "./Limits": { Limits: "Limits" },
    "./computer": { harnessChips: () => [], tokens: view.tokens, usageDays: () => [] },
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
