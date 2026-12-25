// Focused behavioral tests for the rail over the message box, where the Workers notch was
// (src/features/chat/workers.tsx WorkerLedger, drawn by ContextRail.tsx; Composer.tsx dock slot,
// and ChatScreen.tsx placement):
// 1. No tool or Agents pill (the 1219 design): the turn's one live indicator is the typing
//    bubble (LiveSegment.tsx) and its agents are rows in its log. The side pane's segment shows when the
//    pane holds something, and opens the pane's sheet. The edge swipe opens the Agents sheet, with
//    active + completed workers together as a tree, while ThreadWorkers keeps both reachable from
//    Threads (including when composer is hidden).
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
import { act, createContext, createElement as el, createRef, useState } from "react";
import { create } from "zustand";
import type { Run, Step } from "../src/link/types";
import type { ChildWorkRow } from "../src/features/chat/childWork";
import { mount, phoneModule } from "./render-phone";
import { liveBubble, NO_BOTS } from "./live-bubble";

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

/** LiveSegment.tsx (the typing bubble and the log above it) with the real FoldRow and its native pieces stubbed. */
function loadLiveWork(state: { running: Record<string, Run>; intents?: Record<string, string>; work?: "lines" | "full" | "off"; tools?: boolean; showThinking?: boolean; thinking?: string; workers?: ChildWorkRow[]; bots?: { id: string; name: string }[] }) {
  const pushed: unknown[] = [];
  const motion = { duration() { return this; }, reduceMotion() { return this; } };
  const ui = {
    space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
    T: (p: Record<string, unknown>) => el("T", p, p.children as never),
    Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
    useTheme: () => ({ colors: COLORS }),
  };
  const router = { router: { push: (target: unknown) => pushed.push(target) } };
  const icons = new Proxy({}, { get: (_, key) => String(key) });
  const workers = { useChatWorkers: () => state.workers ?? [], useChatWork: () => state.workers ?? [], openWorker: (row: { id: string }) => pushed.push({ worker: row.id }) };
  const foldRow = phoneModule("../src/features/chat/FoldRow", {
    "expo-router": router, "lucide-react-native": icons,
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 0.5 } },
    "react-native-reanimated": { __esModule: true, default: { View: "AnimatedView" }, FadeIn: motion, ReduceMotion: { System: "system" } },
    "@/ui": ui, "./bits": { workWidth: {} }, "./workers": workers,
    "./WorkRows": { mostIcon: () => "StepIcon", StepLine: "StepLine" },
    "./HelperRail": { helperSheet: (_c: string, _r: string, id: string) => ({ helper: id }), commandSheet: (_c: string, _r: string, id: string) => ({ command: id }) },
  });
  const live = phoneModule("../src/features/chat/LiveSegment", {
    "./LiveBubble": liveBubble, "./WorkRows": { StepLine: "StepLine" }, "@/state/hooks": { useBots: () => state.bots ?? NO_BOTS },
    "expo-router": router, "lucide-react-native": icons, "react-native": { View: "View", StyleSheet: { hairlineWidth: 0.5 } }, "@/ui": ui,
    "@/state/store": { useApp: (pick: (s: unknown) => unknown) => pick({ running: state.running, texts: { c1: { stream: "", thinking: state.thinking ?? "" } }, parts: { live: { intents: state.intents ?? {} } } }) },
    "@/state/chatPrefs": { useChatPrefs: (pick: (s: unknown) => unknown) => pick({ work: state.work ?? "lines", tools: state.tools ?? true, showThinking: state.showThinking ?? true, updates: true }) },
    "./FoldRow": foldRow, "./workers": workers,
  });
  return { ...live, foldRow, pushed };
}

const allText = (node: { children: unknown[] }): string => node.children.map((c) => (typeof c === "string" ? c : allText(c as { children: unknown[] }))).join(" ");

const bubbleOf = (screen: Awaited<ReturnType<typeof mount>>) => screen.root.root.findAll((node) => node.type === ("Tap" as never) && node.props.testID === "live-bubble")[0];
const marksOf = (screen: Awaited<ReturnType<typeof mount>>) => screen.root.root.findAllByType("Mark" as never).map((node) => node.props.name);
const call = (id: string, name: string, at: number, more: Partial<Step> = {}): Step => ({ id, name, label: name, status: "Running", started: T0 + at, ...more });

