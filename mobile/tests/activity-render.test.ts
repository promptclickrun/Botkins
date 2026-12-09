import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { applyParts, useApp } from "../src/state/store";
import * as model from "../src/features/chat/islandModel";
import { mount, phoneModule } from "./render-phone";

const theme = { colors: {}, control: { row: 44 }, type: { footnote: { lineHeight: 16 } }, dark: true };
const ui = { useTheme: () => theme, space: {}, T: "T", Group: "Group", Tap: "Tap", BotAvatar: "Avatar", tint: () => "" };

test("one run changing draws one Activity row and hidden working rows stop pulsing", async (t) => {
  const useVisibility = create(() => ({ shown: true, active: true }));
  let draws = 0;
  const { ActivityList } = phoneModule("../src/features/work/Activity", {
    "react-native": { View: "View" }, "./bits": { RunIcon: "RunIcon" },
    "@/features/chat/navigate": {},
    "@/features/chat/ActivityWidgets": { ShimmerLabel: "Pulse", IconStack: "Icons" },
    "@/features/chat/CrewCard": {}, "@/features/chat/useElapsedClock": {},
    "@/features/chat/workers": { useChildWork: () => undefined },
    "@/state/hooks": {
      useBots: () => [], useChats: () => [], useSettings: () => undefined,
      usePart: (name) => useApp((state) => state.parts[name]),
    },
    "@/state/useAppActive": { useAppActive: (shown) => useVisibility((state) => shown && state.active) },
    "@/ui": { ...ui, Tap: (props) => { draws++; return el("Tap", props); }, useOnShow: () => useVisibility((state) => state.shown) },
  });
  const runs = Array.from({ length: 40 }, (_, i) => ({
    id: String(i), chatId: "chat", time: Date.now(), title: "Run " + i, status: i < 3 ? "Working" : "Completed", stepCount: 1, summary: "1 step",
  }));
  applyParts({ runs });
  const screen = await mount(el(ActivityList));
  t.after(screen.unmount);
  const active = () => screen.root.root.findAllByType("Pulse").filter((node) => node.props.active).length;
  assert.equal(draws, 40);
  assert.equal(active(), 3);
  draws = 0;
  await act(async () => applyParts({ runs: runs.map((row, i) => i === 0 ? { ...row, summary: "2 steps", stepCount: 2 } : row) }));
  t.diagnostic(draws + " Activity rows drawn for one changed run");
  const visibleDraws = draws;
  await act(async () => useVisibility.setState({ shown: false }));
  const hiddenPulses = active();
  const blurDraws = draws - visibleDraws;
  draws = 0;
  for (let step = 3; step <= 102; step++) {
    await act(async () => applyParts({ runs: runs.map((row, i) => i < 3 ? { ...row, summary: step + " steps", stepCount: step } : row) }));
  }
  t.diagnostic(JSON.stringify({ visibleDraws, blurDraws, hiddenPulses, hiddenDraws: draws }));
  assert.equal(visibleDraws, 1);
  assert.equal(hiddenPulses, 0);
  assert.equal(blurDraws, 3, "only working rows need to stop pulsing");
  assert.equal(draws, 0, "progress while covered should not commit Activity rows");
  await act(async () => useVisibility.setState({ shown: true, active: false }));
  assert.equal(active(), 0);
  await act(async () => useVisibility.setState({ active: true }));
  assert.equal(active(), 3);
  assert.equal(screen.root.root.findAllByType("Pulse").filter((node) => node.props.text === "102 steps").length, 3);
});

/** Island.tsx with its native pieces and heavy neighbours stubbed. */
function islandModule(over: Record<string, unknown> = {}) {
  const motion = { duration() { return this; }, easing() { return this; }, reduceMotion() { return this; } };
  return phoneModule("../src/features/chat/Island", {
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 0.5 } },
    "react-native-reanimated": { __esModule: true, default: { View: "AnimatedView" }, Easing: { bezier: () => (t: number) => t }, FadeIn: motion, ReduceMotion: {} },
    "lucide-react-native": { ArrowUpRight: "Arrow", ChevronsDownUp: "Collapse", Clock: "Clock", Hand: "Hand", X: "X" }, "expo-router": {},
    "@/state/chatPrefs": { useChatPrefs: (select) => select({ steps: "show", thinking: "show" }) },
    "@/state/hooks": { useCan: () => true }, "@/state/link": {},
    "@/ui": ui, "@/ui/Shimmer": { Shimmer: "Shimmer" }, "./WorkRows": { stepIcon: () => "Icon" },
    "./workers": { useChatWorkers: () => [] }, "./IslandChip": { IslandChip: "Chip" }, "./RunActivity": { StepDetailBody: "StepDetail" },
    "./request/focus": { focusRequest: () => {} }, "./costMeter": { usd: (v) => "$" + v },
    ...over,
  });
}

