// Mounted gesture tests proving EDGE_SWIPE_ZONE beats custom pans (SwipeActionRow, Slider,
// ThinkingSlider, LiquidSlider, IPadThreadsDrawer, Canvas) while interior touches
// still activate custom pans, vertical scrolls fail horizontal pans, and EdgeSwipeHost/Drawer
// handle leading, trailing, forward, RTL, cancel-midway, and Android interior-only rules.
import assert from "node:assert/strict";
import { transformFileSync } from "@babel/core";
import Module, { createRequire } from "node:module";
import { act, createElement as el, useState } from "react";
import test from "node:test";
import { createBackRegistry } from "../src/ui/backPriority";
import {
  androidInnerBandHitSlop,
  EDGE_SWIPE,
  EDGE_SWIPE_ZONE,
  edgeSafeHitSlop,
  edgeStripHitSlop,
  isInAndroidInnerBand,
} from "../src/ui/edgeSwipe";
import { initialForwardHistoryState, reduceForwardHistory, snapshotFromRootState } from "../src/state/forwardHistoryLogic";
import { mount, phoneModule } from "./render-phone";

const load = createRequire(__filename);

/** Compiles a mobile module for a specific target platform ("ios" | "android") as Metro does. */
function phoneModuleForPlatform(path: string, platform: "ios" | "android", imports: Record<string, unknown>) {
  const file = load.resolve(path);
  const { code } = transformFileSync(file, {
    babelrc: false,
    configFile: false,
    presets: [load.resolve("babel-preset-expo")],
    caller: { name: "metro", platform, engine: "hermes", supportsReactCompiler: true, isDev: false },
  })!;
  const fromFile = createRequire(file);
  const mod = new Module(file);
  mod.filename = file;
  mod.require = (name) => (Object.hasOwn(imports, name) ? imports[name] : fromFile(name));
  mod._compile(code, file);
  return mod.exports;
}

type PanConfig = {
  enabled?: boolean;
  hitSlop?: Record<string, number>;
  activeOffsetX?: number | [number, number];
  failOffsetX?: number | [number, number];
  activeOffsetY?: number | [number, number];
  failOffsetY?: number | [number, number];
  onTouchesDown?: (e: { handlerTag: number; allTouches: { absoluteX: number; absoluteY: number }[] }) => void;
  onBegin?: (e: { absoluteX: number; absoluteY: number; x: number; y: number }) => void;
  onActivate?: (e: { x: number; y: number; translationX?: number; translationY?: number }) => void;
  onUpdate?: (e: { x: number; y: number; translationX: number; translationY: number; velocityX: number; velocityY: number }) => void;
  onDeactivate?: (e: { canceled?: boolean; translationX: number; translationY: number; velocityX: number; velocityY: number }) => void;
  onFinalize?: (e: { canceled?: boolean }) => void;
};

function makeGestureHarness() {
  const pans: PanConfig[] = [];
  const failedTags: number[] = [];
  const activatedTags: number[] = [];
  const gestureHandler = {
    GestureDetector: ({ children }: { children?: unknown }) => el("GestureDetector", null, children as never),
    GestureStateManager: {
      fail: (tag: number) => failedTags.push(tag),
      activate: (tag: number) => activatedTags.push(tag),
    },
    usePanGesture: (cfg: PanConfig) => {
      pans.push(cfg);
      return cfg;
    },
    useTapGesture: (cfg: unknown) => cfg,
    usePinchGesture: (cfg: unknown) => cfg,
    useCompetingGestures: (...gs: unknown[]) => gs,
    useSimultaneousGestures: (...gs: unknown[]) => gs,
  };
  const reanimated = {
    __esModule: true,
    default: { View: (p: Record<string, unknown>) => el("AnimatedView", p, p.children as never) },
    Easing: { out: (fn: unknown) => fn, cubic: (t: number) => t, quad: (t: number) => t, inOut: (fn: unknown) => fn, ease: (t: number) => t },
    cancelAnimation: () => {},
    useAnimatedStyle: (fn: () => unknown) => {
      try {
        return fn();
      } catch {
        return {};
      }
    },
    useReducedMotion: () => false,
    useSharedValue: (v: unknown) => ({ value: v }),
    withDelay: (_ms: number, v: unknown) => v,
    withRepeat: (v: unknown) => v,
    withSpring: (v: unknown) => v,
    withTiming: (v: unknown, _cfg?: unknown, cb?: (done: boolean) => void) => {
      cb?.(true);
      return v;
    },
  };
  const worklets = {
    scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  };
  return { pans, failedTags, activatedTags, gestureHandler, reanimated, worklets };
}

function makeRN(opts: { width?: number; height?: number; os?: "ios" | "android"; rtl?: boolean } = {}) {
  const width = opts.width ?? 390;
  const height = opts.height ?? 844;
  return {
    I18nManager: { isRTL: Boolean(opts.rtl) },
    Platform: { OS: opts.os ?? "ios", select: (m: Record<string, unknown>) => m[opts.os ?? "ios"] ?? m.default },
    Pressable: (p: Record<string, unknown>) => el("Pressable", p, p.children as never),
    ScrollView: (p: Record<string, unknown>) => el("ScrollView", p, p.children as never),
    StyleSheet: { hairlineWidth: 0.5, absoluteFill: {}, create: <T,>(s: T) => s },
    View: (p: Record<string, unknown>) => el("View", p, p.children as never),
    useWindowDimensions: () => ({ width, height }),
  };
}

const COLORS = {
  canvas: "#fff",
  surface: "#f5f5f5",
  ink: "#111",
  muted: "#666",
  line: "#ddd",
  accent: "#007aff",
  onAccent: "#fff",
  danger: "#d00",
  ok: "#0a0",
  warn: "#c80",
};

