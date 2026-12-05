// Leading-edge (swipe right) read/unread toggle tests for Threads (ChatBoard):
// 1. Permission rules and exact flag values (canChat, view-only, routine, archived, no-access).
// 2. Swipe travel damping, trigger threshold, and gesture constants vs DRAG constants.
// 3. Mounted ChatBoard row behavior: swipe trigger, short-swipe snap-back, cancelled swipe,
//    iOS left-edge guard, hold-vs-swipe coexistence, disabled rows, and accessibilityActions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, useRef } from "react";
import { create } from "zustand";
import { DRAG } from "../src/features/home/drag";
import { readToggleForChat, shouldTriggerSwipe, SWIPE_READ, swipeOffset } from "../src/features/chat/readSwipe";
import * as readSwipeMod from "../src/features/chat/readSwipe";
import * as sectionsMod from "../src/features/chat/sections";
import type { ChatSummary } from "../src/link/types";
import { applyParts, useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";

test("readToggleForChat enforces permission, routine, and archived rules", () => {
  // Full chat access toggles both ways.
  assert.deepEqual(readToggleForChat({ unread: true }, { canView: true, canChat: true }), {
    nextUnread: false,
    swipeLabel: "Read",
    actionLabel: "Mark as read",
    menuImage: "envelope.open",
  });
  assert.deepEqual(readToggleForChat({ unread: false }, { canView: true, canChat: true }), {
    nextUnread: true,
    swipeLabel: "Unread",
    actionLabel: "Mark as unread",
    menuImage: "envelope.badge",
  });
  assert.deepEqual(readToggleForChat({}, { canView: false, canChat: true }), {
    nextUnread: true,
    swipeLabel: "Unread",
    actionLabel: "Mark as unread",
    menuImage: "envelope.badge",
  });

  // View-only may only mark an unread chat as read.
  assert.deepEqual(readToggleForChat({ unread: true }, { canView: true, canChat: false }), {
    nextUnread: false,
    swipeLabel: "Read",
    actionLabel: "Mark as read",
    menuImage: "envelope.open",
  });
  assert.equal(readToggleForChat({ unread: false }, { canView: true, canChat: false }), null);
  assert.equal(readToggleForChat({}, { canView: true, canChat: false }), null);

  // No view or chat permission gets no action.
  assert.equal(readToggleForChat({ unread: true }, { canView: false, canChat: false }), null);

  // Archived chats never get the action.
  assert.equal(readToggleForChat({ unread: true, archived: true }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: false, archived: true }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: true, archived: true }, { canView: true, canChat: false }), null);

  // Routine chats never get the action, even when unread.
  const routineSchedules = [{ id: "r1", routine: true, when: "daily 9am" }];
  assert.equal(readToggleForChat({ unread: true, schedules: routineSchedules }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: false, schedules: routineSchedules }, { canView: true, canChat: true }), null);
  assert.equal(readToggleForChat({ unread: true, schedules: routineSchedules }, { canView: true, canChat: false }), null);

  // Ordinary chats with non-routine schedules still toggle normally.
  const reminderSchedules = [{ id: "s1", routine: false, when: "tomorrow" }];
  assert.equal(readToggleForChat({ unread: true, schedules: reminderSchedules }, { canView: true, canChat: true })?.nextUnread, false);
});

test("swipeOffset and shouldTriggerSwipe enforce leading-only damped travel and threshold", () => {
  // Negative / leftward travel never shifts the row (no trailing swipe).
  assert.equal(swipeOffset(-50), 0);
  assert.equal(swipeOffset(0), 0);

  // Travel up to TRIGGER_X tracks 1:1.
  assert.equal(swipeOffset(24), 24);
  assert.equal(swipeOffset(SWIPE_READ.TRIGGER_X), SWIPE_READ.TRIGGER_X);

  // Travel past TRIGGER_X dampens monotonically and never exceeds MAX_X.
  const slightlyPast = swipeOffset(SWIPE_READ.TRIGGER_X + 20);
  const farPast = swipeOffset(SWIPE_READ.TRIGGER_X + 200);
  assert.ok(slightlyPast > SWIPE_READ.TRIGGER_X && slightlyPast < SWIPE_READ.MAX_X);
  assert.ok(farPast > slightlyPast && farPast < SWIPE_READ.MAX_X);

  // Trigger threshold boundary.
  assert.equal(shouldTriggerSwipe(SWIPE_READ.TRIGGER_X - 1), false);
  assert.equal(shouldTriggerSwipe(SWIPE_READ.TRIGGER_X), true);
  assert.equal(shouldTriggerSwipe(SWIPE_READ.TRIGGER_X + 30), true);

  // Gesture geometry invariants relative to hold-then-move drag.
  assert.ok(SWIPE_READ.ACTIVATE_X > DRAG.SWIPE_SLOP, "swipe activates past drag's quick-move fail slop");
  assert.ok(SWIPE_READ.FAIL_LEFT_X < 0, "leftward drag fails immediately");
  assert.ok(SWIPE_READ.FAIL_Y > 0, "vertical drag yields to list scroll");
  assert.ok(SWIPE_READ.EDGE_GUARD > 0, "left screen edge stays free for iOS back-swipe");
});