test("while a turn works, the bubble is its one indicator: marks beside the dots, the words and counts in its name, and no line of text", async (t) => {
  const run: Run = {
    id: "r1", chatId: "c1", title: "Rotation", status: "Working", time: T0,
    steps: [
      call("s1", "read_file", 1, { status: "Done", finished: T0 + 2, input: JSON.stringify({ path: "ChatScreen.tsx" }) }),
      call("s2", "bash", 3, { input: JSON.stringify({ command: "npm test" }) }),
      call("bg", "bash", 4, { background: true, input: JSON.stringify({ command: "npm run build:mobile" }) }),
      call("h1", "bash", 5, { agentId: "glory" }),
    ],
  };
  const state = { running: { c1: run } as Record<string, Run>, intents: { c1: "Testing rotation…" }, tools: true, workers: [row({ id: "glory", label: "Glory", status: "waiting", gateReason: "person_approval" }), row({ id: "pip", label: "Pip", parentAgentId: "glory" })] };
  const { LiveWork, foldRow } = loadLiveWork(state);
  foldRow.useOpenFolds.setState({}, true);
  const render = () => el(LiveWork, { chatId: "c1", ripple: el("Ripple") });
  const screen = await mount(render());
  t.after(screen.unmount);
  assert.match(bubbleOf(screen).props.accessibilityLabel, /npm test.*, 2 in background, 1 needs you$/, "Pip and the build run; Glory waits");
  assert.doesNotMatch(bubbleOf(screen).props.accessibilityLabel, /build:mobile/);
  assert.deepEqual(bubbleOf(screen).props.accessibilityState, { expanded: false });
  assert.deepEqual(marksOf(screen), ["tool:command"], "a helper's call and a background command have no mark");
  assert.equal(allText(screen.root.root).trim(), "", "nothing is written above the dots");

  state.tools = false;
  await act(async () => screen.root.update(render()));
  assert.deepEqual(marksOf(screen), []);
  assert.equal(bubbleOf(screen).props.accessibilityLabel, "Testing rotation", "Tool calls off preserves what the bot says");
  assert.equal(bubbleOf(screen).props.onPress, undefined, "nothing to open");
});

test("app, search, bot and unknown tools share the bubble: three marks, +N by call, and each leaves with its call", async (t) => {
  const steps = [
    call("w1", "web_search", 1, { input: '{"query":"ferries"}' }), call("w2", "web_search", 2, { input: '{"query":"tides"}' }),
    call("gh", "list_issues", 3, { source: "GitHub" }), call("bot", "ask_teammate", 4, { input: '{"teammate":"Proof"}' }), call("odd", "frobnicate", 5),
  ];
  const run: Run = { id: "r1", chatId: "c1", title: "Trip", status: "Working", time: T0, steps };
  const state = { running: { c1: run }, bots: [{ id: "proof", name: "Proof" }] };
  const { LiveWork, foldRow } = loadLiveWork(state);
  foldRow.useOpenFolds.setState({}, true);
  const render = () => el(LiveWork, { chatId: "c1", ripple: el("Ripple") });
  const screen = await mount(render());
  t.after(screen.unmount);
  const dots = screen.root.root.findByType("Ripple" as never);
  const show = async (next: Step[]) => {
    state.running.c1 = { ...run, steps: next };
    await act(async () => screen.root.update(render()));
    assert.equal(screen.root.root.findByType("Ripple" as never), dots, "the dots keep their beat");
  };
  assert.deepEqual(marksOf(screen), ["tool:web", "app:github", "bot:proof"]);
  assert.equal(screen.root.root.findByType("Marks" as never).props.more, 1);
  assert.match(bubbleOf(screen).props.accessibilityLabel, /, 5 calls under way$/);
  await show(steps.map((step, i) => (i === 2 || i === 0 ? { ...step, status: i ? "Failed" : "Done", finished: T0 + 9 } : step)));
  assert.deepEqual(marksOf(screen), ["tool:web", "bot:proof", "tool:tool"], "one search still runs; GitHub's call failed");
  assert.equal(screen.root.root.findByType("Marks" as never).props.more, 0);
  await show([steps[3]]);
  assert.equal(bubbleOf(screen).props.accessibilityLabel, "Asking Proof");
  await show(steps.map((step) => ({ ...step, status: "Done", finished: T0 + 9 })));
  assert.deepEqual(marksOf(screen), []);
  assert.equal(bubbleOf(screen).props.accessibilityLabel, "Working");
});