test("SwipeActionRow rejects touches inside both 20pt edge zones and activates on interior trailing swipe", async () => {
  const h = makeGestureHarness();
  const rn = makeRN({ width: 390, rtl: false });
  const reveals: boolean[] = [];

  const mod = phoneModule("../src/features/profile/SwipeActionRow", {
    "react-native": rn,
    "react-native-gesture-handler": h.gestureHandler,
    "react-native-reanimated": h.reanimated,
    "react-native-worklets": h.worklets,
    "@/state/prefs": { usePrefs: () => false },
    "@/ui": {
      EDGE_SWIPE,
      EDGE_SWIPE_ZONE,
      edgeSafeHitSlop,
      HoldMenu: (p: Record<string, unknown>) => el("HoldMenu", p, p.children as never),
      isInEdgeZone: (x: number, w: number, z = EDGE_SWIPE_ZONE) => x <= z || x >= w - z,
      T: (p: Record<string, unknown>) => el("T", p, p.children as never),
      Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
      trailingDirection: (rtl: boolean) => (rtl ? 1 : -1),
      useTheme: () => ({ colors: COLORS, dark: false }),
    },
  }) as { SwipeActionRow: React.ComponentType<Record<string, unknown>> };

  const mounted = await mount(
    el(mod.SwipeActionRow, {
      actionLabel: "Remove",
      actionId: "remove",
      menuTitle: "Device",
      revealed: false,
      onRevealChange: (v: boolean) => reveals.push(v),
      onAction: () => {},
      children: el("View"),
    }),
  );

  const pan = h.pans[h.pans.length - 1]!;
  assert.deepEqual(pan.hitSlop, { left: -EDGE_SWIPE_ZONE, right: -EDGE_SWIPE_ZONE });
  assert.deepEqual(pan.failOffsetY, [-10, 10]);
  assert.equal(pan.activeOffsetX, -12);
  assert.equal(pan.failOffsetX, EDGE_SWIPE.FAIL_OPPOSITE_X);

  // Left-edge and right-edge touches fail immediately on UI thread.
  pan.onTouchesDown?.({ handlerTag: 1, allTouches: [{ absoluteX: 10, absoluteY: 200 }] });
  pan.onTouchesDown?.({ handlerTag: 2, allTouches: [{ absoluteX: 382, absoluteY: 200 }] });
  assert.deepEqual(h.failedTags, [1, 2]);

  // Interior touch does NOT fail and commits reveal on leftward drag.
  pan.onTouchesDown?.({ handlerTag: 3, allTouches: [{ absoluteX: 180, absoluteY: 200 }] });
  assert.deepEqual(h.failedTags, [1, 2]);
  pan.onDeactivate?.({ canceled: false, translationX: -60, translationY: 0, velocityX: -200, velocityY: 0 });
  assert.deepEqual(reveals, [true]);

  await mounted.unmount();
});

test("a section grip already inside the navigation margins keeps its entire 44pt drag area", async (t) => {
  const h = makeGestureHarness();
  const { SortArea, SortHandle } = phoneModule("../src/features/spaces/sortable", {
    "react-native": makeRN(), "react-native-gesture-handler": h.gestureHandler,
    "react-native-reanimated": h.reanimated, "react-native-worklets": h.worklets,
    "@/ui": {}, "@/ui/edgeSwipe": { edgeSafeHitSlop }, "@/features/home/drag": {},
  });
  const view = await mount(el(SortArea, { sorter: { across: false } },
    el(SortHandle, { itemKey: "row" }, el("View")),
    el(SortHandle, { itemKey: "section", inset: true }, el("View", { style: { width: 44 } })),
  ));
  t.after(view.unmount);
  const [row, grip] = h.pans;
  assert.deepEqual(row.hitSlop, edgeSafeHitSlop());
  assert.equal(44 + (grip.hitSlop?.left ?? 0) + (grip.hitSlop?.right ?? 0), 44);
});

test("Slider and ThinkingSlider fail edge-zone touches and leave vertical scrolling free via failOffsetY", async () => {
  const h = makeGestureHarness();
  const rn = makeRN({ width: 390 });
  const changes: number[] = [];

  const sliderMod = phoneModule("../src/ui/Slider", {
    "react-native": rn,
    "react-native-gesture-handler": h.gestureHandler,
    "react-native-reanimated": h.reanimated,
    "react-native-worklets": h.worklets,
    "@/state/prefs": { usePrefs: () => false },
    "./Glass": { Glass: (p: Record<string, unknown>) => el("Glass", p, p.children as never), hasGlass: () => false },
    "./haptics": { haptic: { select() {}, tap() {} } },
    "./theme": { useTheme: () => ({ colors: COLORS, dark: false }) },
  }) as { Slider: React.ComponentType<Record<string, unknown>> };

  const mountedSlider = await mount(
    el(sliderMod.Slider, { value: 50, min: 0, max: 100, step: 1, onChange: (n: number) => changes.push(n) }),
  );

  const sliderPan = h.pans[h.pans.length - 1]!;
  assert.deepEqual(sliderPan.failOffsetY, [-12, 12]);
  sliderPan.onTouchesDown?.({ handlerTag: 11, allTouches: [{ absoluteX: 8, absoluteY: 300 }] });
  sliderPan.onTouchesDown?.({ handlerTag: 12, allTouches: [{ absoluteX: 385, absoluteY: 300 }] });
  sliderPan.onTouchesDown?.({ handlerTag: 13, allTouches: [{ absoluteX: 150, absoluteY: 300 }] });
  assert.deepEqual(h.failedTags, [11, 12], "Slider must reject both 20pt edge zones and allow interior touches");
  await mountedSlider.unmount();

  const h2 = makeGestureHarness();
  const thinkingMod = phoneModule("../src/features/models/ThinkingSlider", {
    "expo-router": { useIsFocused: () => true },
    "@/state/prefs": { usePrefs: () => false },
    "./ThinkingArt": { ThinkingArt: "ThinkingArt" },
    "react-native": rn,
    "react-native-gesture-handler": h2.gestureHandler,
    "react-native-reanimated": h2.reanimated,
    "react-native-worklets": h2.worklets,
    "lucide-react-native": { Zap: () => el("Zap") },
    "@/state/models": { effortLabel: (l: string) => l },
    "@/ui": {
      BotAvatar: () => el("BotAvatar"),
      EDGE_SWIPE_ZONE,
      Glass: (p: Record<string, unknown>) => el("Glass", p, p.children as never),
      haptic: { select() {} },
      isInEdgeZone: (x: number, w: number, z = EDGE_SWIPE_ZONE) => x <= z || x >= w - z,
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      T: (p: Record<string, unknown>) => el("T", p, p.children as never),
      Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
      useTheme: () => ({ colors: COLORS, dark: false }),
    },
    "@/ui/useMotion": { useMotion: () => false, useLoopLedger: () => {} },
    "@/ui/faceMotion": { useFaceMotion: () => false },
  }) as { ThinkingSlider: React.ComponentType<Record<string, unknown>> };

  const mountedThinking = await mount(
    el(thinkingMod.ThinkingSlider, {
      levels: ["low", "medium", "high"],
      value: "low",
      onChange: () => {},
    }),
  );

  const thinkingPan = h2.pans[h2.pans.length - 1]!;
  assert.deepEqual(thinkingPan.failOffsetY, [-14, 14]);
  thinkingPan.onTouchesDown?.({ handlerTag: 21, allTouches: [{ absoluteX: 5, absoluteY: 400 }] });
  thinkingPan.onTouchesDown?.({ handlerTag: 22, allTouches: [{ absoluteX: 375, absoluteY: 400 }] });
  thinkingPan.onTouchesDown?.({ handlerTag: 23, allTouches: [{ absoluteX: 200, absoluteY: 400 }] });
  assert.deepEqual(h2.failedTags, [21, 22]);
  await mountedThinking.unmount();
});

