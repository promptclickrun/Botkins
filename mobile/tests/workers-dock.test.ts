// Focused behavioral tests for the rail over the message box, where the Workers notch was
// (src/features/chat/workers.tsx WorkerLedger, drawn by ContextRail.tsx; Composer.tsx dock slot,
// and ChatScreen.tsx placement):
// 1. The Agents segment: hidden with no workers; "N done" (at rest) with only this turn's finished
//    ones; "running/total" in info blue while they run; amber when one waits on the person. The side
//    pane's segment shows beside it when the pane holds something, and opens the pane's sheet.
//    Active + completed workers show together, as a tree, inside the opened sheet, while
//    ThreadWorkers keeps both reachable from Threads (including when composer is hidden).
// 2. Reserves real in-bounds layout space above the composer pill (never negative `top`), keeps
//    bottom hitSlop at 0 so the composer is never overlapped, keeps a 44pt touch target, and ticks
//    the elapsed clock only while open.
// 3. Conditionally mounts Modal with portrait/landscape supportedOrientations, dismisses the
//    software keyboard on open, clamps bottom padding and list height to available viewport height
//    without double-counting offsets or clipping rows, and closes cleanly via trigger, backdrop,
//    Done, onRequestClose, row tap, chat/fork switch, or active work finishing.
// 4. Composer places dock in-bounds above composer-surface inside composer-dock-anchor, and
//    ChatScreen passes keyboardHeight without double-adding composerDock and does not mount a
//    floating trigger when the composer is hidden.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { act, createElement as el, createRef } from "react";
import { create } from "zustand";
import type { Run } from "../src/link/types";
import type { ChildWorkRow } from "../src/features/chat/childWork";
import { mount, phoneModule } from "./render-phone";

const T0 = 1_700_000_000_000;
const row = (over: Partial<ChildWorkRow> & Pick<ChildWorkRow, "id">): ChildWorkRow => ({
  kind: "subagent",
  label: over.id,
  chatId: "c1",
  runId: "r1",
  botId: "alfie",
  status: "running",
  started: T0,
  steps: 2,
  model: "openai/gpt-5.3-codex",
  reasoningEffort: "high",
  latest: { id: "s1", label: "Running tests" },
  ...over,
});

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

// Reanimated's chainable layout animation builder, as a stand-in.
const builder: Record<string, unknown> = new Proxy({}, { get: () => () => builder });
const COLORS = {
  ink: "#000",
  ink2: "#222",
  muted: "#666",
  faint: "#999",
  surface: "#f5f5f3",
  sunken: "#ededea",
  line: "#e7e7e4",
  warning: "#7a5200",
  warningSoft: "#f5ecd6",
  info: "#27536f",
  infoSoft: "#e0eaf0",
  danger: "#9b231c",
  accentSoft: "#eeeeee",
  scrim: "rgba(0,0,0,0.28)",
};

