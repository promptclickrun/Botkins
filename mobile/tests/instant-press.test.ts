// Instant press feedback & LoadingGrid tests:
// 1. Profiler benchmark with 300 chats: pressing a filter chip commits the chip's selected state
//    in an urgent render without drawing a row of the list; the list's own commit follows, and
//    draws a screenful at most (it is a windowed list: tests/threads-list.test.ts).
// 2. LoadingGrid delay test: hidden below 120ms, visible after 120ms, accessible region "Loading"
//    with inner animation hidden from accessibility.
// 3. Tab isolation: background store updates do not re-render a hidden tab's body.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, Profiler } from "react";
import { create } from "zustand";
import { applyParts, useApp } from "../src/state/store";
import * as workOverview from "../src/features/work/overview";
import { LIST_WINDOW } from "./legend-list-stub";
import { mount, phoneModule } from "./render-phone";
import { IDLE_LIVE, manyChats, threadsScreen, TWELVE_BOTS, TWO_SECTIONS } from "./threads-screen";

test("LoadingGrid stays hidden below 120ms and renders after 120ms with accessible Loading region", async (t) => {
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    scheduled.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    scheduled.delete(id as unknown as number);
  }) as typeof clearTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  let animatedStarted = 0;
  let animatedCancelled = 0;
  const { LoadingGrid, LOADING_GRID_DELAY_MS } = phoneModule("../src/ui/LoadingGrid", {
    "../../assets/cove/beacon-day.jpg": 1,
    "../../assets/cove/beacon-night.jpg": 2,
    "react-native": {
      Image: "Image",
      AccessibilityInfo: {
        addEventListener: () => ({ remove() {} }),
        isReduceMotionEnabled: () => Promise.resolve(false),
      },
      View: "View",
    },
    "react-native-reanimated": {
      __esModule: true,
      default: { View: "AnimatedView" },
      Easing: { linear: "linear" },
      cancelAnimation: () => { animatedCancelled++; },
      useAnimatedStyle: (fn: () => unknown) => fn(),
      useSharedValue: (v: unknown) => ({ value: v }),
      withRepeat: (v: unknown) => { animatedStarted++; return v; },
      withTiming: (v: unknown) => v,
    },
    "@/state/prefs": { usePrefs: (sel: (p: { backdrop: string }) => unknown) => sel({ backdrop: "clean" }) },
    "./useMotion": { useMotion: (enabled = true) => enabled, useLoopLedger: () => {} },
    "./theme": {
      tint: (color: string) => color,
      useTheme: () => ({ colors: { ink: "#111", accent: "#923F26" }, dark: false }),
    },
  });

  assert.equal(LOADING_GRID_DELAY_MS, 120);
  const screen = await mount(el(LoadingGrid, null));
  t.after(screen.unmount);

  // Before 120ms: nothing is rendered, and the timer is scheduled for 120ms.
  assert.equal(screen.root.toJSON(), null, "LoadingGrid must not flash before 120ms");
  assert.equal(scheduled.size, 1);
  const [[timerId, entry]] = [...scheduled.entries()];
  assert.equal(entry.ms, 120);

  // Fire the 120ms timer.
  await act(async () => {
    scheduled.delete(timerId);
    entry.fn();
  });

  const regions = screen.root.root.findAll(
    (node) => node.type === ("View" as never) && node.props.accessibilityLabel === "Loading",
  );
  assert.equal(regions.length, 1, "outer region is labeled Loading");
  assert.equal(regions[0]!.props.accessible, true);
  assert.equal(regions[0]!.props.accessibilityRole, "progressbar");

  const hiddenWrappers = screen.root.root.findAll(
    (node) => node.type === ("View" as never) && node.props.accessibilityElementsHidden === true,
  );
  assert.equal(hiddenWrappers.length, 1, "inner grid animation is hidden from accessibility");
  assert.equal(hiddenWrappers[0]!.props.importantForAccessibility, "no-hide-descendants");

  assert.equal(screen.root.root.findByType("Image" as never).props.source, 1);
  assert.equal(screen.root.root.findAllByType("AnimatedView" as never).length, 2, "beam and orbit");
  assert.ok(animatedStarted >= 1, "Reanimated loop started");

  await screen.unmount();
  assert.ok(animatedCancelled >= 1, "Reanimated animation cancelled on unmount");
});