test("ten island clock ticks redraw only the clock, never the turn's card or its steps", async (t) => {
  const useTime = create(() => 10_000);
  let headings = 0;
  let recent = 0;
  let clocks = 0;
  const { Island } = islandModule({
    "./useElapsedClock": { useElapsedClock: (on) => useTime((now) => on ? now : 0) },
    "./islandModel": {
      ...model,
      islandClock: (...args) => { clocks++; return model.islandClock(...args); },
      thinkingHeading: (run) => { headings++; return model.thinkingHeading(run); },
      recentSteps: (...args) => { recent++; return model.recentSteps(...args); },
    },
  });
  const steps = Array.from({ length: 3 }, (_, i) => ({ id: "s" + i, name: "read", label: "Read " + i, started: i, finished: i + 1, status: "Done" }));
  const run = { id: "r", time: 1000, status: "Working", steps, reasoning: [{ id: "a", started: 4, text: "**Reading** Some reasoning" }] };
  const item = { kind: "fold", live: true, run };
  const screen = await mount(el(Island, { chatId: "c", group: false, item, inView: true }));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findAllByType("Chip" as never).length, 0, "Open: it starts as the card");
  const mountRecent = recent;
  headings = recent = clocks = 0;
  for (let i = 1; i <= 10; i++) await act(async () => useTime.setState(10_000 + i * 1000, true));
  t.diagnostic(JSON.stringify({ clocks, headings, recent, mountRecent }));
  assert.deepEqual({ clocks, headings, recent, mountRecent }, { clocks: 10, headings: 0, recent: 0, mountRecent: 1 });
});

test("a mounted live chip stops both motion loops offscreen and restarts them on return", async (t) => {
  const loops = new Set<string>();
  const start = (name: string) => () => { loops.add(name); return () => loops.delete(name); };
  const value = { setValue() {}, interpolate: () => 0 };
  const pieces = {
    "react-native": {
      View: "View",
      Animated: {
        View: "NativeAnimated",
        timing: () => ({}),
        loop: () => ({
          start() { loops.add("spinner"); },
          stop() { loops.delete("spinner"); },
        }),
      },
      Easing: { linear: (t: number) => t },
      StyleSheet: {},
      useAnimatedValue: () => value,
    },
    "react-native-svg": { __esModule: true, default: "Svg", Line: "Line", Defs: "Defs", LinearGradient: "Gradient", Stop: "Stop", Rect: "Rect" },
  };
  const motion = { useMotion: (on: boolean) => on, useLoopLedger() {} };
  const shimmer = phoneModule("../src/ui/Shimmer", { ...pieces, "./useMotion": motion, "./shimmerSteps": { startShimmerSteps: start("shimmer") }, "@react-native-masked-view/masked-view": "Mask" });
  const chip = phoneModule("../src/features/chat/IslandChip", {
    ...pieces, "@/ui": ui, "@/ui/useMotion": motion, "@/ui/Shimmer": shimmer, "@/ui/BotAvatar": { useReducedMotion: () => false },
    "lucide-react-native": { Check: "Check" },
    "react-native-reanimated": { __esModule: true, default: { View: "AnimatedView" }, Easing: { bezier: () => undefined }, ReduceMotion: {}, useSharedValue: (value) => ({ value }), useAnimatedStyle: () => ({}), withTiming: (v) => v },
  });
  const { Island } = islandModule({ "./IslandChip": chip, "./useElapsedClock": { useElapsedClock: () => 0 }, "@/state/chatPrefs": { useChatPrefs: (select) => select({ steps: "folded", thinking: "folded" }) } });
  const item = { kind: "fold", live: true, run: { id: "live-chip", time: 0, status: "Working" } };
  const row = (inView: boolean) => el(Island, { chatId: "c", group: false, item, inView });
  const screen = await mount(row(true));
  t.after(screen.unmount);
  const mountedChip = screen.root.root.findByType(chip.IslandChip);
  const label = screen.root.root.findByType(shimmer.Shimmer);
  const layout = { nativeEvent: { layout: { width: 100 } } };
  await act(async () => { for (const view of label.findAllByType("View" as never)) view.props.onLayout?.(layout); });
  assert.deepEqual([...loops].sort(), ["shimmer", "spinner"]);
  await act(async () => screen.root.update(row(false)));
  assert.equal(loops.size, 0);
  assert.equal(screen.root.root.findByType(chip.IslandChip), mountedChip);
  await act(async () => screen.root.update(row(true)));
  assert.deepEqual([...loops].sort(), ["shimmer", "spinner"]);
});