test("Work in chat changes mid-turn, follows new calls in Full and keeps the same dots in all modes", async t => {
  const run: Run = { id: "r1", chatId: "c1", title: "Review", status: "Working", time: T0, steps: [call("s1", "bash", 1, { input: JSON.stringify({ command: "npm test" }) })],
    reasoning: [{ id: "t", started: T0 + 1, text: "**Comparing fares**\n\nChecking airline prices." }] };
  const state = { running: { c1: run }, work: "lines" as "lines" | "full" | "off", tools: true, showThinking: true };
  const { LiveWork, foldRow } = loadLiveWork(state);
  foldRow.useOpenFolds.setState({}, true);
  const render = () => el(LiveWork, { chatId: "c1", ripple: el("Ripple") });
  const screen = await mount(render());
  t.after(screen.unmount);
  const dots = screen.root.root.findByType("Ripple" as never);
  const expanded = () => bubbleOf(screen).props.accessibilityState?.expanded;
  const press = () => act(async () => bubbleOf(screen).props.onPress());
  const change = async (more: Partial<typeof state>) => {
    Object.assign(state, more);
    await act(async () => screen.root.update(render()));
    assert.equal(screen.root.root.findByType("Ripple" as never), dots);
  };
  assert.equal(expanded(), false);
  await change({ work: "full" });
  assert.equal(expanded(), true);
  assert.match(allText(screen.root.root), /Checking airline prices/);
  const next = call("s2", "bash", 3, { input: JSON.stringify({ command: "npm run lint" }) });
  state.running.c1 = { ...run, steps: [{ ...run.steps![0], status: "Done", finished: T0 + 2 }, next] };
  await change({});
  assert.equal(expanded(), true);
  assert.equal(screen.root.root.findByType("StepLine" as never).props.step, next, "the call under way is the log's last row");
  await change({ showThinking: false });
  assert.doesNotMatch(allText(screen.root.root), /Checking airline/);
  await press();
  assert.equal(expanded(), false);
  await change({ work: "lines" });
  assert.equal(expanded(), false);
  await press();
  await change({ work: "off" });
  assert.equal(expanded(), undefined, "Off is only the dots");
  assert.equal(allText(screen.root.root).trim(), "");
  assert.deepEqual(marksOf(screen), []);
});

test("the bubble opens the log above itself: grouped calls, helpers, workers and commands, then the call under way; the finished line takes over the same choice", async (t) => {
  const run: Run = {
    id: "r1", chatId: "c1", title: "Rotation", status: "Working", time: T0,
    steps: [
      call("s1", "read_file", 1, { status: "Done", finished: T0 + 2, input: JSON.stringify({ path: "a.ts" }) }),
      call("s2", "read_file", 2, { status: "Done", finished: T0 + 3, input: JSON.stringify({ path: "b.ts" }) }),
      call("s3", "bash", 4, { input: JSON.stringify({ command: "npm test" }) }),
      call("bg", "bash", 5, { background: true, input: JSON.stringify({ command: "npm run build:mobile" }) }),
    ],
  };
  const { LiveWork, foldRow, pushed } = loadLiveWork({ running: { c1: run }, workers: [row({ id: "glory", label: "Glory" })] });
  foldRow.useOpenFolds.setState({}, true);
  const screen = await mount(el(LiveWork, { chatId: "c1", ripple: el("Ripple") }));
  t.after(screen.unmount);
  await act(async () => bubbleOf(screen).props.onPress());
  const taps = screen.root.root.findAll((n) => n.type === "Tap").map((n) => String(n.props.testID ?? n.props.accessibilityLabel));
  assert.match(taps[0], /Read 2 files/, "the bot's calls so far, grouped");
  assert.deepEqual(taps.slice(1), ["work-row-glory", "work-row-bg", "Log", "live-bubble"], "the bubble stays last");
  assert.equal(screen.root.root.findByType("StepLine" as never).props.step.id, "s3");
  const history = screen.root.root.findByType("ScrollView" as never);
  assert.equal(history.props.nestedScrollEnabled, true);
  assert.ok(history.props.style.maxHeight > 0 && history.props.style.maxHeight <= 320);
  await act(async () => byId(screen, "work-row-glory")[0].props.onPress());
  await act(async () => byId(screen, "work-row-bg")[0].props.onPress());
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Log" }).props.onPress());
  assert.deepEqual(pushed, [{ worker: "glory" }, { command: "bg" }, { pathname: "/chat/activity", params: { chatId: "c1", runId: "r1" } }]);
  assert.deepEqual(foldRow.useOpenFolds.getState(), { "c1:r1": true }, "FoldRow reads the same key, so the log stays open when the turn ends");
  await act(async () => bubbleOf(screen).props.onPress());
  assert.equal(byId(screen, "work-row-glory").length, 0, "folded again");
});