test("ChatList chip press with 300 chats commits chip selection before the list's rows", async (t) => {
  const ctx = threadsScreen({ chats: manyChats(300), bots: TWELVE_BOTS, sections: TWO_SECTIONS, live: { ...IDLE_LIVE, active: ["c0", "c1"], streams: {}, intents: {} } });
  type Commit = { phase: string; actualDuration: number; picked: string | null; rowDraws: number };
  const commits: Commit[] = [];
  const view = await ctx.show((screen) =>
    el(Profiler, { id: "ChatList", onRender: (_id: string, phase: string, actualDuration: number) => void commits.push({ phase, actualDuration, picked: ctx.pickedChip(), rowDraws: ctx.rowRenders.length }) }, screen),
  );
  t.after(view.unmount);

  // Switch across the filters and assert each press splits into an urgent chip commit (no row
  // drawn) followed by the list's commit. Custom sections take the same path as the built-in chips.
  // The list is windowed, so the second commit draws a screenful at most and nothing stands in for
  // it meanwhile (the placeholder rows and the hidden stale list went with the batch-mounted list).
  const firstCommitTimes: number[] = [];
  const scenarios = [
    { label: "Unread", expectedValue: "unread" },
    { label: "All", expectedValue: "all" },
    { label: "Running", expectedValue: "running" },
    { label: "Personal", expectedValue: "section:s2" },
  ];
  for (let i = 0; i < 8; i++) {
    const { label, expectedValue } = scenarios[i % scenarios.length]!;
    commits.length = 0;
    ctx.rowRenders.length = 0;
    const before = ctx.list.props!.data;
    await view.pressChip(label);
    assert.ok(commits.length >= 2, `expected urgent + deferred commits for ${label}, got ${commits.length}`);
    const urgent = commits[0]!;
    assert.equal(urgent.picked, expectedValue, "chip selected state updates in the urgent first commit");
    assert.equal(urgent.rowDraws, 0, "urgent first commit must NOT draw a row of the list");
    assert.notEqual(ctx.list.props!.data, before, "a later commit gives the list the new filter's chats");
    assert.ok(ctx.rowRenders.length <= LIST_WINDOW, `the list's commit draws a screenful at most, got ${ctx.rowRenders.length}`);
    if (i > 0) firstCommitTimes.push(urgent.actualDuration);
  }
  assert.equal(view.root().findAllByType("Skeleton" as never).length, 0);
  const avg = firstCommitTimes.reduce((a, b) => a + b, 0) / firstCommitTimes.length;
  t.diagnostic(`AFTER 300-chat chip press urgent commit avg=${avg.toFixed(2)}ms (${firstCommitTimes.map((v) => v.toFixed(2)).join(", ")})`);
});