function loadWorkers(initial: {
  workers?: ChildWorkRow[];
  chats?: Record<string, { id: string; main?: boolean; activeFork?: string }>;
  panes?: Record<string, { active?: string; panels: { id: string; kind: string; title?: string }[] }>;
  windowHeight?: number;
  insets?: { top: number; bottom: number; left: number; right: number };
} = {}) {
  const store = create(() => ({
    workers: initial.workers ?? [],
    chats: initial.chats ?? { c1: { id: "c1" } },
    panes: initial.panes ?? {},
  }));
  const pushed: unknown[] = [];
  const clocks: boolean[] = [];
  const paneCalls: unknown[][] = [];
  let keyboardDismisses = 0;
  const ui = {
    Glass: (p: Record<string, unknown>) => el("Glass", p, p.children as never),
    T: (p: Record<string, unknown>) => el("T", p, p.children as never),
    Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
    useOnShow: () => true, useMotion: (on = true) => on,
    useTheme: () => ({ colors: COLORS, dark: false, type: { footnote: { fontSize: 13 } } }),
  };
  const nativeValue = class { setValue() {} };
  const rail = phoneModule("../src/features/chat/ContextRail", {
    "expo-router": { router: { push: (target: unknown) => pushed.push(target) } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": {
      Animated: { Value: nativeValue, loop: () => ({ start() {}, stop() {} }), sequence: () => ({}), timing: () => ({}), View: (p: Record<string, unknown>) => el("BreathView", p, p.children as never) },
      StyleSheet: { hairlineWidth: 0.5, absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 } },
      useWindowDimensions: () => ({ fontScale: 1 }),
      View: (p: Record<string, unknown>) => el("View", p, p.children as never),
    },
    "react-native-reanimated": {
      __esModule: true,
      default: { View: (p: Record<string, unknown>) => el("AnimatedView", p, p.children as never) },
      FadeIn: builder,
      FadeOut: builder,
      LinearTransition: builder,
      ReduceMotion: { System: "system" },
      useReducedMotion: () => false,
    },
    "@/state/hooks": { usePart: (key: string) => (key === "meta" ? { capabilities: ["side-pane-v1"] } : undefined) },
    "@/state/link": { api: { sidePane: async (...args: unknown[]) => { paneCalls.push(args); } } },
    "@/state/store": { useApp: <R,>(pick: (state: { chats: Record<string, { pane?: unknown }> }) => R) => store((s) => pick({ chats: Object.fromEntries(Object.entries(s.panes).map(([id, pane]) => [id, { pane }])) })) },
    "@/ui": ui,
  });

  const mod = phoneModule("../src/features/chat/workers", {
    "./ContextRail": rail,
    "expo-router": { router: { push: (target: unknown) => pushed.push(target) } },
    "lucide-react-native": { ChevronDown: "ChevronDown", ChevronRight: "ChevronRight", GitFork: "GitFork" },
    "react-native": {
      Keyboard: { dismiss: () => { keyboardDismisses++; } },
      Modal: (p: Record<string, unknown>) => el("Modal", p, p.visible ? (p.children as never) : null),
      Platform: { OS: "ios", select: (m: Record<string, unknown>) => m.ios ?? m.default },
      Pressable: (p: Record<string, unknown>) => el("Pressable", p, p.children as never),
      ScrollView: (p: Record<string, unknown>) => el("ScrollView", p, p.children as never),
      StyleSheet: {
        hairlineWidth: 0.5,
        absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
      },
      useWindowDimensions: () => ({ width: 390, height: initial.windowHeight ?? 844 }),
      View: (p: Record<string, unknown>) => el("View", p, p.children as never),
    },
    "react-native-gesture-handler": {
      GestureDetector: (p: Record<string, unknown>) => el("GestureDetector", p, p.children as never),
      GestureHandlerRootView: (p: Record<string, unknown>) => el("GestureHandlerRootView", p, p.children as never),
      usePanGesture: (config: unknown) => config,
    },
    "react-native-reanimated": {
      __esModule: true,
      default: { View: (p: Record<string, unknown>) => el("AnimatedView", p, p.children as never) },
      useAnimatedStyle: () => ({}),
      useReducedMotion: () => false,
      useSharedValue: (v: unknown) => ({ value: v }),
      withSpring: (v: unknown) => v,
      withTiming: (v: unknown) => v,
    },
    "react-native-worklets": {
      scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
    },
    "react-native-safe-area-context": {
      useSafeAreaInsets: () => initial.insets ?? { top: 47, bottom: 34, left: 0, right: 0 },
    },
    "@/state/hooks": {
      useCapability: () => true,
      useChat: (id: string) => store((s) => s.chats[id]),
      usePart: (key: string) => store((s) => (key === "childWork" ? s.workers : undefined)),
    },
    "@/ui": {
      Badge: (p: Record<string, unknown>) => el("Badge", p),
      BotAvatar: (p: Record<string, unknown>) => el("BotAvatar", p),
      Dot: (p: Record<string, unknown>) => el("Dot", p),
      EDGE_SWIPE: { FAIL_Y: 14 },
      Glass: (p: Record<string, unknown>) => el("Glass", p, p.children as never),
      lift: () => ({ shadowOpacity: 0.12 }),
      PipIcon: (p: Record<string, unknown>) => el("PipIcon", p),
      shouldDismissSheetDown: (dy: number, vy: number) => dy >= 84 || (dy >= 20 && vy >= 600),
      tint: (hex: string, a: number) => `${hex}@${a}`,
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, huge: 32 },
      T: (p: Record<string, unknown>) => el("T", p, p.children as never),
      Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
      useBackLayer: () => {},
      useOnShow: () => true, useMotion: (on = true) => on,
      useTheme: () => ({ colors: COLORS, dark: false }),
    },
    "./useElapsedClock": {
      useElapsedClock: (on: boolean) => {
        clocks.push(on);
        return T0 + 65_000;
      },
    },
  });

  return { mod, store, pushed, clocks, paneCalls, rail, ui, getKeyboardDismisses: () => keyboardDismisses };
}

const byId = (screen: Awaited<ReturnType<typeof mount>>, id: string) =>
  screen.root.root.findAll((n) => typeof n.type === "string" && n.props.testID === id);
const textOf = (node: { children: unknown[] }): string =>
  node.children.map((c) => (typeof c === "string" ? c : textOf(c as { children: unknown[] }))).join("");

test("Duo shows only the foreground tool pill, never a second activity button, clock or thought heading", async t => {
  const { rail, ui, pushed } = loadWorkers({ workers: [row({ id: "child" })] });
  const run: Run = { id: "r1", chatId: "c1", title: "Build", status: "Working", time: T0, steps: [] };
  const running: Record<string, Run> = { c1: run };
  let intent = "Checking the build";
  let showThinking = true;
  const { DuoLiveDock } = phoneModule("../src/features/chat/LiveSegment", {
    "react-native": { View: "View" }, "./ContextRail": rail,
    "expo-router": { router: { push: (target: unknown) => pushed.push(target) } },
    "@/ui": ui, "@/state/hooks": { useChat: () => undefined, useChatActivity: () => "working" },
    "@/state/store": { useApp: (pick: (s: unknown) => unknown) => pick({ running, parts: { live: { speakers: {}, intents: { c1: intent } } } }) },
    "@/state/chatPrefs": { useChatPrefs: (pick: (s: unknown) => unknown) => pick({ showThinking, tools: true }) },
    "./useElapsedClock": { useElapsedClock: () => T0 + 35_000 },
  });
  assert.equal(typeof DuoLiveDock, "function");
  let opens = 0;
  const render = () => el(DuoLiveDock, { chatId: "c1", onPress: () => { opens++; } });
  const screen = await mount(render());
  t.after(screen.unmount);
  const pill = () => byId(screen, "rail-live")[0];
  assert.equal(screen.root.toJSON(), null, "an intent alone is not a tool call");
  assert.equal(byId(screen, "worker-dock-trigger").length, 0);
  intent = "Reviewing changes";
  running.c1 = { ...run, reasoning: [{ id: "summary", started: T0 + 1, text: "**Checking dependencies**" }] };
  await act(() => screen.root.update(render()));
  assert.equal(screen.root.toJSON(), null, "the timeline already owns thought updates");
  showThinking = false;
  await act(() => screen.root.update(render()));
  assert.equal(screen.root.toJSON(), null);
  running.c1 = { ...run, steps: [{ id: "s1", status: "Running", name: "bash", label: "Run tests", started: T0 + 2, input: JSON.stringify({ command: "npm test" }) }] };
  await act(() => screen.root.update(render()));
  assert.match(textOf(pill()), /npm test/);
  assert.doesNotMatch(textOf(pill()), /0:35|Activity|Working|Checking dependencies/);
  assert.equal(byId(screen, "rail-live").length, 1);
  await act(() => pill().props.onPress());
  assert.equal(opens, 1);
  assert.deepEqual(pushed, []);
  running.c1 = { ...run, steps: [{ ...running.c1.steps![0], status: "Done", finished: T0 + 33_000 }] };
  await act(() => screen.root.update(render()));
  assert.equal(screen.root.toJSON(), null, "release the space when the call finishes, even if the turn continues");
  const step = { ...running.c1.steps![0], status: "Running" as const, finished: undefined };
  running.c1 = { ...run, steps: [{ ...step, agentId: "helper" }, { ...step, id: "s2", background: true }] };
  await act(() => screen.root.update(render()));
  assert.equal(screen.root.toJSON(), null, "helpers and background jobs don't own the foreground pill");
  delete running.c1;
  await act(() => screen.root.update(render()));
  assert.equal(screen.root.toJSON(), null);
});