test("the real dots: marks draw from the first frame, a quick change waits once, and a hidden bubble has no timer or animation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const moves: string[] = [];
  const value = () => ({ setValue() {}, interpolate: (config: unknown) => config });
  const native = {
    View: "View", StyleSheet: { hairlineWidth: 0.5 }, Easing: { linear: (n: number) => n, bezier: () => (n: number) => n },
    useAnimatedValue: () => useState(value)[0],
    Animated: { View: "AnimatedView", timing: () => ({ start() { moves.push("start"); }, stop() { moves.push("stop"); } }) },
  };
  const ChatLoop = createContext<unknown>(null), ChatSeen = createContext(false);
  const { Ripple, RippleMarks } = phoneModule("../src/features/chat/Ripple", {
    "react-native": native, "@/ui": { T: "T", useTheme: () => ({ colors: {} }) }, "@/ui/chatMotion": { ChatLoop, ChatSeen },
  });
  const loop = value();
  const draw = (keys: string[], more = 0, seen = true, moving = seen) => el(ChatSeen, { value: seen }, el(ChatLoop, { value: moving ? loop : null },
    el(RippleMarks, { value: { key: keys.join(" ") + "+" + more, icons: keys.map((key) => ({ key, icon: el("Icon", { name: key }) })), more } }, el(Ripple))));
  const screen = await mount(draw(["web"]));
  t.after(screen.unmount);
  const icons = () => screen.root.root.findAllByType("Icon" as never).map((node) => node.props.name);
  const update = (...args: Parameters<typeof draw>) => act(async () => screen.root.update(draw(...args)));
  const width = () => screen.root.root.findByProps({ testID: "chat-ripple" }).props.style.width;
  assert.deepEqual(icons(), ["web"]);
  const narrow = width();
  moves.length = 0;
  // A call that comes and goes within the wait is never drawn.
  await update(["web", "read"]);
  assert.deepEqual(icons(), ["web"]);
  await update(["web"]);
  await act(async () => t.mock.timers.tick(1000));
  assert.deepEqual([icons(), moves], [["web"], []]);
  // The newest state wins, in one change.
  await update(["web", "read"]);
  await update(["web", "github", "proof"], 2);
  await act(async () => t.mock.timers.tick(120));
  assert.deepEqual(icons(), ["web", "github", "proof"]);
  assert.ok(width() > narrow);
  assert.ok(moves.includes("start"));
  // Hidden: what is current is drawn at once, with nothing scheduled.
  await update(["web", "github", "proof"], 2, false);
  moves.length = 0;
  await update(["edit"], 0, false);
  assert.deepEqual(icons(), ["edit"]);
  assert.equal(width(), narrow);
  await act(async () => t.mock.timers.tick(5000));
  assert.deepEqual(moves, []);
  // Reduce Motion: seen but still. The marks change and nothing moves.
  await update([], 0, true, false);
  await act(async () => t.mock.timers.tick(120));
  assert.deepEqual([icons(), moves, width()], [[], [], 76]);
});