test("a collapsed receipt is the done chip and formats nothing when it scrolls into view", async (t) => {
  let formatted = 0;
  const { Island } = islandModule({
    "@/state/chatPrefs": { useChatPrefs: (select) => select({ steps: "folded", thinking: "folded" }) },
    "./useElapsedClock": {},
    "./islandModel": { ...model, thoughtParts: (text) => { formatted++; return model.thoughtParts(text); } },
  });
  const entries = Array.from({ length: 100 }, (_, i) => ({ kind: "thought", key: String(i), text: "**Thinking** About " + i }));
  const screen = await mount(el(Island, { chatId: "c", group: false, inView: true, item: { kind: "fold", run: { id: "r", time: 0, finished: 48_000 }, line: "Worked 48s", entries } }));
  t.after(screen.unmount);
  const chip = screen.root.root.findByType("Chip" as never);
  assert.deepEqual([chip.props.state, chip.props.label], ["done", "Worked 48s"]);
  assert.equal(formatted, 0);
});

test("an opened receipt is the finished card: the newest 3 steps, each opening its detail only when tapped", async (t) => {
  const { Island } = islandModule({ "./useElapsedClock": { useElapsedClock: () => 0 } });
  const steps = Array.from({ length: 5 }, (_, i) => ({ id: "s" + i, name: "read", label: "Read " + i, started: i * 1000, finished: i * 1000 + 500, status: "Done" }));
  const screen = await mount(el(Island, { chatId: "c", group: false, inView: true, item: { kind: "fold", run: { id: "r", time: 0, finished: 6_000, status: "Completed", steps }, line: "Worked 6s · 5 steps", entries: [] } }));
  t.after(screen.unmount);
  const texts = () => screen.root.root.findAllByType("T" as never).map((node) => [node.props.children].flat().join(""));
  // A finished turn is the one-row chip, whatever Steps and Thinking say; a tap opens the card.
  assert.ok(!texts().includes("Finished in 6s"));
  await act(async () => screen.root.root.findByType("Chip" as never).props.onPress());
  assert.ok(texts().includes("Finished in 6s"));
  assert.ok(texts().includes("5/5"));
  const rows = screen.root.root.findAllByType("Tap" as never).filter((node) => /^Read \d/.test(node.props.accessibilityLabel ?? ""));
  assert.deepEqual(rows.map((row) => row.props.accessibilityLabel), ["Read 4, done", "Read 3, done", "Read 2, done"]);
  assert.equal(screen.root.root.findAllByType("StepDetail" as never).length, 0, "no step detail until one is opened");
  for (const [i, row] of rows.entries()) {
    await act(async () => row.props.onPress());
    assert.equal(screen.root.root.findByType("StepDetail" as never).props.step.id, "s" + (4 - i));
  }
  // The inspector covers the card, not the space under its row, and its X closes it.
  const inspector = screen.root.root.findByProps({ accessibilityViewIsModal: true });
  assert.deepEqual([inspector.props.style.top, inspector.props.style.bottom], [0, 0]);
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Close step details" }).props.onPress());
  assert.equal(screen.root.root.findAllByType("StepDetail" as never).length, 0);
});

test("a stopped or failed receipt is never a green Finished: its chip and card say how it ended, outcome first", async (t) => {
  const { Island } = islandModule({ "./useElapsedClock": { useElapsedClock: () => 0 }, "@/state/chatPrefs": { useChatPrefs: (select) => select({ steps: "folded", thinking: "folded" }) } });
  const steps = [{ id: "s0", name: "read", label: "Read 0", started: 0, finished: 500, status: "Done" }];
  for (const [ending, state, line] of [["stopped", "stopped", "Stopped after 42s · 1 step"], ["timed-out", "stopped", "Timed out after 42s · 1 step"], ["failed", "failed", "Failed after 42s · 1 step"]]) {
    const item = { kind: "fold", run: { id: "r-" + ending, time: 0, finished: 42_000, status: "Stopped", steps }, line, entries: [], ending };
    const screen = await mount(el(Island, { chatId: "c", group: false, inView: true, item }));
    const chip = screen.root.root.findByType("Chip" as never);
    assert.equal(chip.props.state, state, ending);
    assert.ok(chip.props.spoken.startsWith(line.split(" after")[0]), "the outcome is heard first: " + chip.props.spoken);
    await act(async () => chip.props.onPress());
    const texts = screen.root.root.findAllByType("T" as never).map((node) => [node.props.children].flat().join(""));
    assert.ok(!texts.includes("Finished") && !texts.some((text) => text.startsWith("Finished in")), ending + ": " + texts.join("|"));
    assert.ok(texts.includes(line.split(" after")[0]), "the badge says how it ended");
    await screen.unmount();
  }
});