type PanConfig = {
  enabled?: boolean;
  manualActivation?: boolean;
  activeOffsetX?: number | [number, number];
  failOffsetX?: number | [number, number];
  failOffsetY?: number | [number, number];
  onTouchesDown?: (event: { handlerTag: number; allTouches: { absoluteX: number; absoluteY: number }[] }) => void;
  onTouchesMove?: (event: { handlerTag: number; allTouches: { absoluteX: number; absoluteY: number }[] }) => void;
  onActivate?: (event: { absoluteY: number }) => void;
  onUpdate?: (event: { translationX: number; absoluteY: number }) => void;
  onDeactivate?: (event: { translationX: number; canceled: boolean }) => void;
  onFinalize?: () => void;
};

function setupBoard({
  chats,
  archived = [],
  canView = true,
  canChat = true,
  sections = [{ id: "s1", name: "Work" }],
}: {
  chats: ChatSummary[];
  archived?: ChatSummary[];
  canView?: boolean;
  canChat?: boolean;
  sections?: { id: string; name: string }[];
}) {
  const useChatSplit = create(() => ({ active: false, id: null as string | null, taps: 0, pushed: null as string | null }));
  const flagCalls: { id: string; flags: Record<string, unknown> }[] = [];
  const failedTags: number[] = [];
  const activatedTags: number[] = [];
  const panConfigs: PanConfig[] = [];
  let hapticsSelected = 0;

  applyParts({
    bots: [{ id: "b1", name: "Glory", role: "Coder" }],
    chats,
    chatSections: sections,
    meta: { capabilities: ["chat-sections-v1"], you: { kind: "owner" } },
    live: { active: [], streams: {}, thinking: {}, requests: [], queued: {} },
    settings: {},
  });

  const reanimated = {
    __esModule: true,
    default: { View: "AnimatedView", ScrollView: "AnimatedScrollView" },
    useSharedValue: (v: unknown) => useRef({ value: v }).current,
    useAnimatedStyle: (fn: () => unknown) => fn(),
    useFrameCallback: () => ({ setActive() {} }),
    withSpring: (v: unknown) => v,
    withTiming: (v: unknown) => v,
    scrollTo: () => {},
  };

  const ui = {
    Badge: "Badge",
    BotAvatar: "BotAvatar",
    Dot: "Dot",
    HoldMenu: (p: Record<string, unknown>) => el("HoldMenu", p, p.children as never),
    T: (p: Record<string, unknown>) => el("T", p, p.children as never),
    Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
    haptic: {
      tap() {},
      select() { hapticsSelected++; },
    },
    radius: { md: 12, lg: 16, pill: 999 },
    space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 28, huge: 40 },
    useTextPrompt: () => ({ ask() {}, node: null }),
    useTheme: () => ({
      colors: {
        canvas: "#fff", surface: "#f5f5f5", sunken: "#eee", raised: "#fff",
        ink: "#000", ink2: "#222", muted: "#666", faint: "#999", line: "#ddd",
        accent: "#923F26", onAccent: "#fff", shadow: "#000",
      },
      dark: false,
    }),
  };

  const iconProxy = new Proxy({}, { get: (_, k) => String(k) });
  const ChatBoardMod = phoneModule("../src/features/chat/ChatBoard", {
    "@react-native-menu/menu": { MenuView: (p: { children?: unknown }) => el("MenuView", null, p.children as never) },
    "expo-router": { router: { push() {} } },
    "lucide-react-native": iconProxy,
    "react-native": { Alert: { alert() {} }, View: "View" },
    "react-native-gesture-handler": {
      GestureDetector: (p: { gesture?: unknown; children?: unknown }) => el("GestureDetector", { gesture: p.gesture }, p.children as never),
      GestureStateManager: {
        fail: (tag: number) => { failedTags.push(tag); },
        activate: (tag: number) => { activatedTags.push(tag); },
      },
      useCompetingGestures: (...gestures: unknown[]) => ({ kind: "competing", gestures }),
      usePanGesture: (config: PanConfig) => {
        panConfigs.push(config);
        return { kind: "pan", config };
      },
    },
    "react-native-reanimated": reanimated,
    "react-native-worklets": {
      scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => { fn(...args); },
    },
    "@/features/home/drag": { DRAG },
    "@/state/hooks": {
      activityLabel: () => "",
      useCan: (_scope: string, action: string) => (action === "view" ? canView : canChat),
      useCapability: () => false,
      useChatActivity: () => "idle",
      usePart: (k: string) => useApp((s) => s.parts[k as keyof typeof s.parts]),
    },
    "@/state/link": {
      api: {
        setChatFlags: async (id: string, flags: Record<string, unknown>) => {
          flagCalls.push({ id, flags });
        },
      },
      attempt: async (p: Promise<unknown>) => p,
    },
    "@/state/store": { useApp },
    "@/state/time": { ago: () => "1m" },
    "./split": { openFromList: () => {}, useChatSplit },
    "./workers": { ThreadWorkers: "ThreadWorkers", useChildWork: () => undefined },
    "@/ui": ui,
    "./bits": { GroupFace: "GroupFace", plainPreview: (text: string) => text },
    "./people": { myPlace: () => "manages", myself: () => ({ kind: "owner" }) },
    "./readSwipe": readSwipeMod,
    "./sectionMenus": { moveToSection: () => ({ id: "s", title: "Move" }), runSectionAction: () => {}, runSectionChoice: () => false, sectionActions: () => [] },
    "./sections": sectionsMod,
    "./titleActions": { regenerateTitle: () => {}, regenerateTitleAction: { id: "regen", title: "Regen" } },
    "./exportActions": { canExport: () => false, exportA11yActions: () => [], exportChat: async () => {}, exportFormatOf: () => null, exportMenuAction: () => ({ id: "export", title: "Export" }) },
  });

  const botsMap = new Map([["b1", { id: "b1", name: "Glory", role: "Coder" }]]);
  const scroll = { ref: { current: null }, offset: { value: 0 }, height: { value: 800 }, content: { value: 800 }, top: { value: 0 } };
  const element = el(ChatBoardMod.ChatBoard, {
    chats,
    archived,
    sections,
    bots: botsMap,
    searching: false,
    scroll,
    onDragging: () => {},
    flat: true,
  });

  return {
    element,
    flagCalls,
    failedTags,
    activatedTags,
    panConfigs,
    getHapticsSelected: () => hapticsSelected,
  };
}