test("Duo keeps a visible Thinking summary in the timeline alongside one current tool pill", async t => {
  const { rail, ui } = loadWorkers({ workers: [] });
  const run: Run = { id: "r1", chatId: "c1", title: "Build", status: "Working", time: T0,
    reasoning: [{ id: "summary", started: T0 + 1, text: "Checking dependencies" }],
    steps: [{ id: "s1", status: "Running", name: "bash", label: "Run tests", started: T0 + 2, input: JSON.stringify({ command: "npm test" }) }] };
  let showThinking = true, tools = true;
  const imports = {
    "react-native": { View: "View", StyleSheet: {} }, "./ContextRail": rail, "expo-router": { router: {} },
    "@/ui": { ...ui, space: { sm: 8 } }, "@/state/hooks": {}, "./useElapsedClock": {},
    "@/state/store": { useApp: (pick: (s: unknown) => unknown) => pick({ running: { c1: run }, texts: {}, parts: {} }) },
    "@/state/chatPrefs": { useChatPrefs: (pick: (s: unknown) => unknown) => pick({ showThinking, tools, updates: true }) },
    "@/state/prefs": { usePrefs: (pick: (s: unknown) => unknown) => pick({ agentMessages: "canvas" }) },
    "./LiveThought": { LiveThought: "LiveThought" }, "./Aside": {},
  };
  const { DuoLiveDock } = phoneModule("../src/features/chat/LiveSegment", imports);
  const { LiveTurn } = phoneModule("../src/features/chat/LiveTurn", imports);
  const item = { kind: "live", key: "live", run, reasoningIds: ["summary"], text: "", thinking: "" };
  const render = () => el("Chat", {}, el(LiveTurn, { chatId: "c1", item, bots: new Map(), group: false }),
    el(DuoLiveDock, { chatId: "c1", onPress: assert.fail }));
  const screen = await mount(render());
  t.after(screen.unmount);
  assert.equal(screen.root.root.findByType("LiveThought" as never).props.text, "Checking dependencies");
  assert.equal(byId(screen, "rail-live").length, 1);
  assert.match(textOf(byId(screen, "rail-live")[0]), /npm test/);
  showThinking = false;
  await act(() => screen.root.update(render()));
  assert.equal(screen.root.root.findAllByType("LiveThought" as never).length, 0);
  assert.equal(byId(screen, "rail-live").length, 1, "Thinking only controls the timeline summary");
  showThinking = true;
  tools = false;
  await act(() => screen.root.update(render()));
  assert.equal(byId(screen, "rail-live").length, 0, "Tool calls off hides the tool pill");
  assert.equal(screen.root.root.findByType("LiveThought" as never).props.text, "Checking dependencies");
});