test("an early ending without steps appears only once in the Now row", async (t) => {
  const { IslandReceiptExpanded } = islandModule({ "./useElapsedClock": { useElapsedClock: () => 0 } });
  for (const [ending, line] of [["stopped", "Stopped after 42s"], ["failed", "Failed after 42s"]]) {
    const run = { id: ending, time: 0, finished: 42_000, ending };
    const screen = await mount(el(IslandReceiptExpanded, { chatId: "c", run, line, onClose() {} }));
    t.after(screen.unmount);
    const row = screen.root.root.findByProps({ accessibilityLabel: line });
    assert.deepEqual(row.findAllByType("T" as never).map((node) => node.props.children), [line]);
  }
});

test("a turn whose only activity was an update keeps its receipt, and Log opens the activity view that shows the update", async (t) => {
  const pushed: unknown[] = [];
  const { Island } = islandModule({ "./useElapsedClock": { useElapsedClock: () => 0 }, "expo-router": { router: { push: (to) => pushed.push(to) } } });
  const item = { kind: "fold", run: { id: "r", time: 0, finished: 30_000, status: "Completed" }, line: "Worked 30s", entries: [{ kind: "text", key: "i1", text: "Halfway there" }] };
  const screen = await mount(el(Island, { chatId: "c", group: false, inView: true, item }));
  t.after(screen.unmount);
  await act(async () => screen.root.root.findByType("Chip" as never).props.onPress());
  const log = screen.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityLabel === "Log");
  assert.ok(log, "the finished card has Log");
  await act(async () => log.props.onPress());
  assert.deepEqual(pushed, [{ pathname: "/chat/activity", params: { chatId: "c", runId: "r" } }]);
});

test("a finished turn is the one-row chip with Steps and Thinking Open, and a tap opens it", async (t) => {
  const { Island } = islandModule({ "./useElapsedClock": { useElapsedClock: () => 0 }, "@/state/chatPrefs": { useChatPrefs: (select) => select({ steps: "show", thinking: "show" }) } });
  const steps = [{ id: "s0", name: "read", label: "Read 0", started: 0, finished: 500, status: "Done" }];
  const screen = await mount(el(Island, { chatId: "c9", group: false, inView: true, item: { kind: "fold", run: { id: "r9", time: 0, finished: 6_000, status: "Completed", steps }, line: "Worked 6s · 1 step", entries: [] } }));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findAllByType("Chip" as never).length, 1, "the finished turn is one row");
  assert.equal(screen.root.root.findAllByType("StepDetail" as never).length, 0);
  await act(async () => screen.root.root.findByType("Chip" as never).props.onPress());
  assert.equal(screen.root.root.findAllByType("Chip" as never).length, 0, "a tap opens the card");
});

test("a covered conversation releases its reasoning and the focused sheet can read its own", async (t) => {
  const focus = create(() => true);
  const active = create(() => true);
  const calls: string[] = [];
  const { useWatchedReasoning } = phoneModule("../src/features/chat/useWatchedReasoning", {
    "expo-router": { useIsFocused: () => focus((shown) => shown) },
    "@/state/useAppActive": { useAppActive: (enabled) => active((front) => enabled && front) },
    "@/state/link": { watchReasoning(id) { calls.push("open " + id); return () => calls.push("close " + id); } },
  });
  function Reader({ chat }) { useWatchedReasoning(chat, true); return null; }
  const screen = await mount(el(Reader, { chat: "conversation" }));
  t.after(screen.unmount);
  await act(async () => focus.setState(false, true));
  await act(async () => screen.root.update(el(Reader, { chat: "sheet" })));
  assert.deepEqual(calls, ["open conversation", "close conversation"]);
  await act(async () => focus.setState(true, true));
  await act(async () => active.setState(false, true));
  assert.deepEqual(calls, ["open conversation", "close conversation", "open sheet", "close sheet"]);
});
