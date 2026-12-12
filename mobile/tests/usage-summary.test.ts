// Settings › Usage opens on its compact summary: Today (where the computer can), 7 and 30 days; input
// and output as meters a screen reader reads; context and cache rows that open the full report on its
// Context section; Plans & limits on its own page; and no context or cache row for an older computer.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import * as view from "../src/features/usage/view";
import { mount, phoneModule } from "./render-phone";

const blank = { turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0, priced: 0 };
const context = { measuredChats: 3, measuredTurns: 9, contextTurns: 9, avgContext: 118_000, peakContext: 274_000, system: 1, tools: 1, subagents: 1, conversation: 1, shares: null, overheadPct: 26, overheadTokens: 30_700, ttftTurns: 0, avgFirstTokenMs: null, p50FirstTokenMs: null, p95FirstTokenMs: null, fastestChat: null, slowestChat: null };
const measured = { days: 7, byDay: [], byModel: [], byBot: [], totals: { ...blank, turns: 12, input: 8_000, cacheRead: 116_000, cacheWrite: 4_000, output: 64_000, cacheHitRate: 0.9 }, context: { ...context, coldMisses: 1 }, byChatContext: [] };
const legacy = { days: 7, byDay: [], byModel: [], byBot: [], totals: { ...blank, turns: 12, input: 128_000, output: 64_000 } };

function load(report: object, capabilities: string[], tab?: string, member = false, hosts: string[] = []) {
  const pushed: unknown[] = [];
  const calls: unknown[][] = [];
  const stub = (name: string) => name;
  const ui = new Proxy(
    {
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
      radius: { sm: 6, md: 10 },
      useTheme: () => ({ colors: { accent: "#fff", ink: "#fff", ink2: "#ccc", muted: "#999", line: "#222", sunken: "#111", success: "#0f0", warning: "#fa0" } }),
      useTextPrompt: () => ({ ask() {}, node: null }),
      useOnShow: () => true,
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : stub(key)) },
  );
  const { default: Usage, FullReport } = phoneModule("../src/features/settings/Usage", {
    "@react-native-menu/menu": { MenuView: "MenuView" },
    "expo-router": { Stack: { Screen: "Screen" }, router: { push: (route: unknown) => pushed.push(route) }, useLocalSearchParams: () => ({ tab }) },
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": { ScrollView: "ScrollView", View: "View", Alert: { alert() {} } },
    "@/state/files": { shareFrom() {} },
    "@/state/hooks": {
      useHostMember: (id?: string) => member || id === "team",
      useHostCapability: (name: string, id?: string) => id === "h2" || capabilities.includes(name),
      useBots: () => [], useCapability: (name: string) => capabilities.includes(name), useModels: () => [], useOnline: () => true, useSettings: () => ({}),
    },
    "@/features/usage/Cost": { BillingFigures: "BillingFigures", CostBreakdown: "CostBreakdown", DecisionFigures: "DecisionFigures", PriceChart: "PriceChart" },
    "@/state/link": {
      api: {},
      attempt: (p: unknown) => p,
      callHost() {},
      loadUnifiedUsage: async (...args: unknown[]) => {
        calls.push(args);
        return { report, failedHosts: [], hostCount: 1 };
      },
    },
    "@/state/prefs": { usePrefs: (pick: (s: object) => unknown) => pick({}) },
    "@/state/store": { useApp: (pick: (s: object) => unknown) => pick({ unified: !!hosts.length, unifiedHosts: hosts.map((id) => ({ id, name: id, included: true, state: "online" })), pairing: { serverId: "h1" } }) },
    "@/state/unified": { exportBotIdForHost: () => "", parseScopedId: () => null },
    "@/ui": ui,
    "@/features/chat/useCacheClock": { useCacheVisible: () => true, useCacheClock: () => Date.now() },
    "@/features/usage/rangeStore": { useUsageRange: () => ({ range: null, last: null, set() {} }) },
    "@/state/providerUsage": { useProviderUsage: (hostId?: string) => ({ hostId, supported: true, items: [{ provider: "codex", name: "ChatGPT", limits: [] }], refresh: async () => {} }) },
    "@/features/models/limits": { limitLine: () => "62% of weekly left" },
    "@/features/usage/view": view,
    "./Limits": { __esModule: true, default: "PlansPage", Limits: "Limits" },
    "./computer": { botChips: () => [], harnessChips: () => [], tokens: view.tokens, usageDays: () => [{ ...blank, time: 0 }] },
    "./shared": { Card: "Card" },
  }) as typeof import("../src/features/settings/Usage");
  return { Usage, FullReport, pushed, calls };
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