test("the crowded rail drops counts, then time, then words without losing the Activity target", async (t) => {
  const { mod, rail, ui, pushed } = loadWorkers({
    workers: [row({ id: "one" }), row({ id: "two" })],
    panes: { c1: { panels: [{ id: "screen", kind: "device" }, { id: "other", kind: "screen" }] } },
  });
  const run = { id: "r1", chatId: "c1", status: "Working", time: T0, steps: [] };
  phoneModule("../src/features/chat/LiveSegment", {
    "react-native": { View: "View" },
    "./ContextRail": rail,
    "expo-router": { router: { push: (target: unknown) => pushed.push(target) } },
    "@/ui": { ...ui, BreathDot: "Dot" }, "@/ui/Shimmer": { Shimmer: "Shimmer" },
    "@/state/hooks": { useChat: () => undefined, useChatActivity: () => "needs-input" },
    "@/state/store": { useApp: pick => pick({ running: { c1: run }, parts: {} }) },
    "@/state/chatPrefs": { useChatPrefs: () => true },
    "./useElapsedClock": { useElapsedClock: () => T0 + 3_642_000 },
  });
  rail.registerRailSegment("extra", () => ({ key: "extra", order: 30, icon: "panel", text: "12", spoken: "Extra", hint: "Open", onPress: () => {} }));
  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], activeRunId: "r1" }));
  t.after(screen.unmount);
  const layout = (width: number) => ({ nativeEvent: { layout: { width } } });
  const resize = (w: number) => act(() => byId(screen, "worker-dock-slot")[0].props.onLayout(layout(w)));
  const live = () => byId(screen, "rail-live")[0];
  assert.equal(byId(screen, "rail-pulls").length, 0);
  const buttons = () => byId(screen, "rail-capsule")[0].findAll(n => n.type === "AnimatedView" && n.props.style.flexShrink === 0);
  assert.match(textOf(live()), /Needs you/, "no Brain flash before the slot is measured");
  await resize(364);
  assert.equal(buttons().length, 3);
  assert.match(textOf(live()), /Needs you.*1:00:42/);
  const spoken = live().props.accessibilityLabel;
  await resize(260);
  assert.equal(textOf(live()), "Needs you");
  assert.equal(live().findByType("T").props.ellipsizeMode, "tail");
  assert.deepEqual(buttons().map(n => n.props.style.width), [44, 44, 44]);
  await resize(190);
  assert.equal(textOf(live()), "");
  assert.equal(live().findByType("Brain").props.color, COLORS.warning);
  assert.equal(live().props.accessibilityLabel, spoken);
  assert.equal(flattenStyle(live().props.style).minWidth, 44);
  assert.equal(flattenStyle(byId(screen, "rail-capsule")[0].props.style).height, 44);
  for (const button of buttons()) assert.equal(flattenStyle(button.props.style).flexShrink, 0);
  await act(() => live().props.onPress());
  assert.deepEqual(pushed, [{ pathname: "/chat/activity", params: { chatId: "c1", runId: "r1" } }]);
  await resize(364);
  assert.match(textOf(live()), /Needs you.*1:00:42/);
});

test("WorkerLedger rail is hidden with no workers, and shows this turn's finished ones at rest as 'N done'", async (t) => {
  const none = loadWorkers();
  const empty = await mount(el(none.mod.WorkerLedger, { chatId: "c1", bots: [] }));
  t.after(empty.unmount);
  assert.equal(empty.root.toJSON(), null, "a chat with nothing attached shows no rail and takes no room");

  const { mod } = loadWorkers({
    workers: [
      row({ id: "done-1", status: "done", finished: T0 + 10_000 }),
      row({ id: "fail-1", status: "failed", finished: T0 + 12_000, detail: "Timeout" }),
      row({ id: "stop-1", status: "stopped", finished: T0 + 14_000 }),
    ],
  });

  const screenHidden = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [] }));
  t.after(screenHidden.unmount);
  assert.equal(screenHidden.root.toJSON(), null, "finished workers from earlier turns hide the rail when no turn is active");

  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], activeRunId: "r1" }));
  t.after(screen.unmount);

  const [trigger] = byId(screen, "worker-dock-trigger");
  assert.ok(trigger, "the Agents segment shows while the same active turn has finished workers");
  assert.equal(trigger.props.accessibilityLabel, "Agents, 3 finished");
  assert.equal(trigger.props.accessibilityHint, "Opens this chat's agents");
  assert.equal(trigger.props.accessibilityRole, "button");
  const label = trigger.find((n) => n.type === ("T" as never));
  assert.equal(textOf(label as never), "3 done");
  assert.equal(label.props.color, "#222", "at rest: no info blue, no amber");
  assert.deepEqual(label.props.style.fontVariant, ["tabular-nums"]);
  assert.equal(trigger.findAll((n) => n.type === ("Users" as never)).length, 1, "the people icon");
  assert.equal(byId(screen, "rail-hairline").length, 0, "one segment has no hairline");
  assert.deepEqual(mod.activeWorkersOf([
    row({ id: "r", status: "running" }),
    row({ id: "w", status: "waiting" }),
    row({ id: "d", status: "done" }),
    row({ id: "f", status: "failed" }),
    row({ id: "s", status: "stopped" }),
  ]).map((x: ChildWorkRow) => x.id), ["r", "w"]);
});

test("the side pane's segment: first in the rail, its icon from the newest tab, a count past one, and a tap opens the pane's sheet", async (t) => {
  const { mod, store, pushed, paneCalls } = loadWorkers({
    workers: [row({ id: "w-run", status: "running" })],
    panes: { c1: { panels: [{ id: "p1", kind: "rich_ui", title: "Plan" }, { id: "p2", kind: "screen", title: "Screen" }] } },
  });
  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [] }));
  t.after(screen.unmount);
  const capsule = byId(screen, "rail-capsule")[0];
  const order = capsule.findAll((n) => n.type === ("Tap" as never)).map((n) => n.props.testID);
  assert.deepEqual(order, ["rail-pane", "worker-dock-trigger"], "what is attached comes before the agents");
  assert.equal(byId(screen, "rail-hairline").length, 1, "a hairline between the two segments");
  const [pane] = byId(screen, "rail-pane");
  assert.equal(pane.props.accessibilityLabel, "Side pane, 2 tabs");
  assert.equal(pane.findAll((n) => n.type === ("Monitor" as never)).length, 1, "the newest tab is the screen");
  assert.equal(textOf(pane.find((n) => n.type === ("T" as never)) as never), "2");
  await act(async () => {
    (pane.props.onPress as () => void)();
  });
  assert.deepEqual(paneCalls, [["c1", "opened"]]);
  assert.deepEqual(pushed, [{ pathname: "/chat/pane", params: { chatId: "c1", panel: "p2" } }]);

  // With only the pane, the rail still shows; with nothing, it goes.
  await act(async () => {
    store.setState({ workers: [], panes: { c1: { panels: [{ id: "p1", kind: "rich_ui", title: "Plan" }] } } });
  });
  assert.equal(byId(screen, "worker-dock-trigger").length, 0);
  assert.equal(byId(screen, "rail-pane")[0].props.accessibilityLabel, "Side pane, Plan");
  await act(async () => {
    store.setState({ panes: {} });
  });
  assert.equal(screen.root.toJSON(), null);
});