test("IPadThreadsDrawer: AutoClose opens via leading edge, closes via swipe toward edge, cancels midway, and guards resizePan edges", async () => {
  const h = makeGestureHarness();
  const rn = makeRN({ width: 1024, height: 768, os: "ios", rtl: false });
  const splitCalls: boolean[] = [];
  let isOpen = false;
  let mode = "auto-close";
  let picked = { id: "existing", taps: 0 };
  const registeredBack: { kind: string; active: boolean }[] = [];

  const mod = phoneModule("../src/features/chat/IPadThreadsDrawer", {
    "react-native": rn,
    "react-native-gesture-handler": h.gestureHandler,
    "react-native-reanimated": h.reanimated,
    "react-native-worklets": h.worklets,
    "@/state/prefs": {
      setPrefs: () => {},
      usePrefs: (sel: (p: { threadsMenuMode: string; threadsMenuWidth: number | null }) => unknown) =>
        sel({ threadsMenuMode: mode, threadsMenuWidth: null }),
    },
    "@/ui": {
      androidInnerBandHitSlop,
      clampThreadsMenuWidth: (w: number) => w,
      EDGE_SWIPE,
      EDGE_SWIPE_ZONE,
      edgeStripHitSlop,
      haptic: { select() {} },
      isInAndroidInnerBand,
      isInEdgeZone: (x: number, w: number, z = EDGE_SWIPE_ZONE) => x <= z || x >= w - z,
      leadingDirection: (rtl: boolean) => (rtl ? -1 : 1),
      listWidth: () => 320,
      shouldCommitEdgeSwipe: (dx: number, vx: number, dir: 1 | -1) => dx * dir >= 64 || (dx * dir >= 16 && vx * dir >= 500),
      THREADS_MENU_CHAT_MIN_WIDTH: 360,
      THREADS_MENU_MAX_WIDTH: 480,
      THREADS_MENU_MIN_WIDTH: 240,
      tint: (c: string) => c,
      useBackLayer: (kind: string, _fn: () => void, active: boolean) => registeredBack.push({ kind, active }),
      useTheme: () => ({ colors: COLORS, dark: false }),
    },
    "./split": {
      setChatListShown: (next: boolean) => splitCalls.push(next),
      useChatSplit: (sel: (s: { listShown: boolean }) => unknown) => sel({ ...picked, listShown: isOpen }),
    },
  }) as { IPadThreadsSplit: React.ComponentType<Record<string, unknown>> };

  // Closed state: the chat edge opens on commit and ignores short drags.
  const closedMount = await mount(
    el(mod.IPadThreadsSplit, {
      shape: { left: 0, right: 0, wide: true, pose: "flat", fold: null },
      chatPane: el("View"),
      renderSidebar: () => el("View"),
    }),
  );

  // Order inside AutoCloseSplit: openPan, resizePan, dismissPan.
  const [openPan, resizePan, dismissPan] = h.pans.slice(-3);
  assert.equal(openPan!.enabled, true);
  assert.deepEqual(openPan!.hitSlop, { left: 0, width: 44 });
  assert.equal(openPan!.activeOffsetX, 8);
  assert.equal(dismissPan!.enabled, false);
  // Short drag cancels midway without opening.
  openPan!.onDeactivate?.({ canceled: false, translationX: 25, translationY: 0, velocityX: 60, velocityY: 0 });
  assert.deepEqual(splitCalls, []);
  // Past distance threshold opens drawer.
  openPan!.onDeactivate?.({ canceled: false, translationX: 80, translationY: 0, velocityX: 120, velocityY: 0 });
  assert.deepEqual(splitCalls, [true]);
  // resizePan rejects edge touches.
  resizePan!.onTouchesDown?.({ handlerTag: 31, allTouches: [{ absoluteX: 12, absoluteY: 200 }] });
  assert.deepEqual(h.failedTags, [31]);
  await closedMount.unmount();

  // Open state: registers pane back layer, dismissPan closes on leftward swipe and rejects rightward swipe.
  isOpen = true;
  h.pans.length = 0;
  splitCalls.length = 0;
  const openMount = await mount(
    el(mod.IPadThreadsSplit, {
      shape: { left: 0, right: 0, wide: true, pose: "flat", fold: null },
      chatPane: el("View"),
      renderSidebar: () => el("View"),
    }),
  );
  const [openPan2, , dismissPan2] = h.pans.slice(-3);
  assert.equal(openPan2!.enabled, false);
  assert.equal(dismissPan2!.enabled, true);
  assert.equal(dismissPan2!.activeOffsetX, -18);
  assert.equal(dismissPan2!.failOffsetX, 12);
  assert.equal(registeredBack[registeredBack.length - 1]?.kind, "pane");
  assert.equal(registeredBack[registeredBack.length - 1]?.active, true);
  // Flick leftward commits close.
  dismissPan2!.onDeactivate?.({ canceled: false, translationX: -24, translationY: 0, velocityX: -650, velocityY: 0 });
  assert.deepEqual(splitCalls, [false]);
  await openMount.unmount();

  mode = "sticky";
  const sticky = () => el(mod.IPadThreadsSplit, {
    shape: { left: 0, right: 0, wide: true, pose: "flat", fold: null },
    chatPane: el("Chat", { id: picked.id }), renderSidebar: props => el("Sidebar", props),
  });
  const held = await mount(sticky());
  const sidebar = () => held.root.root.findByType("Sidebar" as never).props;
  await act(async () => sidebar().onCollapse());
  isOpen = splitCalls.at(-1)!;
  splitCalls.length = 0;
  picked = { id: "new", taps: 1 };
  await act(async () => held.root.update(sticky()));
  assert.equal(held.root.root.findByType("Chat" as never).props.id, "new");
  assert.equal(sidebar().active, false);
  assert.deepEqual(splitCalls, [], "a new selection does not reopen a collapsed sticky sidebar");
  await held.unmount();
});