test("hidden Work tab does not re-render its body when chats change on another tab", async (t) => {
  const useVisible = create(() => true);
  const now = Date.now();
  const bots = Array.from({ length: 4 }, (_, i) => ({ id: "b" + i, name: "Bot " + i, role: "Helper" }));
  const chats = Array.from({ length: 20 }, (_, i) => ({
    id: "c" + i, botId: "b" + (i % 4), title: "Chat " + i, time: now - i * 1000, count: 1,
    last: { role: "assistant", text: "Hi " + i },
  }));
  const tasks = Array.from({ length: 6 }, (_, i) => ({
    id: "t" + i, title: "Task " + i, status: "working", botId: "b0", createdAt: now, updatedAt: now,
  }));
  applyParts({
    bots, chats, tasks, projects: [],
    meta: { capabilities: [], you: { kind: "owner" } },
    live: { active: [], streams: {}, thinking: {}, requests: [], queued: {} },
    settings: {},
  });

  const { useFrozenWhenHidden } = phoneModule("../src/ui/useTabReady", {
    "./useOnShow": { useOnShow: () => useVisible((v) => v) },
  });

  let taskRowDraws = 0;
  const iconProxy = new Proxy({}, { get: (_, k) => String(k) });
  const WorkMod = phoneModule("../src/features/work/Work", {
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": {} }),
    "expo-router": { router: { push() {} } },
    "@react-native-menu/menu": { MenuView: (p: { children?: unknown }) => el("MenuView", null, p.children as never) },
    "lucide-react-native": iconProxy,
    "react-native": { Alert: { alert() {} }, ScrollView: "ScrollView", Switch: "Switch", View: "View" },
    "@/features/chat/navigate": { openChat: () => {} },
    "@/features/projects/colors": { projectColor: () => "#888" },
    "@/state/hooks": {
      useBots: () => useApp((s) => s.parts.bots ?? []),
      useCan: () => true,
      useChats: () => useApp((s) => s.parts.chats ?? []),
      useMember: () => false,
      usePart: (k: string) => useApp((s) => s.parts[k as keyof typeof s.parts]),
      useReady: () => useApp((s) => s.synced || s.hydrated),
      useRoutines: () => [],
      useWorkflowRuns: () => [],
      useWorkflows: () => [],
    },
    "@/state/link": { api: {}, attempt: async () => {} },
    "@/state/prefs": { usePrefs: (sel: (p: { backdrop: string }) => unknown) => sel({ backdrop: "clean" }) },
    "@/state/store": { useApp },
    "@/state/time": { ago: () => "1m", clockTime: () => "9:00", upcoming: () => "soon" },
    "@/ui": {
      BotAvatar: "BotAvatar", Button: "Button", Chip: "Chip", Dot: "Dot", EmptyState: "EmptyState",
      Glass: "Glass", Group: "Group", HoldMenu: (p: { children?: unknown }) => el("HoldMenu", null, p.children as never),
      IconButton: "IconButton", IconTile: "IconTile", Label: "Label", Loading: "Loading",
      LoadingGrid: "LoadingGrid", Mascot: "Mascot", Skeleton: "Skeleton", Page: (p: { children?: unknown }) => el("Page", null, p.children as never),
      Row: "Row", T: "T", Tap: "Tap",
      haptic: { select() {} }, radius: { md: 12, lg: 16 },
      space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
      switchColors: () => ({}), tint: () => "transparent",
      useFrozenWhenHidden,
      useTabReady: () => true,
      useTheme: () => ({ colors: { accent: "#000", onAccent: "#fff", faint: "#999", muted: "#666", sunken: "#eee", surface: "#fff", warning: "#a60" }, dark: false }),
    },
    "./bits": {
      isFinished: () => false, routineName: () => "R", routineSubtitle: () => "",
      SplitRow: (p: Record<string, unknown>) => { taskRowDraws++; return el("SplitRow", p); },
      taskSubtitle: () => "sub",
    },
    "./notifyTargets": { buildNotifyTargetView: () => null },
    "./cron": { cronLabel: () => "", scheduleLabel: () => "" },
    "./overview": workOverview,
  });

  const screen = await mount(el(WorkMod.default));
  t.after(screen.unmount);
  assert.ok(taskRowDraws > 0, "Work renders its tasks when visible");

  // Switch away from Work tab.
  await act(async () => useVisible.setState(false, true));
  taskRowDraws = 0;

  // Update a chat on another tab (Chats): Work's body must stay frozen.
  await act(async () => {
    applyParts({ chats: chats.map((c, i) => (i === 0 ? { ...c, unread: true, time: now + 5000 } : c)) });
  });
  assert.equal(taskRowDraws, 0, "hidden Work tab must not re-render when chats update");
});