test("WorkerLedger reserves in-bounds layout space, avoids Send hitSlop overlap, preserves completed workers while active, and mounts Modal conditionally", async (t) => {
  const { mod, store, pushed, clocks, getKeyboardDismisses } = loadWorkers({
    workers: [
      row({ id: "w-run", label: "Diff Audit", status: "running", steps: 4, started: T0 + 10 }),
      row({ id: "w-wait", label: "Gordiehausen", kind: "teammate", status: "waiting", steps: 2, started: T0 + 20, latest: { id: "s2", label: "Needs approval" } }),
      row({ id: "w-done", label: "Relay Smoke", status: "done", steps: 3, started: T0, finished: T0 + 5_000 }),
    ],
  });

  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], activeRunId: "r1", bottomOffset: 98, keyboardHeight: 0 }));
  t.after(screen.unmount);

  // The rail lives inside a real in-bounds layout band (a little taller than the capsule) rather than negative `top`.
  const slot = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-slot");
  const slotStyle = flattenStyle(slot.props.style);
  const capsuleStyle = flattenStyle(byId(screen, "rail-capsule")[0].props.style);
  assert.ok(Number(slotStyle.minHeight) >= Number(capsuleStyle.height) + 4 && Number(slotStyle.minHeight) <= 52, "the band holds the capsule and a gap above the message box");
  assert.equal(slot.props.pointerEvents, "box-none");
  assert.equal(slotStyle.justifyContent, "center", "the capsule sits centred over the message box");
  assert.equal(slotStyle.alignItems, "flex-start", "with its gap below, over the message box");

  const trigger = slot.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-trigger");
  const triggerStyle = flattenStyle(trigger.props.style);
  assert.notEqual(triggerStyle.position, "absolute", "the segment stays in normal flow within ancestor bounds");
  assert.equal(triggerStyle.top, undefined, "never a negative top outside parent bounds");
  const hitSlop = trigger.props.hitSlop as { top: number; bottom: number; left: number; right: number };
  assert.equal(hitSlop.bottom, 0, "bottom hitSlop must be 0 so it never overlaps the composer's + below");
  assert.ok(Number(capsuleStyle.height) + hitSlop.top >= 44, "touch target is at least 44pt tall");
  assert.ok(Number(triggerStyle.minWidth) >= 44, "and 44pt wide");
  assert.equal(trigger.props.accessibilityRole, "button");
  assert.deepEqual(trigger.props.accessibilityState, { expanded: false });
  assert.equal(trigger.props.accessibilityLabel, "Agents, 2 of 3 working, 1 needs you", "waiting is called out over running");
  assert.equal(triggerStyle.backgroundColor, "#f5ecd6", "amber fill while one needs you");
  const count = trigger.find((n) => n.type === ("T" as never));
  assert.equal(textOf(count as never), "2/3", "running of this turn's workers");
  assert.equal(count.props.color, "#7a5200");

  // Modal is conditionally unmounted when closed (no invisible native Modal host when closed).
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0, "Modal stays unmounted while closed");
  assert.deepEqual(clocks, [false], "elapsed clock stays paused while dock modal is closed");

  // Open modal via trigger -> dismisses keyboard and mounts Modal with portrait + landscape support.
  await act(async () => {
    (trigger.props.onPress as () => void)();
  });
  assert.equal(getKeyboardDismisses(), 1, "opening workers modal dismisses the software keyboard");
  assert.deepEqual(trigger.props.accessibilityState, { expanded: true });
  assert.equal(clocks[clocks.length - 1], true, "elapsed clock starts when modal opens");

  const modal = screen.root.root.find((n) => n.type === ("Modal" as never));
  const orientations = modal.props.supportedOrientations as string[];
  assert.ok(orientations.includes("portrait"), "Modal supports portrait");
  assert.ok(orientations.includes("landscape"), "Modal supports landscape");

  const sheet = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-sheet");
  assert.equal(sheet.props.accessibilityViewIsModal, true);

  // Active workers AND completed workers stay visible while any worker is active.
  const waitRow = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-row-w-wait");
  const runRow = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-row-w-run");
  const doneRow = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-row-w-done");
  assert.equal(waitRow.props.accessibilityRole, "button");
  assert.match(String(waitRow.props.accessibilityLabel), /Gordiehausen.*Needs you.*Needs approval/);
  assert.match(String(runRow.props.accessibilityLabel), /Diff Audit.*Running.*Running tests/);
  assert.match(String(doneRow.props.accessibilityLabel), /Relay Smoke.*Done/);
  assert.equal(runRow.props.accessibilityHint, "Opens its history");
  assert.ok(Number(flattenStyle(runRow.props.style).minHeight) >= 44, "every row is at least 44pt");
  assert.equal(flattenStyle(runRow.props.style).paddingVertical, 14);
  const order = screen.root.root.findAll((n) => typeof n.type === "string" && String(n.props.testID).startsWith("worker-dock-row-")).map((n) => n.props.testID);
  assert.deepEqual(order, ["worker-dock-row-w-wait", "worker-dock-row-w-run", "worker-dock-row-w-done"], "working first, newest first, then finished");
  const dot = runRow.find((n) => n.type === ("Dot" as never));
  assert.deepEqual({ tone: dot.props.tone, size: dot.props.size }, { tone: "info", size: 8 });
  assert.equal(waitRow.findAll((n) => n.type === ("Badge" as never) && n.props.label === "Needs you").length, 1, "Needs you stays on a waiting row");

  // Backdrop dismisses and unmounts modal without extra Keyboard.dismiss calls.
  const backdrop = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-backdrop");
  assert.equal(backdrop.props.accessibilityRole, "button");
  await act(async () => {
    (backdrop.props.onPress as () => void)();
  });
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0);
  assert.equal(getKeyboardDismisses(), 1);

  // Reopen and close via Done button.
  await act(async () => {
    (trigger.props.onPress as () => void)();
  });
  assert.equal(getKeyboardDismisses(), 2);
  const doneBtn = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-close");
  await act(async () => {
    (doneBtn.props.onPress as () => void)();
  });
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0);

  // Reopen and close via Android hardware back / Modal onRequestClose.
  await act(async () => {
    (trigger.props.onPress as () => void)();
  });
  const openModal = screen.root.root.find((n) => n.type === ("Modal" as never));
  await act(async () => {
    (openModal.props.onRequestClose as () => void)();
  });
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0);

  // Reopen and tap a completed worker row -> closes modal and opens WorkerThread route.
  await act(async () => {
    (trigger.props.onPress as () => void)();
  });
  const activeDoneRow = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-row-w-done");
  await act(async () => {
    (activeDoneRow.props.onPress as () => void)();
  });
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0);
  assert.deepEqual(pushed, [{ pathname: "/chat/worker", params: { chatId: "c1", id: "w-done" } }]);

  // Running only: running of total in info blue, no amber; at rest when all finish; hidden with none.
  await act(async () => {
    store.setState({ workers: [row({ id: "w-run", status: "running" }), row({ id: "w-run2", status: "running" })] });
  });
  const running = byId(screen, "worker-dock-trigger")[0];
  assert.equal(running.props.accessibilityLabel, "Agents, 2 of 2 working");
  assert.equal(flattenStyle(running.props.style).backgroundColor, "transparent");
  const runCount = running.find((n) => n.type === ("T" as never));
  assert.equal(runCount.props.color, "#27536f");
  assert.equal(textOf(runCount as never), "2/2");

  await act(async () => {
    store.setState({ workers: [row({ id: "w-run", status: "done", finished: T0 + 40_000 })] });
  });
  assert.equal(byId(screen, "worker-dock-trigger")[0].props.accessibilityLabel, "Agents, 1 finished");

  await act(async () => {
    store.setState({ workers: [] });
  });
  assert.equal(screen.root.toJSON(), null);
});