test("EdgeSwipeHost: iOS leading/trailing edge swipes, RTL mirroring, forward fallback, and Android system-edge freedom", async () => {
  const runScenario = async (opts: {
    os: "ios" | "android";
    rtl?: boolean;
    canGoBack: boolean;
    hasLeading: boolean;
    hasTrailing: boolean;
    canGoForward: boolean;
    chat?: boolean;
    drag?: { progress: { value: number }; travel: number };
    backRegistry?: ReturnType<typeof createBackRegistry>;
    sheet?: boolean;
    shape?: { rail: "left" | "right" | null; left: number; right: number };
  }) => {
    const h = makeGestureHarness();
    const rn = makeRN({ width: 390, height: 844, os: opts.os, rtl: opts.rtl });
    const actions: string[] = [];
    const routes = opts.canGoBack
      ? [{ key: "t", name: "face" }, { key: "c", name: "chat/[id]", params: { id: "c", sheet: opts.sheet ? "1" : undefined } }]
      : [{ key: "t", name: "face" }];

    const mod = phoneModuleForPlatform("../src/ui/EdgeSwipeHost", opts.os, {
      "react-native": rn,
      "react-native-gesture-handler": h.gestureHandler,
      "react-native-reanimated": h.reanimated,
      "react-native-worklets": h.worklets,
      "lucide-react-native": {
        ChevronLeft: () => el("ChevronLeft"),
        ChevronRight: () => el("ChevronRight"),
        PanelLeft: () => el("PanelLeft"),
        PanelRight: () => el("PanelRight"),
      },
      "@/state/forwardHistory": {
        goForward: () => {
          actions.push("forward");
          return true;
        },
        useCanGoForward: () => opts.canGoForward,
        useForwardHistory: (sel: (s: { lastNav: { routes: typeof routes } }) => unknown) => sel({ lastNav: { routes } }),
      },
      "./backHandler": {
        backRegistry: opts.backRegistry ?? createBackRegistry(),
        triggerAccessibilityEscape: () => true,
      },
      "./haptics": { haptic: { select() {} } },
      "./theme": { lift: () => ({}), useTheme: () => ({ colors: COLORS, dark: false }) },
      "./useShape": { useShape: () => opts.shape ?? { rail: null, left: 0, right: 0 } },
    }) as {
      EdgeSwipeHost: React.ComponentType<{ children?: unknown }>;
      useEdgePaneRegistration: (arg: Record<string, unknown>) => void;
    };

    function Screen() {
      mod.useEdgePaneRegistration({
        active: true,
        leading: opts.hasLeading ? {
          open: () => actions.push("open-leading"), chat: opts.chat,
          drag: opts.drag && { ...opts.drag, begin: () => actions.push("begin"), end: (opens: boolean) => actions.push("end " + opens) },
        } : null,
        trailing: opts.hasTrailing ? { open: () => actions.push("open-trailing") } : null,
      });
      return el("View");
    }

    const mounted = await mount(el(mod.EdgeSwipeHost, null, el(Screen)));
    // Last 4 registered pans are leadingPan, trailingPan, androidLeadingPan, androidTrailingPan.
    const [leadingPan, trailingPan, androidLeadingPan, androidTrailingPan] = h.pans.slice(-4);
    return {
      leadingPan: leadingPan!,
      currentLeading: () => h.pans.at(-4)!,
      trailingPan: trailingPan!,
      androidLeadingPan: androidLeadingPan!,
      androidTrailingPan: androidTrailingPan!,
      actions,
      failedTags: h.failedTags,
      unmount: mounted.unmount,
    };
  };

  // 1. iOS root screen with leading drawer + forward history (no trailing pane).
  const rootIos = await runScenario({ os: "ios", canGoBack: false, hasLeading: true, hasTrailing: false, canGoForward: true });
  assert.equal(rootIos.leadingPan.enabled, true);
  assert.deepEqual(rootIos.leadingPan.hitSlop, { left: 0, width: EDGE_SWIPE_ZONE });
  assert.equal(rootIos.trailingPan.enabled, true);
  assert.deepEqual(rootIos.trailingPan.hitSlop, { right: 0, width: EDGE_SWIPE_ZONE });
  assert.equal(rootIos.androidLeadingPan.enabled, false);
  assert.equal(rootIos.androidTrailingPan.enabled, false);
  // Leading swipe commits drawer open; trailing swipe commits forward navigation.
  await act(async () => {
    rootIos.leadingPan.onDeactivate?.({ canceled: false, translationX: 72, translationY: 0, velocityX: 100, velocityY: 0 });
    rootIos.trailingPan.onDeactivate?.({ canceled: false, translationX: -72, translationY: 0, velocityX: -100, velocityY: 0 });
  });
  assert.deepEqual(rootIos.actions, ["open-leading", "forward"]);
  await rootIos.unmount();

  // Home > chat > Back: Home is on top with the chat ahead of it, and the forward swipe reopens it.
  const home = { key: "t", name: "face" };
  const visit = (...over: { key: string; name: string; params?: object }[]) => snapshotFromRootState({ index: over.length, routes: [home, ...over] } as never)!;
  const history = [visit(), visit({ key: "c", name: "chat/[id]", params: { id: "c" } }), visit()].reduce(reduceForwardHistory, initialForwardHistoryState());
  assert.deepEqual(history.stack.map((entry) => entry.href), ["/chat/c"]);
  const onHome = await runScenario({ os: "ios", canGoBack: false, hasLeading: false, hasTrailing: false, canGoForward: history.stack.length > 0 });
  assert.equal(onHome.trailingPan.enabled, true, "Home is a page, not a sheet");
  assert.equal(onHome.leadingPan.enabled, false, "nothing is behind Home");
  await act(async () => onHome.trailingPan.onDeactivate?.({ canceled: false, translationX: -72, translationY: 0, velocityX: -100, velocityY: 0 }));
  assert.deepEqual(onHome.actions, ["forward"]);
  await onHome.unmount();

  // 2. iOS pushed screen leaves leading edge DISABLED for native react-native-screens pop; trailing opens side pane.
  const pushedIos = await runScenario({ os: "ios", canGoBack: true, hasLeading: true, hasTrailing: true, canGoForward: true });
  assert.equal(pushedIos.leadingPan.enabled, false, "native UIKit must own leading back swipe on pushed screens");
  assert.equal(pushedIos.trailingPan.enabled, true);
  await act(async () => {
    pushedIos.trailingPan.onDeactivate?.({ canceled: false, translationX: -24, translationY: 0, velocityX: -620, velocityY: 0 });
  });
  assert.deepEqual(pushedIos.actions, ["open-trailing"]);
  await pushedIos.unmount();

  for (const os of ["ios", "android"] as const) {
    const sheet = await runScenario({ os, sheet: true, canGoBack: true, hasLeading: true, hasTrailing: os === "android", canGoForward: true });
    assert.equal(sheet.trailingPan.enabled, false, "a chat sheet blocks forward swipes");
    assert.equal(sheet.androidTrailingPan.enabled, false, "a chat sheet blocks inner-edge panes");
    await sheet.unmount();
  }

  // 3. RTL mirrors leading/trailing strip edges and swipe directions.
  const rtlIos = await runScenario({ os: "ios", rtl: true, canGoBack: false, hasLeading: true, hasTrailing: false, canGoForward: true });
  assert.deepEqual(rtlIos.leadingPan.hitSlop, { right: 0, width: EDGE_SWIPE_ZONE });
  assert.deepEqual(rtlIos.trailingPan.hitSlop, { left: 0, width: EDGE_SWIPE_ZONE });
  await act(async () => {
    // RTL leading opens by swiping leftward (-72); RTL trailing goes forward by swiping rightward (+72).
    rtlIos.leadingPan.onDeactivate?.({ canceled: false, translationX: -72, translationY: 0, velocityX: 0, velocityY: 0 });
    rtlIos.trailingPan.onDeactivate?.({ canceled: false, translationX: 72, translationY: 0, velocityX: 0, velocityY: 0 });
  });
  assert.deepEqual(rtlIos.actions, ["open-leading", "forward"]);
  await rtlIos.unmount();

  // Threads has its own Back route on the cover, which is no overlay.
  const registry = createBackRegistry();
  registry.register("threads", "route", () => {});
  const duo = await runScenario({ os: "ios", chat: true, backRegistry: registry, canGoBack: false, hasLeading: true, hasTrailing: true, canGoForward: false, shape: { rail: "left", left: 84, right: 0 } });
  assert.equal(duo.leadingPan.enabled, true, "the Back route must not disable its own swipe");
  assert.deepEqual(duo.leadingPan.hitSlop, { left: 0, width: 84 + 44 });
  assert.equal(duo.leadingPan.activeOffsetX, 8);
  assert.deepEqual(duo.trailingPan.hitSlop, { right: 0, width: EDGE_SWIPE_ZONE });
  for (const kind of ["sheet", "pane"] as const) {
    await act(async () => registry.register(kind, kind, () => {}));
    assert.equal(duo.currentLeading().enabled, false);
    await act(async () => registry.unregister(kind));
    assert.equal(duo.currentLeading().enabled, true);
  }
  const drag = { translationX: 72, translationY: 0, velocityX: 100, velocityY: 0 };
  duo.currentLeading().onDeactivate?.({ ...drag, canceled: true });
  duo.currentLeading().onDeactivate?.({ ...drag, translationX: 12 });
  assert.deepEqual(duo.actions, [], "earlier recognition must not commit a short or cancelled swipe");
  duo.currentLeading().onDeactivate?.(drag);
  assert.deepEqual(duo.actions, ["open-leading"]);
  await duo.unmount();

  // The menu on Home comes in under the finger, in both reading directions and on both platforms.
  for (const [os, rtl] of [["ios", false], ["ios", true], ["android", false], ["android", true]] as const) {
    const drag = { progress: { value: 0.4 }, travel: 335 };
    const menu = await runScenario({ os, rtl, drag, canGoBack: false, hasLeading: true, hasTrailing: false, canGoForward: false });
    const pan = os === "ios" ? menu.leadingPan : menu.androidLeadingPan;
    const way = rtl ? -1 : 1;
    assert.equal(pan.enabled, true);
    if (os === "ios") assert.deepEqual(pan.hitSlop, rtl ? { right: 0, width: 44 } : { left: 0, width: 44 }, "a strip as wide as a chat's");
    const start = rtl ? 354 : 36;
    const activation = os === "ios" ? 12 : 28;
    const at = (x: number, velocityX = 0) => ({ x: 0, y: 0, absoluteX: start + x * way, absoluteY: 200,
      translationX: Math.max(0, x - activation) * way, translationY: 0, velocityX: velocityX * way, velocityY: 0 });
    await act(async () => {
      pan.onBegin?.(at(0));
      pan.onActivate?.(at(activation));
      assert.equal(drag.progress.value, activation / drag.travel, "under the finger as soon as it starts");
      pan.onUpdate?.(at(67));
      assert.equal(drag.progress.value, 0.2);
      pan.onUpdate?.(at(900));
      assert.equal(drag.progress.value, 1, "never past its place");
      pan.onDeactivate?.(at(200));
      pan.onDeactivate?.(at(30));
      pan.onDeactivate?.(at(200, -400));
      pan.onDeactivate?.({ ...at(200), canceled: true });
    });
    assert.deepEqual(menu.actions, ["begin", "end true", "end false", "end false", "end false"], "open past the point; back when short, pushed back or interrupted");
    await menu.unmount();
  }
  // A page over Home keeps its Back swipe.
  const over = await runScenario({ os: "ios", drag: { progress: { value: 0 }, travel: 335 }, canGoBack: true, hasLeading: true, hasTrailing: false, canGoForward: false });
  assert.equal(over.leadingPan.enabled, false);
  await over.unmount();

  // 4. Android disables both OS edge pans and uses directional 40pt inner-edge bands leaving both OS edges and middle free.
  const androidRoot = await runScenario({ os: "android", canGoBack: false, hasLeading: true, hasTrailing: true, canGoForward: true });
  assert.equal(androidRoot.leadingPan.enabled, false);
  assert.equal(androidRoot.trailingPan.enabled, false);
  assert.equal(androidRoot.androidLeadingPan.enabled, true);
  assert.equal(androidRoot.androidTrailingPan.enabled, true);
  assert.deepEqual(androidRoot.androidLeadingPan.hitSlop, { left: -EDGE_SWIPE.ANDROID_SYSTEM_EDGE, width: EDGE_SWIPE.ANDROID_INTERIOR_BAND_WIDTH });
  assert.deepEqual(androidRoot.androidTrailingPan.hitSlop, { right: -EDGE_SWIPE.ANDROID_SYSTEM_EDGE, width: EDGE_SWIPE.ANDROID_INTERIOR_BAND_WIDTH });
  assert.equal(androidRoot.androidLeadingPan.activeOffsetX, EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X);
  assert.equal(androidRoot.androidLeadingPan.failOffsetX, -EDGE_SWIPE.FAIL_OPPOSITE_X);
  assert.equal(androidRoot.androidTrailingPan.activeOffsetX, -EDGE_SWIPE.ANDROID_INTERIOR_ACTIVATE_X);
  assert.equal(androidRoot.androidTrailingPan.failOffsetX, EDGE_SWIPE.FAIL_OPPOSITE_X);
  // OS edges (10, 380) and middle content (195) all fail Android inner-edge pans.
  androidRoot.androidLeadingPan.onTouchesDown?.({ handlerTag: 51, allTouches: [{ absoluteX: 10, absoluteY: 200 }] });
  androidRoot.androidLeadingPan.onTouchesDown?.({ handlerTag: 52, allTouches: [{ absoluteX: 195, absoluteY: 200 }] });
  androidRoot.androidTrailingPan.onTouchesDown?.({ handlerTag: 53, allTouches: [{ absoluteX: 380, absoluteY: 200 }] });
  androidRoot.androidTrailingPan.onTouchesDown?.({ handlerTag: 54, allTouches: [{ absoluteX: 195, absoluteY: 200 }] });
  // Inside inner-edge bands (40 for leading, 340 for trailing) are accepted.
  androidRoot.androidLeadingPan.onTouchesDown?.({ handlerTag: 55, allTouches: [{ absoluteX: 40, absoluteY: 200 }] });
  androidRoot.androidTrailingPan.onTouchesDown?.({ handlerTag: 56, allTouches: [{ absoluteX: 340, absoluteY: 200 }] });
  assert.deepEqual(androidRoot.failedTags, [51, 52, 53, 54]);
  await act(async () => {
    androidRoot.androidLeadingPan.onDeactivate?.({ canceled: false, translationX: 80, translationY: 0, velocityX: 100, velocityY: 0 });
    androidRoot.androidTrailingPan.onDeactivate?.({ canceled: false, translationX: -80, translationY: 0, velocityX: -100, velocityY: 0 });
  });
  assert.deepEqual(androidRoot.actions, ["open-leading", "open-trailing"]);
  await androidRoot.unmount();
});

