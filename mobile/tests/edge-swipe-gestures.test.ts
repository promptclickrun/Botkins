// Mounted gesture tests proving EDGE_SWIPE_ZONE beats custom pans (SwipeActionRow, Slider,
// ThinkingSlider, LiquidSlider, IPadThreadsDrawer, Canvas, ColorPicker) while interior touches
// still activate custom pans, vertical scrolls fail horizontal pans, and EdgeSwipeHost/Drawer
// handle leading, trailing, forward, RTL, cancel-midway, and Android interior-only rules.
import assert from "node:assert/strict";
import { transformFileSync } from "@babel/core";
import Module, { createRequire } from "node:module";
import { act, createElement as el } from "react";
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
      shape: { left: 0, right: 0, wide: true, pose: "flat", fold: null, tabRoom: 0 },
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
      shape: { left: 0, right: 0, wide: true, pose: "flat", fold: null, tabRoom: 0 },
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
    shape: { left: 0, right: 0, wide: true, pose: "flat", fold: null, tabRoom: 0 },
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
    backRegistry?: ReturnType<typeof createBackRegistry>;
    sheet?: boolean;
    shape?: { rail: "left" | "right" | null; left: number; right: number };
  }) => {
    const h = makeGestureHarness();
    const rn = makeRN({ width: 390, height: 844, os: opts.os, rtl: opts.rtl });
    const actions: string[] = [];
    const routes = opts.canGoBack
      ? [{ key: "t", name: "(tabs)" }, { key: "c", name: "chat/[id]", params: { id: "c", sheet: opts.sheet ? "1" : undefined } }]
      : [{ key: "t", name: "(tabs)" }];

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
        leading: opts.hasLeading ? { open: () => actions.push("open-leading"), chat: opts.chat } : null,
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

  // Threads can be a non-home tab, with its own Back route on the cover. Neither is an overlay.
  const registry = createBackRegistry();
  registry.register("home", "tab", () => {});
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

test("Drawer closes via swipe toward its leading edge, cancels midway, and mirrors for RTL", async () => {
  for (const rtl of [false, true]) {
    const h = makeGestureHarness();
    const rn = makeRN({ width: 390, height: 844, os: "ios", rtl });
    let closed = 0;

    const mod = phoneModule("../src/features/home/Drawer", {
      "react-native": rn,
      "react-native-gesture-handler": h.gestureHandler,
      "react-native-reanimated": { ...h.reanimated, useAnimatedReaction: () => {} },
      "@/ui/drawerOffset": { useDrawerOffset: () => null },
      "react-native-worklets": h.worklets,
      "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }) },
      "expo-router": { useLocalSearchParams: () => ({ app: "p1" }), useRootNavigationState: () => ({}), router: { canGoBack: () => true, back: () => closed++, push: () => {} } },
      "lucide-react-native": {
        Monitor: "Monitor",
        ChevronUp: "ChevronUp",
        ChevronDown: "ChevronDown",
        MessageCircle: () => el("MessageCircle"),
        Inbox: () => el("Inbox"),
        Ellipsis: () => el("Ellipsis"),
        House: () => el("House"),
        LayoutGrid: () => el("LayoutGrid"),
        Search: () => el("Search"),
        Settings: () => el("Settings"),
        SquarePen: () => el("SquarePen"),
        X: () => el("X"),
      },
      "@/features/all/open": { openOtherMain: () => {} },
      "@/features/all/placeIcons": { PLACE_ICONS: { spaces: () => el("LayoutGrid") } },
      "@/features/all/usePlaces": { usePlaces: () => ["spaces"] },
      "@/features/settings/Tabs": { TabEditor: () => el("TabEditor") },
      "@/features/settings/channels/ui": { useIsChannelsOwner: () => true },
      "@/features/spaces/icons": { coverIcon: () => () => el("AppIcon") },
      "@/features/spaces/data": {
        useSpaces: () => [],
        useAppShortcuts: () => new Map([["app:p1", { space: { id: "s" }, app: { id: "p1", title: "Ledger" } }]]),
      },
      "@/features/chat/navigate": { openChat: () => {} },
      "@/features/chat/unread": { isChatsPageUnread: () => false },
      "@/features/chat/ChannelIcon": { ChannelIcon: "ChannelIcon" },
      "@/features/chat/useTopicChannelAccess": { useCanCreateTopicChannel: () => false },
      "@/state/computers": { computerActions: () => [] },
      "@/state/hooks": { useBots: () => [], useCan: () => true, useChats: () => [], usePart: () => [] },
      "@/state/link": { api: {}, attempt: async () => {} },
      "@/state/prefs": { usePrefs: (select: (prefs: Record<string, unknown>) => unknown) => select({ bar: rtl ? ["app:p1"] : [], barLayout: [], allOrder: [], allHidden: [] }) },
      "@/state/profile": { useProfileHosts: () => [] },
      "@/state/store": {
        useApp: (sel: (s: Record<string, unknown>) => unknown) =>
          sel({
            parts: { live: { requests: [] } },
            unified: false,
            unifiedHosts: [],
            pairing: { name: "Demo Mac", serverId: "s1" },
            link: "online",
            pairings: [],
          }),
      },
      "@/ui": {
        BotAvatar: () => el("BotAvatar"),
        Dot: () => el("Dot"),
        EDGE_SWIPE,
        Glass: (p: Record<string, unknown>) => el("Glass", p, p.children as never),
        Group: (p: Record<string, unknown>) => el("Group", p, p.children as never),
        HoldMenu: (p: Record<string, unknown>) => el("HoldMenu", p, p.children as never),
        IconButton: () => el("IconButton"),
        Label: () => el("Label"),
        leadingDirection: (isRtl: boolean) => (isRtl ? -1 : 1),
        radius: { xl: 20, md: 12 },
        Row: () => el("Row"),
        shouldCommitEdgeSwipe: (dx: number, vx: number, dir: 1 | -1) => dx * dir >= 64 || (dx * dir >= 16 && vx * dir >= 500),
        space: { xs: 4, sm: 8, md: 12, lg: 16 },
        T: (p: Record<string, unknown>) => el("T", p, p.children as never),
        Tap: (p: Record<string, unknown>) => el("Tap", p, p.children as never),
        tint: (c: string) => c,
        useBackLayer: () => {},
        useShape: () => ({ duo: false }),
        useTheme: () => ({ colors: COLORS, dark: false, control: { row: 54, button: { md: 46 } } }),
      },
      "../../../link-host/routine-chat.mjs": { isRoutineChat: () => false },
      "./computers": { runComputerChoice: () => {} },
      "./useWorkAccess": { useWaitingCount: () => 0, useWorkAccess: () => () => undefined },
      "./useCarousel": { useCarousel: () => ({ fixed: null, unified: false }) },
      "./homeBot": { showsBotList: () => false },
    }) as { default: React.ComponentType };

    const mounted = await mount(el(mod.default));
    const panel = mounted.root.root.findByType("Glass").props.style;
    const ledger = mounted.root.root.findAllByType("Tap").filter(tap => tap.props.accessibilityLabel === "Ledger");
    assert.equal(ledger.length, 1, "a pinned app has exactly one shortcut, in More or in Tabs");
    assert.equal(ledger[0].props.accessibilityState.selected, true);
    assert.equal(panel.backgroundColor, COLORS.canvas, "the dock must stay covered even before the native glass renders");
    const dismissPan = h.pans[h.pans.length - 1]!;
    assert.equal(dismissPan.activeOffsetX, rtl ? 14 : -14);
    assert.equal(dismissPan.failOffsetX, rtl ? -EDGE_SWIPE.FAIL_OPPOSITE_X : EDGE_SWIPE.FAIL_OPPOSITE_X);
    assert.deepEqual(dismissPan.failOffsetY, [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y]);

    // Short drag cancels midway without closing.
    dismissPan.onDeactivate?.({ canceled: false, translationX: rtl ? 20 : -20, translationY: 0, velocityX: 0, velocityY: 0 });
    assert.equal(closed, 0);

    // Dragging toward leading edge past threshold closes the drawer once; rapid repeat never double-pops.
    dismissPan.onDeactivate?.({ canceled: false, translationX: rtl ? 90 : -90, translationY: 0, velocityX: 0, velocityY: 0 });
    dismissPan.onDeactivate?.({ canceled: false, translationX: rtl ? 90 : -90, translationY: 0, velocityX: 0, velocityY: 0 });
    assert.equal(closed, 1);

    await mounted.unmount();
    const reopened = await mount(el(mod.default));
    const outside = reopened.root.root.findByProps({ accessibilityLabel: "Close drawer" });
    assert.equal(outside.props.style, rn.StyleSheet.absoluteFill);
    assert.equal(outside.findAllByType("Glass").length, 0, "the menu itself is outside the dismiss target");
    await act(async () => outside.props.onPress());
    assert.equal(closed, 2, "tapping the backdrop pops only the drawer");
    await reopened.unmount();
  }
});

test("SwipeAway: a sheet with no swipe of its own is dragged away by its header or its leading edge", async () => {
  const run = async (props: { leaves?: boolean } = {}) => {
    const h = makeGestureHarness();
    let closed = 0;
    const { SwipeAway } = phoneModuleForPlatform("../src/ui/SwipeAway", "ios", {
      "react-native": makeRN({ width: 951, height: 669 }),
      "react-native-gesture-handler": h.gestureHandler,
      "react-native-reanimated": h.reanimated,
      "react-native-worklets": h.worklets,
    }) as { SwipeAway: React.ComponentType<{ close: () => void; leaves?: boolean; children?: unknown }> };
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

  // A work page closes once it has slid off.
  const page = await run({ leaves: true });
  await act(async () => page.down.onDeactivate?.(end(0, 120)));
  await act(async () => page.side.onDeactivate?.(end(90, 0)));
  assert.equal(page.closed(), 2);
  await page.unmount();
});