test("WorkerLedger modal clamps bottom padding and list height on short/landscape viewports without double offsets or clipping", async (t) => {
  const { mod } = loadWorkers({
    workers: [row({ id: "w-1", status: "running" })],
    windowHeight: 390,
    insets: { top: 20, bottom: 21, left: 0, right: 0 },
  });

  // Portrait with keyboard closed: uses bottomOffset when larger than safeBottom + pad.
  const portraitDown = mod.workerDockModalLayout({
    windowHeight: 844,
    safeTop: 47,
    safeBottom: 34,
    bottomOffset: 104,
    keyboardHeight: 0,
    pad: 8,
    topPad: 20,
  });
  assert.equal(portraitDown.paddingBottom, 104);
  assert.ok(portraitDown.maxListHeight >= 120);

  // Portrait with keyboard height reported: uses keyboardHeight + pad (not keyboard + composer double offset).
  const portraitKeyboard = mod.workerDockModalLayout({
    windowHeight: 844,
    safeTop: 47,
    safeBottom: 34,
    bottomOffset: 104,
    keyboardHeight: 310,
    pad: 8,
    topPad: 20,
  });
  assert.equal(portraitKeyboard.paddingBottom, 318);
  assert.ok(portraitKeyboard.paddingTop + portraitKeyboard.paddingBottom + portraitKeyboard.maxListHeight + 48 <= 844);

  // Landscape phone with large keyboard height: clamps paddingBottom so sheet never clips off the top.
  const landscapeTight = mod.workerDockModalLayout({
    windowHeight: 390,
    safeTop: 20,
    safeBottom: 21,
    bottomOffset: 96,
    keyboardHeight: 260,
    pad: 8,
    topPad: 20,
    maxHeight: 280,
  });
  assert.ok(landscapeTight.paddingBottom < 268, "clamps bottom padding when keyboard would clip the sheet");
  assert.ok(landscapeTight.paddingTop + landscapeTight.paddingBottom + landscapeTight.maxListHeight + 48 <= 390, "sheet fits cleanly inside landscape window height");
  assert.ok(landscapeTight.maxListHeight >= 72, "keeps readable worker rows visible");

  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], bottomOffset: 96, keyboardHeight: 260, maxHeight: 280 }));
  t.after(screen.unmount);

  const trigger = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-trigger");
  await act(async () => {
    (trigger.props.onPress as () => void)();
  });
  const frame = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-modal-frame");
  const frameStyle = flattenStyle(frame.props.style);
  assert.equal(frameStyle.paddingBottom, landscapeTight.paddingBottom);
  assert.equal(frameStyle.paddingTop, landscapeTight.paddingTop);
  const scroller = screen.root.root.find((n) => n.type === ("ScrollView" as never));
  assert.equal(flattenStyle(scroller.props.style).maxHeight, landscapeTight.maxListHeight);
});