// Drive the registered pan all the way from /face to the menu, through the same PullHost as a tap.
// RNGH 3.3 resets translation at activation (RNPanHandler.m and PanGestureHandler.kt).
for (const os of ["ios", "android"] as const) {
  test(`Home edge swipe counts travel before activation on ${os}`, async (t) => {
    const h = makeGestureHarness();
    const rn = { ...makeRN({ os }), FlatList: "FlatList", Keyboard: { dismiss() {} },
      BackHandler: { addEventListener: () => ({ remove() {} }) }, AccessibilityInfo: { sendAccessibilityEvent() {} } };
    const box = { ...rn.useWindowDimensions(), insets: { left: 0, right: 0, top: 48, bottom: 34 }, shape: { rail: null } };
    const useShape = () => ({ ...box.shape, ...box.insets, viewport: box });
    const bots = [{ id: "a", name: "Glory" }];
    const access = () => ({ view: true, chat: true, createChat: true, viewChats: true });
    const history = { lastNav: snapshotFromRootState({ routes: [{ name: "face" }] }) };
    let choice = "faces";
    const native = {
      "react-native": rn, "react-native-gesture-handler": { ...h.gestureHandler, GestureDetector: "Detector" },
      "react-native-reanimated": { ...h.reanimated, Easing: { ...h.reanimated.Easing, bezier: () => (n: number) => n },
        useSharedValue: (value: number) => useState(() => ({ value }))[0] },
      "react-native-worklets": h.worklets, "lucide-react-native": { LayoutGrid: "Bots", SlidersHorizontal: "Settings", ChevronRight: "ChevronRight" },
      "expo-router": { Stack: { Screen: "Screen" }, useIsFocused: () => true, usePathname: () => "/face", useLocalSearchParams: () => ({}),
        useFocusEffect() {}, useNavigation: () => ({ getState: () => ({ routeNames: ["face"] }) }) },
      "./haptics": { haptic: { select() {} } },
    };
    const back = phoneModule("../src/ui/backHandler", native, os);
    const useTheme = () => ({ colors: COLORS, dark: false });
    const host = phoneModule("../src/ui/EdgeSwipeHost", {
      ...native, "./backHandler": back, "./theme": { useTheme, lift: () => ({}) }, "./useShape": { useShape },
      "@/state/forwardHistory": { useCanGoForward: () => false, useForwardHistory: (pick: (state: typeof history) => unknown) => pick(history) },
    }, os);
    const pull = phoneModule("../src/ui/PullPanel", { ...native, "./backHandler": back, "./cover": { FaceCover: "Cover" } }, os);
    const common = {
      ...native, "@/ui/PullPanel": pull, "./layout/useFaceWindow": { useFaceWindow: () => box },
      "@/ui": { useShape, useTheme, useMotion: () => false, useEdgePaneRegistration: host.useEdgePaneRegistration,
        IconButton: "IconButton", FaceHeader: ({ leading }: { leading: React.ReactNode }) => leading, Glass: "Glass", T: "T", Tap: "Tap",
        LinkBanner: "LinkBanner", Loading: "Loading", radius: { md: 12 },
        tint: (c: string) => c, space: { sm: 8, md: 12, lg: 16, xl: 20 } },
      "@/state/prefs": { usePrefs: (pick: (prefs: object) => unknown) => pick({ homeScreen: choice === "bots" ? "bots" : "faces", backdrop: "clean" }) },
      "@/state/hooks": { useBots: () => choice === "connecting" ? [] : bots, useReady: () => choice !== "connecting",
        useCan: () => true, useCanArrange: () => false, useMember: () => false, usePart: () => [], useChats: () => [] },
      "@/features/home/useWorkAccess": { useWorkAccess: () => access, useWorkViewers: () => ({ botHosts: [] }) },
      "@/data/botLook": { lookOf: () => ({ head: "mallow", palette: "original" }), colorOf: () => "#888888" },
    };
    const menu = phoneModule("../src/features/face/FaceMenu", { ...common, "./navigation": {}, "./tokens": { useFaceType: () => ({}) },
      "@/features/all/open": {}, "@/features/all/usePlaces": { usePlaces: () => [] } }, os);
    const button = phoneModule("../src/features/face/FaceMenuButton", { ...common, "./FaceMenu": menu, "@/features/chat/DuoWork": {} }, os);
    const page = phoneModule("../src/features/face/FacePage", { ...common, "./FaceMenuButton": button, "react-native-keyboard-controller": {}, "./navigation": {} }, os);
    const faces = phoneModule("../src/features/face/FaceHome", {
      ...common, "./FaceMenuButton": button, "./FaceMenu": menu, "../../../assets/fonts/Gabarito-ExtraBold.ttf": 1, "expo-font": { useFonts: () => [true] },
      "./RosterWindow": { RosterWindow: "Roster", useScreenReader: () => false }, "./tokens": { useMoreContrast: () => false },
      "./BandFace": {}, "./FaceFlight": {}, "./useFaceAttention": {},
    }, os);
    const phoneBots = phoneModule("../src/features/bots/PhoneBots", {
      ...common, "@/features/face/FacePage": page, "@/features/face/tokens": { FACE_TOUCH: 44 },
      "@/features/home/CreateMenu": { useCreateMenu: () => null }, "@/features/home/RosterLayout": { RosterPins: "Pins" },
      "@/features/home/SidebarThread": {}, "@/features/home/useSidebarSections": { useRecentBotThreads: () => undefined },
      "@/features/home/useSidebarBotActions": { useSidebarBotActions: () => ({}) },
      "./RosterFilter": { useRosterFilter: () => ({ action: { key: "filter" }, button: null }) }, "./RosterHeading": {}, "./menus": {},
      "./useHiddenSections": { useHiddenSections: () => ({ hidden: new Set() }) },
      "./primary": { usePrimary: () => ({}) }, "./FaceScroll": { useFaceInsets: () => ({}) },
    }, os);
    const list = phoneModule("../src/features/bots/BotsPage", {
      "@/ui/useShape": { useTablet: () => false }, "./PhoneBots": phoneBots,
      ...common, "@/features/face/FacePage": page, "@/features/face/FaceHome": faces, "@react-native-menu/menu": {},
      "@/features/face/tokens": {}, "@/features/face/useFaceAttention": {}, "@/features/home/BotBoard": {}, "@/features/chat/open": {},
      "@/features/home/useHeldOrder": { useHeldOrder: () => ({ shown: bots }) }, "./FaceScroll": { useFaceInsets: () => ({}) },
      "@/state/store": {}, "@/state/link": {}, "./menus": {}, "./primary": {}, "./links": {},
    }, os);
    const connecting = phoneModule("../src/features/face/FaceConnecting", {
      ...common, "./FacePage": page, "@/features/bots/FaceScroll": { useFaceInsets: () => ({}) },
      "@/state/appUpdate": { useRestarting: () => null }, "@/state/store": { useApp: (pick: (state: object) => unknown) => pick({ link: "connecting" }) },
    }, os);
    const { default: Face } = phoneModule("../src/app/face", { ...common, "@/features/face/FaceHome": faces, "@/features/bots/BotsPage": list,
      "@/features/face/FaceConnecting": connecting, "@/features/home/Home": {}, "@/features/home/BotHome": {}, "@/features/bots/primary": { usePrimary: () => ({}) } }, os);

    for (const [state, content] of [["faces", "Roster"], ["bots", "FlatList"], ["connecting", "Loading"]] as const) await t.test(state, async (t) => {
      choice = state;
      const screen = await mount(el(host.EdgeSwipeHost, null, el(pull.PullHost, null, el(Face))));
      t.after(screen.unmount);
      const tree = screen.root.root;
      assert.ok(tree.findByType(content as never));
      const pan = () => tree.findAllByType("Detector" as never)[0].props.gesture[os === "ios" ? 0 : 2];
      const start = os === "ios" ? 6 : 36;
      const activation = os === "ios" ? 12 : 28;
      const swipe = async (distance: number, velocityX = 0) => {
        const p = pan();
        assert.ok(p.enabled && activation > p.activeOffsetX);
        assert.ok(start >= -p.hitSlop.left && start < p.hitSlop.width - p.hitSlop.left);
        const at = (dx: number) => ({ absoluteX: start + dx, absoluteY: 260, translationX: Math.max(0, dx - activation), velocityX });
        await act(async () => { p.onTouchesDown?.({ allTouches: [at(0)] }); p.onBegin?.(at(0)); p.onActivate(at(activation)); });
        assert.deepEqual(h.failedTags, []);
        await act(async () => { p.onUpdate(at(distance)); p.onDeactivate(at(distance)); p.onFinalize?.({}); });
        return tree.findAllByType("Cover" as never).some((node) => node.props.on);
      };
      const close = () => act(async () => tree.findByProps({ label: "Close menu" }).props.onPress());
      assert.equal(await swipe(120), true, "long drag");
      await close();
      assert.equal(await swipe(60), false, "short drag");
      assert.equal(await swipe(68), true, "the finger passed 64 even though the pan reports less");
      assert.equal(pan().enabled, false, "the open menu owns the edge");
      await close();
      assert.equal(await swipe(36, 700), true, "a flick with little travel after activation");
    });
  });
}