test("a computer that can't be reached says so in the bubble's place", async (t) => {
  const { Reconnecting } = loadLiveWork({ running: {} });
  const screen = await mount(el(Reconnecting));
  t.after(screen.unmount);
  assert.equal(allText(screen.root.root).trim(), "Reconnecting…");
  const chat = readFileSync(resolve(__dirname, "../src/features/chat/ChatScreen.tsx"), "utf8");
  assert.match(chat, /ripple === "offline" \? <Reconnecting \/>/);
});

test("the rail over the message box carries neither the turn's action nor an Agents pill", async (t) => {
  const { mod } = loadWorkers({
    workers: [row({ id: "one" }), row({ id: "two", status: "waiting" })],
    panes: { c1: { panels: [{ id: "screen", kind: "device" }] } },
  });
  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], activeRunId: "r1" }));
  t.after(screen.unmount);
  const order = byId(screen, "rail-capsule")[0].findAll((n) => n.type === ("Tap" as never)).map((n) => n.props.testID);
  assert.deepEqual(order, ["rail-pane"]);
  assert.equal(byId(screen, "rail-live").length, 0);
  assert.equal(byId(screen, "worker-dock-trigger").length, 0);
  const src = readFileSync(resolve(__dirname, "../src/features/chat/ChatScreen.tsx"), "utf8");
  assert.equal(src.includes("DuoLiveDock"), false, "no tool pill over the Duo message box either");
});