test("ThreadWorkers preserves active and completed worker access under Threads as fallback", async (t) => {
  const { mod, pushed } = loadWorkers();
  const rows = [
    row({ id: "w-active", label: "Active Worker", status: "running" }),
    row({ id: "w-gate", kind: "task", label: "Ship PR", status: "waiting", gateReason: "bring_in", detail: "Ready to bring in" }),
    row({ id: "w-finished", label: "Finished Worker", status: "done", finished: T0 + 20_000 }),
  ];

  const screen = await mount(el(mod.ThreadWorkers, { rows, bots: [] }));
  t.after(screen.unmount);

  // Person-gated task row shows "Waiting on you" badge and its gate reason.
  const gateRow = screen.root.root.find(
    (n) => n.type === ("Tap" as never) && String(n.props.accessibilityLabel).startsWith("Ship PR"),
  );
  assert.match(String(gateRow.props.accessibilityLabel), /Waiting on you.*Ready to bring in/);
  assert.equal(gateRow.findAll((n) => n.type === ("Badge" as never) && n.props.label === "Waiting on you").length, 1);
  assert.ok(gateRow.findAll((n) => n.type === ("T" as never) && n.props.children === "Ready to bring in").length >= 1);

  // Active worker is directly reachable right away in Threads.
  const activeRow = screen.root.root.find(
    (n) => n.type === ("Tap" as never) && String(n.props.accessibilityLabel).startsWith("Active Worker"),
  );
  await act(async () => {
    (activeRow.props.onPress as () => void)();
  });

  // Finished worker starts folded behind "1 finished" toggle.
  const toggle = screen.root.root.find((n) => n.type === ("Tap" as never) && n.props.accessibilityState?.expanded === false);
  assert.equal(
    screen.root.root.findAll((n) => n.type === ("Tap" as never) && String(n.props.accessibilityLabel).startsWith("Finished Worker")).length,
    0,
  );

  await act(async () => {
    (toggle.props.onPress as () => void)();
  });

  const finishedRow = screen.root.root.find(
    (n) => n.type === ("Tap" as never) && String(n.props.accessibilityLabel).startsWith("Finished Worker"),
  );
  await act(async () => {
    (finishedRow.props.onPress as () => void)();
  });
  assert.deepEqual(pushed, [
    { pathname: "/chat/worker", params: { chatId: "c1", id: "w-active" } },
    { pathname: "/chat/worker", params: { chatId: "c1", id: "w-finished" } },
  ]);
});

// Reanimated's chainable layout animation builder, as a stand-in.
const fadeIn: Record<string, unknown> = new Proxy({}, { get: () => () => fadeIn });

