// Settings › Usage opens on its compact summary: Today (where the computer can), 7 and 30 days; input
// and output as meters a screen reader reads; context and cache rows that open the full report on its
// Context section; Plans & limits on its own page; and no context or cache row for an older computer.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createContext, createElement as el } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { botChips, harnessChips } from "../src/features/settings/computer";
import { useUsageRange } from "../src/features/usage/rangeStore";
import * as view from "../src/features/usage/view";
import { mount, phoneModule } from "./render-phone";

const blank = { turns: 0, input: 0, output: 0, cacheRead: 0, cost: 0, priced: 0 };
const context = { measuredChats: 3, measuredTurns: 9, contextTurns: 9, avgContext: 118_000, peakContext: 274_000, system: 1, tools: 1, subagents: 1, conversation: 1, shares: null, overheadPct: 26, overheadTokens: 30_700, ttftTurns: 0, avgFirstTokenMs: null, p50FirstTokenMs: null, p95FirstTokenMs: null, fastestChat: null, slowestChat: null };
const measured = { days: 7, byDay: [], byModel: [], byBot: [], totals: { ...blank, turns: 12, input: 8_000, cacheRead: 116_000, cacheWrite: 4_000, output: 64_000, cacheHitRate: 0.9 }, context: { ...context, coldMisses: 1 }, byChatContext: [] };
const legacy = { days: 7, byDay: [], byModel: [], byBot: [], totals: { ...blank, turns: 12, input: 128_000, output: 64_000 } };

function load(report: object, capabilities: string[], tab?: string, member = false, hosts: string[] = []) {
  const pushed: (string | { pathname: string; params: Record<string, string> })[] = [];
  const params = { tab };
  const calls: unknown[][] = [];
  const reports = new Map<string, Promise<object | undefined>>();
  const hostCaps = (id?: string) => id === "h2" ? ["usage-cost-v2", "usage-range-v1", "files-v1", "usage-export-v1"] : id === "old" ? [] : capabilities;
  const settings = { usageViews: [] as view.UsageView[] };
  const app = {
    unified: !!hosts.length, settingsHostId: "h1", pairing: { serverId: "h1" },
    unifiedHosts: hosts.map((id) => ({ id, name: id, included: true, state: "online", member: id === "team" })),
  };
  useUsageRange.getState().set(null);
  const dimensions = { width: 840, fontScale: 1 };
  const stub = (name: string) => name;
  const ui = new Proxy(
    {
      useShape: () => ({ left: 0, right: 0, margins: {} }),
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
      radius: { sm: 6, md: 10 },
      useTheme: () => ({ type: { subhead: { fontSize: 18 }, callout: { fontSize: 19 } }, colors: { accent: "#fff", ink: "#fff", ink2: "#ccc", muted: "#999", line: "#222", sunken: "#111", success: "#0f0", warning: "#fa0" } }),
      useTextPrompt: () => ({ ask() {}, node: null }),
      useOnShow: () => true,
      Page: ({ pinned, children, ...props }) => el("Page", props, pinned, children),
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : stub(key)) },
  );
  const imports = {
    "@/features/chat/navigate": {},
    "@react-native-menu/menu": { MenuView: "MenuView" },
    "expo-router": { Stack: { Screen: "Screen" }, router: { push: (route: typeof pushed[number]) => pushed.push(route), replace() {} }, useLocalSearchParams: () => params },
    "lucide-react-native": new Proxy({}, { get: (_t, key: string) => key }),
    "react-native": { Platform: { OS: "ios" }, ScrollView: "ScrollView", View: "View", Alert: { alert() {} }, useWindowDimensions: () => dimensions },
    "@/state/files": { shareFrom() {} },
    "@/state/hooks": {
      useHostMember: (id?: string) => member || (id ?? app.settingsHostId) === "team",
      useHostCapability: (name: string, id?: string) => hostCaps(id ?? app.settingsHostId).includes(name),
      useBots: () => [], useModelsFor: () => ({ value: [] }), useOnline: () => true, useSettings: () => settings,
    },
    "@/features/usage/Cost": { BillingFigures: "BillingFigures", CostBreakdown: "CostBreakdown", DecisionFigures: "DecisionFigures", PriceChart: "PriceChart" },
    "@/state/link": {
      api: {},
      attempt: (p: unknown) => p,
      callHost() {},
      hostView: (id: string) => ({ parts: { meta: { capabilities: hostCaps(id), you: { kind: id === "team" ? "member" : "owner" } } } }),
      loadUnifiedUsage: async (...args: unknown[]) => {
        calls.push(args);
        const answer = reports.get(String(args[2]));
        return { report: answer ? await answer : report, failedHosts: [], hostCount: 1 };
      },
    },
    "@/state/store": { useApp: (pick: (s: object) => unknown) => pick(app) },
    "@/ui": ui,
    "@/features/chat/useCacheClock": { useCacheVisible: () => true, useCacheClock: () => Date.now() },
    "@/features/usage/rangeStore": { useUsageRange },
    "@/state/providerUsage": { useProviderUsage: (hostId?: string) => ({ hostId, supported: true, items: [{ provider: "codex", name: `Plan of ${hostId}`, limits: [{ id: "week", label: "Weekly", window: "week", percentRemaining: 62 }] }], refresh: async () => {} }) },
    "@/features/usage/view": view,
    "./Limits": { __esModule: true, default: "PlansPage", Limits: "Limits" },
    "./computer": { botChips, harnessChips, tokens: view.tokens, usageDays: () => [{ ...blank, time: 0 }] },
    "./shared": { Card: "Card" },
  };
  const { default: Usage, FullReport } = phoneModule("../src/features/settings/Usage", imports) as typeof import("../src/features/settings/Usage");
  return { Usage, FullReport, pushed, calls, reports, settings, app, dimensions, imports, params };
}