function makeChat(overrides: Partial<ChatSummary> & { id: string }): ChatSummary {
  return {
    botId: "b1",
    title: "Chat " + overrides.id,
    time: 1_700_000_000_000,
    count: 3,
    ...overrides,
  };
}

test("ChatBoard leading swipe triggers read/unread toggle, snaps back on short/cancelled swipe, and wires a11y action", async (t) => {
  const unreadChat = makeChat({ id: "c-unread", title: "Unread Thread", unread: true, time: 1_700_000_002_000 });
  const readChat = makeChat({ id: "c-read", title: "Read Thread", unread: false, time: 1_700_000_001_000 });
  const ctx = setupBoard({ chats: [unreadChat, readChat] });

  const screen = await mount(ctx.element);
  t.after(screen.unmount);

  // Each row registers [dragPan, swipePan] via useCompetingGestures.
  const swipePans = ctx.panConfigs.filter((c) => !c.manualActivation);
  assert.equal(swipePans.length, 2);

  const [unreadSwipe, readSwipe] = swipePans;
  assert.equal(unreadSwipe!.enabled, true);
  assert.equal(unreadSwipe!.activeOffsetX, SWIPE_READ.ACTIVATE_X);
  assert.equal(unreadSwipe!.failOffsetX, SWIPE_READ.FAIL_LEFT_X);
  assert.deepEqual(unreadSwipe!.failOffsetY, [-SWIPE_READ.FAIL_Y, SWIPE_READ.FAIL_Y]);

  // Short swipe below TRIGGER_X does not fire setChatFlags or haptics.
  await act(async () => {
    unreadSwipe!.onTouchesDown?.({ handlerTag: 10, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
    unreadSwipe!.onActivate?.({ absoluteY: 120 });
    unreadSwipe!.onUpdate?.({ translationX: SWIPE_READ.TRIGGER_X - 10, absoluteY: 120 });
    unreadSwipe!.onDeactivate?.({ translationX: SWIPE_READ.TRIGGER_X - 10, canceled: false });
    unreadSwipe!.onFinalize?.();
  });
  assert.equal(ctx.flagCalls.length, 0);
  assert.equal(ctx.getHapticsSelected(), 0);

  // Cancelled swipe past TRIGGER_X does not fire setChatFlags.
  await act(async () => {
    unreadSwipe!.onTouchesDown?.({ handlerTag: 11, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
    unreadSwipe!.onActivate?.({ absoluteY: 120 });
    unreadSwipe!.onUpdate?.({ translationX: SWIPE_READ.TRIGGER_X + 10, absoluteY: 120 });
    unreadSwipe!.onDeactivate?.({ translationX: SWIPE_READ.TRIGGER_X + 10, canceled: true });
    unreadSwipe!.onFinalize?.();
  });
  assert.equal(ctx.flagCalls.length, 0);
  assert.equal(ctx.getHapticsSelected(), 1);

  // Full swipe past TRIGGER_X on unread chat marks it read.
  await act(async () => {
    unreadSwipe!.onTouchesDown?.({ handlerTag: 12, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
    unreadSwipe!.onActivate?.({ absoluteY: 120 });
    unreadSwipe!.onUpdate?.({ translationX: SWIPE_READ.TRIGGER_X + 12, absoluteY: 120 });
    unreadSwipe!.onDeactivate?.({ translationX: SWIPE_READ.TRIGGER_X + 12, canceled: false });
    unreadSwipe!.onFinalize?.();
  });
  assert.deepEqual(ctx.flagCalls, [{ id: "c-unread", flags: { unread: false } }]);
  assert.equal(ctx.getHapticsSelected(), 2);

  // Full swipe past TRIGGER_X on read chat marks it unread.
  await act(async () => {
    readSwipe!.onTouchesDown?.({ handlerTag: 13, allTouches: [{ absoluteX: 80, absoluteY: 200 }] });
    readSwipe!.onActivate?.({ absoluteY: 200 });
    readSwipe!.onUpdate?.({ translationX: SWIPE_READ.TRIGGER_X + 4, absoluteY: 200 });
    readSwipe!.onDeactivate?.({ translationX: SWIPE_READ.TRIGGER_X + 4, canceled: false });
    readSwipe!.onFinalize?.();
  });
  assert.deepEqual(ctx.flagCalls[1], { id: "c-read", flags: { unread: true } });

  // Matching accessibilityActions ("Mark as read" / "Mark as unread") exist on Tap and invoke setChatFlags.
  const taps = screen.root.root.findAllByType("Tap" as never);
  const unreadTap = taps.find((n) => String(n.props.accessibilityLabel).startsWith("Unread Thread"));
  const readTap = taps.find((n) => String(n.props.accessibilityLabel).startsWith("Read Thread"));
  assert.ok(unreadTap && readTap);
  assert.deepEqual(
    (unreadTap.props.accessibilityActions as { name: string; label: string }[]).find((a) => a.name === "unread"),
    { name: "unread", label: "Mark as read" },
  );
  assert.deepEqual(
    (readTap.props.accessibilityActions as { name: string; label: string }[]).find((a) => a.name === "unread"),
    { name: "unread", label: "Mark as unread" },
  );

  await act(async () => {
    unreadTap.props.onAccessibilityAction({ nativeEvent: { actionName: "unread" } });
    readTap.props.onAccessibilityAction({ nativeEvent: { actionName: "unread" } });
  });
  assert.deepEqual(ctx.flagCalls.slice(2), [
    { id: "c-unread", flags: { unread: false } },
    { id: "c-read", flags: { unread: true } },
  ]);
});

test("ChatBoard swipe yields to iOS left-edge back-swipe and hold-then-move drag, but stays alive once active", async (t) => {
  const origNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  t.after(() => { Date.now = origNow; });

  const chat = makeChat({ id: "c1", unread: true });
  const ctx = setupBoard({ chats: [chat] });
  const screen = await mount(ctx.element);
  t.after(screen.unmount);

  const swipePan = ctx.panConfigs.find((c) => !c.manualActivation)!;

  // Touch inside the left edge guard fails swipePan immediately for iOS interactive pop.
  swipePan.onTouchesDown?.({ handlerTag: 101, allTouches: [{ absoluteX: SWIPE_READ.EDGE_GUARD - 4, absoluteY: 120 }] });
  assert.deepEqual(ctx.failedTags, [101]);

  // Holding for DRAG.HOLD_MS before swipe activates fails swipePan so dragPan owns the movement.
  now = 20_000;
  swipePan.onTouchesDown?.({ handlerTag: 102, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
  now = 20_000 + DRAG.HOLD_MS;
  swipePan.onTouchesMove?.({ handlerTag: 102, allTouches: [{ absoluteX: 89, absoluteY: 120 }] });
  assert.deepEqual(ctx.failedTags, [101, 102]);

  // Once swipePan activates before DRAG.HOLD_MS, holding/dragging past DRAG.HOLD_MS does NOT fail it.
  now = 30_000;
  swipePan.onTouchesDown?.({ handlerTag: 103, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
  now = 30_050;
  swipePan.onActivate?.({ absoluteY: 120 });
  now = 30_000 + DRAG.HOLD_MS + 250;
  swipePan.onTouchesMove?.({ handlerTag: 103, allTouches: [{ absoluteX: 170, absoluteY: 120 }] });
  assert.deepEqual(ctx.failedTags, [101, 102], "active swipe must not fail after DRAG.HOLD_MS");
});

test("ChatBoard disables swipe and a11y unread action for routine, archived, and view-only read chats", async (t) => {
  const viewUnread = makeChat({ id: "c-view-unread", title: "View Unread", unread: true, time: 1_700_000_004_000 });
  const viewRead = makeChat({ id: "c-view-read", title: "View Read", unread: false, time: 1_700_000_003_000 });
  const routine = makeChat({
    id: "c-routine",
    title: "Morning Routine",
    unread: true,
    schedules: [{ id: "r1", routine: true, when: "daily 8am" }],
    time: 1_700_000_002_000,
  });
  const archived = makeChat({ id: "c-archived", title: "Old Chat", unread: true, archived: true, time: 1_700_000_001_000 });

  const ctx = setupBoard({
    chats: [viewUnread, viewRead, routine],
    archived: [archived],
    canView: true,
    canChat: false,
  });
  const screen = await mount(ctx.element);
  t.after(screen.unmount);

  // Only the unread non-routine, non-archived chat gets swipeEnabled = true.
  const swipePans = ctx.panConfigs.filter((c) => !c.manualActivation);
  assert.deepEqual(
    swipePans.map((p) => p.enabled),
    [true, false, false, false],
  );

  // Only the view-only unread chat exposes the "unread" accessibilityAction ("Mark as read").
  const taps = screen.root.root.findAllByType("Tap" as never);
  const byTitle = (prefix: string) => taps.find((n) => String(n.props.accessibilityLabel).startsWith(prefix))!;
  assert.deepEqual(
    (byTitle("View Unread").props.accessibilityActions as { name: string; label: string }[]).find((a) => a.name === "unread"),
    { name: "unread", label: "Mark as read" },
  );
  assert.equal(
    (byTitle("View Read").props.accessibilityActions as { name: string; label: string }[] | undefined)?.find((a) => a.name === "unread"),
    undefined,
  );
  assert.equal(
    (byTitle("Morning Routine").props.accessibilityActions as { name: string; label: string }[] | undefined)?.find((a) => a.name === "unread"),
    undefined,
  );
  assert.equal(
    (byTitle("Old Chat").props.accessibilityActions as { name: string; label: string }[] | undefined)?.find((a) => a.name === "unread"),
    undefined,
  );

  // Swiping the view-only unread chat sends unread: false.
  await act(async () => {
    swipePans[0]!.onTouchesDown?.({ handlerTag: 201, allTouches: [{ absoluteX: 80, absoluteY: 120 }] });
    swipePans[0]!.onActivate?.({ absoluteY: 120 });
    swipePans[0]!.onUpdate?.({ translationX: SWIPE_READ.TRIGGER_X + 5, absoluteY: 120 });
    swipePans[0]!.onDeactivate?.({ translationX: SWIPE_READ.TRIGGER_X + 5, canceled: false });
    swipePans[0]!.onFinalize?.();
  });
  assert.deepEqual(ctx.flagCalls, [{ id: "c-view-unread", flags: { unread: false } }]);
});