test("WorkerLedger takes no room for agents, and the edge swipe still opens the Agents sheet", async (t) => {
  const none = loadWorkers();
  const empty = await mount(el(none.mod.WorkerLedger, { chatId: "c1", bots: [] }));
  t.after(empty.unmount);
  assert.equal(empty.root.toJSON(), null, "a chat with nothing attached shows no rail and takes no room");

  const { mod, getKeyboardDismisses } = loadWorkers({
    workers: [
      row({ id: "done-1", status: "done", finished: T0 + 10_000 }),
      row({ id: "fail-1", status: "failed", finished: T0 + 12_000, detail: "Timeout" }),
      row({ id: "stop-1", status: "stopped", finished: T0 + 14_000 }),
    ],
  });
  const ref: { current: (() => void) | null } = { current: null };
  const has: boolean[] = [];
  const earlier = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], openAgentsRef: ref, onHasAgentsChange: (v: boolean) => has.push(v) }));
  assert.equal(earlier.root.toJSON(), null);
  assert.equal(has.at(-1), false, "earlier turns' finished workers offer no swipe");
  assert.equal(ref.current, null);
  await earlier.unmount();

  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], activeRunId: "r1", openAgentsRef: ref, onHasAgentsChange: (v: boolean) => has.push(v) }));
  t.after(screen.unmount);
  assert.equal(screen.root.toJSON(), null, "this turn's workers are rows in its work, not a pill");
  assert.equal(has.at(-1), true);
  await act(async () => ref.current?.());
  assert.equal(getKeyboardDismisses(), 1);
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 1, "the swipe opens Agents");
  assert.equal(byId(screen, "worker-dock-row-fail-1").length, 1);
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
  assert.deepEqual(order, ["rail-pane"], "what is attached; the agents are rows in the turn's work");
  assert.equal(byId(screen, "rail-hairline").length, 0, "one segment has no hairline");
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
    panes: { c1: { panels: [{ id: "p1", kind: "rich_ui", title: "Plan" }] } },
  });
  const agents: { current: (() => void) | null } = { current: null };
  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], activeRunId: "r1", bottomOffset: 98, keyboardHeight: 0, openAgentsRef: agents }));
  t.after(screen.unmount);

  // The rail lives inside a real in-bounds layout band (a little taller than the capsule) rather than negative `top`.
  const slot = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-slot");
  const slotStyle = flattenStyle(slot.props.style);
  const capsuleStyle = flattenStyle(byId(screen, "rail-capsule")[0].props.style);
  assert.ok(Number(slotStyle.minHeight) >= Number(capsuleStyle.height) + 4 && Number(slotStyle.minHeight) <= 52, "the band holds the capsule and a gap above the message box");
  assert.equal(slot.props.pointerEvents, "box-none");
  assert.equal(slotStyle.justifyContent, "center", "the capsule sits centred over the message box");
  assert.equal(slotStyle.alignItems, "flex-start", "with its gap below, over the message box");

  const trigger = slot.find((n) => typeof n.type === "string" && n.props.testID === "rail-pane");
  const triggerStyle = flattenStyle(trigger.props.style);
  assert.notEqual(triggerStyle.position, "absolute", "the segment stays in normal flow within ancestor bounds");
  assert.equal(triggerStyle.top, undefined, "never a negative top outside parent bounds");
  const hitSlop = trigger.props.hitSlop as { top: number; bottom: number; left: number; right: number };
  assert.equal(hitSlop.bottom, 0, "bottom hitSlop must be 0 so it never overlaps the composer's + below");
  assert.ok(Number(capsuleStyle.height) + hitSlop.top >= 44, "touch target is at least 44pt tall");
  assert.ok(Number(triggerStyle.minWidth) >= 44, "and 44pt wide");
  assert.equal(trigger.props.accessibilityRole, "button");
  assert.equal(byId(screen, "worker-dock-trigger").length, 0, "no Agents pill");

  // Modal is conditionally unmounted when closed (no invisible native Modal host when closed).
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0, "Modal stays unmounted while closed");
  assert.deepEqual(clocks, [false], "elapsed clock stays paused while dock modal is closed");

  // Open the sheet as the edge swipe does -> dismisses keyboard and mounts Modal with portrait + landscape support.
  await act(async () => {
    agents.current?.();
  });
  assert.equal(getKeyboardDismisses(), 1, "opening workers modal dismisses the software keyboard");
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
  assert.match(String(runRow.props.accessibilityLabel), /Diff Audit.*Working.*Running tests/);
  assert.match(String(doneRow.props.accessibilityLabel), /Relay Smoke.*Finished/);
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
    agents.current?.();
  });
  assert.equal(getKeyboardDismisses(), 2);
  const doneBtn = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-close");
  await act(async () => {
    (doneBtn.props.onPress as () => void)();
  });
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0);

  // Reopen and close via Android hardware back / Modal onRequestClose.
  await act(async () => {
    agents.current?.();
  });
  const openModal = screen.root.root.find((n) => n.type === ("Modal" as never));
  await act(async () => {
    (openModal.props.onRequestClose as () => void)();
  });
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0);

  // Reopen and tap a completed worker row -> closes modal and opens WorkerThread route.
  await act(async () => {
    agents.current?.();
  });
  const activeDoneRow = screen.root.root.find((n) => typeof n.type === "string" && n.props.testID === "worker-dock-row-w-done");
  await act(async () => {
    (activeDoneRow.props.onPress as () => void)();
  });
  assert.equal(screen.root.root.findAll((n) => n.type === ("Modal" as never)).length, 0);
  assert.deepEqual(pushed, [{ pathname: "/chat/worker", params: { chatId: "c1", id: "w-done" } }]);

  // With nothing attached, the rail goes.
  await act(async () => {
    store.setState({ workers: [], panes: {} });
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

  const agents: { current: (() => void) | null } = { current: null };
  const screen = await mount(el(mod.WorkerLedger, { chatId: "c1", bots: [], bottomOffset: 96, keyboardHeight: 260, maxHeight: 280, openAgentsRef: agents }));
  t.after(screen.unmount);

  await act(async () => {
    agents.current?.();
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
    "@/ui/theme": { useSendColors: () => ({ send: "#7a1f45", onSend: "#ffffff" }) },
    "./MessageEditor": phoneModule("../src/features/chat/MessageEditor", {
      expo: { requireOptionalNativeModule: () => null },
      "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { absoluteFill: {} } },
      "@/ui": { Glass: "Glass", T: "T", Tap: "Tap", useTheme: () => ({ colors: { ink: "#111" } }), useShape: () => ({ wide: false, rail: null, pose: "flat" }) },
    }),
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
    "./split": { drafts: new Map(), keepDraft: () => {}, onLateDraft: () => () => {} },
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
      useDictation: () => ({}),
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
    "./pasteInput": { PasteWrap: (p: { children?: unknown }) => p.children },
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