test("Composer places dock in-bounds above composer-surface and ChatScreen avoids floating trigger when composer is hidden and double keyboard offsets", async (t) => {
  const iconProxy = new Proxy({}, { get: (_, key) => String(key) });
  const ComposerMod = phoneModule("../src/features/chat/Composer", {
    "./GifMedia": {}, "./SketchSheet": {},
    "@react-native-menu/menu": { MenuView: (p: Record<string, unknown>) => el("MenuView", p, p.children as never) },
    "expo-router": { router: { push() {} } },
    "lucide-react-native": iconProxy,
    "react-native": {
      Alert: { alert() {} },
      Image: "Image",
      Linking: { openURL() {} },
      Platform: { OS: "ios", isPad: false },
      ScrollView: "ScrollView",
      StyleSheet: { absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 } },
      Text: "Text",
      TextInput: "TextInput",
      View: "View",
    },
    "react-native-gesture-handler": {
      Touchable: (p: Record<string, unknown>) => el("RNGHTouchable", p, p.children as never),
    },
    "react-native-reanimated": {
      __esModule: true,
      default: { View: "AnimatedView" },
      FadeIn: fadeIn,
      ReduceMotion: { System: "system" },
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
      useReducedMotion: () => false,
      useSharedValue: (v: unknown) => ({ value: v }),
      withSpring: (v: unknown) => v,
      withTiming: (v: unknown) => v,
    },
    "react-native-svg": { __esModule: true, default: "Svg", Circle: "Circle" },
    "@/state/chatPrefs": {
      useChatPrefs: (sel: (p: { enterSends: boolean; composerStyle: string }) => unknown) =>
        sel({ enterSends: false, composerStyle: "compressed" }),
    },
    "@/state/hooks": {
      useChat: (id: string) => ({ id }),
      useCan: () => true,
      usePart: () => undefined,
      useSettings: () => ({ teamwork: false }),
    },
    "@/features/models/ModelPickerHost": { usePickerHost: () => ({ live: true, access: { member: false, manage: true } }) },
    "./people": { chatMentionPeople: () => [], myPlace: () => "manages", myself: () => ({ kind: "owner" }) },
    "./split": { drafts: new Map(), keepDraft: () => {} },
    "./continuity": { draftStore: () => ({ getState: () => "", setState() {}, subscribe: () => () => {} }) },
    "@/state/link": { api: { "link.chat.typing": async () => {} }, attempt: async () => {} },
    "@/state/store": { showToast: () => {} },
    "@/ui/LinkHold": { MessageLink: { _currentValue: () => {}, Provider: "Provider", Consumer: "Consumer", $$typeof: Symbol.for("react.context") } },
    "@/ui": {
      brand: { cream: "#FFF8EA" },
      Chip: "Chip",
      Glass: "Glass",
      HoldMenu: (p: Record<string, unknown>) => el("HoldMenu", p, p.children as never),
      tint: (hex: string) => hex,
      ProviderIcon: "ProviderIcon",
      T: "T",
      Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
      haptic: { tap: () => {}, select: () => {} },
      radius: { sm: 10, md: 14, lg: 20, xl: 28, pill: 999 },
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, huge: 32 },
      useTheme: () => ({
        colors: {
          ink: "#111",
          ink2: "#333",
          muted: "#666",
          faint: "#999",
          accent: "#a54",
          accentSoft: "#fee",
          accentText: "#a54",
          primary: "#111",
          onPrimary: "#fff",
          surface: "#fff",
          sunken: "#eee",
          line: "#ddd",
          lineStrong: "#ccc",
          danger: "#c00",
          dangerSoft: "#fee",
        },
        dark: false,
        type: { body: { fontSize: 16, lineHeight: 24 } },
      }),
    },
    "../voice/api": {
      endTalk: () => {},
      startChatVoice: () => {},
      useLiveVoiceReady: () => false,
      useTalk: () => false,
      useTalkReady: () => false,
    },
    "./compose": {
      boardKindLabel: () => "Feed",
      findSlashParent: () => undefined,
      findSlashSubcommand: () => null,
      insertSlashTag: (t: string) => ({ text: t, caret: t.length }),
      resolveCommandOptions: () => [],
      segmentSlashTags: (t: string) => (t ? [{ kind: "text", text: t, start: 0, end: t.length }] : []),
      stripSlashRange: (t: string) => ({ text: t, caret: t.length }),
      stripTrigger: (s: string) => s,
      teammates: () => [],
      toInput: (m: unknown) => m,
    },
    "./rail": { addRef: (list: unknown[], ref: unknown) => [...list, ref], MAX_RAIL_REFS: 12, refKey: () => "", refLabel: () => "" },
    "./native": { documentPickerModule: () => null, imagePickerModule: () => null, NEEDS_UPDATE: "" },
    // The paste package (expo-paste-input) and the clipboard need native code: stand-ins that pass the field through.
    "./pasteInput": { PasteWrap: (p: { children?: unknown }) => p.children, useClipboardImage: () => false, clipboardAttachment: async () => ({ error: "" }) },
    "./Suggestions": {
      botOptions: () => [],
      findTrigger: () => null,
      MAX_MENTIONS: 6,
      mentionKey: (m: { kind: string; id?: string }) => m.kind + ":" + (m.id ?? ""),
      personOptions: () => [],
      pullOptions: () => [],
      recordOptions: () => [],
      slashOptions: () => [],
      SuggestionList: "SuggestionList",
      useCatalog: () => ({ commands: [], skills: [], tools: [], loading: false }),
      useMentionables: () => ({ files: [], pages: [], projects: [], loading: false }),
      usePullRequests: () => ({ pulls: [], loading: false }),
    },
    "./uploads": { MAX_BYTES: 1024, MAX_FILES: 4, sizeOf: () => "0 B", upload: async () => ({}) },
  });

  const screen = await mount(
    el(ComposerMod.Composer, {
      chatId: "c1",
      botId: "b1",
      group: false,
      bots: new Map(),
      value: "",
      onChange: () => {},
      onSend: async () => true,
      onStop: () => {},
      working: false,
      placeholder: "Message Alfie",
      model: { name: "GPT" },
      dock: el("View", { testID: "injected-worker-dock" }),
      inputRef: createRef(),
      keyboardProgress: { value: 0 },
    }),
  );
  t.after(screen.unmount);

  // Dock sits directly above composer-surface inside the width-matched composer-dock-anchor,
  // not inside composer-surface's pill Glass layer.
  const anchor = screen.root.root.find((n) => n.props.testID === "composer-dock-anchor");
  const injected = anchor.find((n) => n.props.testID === "injected-worker-dock");
  const surface = anchor.find((n) => n.props.testID === "composer-surface");
  assert.ok(injected, "dock renders inside composer-dock-anchor so it tracks composer width");
  assert.equal(
    surface.findAll((n) => n.props.testID === "injected-worker-dock").length,
    0,
    "dock sits in its own layout row above composer-surface so the pill Glass does not stretch over it",
  );

  // Verify ChatScreen wiring: no top-banner WorkerLedger, no floating fallback when composer is
  // hidden, and no double keyboard + composerDock offset.
  const chatScreenSrc = readFileSync(resolve(__dirname, "../src/features/chat/ChatScreen.tsx"), "utf8");
  const bannersMatch = chatScreenSrc.match(/setBanners\([\s\S]*?<\/(?:Animated\.)?View>\s*\n\s*\{\/\* Dynamic progressive/);
  assert.ok(bannersMatch, "top banners overlay block exists in ChatScreen.tsx");
  assert.equal(bannersMatch[0].includes("WorkerLedger"), false, "WorkerLedger is no longer mounted in the top banners stack");
  assert.match(chatScreenSrc, /<Composer[\s\S]*?dock=\{workerDock\}/, "Composer receives workerDock");
  assert.equal(chatScreenSrc.includes("!composerShown && workerDock"), false, "no floating workerDock when composer is hidden");
  assert.match(chatScreenSrc, /workerDockKeyboard\s*=\s*keyboardUp\s*\?\s*keyboardHeight\s*:\s*0/, "keyboard height is passed without double-adding composerDock");
});