test("a member following a Usage link doesn't request an owner report", async () => {
  const { Usage, calls } = load(measured, ["usage-cost-v2"], undefined, true);
  const { root, unmount } = await mount(el(Usage as never));
  assert.equal(root.root.findAllByProps({ title: "Only the owner can see usage" }).length, 1);
  assert.deepEqual(calls, []);
  await unmount();
});

test("the legacy limits link opens Plans without requesting a usage report", async () => {
  const { Usage, calls } = load(measured, ["provider-usage-v1"], "limits");
  const { root, unmount } = await mount(el(Usage as never));
  assert.equal(root.root.findAll((n) => (n.type as unknown) === "PlansPage").length, 1);
  assert.deepEqual(calls, []);
  await unmount();
});

test("the summary: periods, meters, and rows that open the full report and Plans & limits", async () => {
  const { Usage, pushed, calls } = load(measured, ["usage-cost-v2"]);
  const screen = await mount(el(Usage as never));
  await settle();
  const tree = screen.root.root;
  const periods = tree.find((n) => (n.type as unknown) === "Segmented");
  assert.deepEqual(periods.props.options.map((o: { label: string }) => o.label), ["Today", "7 days", "30 days"]);
  assert.equal(calls[0]?.[0], 7, "opens on the report's 7 days");
  const meters = tree.findAll((n) => n.props.accessibilityRole === "progressbar");
  assert.deepEqual(meters.map((m) => [m.props.accessibilityLabel, m.props.accessibilityValue.now]), [["Input", 67], ["Output", 33]]);
  assert.match(meters[0].props.accessibilityValue.text, /^128K tokens/);
  const row = (title: string) => tree.find((n) => (n.type as unknown) === "Row" && n.props.title === title);
  assert.match(row("Context window").props.subtitle, /^118k per turn/);
  row("Plans & limits").props.onPress();
  row("Context window").props.onPress();
  assert.deepEqual(pushed, ["/settings/limits", "/settings/usage-report"]);
  await act(async () => periods.props.onChange("30"));
  await settle();
  assert.equal(calls.at(-1)?.[0], 30);
  await screen.unmount();
});

test("an older computer: no Today, and no context or cache row made up", async () => {
  const { Usage } = load(legacy, []);
  const screen = await mount(el(Usage as never));
  await settle();
  const tree = screen.root.root;
  const periods = tree.find((n) => (n.type as unknown) === "Segmented");
  assert.deepEqual(periods.props.options.map((o: { label: string }) => o.label), ["7 days", "30 days"]);
  const titles = tree.findAll((n) => (n.type as unknown) === "Row").map((n) => n.props.title);
  assert.ok(!titles.includes("Context window") && !titles.includes("Cache"));
  assert.ok(titles.includes("Full report") && titles.includes("Plans & limits"));
  await screen.unmount();
});

test("the phone report checks limits and export permissions on the computer selected in the menu", async (t) => {
  const { FullReport, pushed } = load(legacy, [], undefined, false, ["h1", "h2", "team"]);
  const screen = await mount(el(FullReport));
  t.after(() => screen.unmount());
  const tree = screen.root.root;
  const pick = (id: string) => act(async () => {
    const menu = tree.find((node) => (node.type as unknown) === "MenuView" && node.props.actions.some((item: { id: string }) => item.id === id));
    menu.props.onPressAction({ nativeEvent: { event: id } });
  });
  await pick("limits");
  await pick("h2");
  assert.equal(tree.find((node) => (node.type as unknown) === "Limits").props.view.hostId, "h2");
  const exports = () => tree.findAll((node) => (node.type as unknown) === "Button" && node.props.title === "Export…");
  assert.equal(exports().length, 1);
  assert.equal(exports()[0].props.disabled, false);
  await act(async () => exports()[0].props.onPress());
  assert.deepEqual(pushed, [{ pathname: "/settings/usage-export", params: { days: "7", tab: "limits", hostId: "h2", hostName: "h2" } }]);
  await pick("team");
  assert.equal(exports().length, 0);
  assert.equal(tree.findAll((node) => (node.type as unknown) === "Limits").length, 0);
  assert.ok(tree.find((node) => node.props.title === "Only the owner can see plans and limits"));
});