const menuPicker = (tree: ReactTestInstance) => (id: string) => act(async () => {
  const menu = tree.find((node) => (node.type as unknown) === "MenuView" && node.props.actions.some((item: { id: string }) => item.id === id));
  menu.props.onPressAction({ nativeEvent: { event: id } });
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

test("a member following a Usage link doesn't request an owner report", async () => {
  const { Usage, calls } = load(measured, ["usage-cost-v2"], undefined, true);
  const { root, unmount } = await mount(el(Usage as never));
  assert.equal(root.root.findAllByProps({ title: "Only the owner can see usage" }).length, 1);
  assert.deepEqual(calls, []);
  await unmount();
});

test("Usage shows its summary and its filters without configuring a native stack header", async t => {
  const { Usage } = load(measured, ["usage-cost-v2"]);
  const { root, unmount } = await mount(el(Usage));
  t.after(unmount);
  const page = root.root.findByType("Page");
  assert.equal(page.props.destination, true);
  assert.equal(page.props.title, "Usage");
  assert.equal(page.findAllByType("Segmented").length, 1);
  assert.equal(page.findAllByType("Screen").length, 0);
});

test("the legacy limits link opens Plans without requesting a usage report", async () => {
  const { Usage, calls } = load(measured, ["provider-usage-v1"], "limits");
  const { root, unmount } = await mount(el(Usage as never));
  assert.equal(root.root.findAll((n) => (n.type as unknown) === "PlansPage").length, 1);
  assert.deepEqual(calls, []);
  await unmount();
});

test("Usage, Model providers and the widget open Plans & limits through the owner-only Settings gate", async (t) => {
  const capabilities = ["provider-usage-v1"];
  const { Usage, pushed, calls, app, imports } = load(legacy, capabilities);
  const meta = { serverId: "h1", capabilities, you: { kind: "owner" } };
  const state = { ...app, pairings: [app.pairing], synced: true, link: "online", parts: { meta } };
  const shared = {
    ...imports,
    "@/state/store": { useApp: (pick: (s: typeof state) => unknown) => pick(state) },
    "@/state/hooks": {
      ...imports["@/state/hooks"], usePart: (key: string) => key === "meta" ? meta : undefined, useCan: () => true,
      useProvidersFor: () => ({ value: [] }), useProvidersHostId: () => "h1", useListHostMeta: () => ({ disconnected: false }),
    },
  };
  const { settingsLayout } = phoneModule("../src/features/settings/SettingsGate", { ...shared, "@/ui/List": { WrapRows: createContext(false) } });
  const Providers = phoneModule("../src/features/models/Providers", {
    ...shared, "./Router": { RouterEntryRow: "RouterEntryRow", DecisionEntryRow: "DecisionEntryRow" }, "@/features/settings/Chat": {},
    "./shared": { defaultProviderOf: () => undefined, describeChoice: () => ({ label: "Default" }) },
  }).default;
  const OpenUsage = phoneModule("../src/features/open/OpenUsage", { ...shared, "./opening": { switchToHost: async () => {}, showStart() {} } }).default;
  for (const source of [Usage, Providers]) {
    const screen = await mount(el(source));
    await act(async () => screen.root.root.findByProps({ title: "Plans & limits" }).props.onPress());
    await screen.unmount();
  }
  const widget = await mount(el(OpenUsage));
  await widget.unmount();
  assert.deepEqual(pushed, Array(3).fill("/settings/limits"));
  const route = { name: "settings/limits" };
  const Plans = phoneModule("../src/app/settings/limits", { "@/features/settings/Limits": imports["./Limits"] }).default;
  const destination = () => settingsLayout({ route, children: el(Plans) });
  const before = calls.length;
  const page = await mount(destination());
  t.after(() => page.unmount());
  assert.equal(page.root.root.findAllByType("PlansPage").length, 1, "the owner can open the dedicated Plans page");
  assert.equal(calls.length, before);
  meta.you.kind = "member";
  await act(async () => page.root.update(destination()));
  assert.ok(page.root.root.findByProps({ title: "This setting isn't available" }));
  assert.equal(page.root.root.findAllByType("PlansPage").length, 0);
});

test("the summary: periods, meters, and context opens the full report", async () => {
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
  row("Context window").props.onPress();
  assert.deepEqual(pushed, ["/settings/usage-report"]);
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
  const pick = menuPicker(tree);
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

test("report filters never offer another computer's bots or harnesses while a request waits or fails", async (t) => {
  const { FullReport, reports, calls, pushed } = load({ ...legacy, bots: [{ id: "a", name: "Bot of A" }], harnesses: [{ id: "a", label: "Harness of A" }] }, ["usage-cost-v2"], undefined, false, ["h1", "h2"]);
  let fail!: () => void;
  reports.set("h2", new Promise<undefined>((resolve) => { fail = () => resolve(undefined); }));
  const screen = await mount(el(FullReport));
  t.after(() => screen.unmount());
  const tree = screen.root.root;
  const pick = menuPicker(tree);
  const chips = () => tree.findAll((n) => (n.type as unknown) === "Chip").map((n) => n.props.label);
  await pick("h1");
  assert.deepEqual(chips(), ["All harnesses", "Harness of A", "All bots", "Bot of A"]);
  await act(async () => tree.findByProps({ label: "Harness of A" }).props.onPress());
  await act(async () => tree.findByProps({ label: "Bot of A" }).props.onPress());
  assert.deepEqual(calls.at(-1), [7, { harness: "a", botId: "a" }, "h1"]);
  await pick("h2");
  assert.deepEqual(calls.at(-1), [7, undefined, "h2"]);
  assert.deepEqual(chips(), [], "pending");
  await pick("limits");
  await act(async () => tree.findByProps({ title: "Export…" }).props.onPress());
  assert.deepEqual(pushed, [{ pathname: "/settings/usage-export", params: { days: "7", tab: "limits", hostId: "h2", hostName: "h2" } }]);
  await pick("overview");
  await act(async () => fail());
  assert.ok(tree.findByProps({ title: "Couldn't load usage" }));
  assert.deepEqual(chips(), [], "failed");
});

test("compact report periods switch days and open the custom range sheet at large text size", async (t) => {
  const { FullReport, dimensions, calls, pushed } = load(legacy, ["usage-cost-v2", "usage-range-v1"]);
  dimensions.width = 320;
  const screen = await mount(el(FullReport));
  t.after(() => screen.unmount());
  const tree = screen.root.root;
  await act(async () => tree.findByProps({ label: "90 days" }).props.onPress());
  assert.equal(calls.at(-1)?.[0], 90);
  assert.equal(tree.findByProps({ label: "90 days" }).props.selected, true);
  await act(async () => tree.findByProps({ label: "Custom" }).props.onPress());
  assert.deepEqual(pushed, ["/settings/usage-range"]);
});

test("changing computers normalizes Today, custom ranges and saved views before asking an older computer", async (t) => {
  const { FullReport, calls, settings } = load(legacy, ["usage-cost-v2", "usage-range-v1"], undefined, false, ["h1", "old"]);
  settings.usageViews = [{ id: "recent", name: "Recent", tab: "overview", range: { last: 3_600_000 } }];
  const screen = await mount(el(FullReport));
  t.after(() => screen.unmount());
  const tree = screen.root.root;
  const pick = menuPicker(tree);
  const periods = () => tree.findAll((n) => (n.type as unknown) === "Segmented")[0].props;
  const labels = () => periods().options.map((o: { label: string }) => o.label);
  await pick("h1");
  assert.ok(labels().includes("Today") && labels().includes("Custom"));
  await act(async () => periods().onChange("1"));
  assert.equal(calls.at(-1)?.[0], 1);
  const range = { from: Date.now() - 3_600_000, to: Date.now() };
  await act(async () => useUsageRange.getState().set(range));
  assert.deepEqual(calls.find(([, filter]) => filter), [1, { range }, "h1"]);
  await pick("old");
  assert.deepEqual(labels(), ["7 days", "30 days", "90 days"]);
  assert.equal(periods().value, "7");
  await pick("open:recent");
  assert.equal(periods().value, "7");
  assert.deepEqual(calls.filter(([, , id]) => id === "old"), [[7, undefined, "old"]]);
  await pick("all");
  assert.ok(!labels().includes("Today") && !labels().includes("Custom"));
});

test("Export stays enabled for Today and Last 24 hours custom range on the phone", async (t) => {
  const { FullReport, pushed, reports } = load(legacy, ["usage-cost-v2", "usage-range-v1", "files-v1", "usage-export-v1"]);
  const screen = await mount(el(FullReport));
  t.after(() => screen.unmount());
  const tree = screen.root.root;
  const periods = () => tree.findAll((n) => (n.type as unknown) === "Segmented")[0].props;
  const exportBtn = () => tree.find((node) => (node.type as unknown) === "Button" && node.props.title === "Export…");
  await act(async () => periods().onChange("1"));
  assert.equal(exportBtn().props.disabled, false);
  await act(async () => exportBtn().props.onPress());
  assert.deepEqual(pushed.at(-1), { pathname: "/settings/usage-export", params: { days: "1", tab: "overview" } });
  const now = Date.now();
  const range = { from: now - 24 * 3_600_000, to: now };
  reports.set("all", Promise.resolve({ ...legacy, range, byDay: [{ ...blank, date: "2026-12-11T15:00", turns: 12, input: 128_000, output: 64_000 }] }));
  await act(async () => useUsageRange.getState().set(range, 24 * 3_600_000));
  assert.equal(exportBtn().props.disabled, false);
  await act(async () => exportBtn().props.onPress());
  assert.deepEqual(pushed.at(-1), { pathname: "/settings/usage-export", params: { days: "1", tab: "overview", from: String(range.from), to: String(range.to) } });
});

test("reopening Usage after a report selection reads the Settings computer's totals and plan together", async () => {
  const { Usage, FullReport, calls, app } = load(legacy, ["usage-cost-v2"], undefined, false, ["h1", "h2", "team"]);
  for (const id of ["h2", "team"]) {
    const report = await mount(el(FullReport));
    await menuPicker(report.root.root)(id);
    await report.unmount();
    const before = calls.length;
    const summary = await mount(el(Usage));
    try {
      assert.deepEqual(calls.slice(before), [[7, undefined, "h1"]]);
      assert.match(summary.root.root.findByProps({ title: "Plans & limits" }).props.subtitle, /Plan of h1/);
    } finally {
      await summary.unmount();
    }
  }
  app.settingsHostId = "team";
  const blocked = await mount(el(Usage));
  assert.ok(blocked.root.root.findByProps({ title: "Only the owner can see usage" }));
  assert.ok(!calls.some(([, , id]) => id === "team"));
  await blocked.unmount();
});