test("SwipeAway: a sheet with no swipe of its own is dragged away by its header or its leading edge", async () => {
  const run = async (props: { leaves?: boolean; held?: boolean } = {}) => {
    const h = makeGestureHarness();
    let closed = 0;
    const { SwipeAway } = phoneModuleForPlatform("../src/ui/SwipeAway", "ios", {
      "react-native": makeRN({ width: 951, height: 669 }),
      "react-native-gesture-handler": h.gestureHandler,
      "react-native-reanimated": h.reanimated,
      "react-native-worklets": h.worklets,
    }) as { SwipeAway: React.ComponentType<{ close: () => void; leaves?: boolean; held?: boolean; children?: unknown }> };
    const mounted = await mount(el(SwipeAway, { close: () => closed++, ...props }, el("View")));
    const [side, down] = h.pans.slice(-2);
    return { side: side!, down: down!, closed: () => closed, unmount: mounted.unmount };
  };
  const end = (translationX: number, translationY: number, velocityX = 0, velocityY = 0, canceled = false) => ({ canceled, translationX, translationY, velocityX, velocityY });

  const sheet = await run();
  // Only the header strip drags down, and only downward, so the list under it keeps its scroll.
  assert.deepEqual(sheet.down.hitSlop, { top: 0, height: EDGE_SWIPE.SHEET_GRAB_HEIGHT });
  assert.equal(sheet.down.activeOffsetY, 10);
  assert.equal(sheet.down.failOffsetY, -10);
  assert.deepEqual(sheet.side.hitSlop, { left: 0, width: EDGE_SWIPE_ZONE });
  await act(async () => sheet.down.onDeactivate?.(end(0, 40)));
  await act(async () => sheet.side.onDeactivate?.(end(30, 0)));
  await act(async () => sheet.down.onDeactivate?.(end(0, 200, 0, 0, true)));
  assert.equal(sheet.closed(), 0, "a short or interrupted drag comes back");
  await act(async () => sheet.down.onDeactivate?.(end(0, EDGE_SWIPE.SHEET_DISMISS_DISTANCE)));
  assert.equal(sheet.closed(), 1, "pulled down by its header");
  await act(async () => sheet.down.onDeactivate?.(end(0, 24, 0, EDGE_SWIPE.SHEET_DISMISS_VELOCITY)));
  assert.equal(sheet.closed(), 2, "flicked down");
  await act(async () => sheet.side.onDeactivate?.(end(EDGE_SWIPE.COMMIT_DISTANCE, 0)));
  assert.equal(sheet.closed(), 3, "swiped in from its leading edge");
  await act(async () => sheet.side.onDeactivate?.(end(-200, 0)));
  assert.equal(sheet.closed(), 3, "the other way does nothing");
  await sheet.unmount();

  // Bot Studio is held: nothing drags it down. The sideways swipe is Back.
  const held = await run({ held: true });
  assert.equal(held.down.enabled, false);
  assert.notEqual(held.side.enabled, false);
  await held.unmount();

  // A work page closes once it has slid off.
  const page = await run({ leaves: true });
  await act(async () => page.down.onDeactivate?.(end(0, 120)));
  await act(async () => page.side.onDeactivate?.(end(90, 0)));
  assert.equal(page.closed(), 2);
  await page.unmount();
});
