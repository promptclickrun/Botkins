// Nothing animates when it can't be seen (ENERGY.md). This mounts the real components with the real
// motion hooks, and counts what is running: the ledger's loops and scheduled passes, plus any native
// or Reanimated loop that never told the ledger.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { act, createContext, createElement as el, type ReactNode, useState } from "react";
import { ledgerSnapshot, setLedgerEnabled } from "../src/state/ledger";
import * as onShowRules from "../src/ui/onShow";
import { mount, phoneModule } from "./render-phone";

setLedgerEnabled(true);

/** Native and Reanimated loops that are running now. */
const native = new Set<object>();
const running = () => native.size + ledgerSnapshot().activeByKind.animation;
const owners = () => ledgerSnapshot().active.filter((entry) => entry.kind === "animation").map((entry) => entry.owner).sort();

/* ------------------------------------------------------------------ the phone */

const appListeners = new Set<() => void>();
const AppState = {
  currentState: "active",
  addEventListener: (_: string, listener: () => void) => {
    appListeners.add(listener);
    return { remove: () => void appListeners.delete(listener) };
  },
};
const foreground = async (on: boolean) => act(async () => {
  AppState.currentState = on ? "active" : "background";
  for (const listener of [...appListeners]) listener();
});

const still = { start() {}, stop() {} };
const loop = () => {
  const run = { start: () => void native.add(run), stop: () => void native.delete(run) };
  return run;
};
const reactNative = {
  AppState, View: "View", Text: "Text", Image: "Image", Pressable: "Pressable", Modal: "Modal",
  Platform: { OS: "android", select: (from: Record<string, unknown>) => from.android ?? from.default },
  Alert: {}, I18nManager: { isRTL: false }, StyleSheet: { absoluteFill: {}, hairlineWidth: 1 },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
  Animated: { View: "AnimatedView", loop, timing: () => still, sequence: () => still, spring: () => still, stagger: () => still },
  Easing: { linear: (v: number) => v, ease: (v: number) => v, inOut: (e: unknown) => e },
  useAnimatedValue: () => useState(() => ({ setValue() {}, interpolate: () => 0 }))[0],
};
const shared = () => useState(() => {
  let held: unknown = 0;
  const value = {
    get value() { return held; },
    set value(next: unknown) {
      held = next;
      if ((next as { forever?: boolean })?.forever) native.add(value);
      else native.delete(value);
    },
  };
  return value;
})[0];
const reanimated = {
  __esModule: true, default: { View: "AnimatedView" },
  useSharedValue: shared, useAnimatedStyle: () => ({}), cancelAnimation: (value: object) => void native.delete(value),
  withTiming: () => ({}), withSpring: () => ({}), withRepeat: (_: unknown, times: number) => ({ forever: times === -1 }),
  Easing: { linear: 0, ease: 0, inOut: () => 0, bezier: () => 0 }, FadeIn: { duration: () => undefined },
};

/* ------------------------------------------------------------------ navigation */

const NavigationContext = createContext<object | undefined>(undefined);
const NavigationRouteContext = createContext<{ key: string } | undefined>(undefined);
const navListeners = new Set<() => void>();
let routes = [{ key: "page", name: "bot/[id]/index" }];
const navigation = {
  getState: () => ({ type: "stack", key: "root", index: routes.length - 1, routes }),
  getParent: () => undefined,
  addListener: (event: string, listener: () => void) => {
    if (event === "state") navListeners.add(listener);
    return () => void navListeners.delete(listener);
  },
};
const go = async (...names: string[]) => act(async () => {
  routes = [routes[0]!, ...names.map((name) => ({ key: name, name }))];
  for (const listener of [...navListeners]) listener();
});
/** A screen of the root stack, by its route. */
const Screen = ({ route = "page", children }: { route?: string; children: ReactNode }) =>
  el(NavigationContext.Provider, { value: navigation }, el(NavigationRouteContext.Provider, { value: { key: route } }, children));

/* ------------------------------------------------------------------ the real modules */

/** Stands for a module that is compiled further down: the two import each other. */
const later = <T extends object>(module: () => T): T => new Proxy({} as T, { get: (_, name) => (...args: unknown[]) => (module() as any)[name](...args) });
const has = (path: string) => existsSync(new URL(path, import.meta.url));
const prefs = { usePrefs: (pick: (state: object) => unknown) => pick({ avatarAnimations: true, backdrop: "clean" }) };
const theme = { useTheme: () => ({ dark: false, colors: {} }), space: {}, radius: {}, tint: () => "", lift: () => ({}) };

const appActive = phoneModule("../src/state/useAppActive", { "react-native": reactNative });
const onShow = phoneModule("../src/ui/useOnShow", { "expo-router/react-navigation": { NavigationContext, NavigationRouteContext }, "./onShow": onShowRules });
const reduced = has("../src/ui/reducedMotion.ts") ? phoneModule("../src/ui/reducedMotion", { "react-native": reactNative }) : later(() => avatar);
const motion = phoneModule("../src/ui/useMotion", { "@/state/prefs": prefs, "@/state/useAppActive": appActive, "./useOnShow": onShow, "./BotAvatar": later(() => avatar), "./reducedMotion": reduced });
const face = phoneModule("../src/ui/faceMotion", { "react-native": reactNative, "./useMotion": motion, "./useOnShow": onShow, "@/state/useAppActive": appActive });
const look = { head: { name: "Blue", left: 85, right: 158, y: 121, tx: 0, ty: 0, scale: 1 }, eyes: "oval", ink: "black", image: 1 };
const svg = { __esModule: true, default: "Svg", Circle: "Circle", Ellipse: "Ellipse", G: "G", Path: "Path", Text: "SvgText", Defs: "Defs", LinearGradient: "Gradient", Rect: "Rect", Stop: "Stop" };
const avatar = phoneModule("../src/ui/BotAvatar", {
  "react-native": reactNative, "react-native-svg": svg, "expo-image": { Image: "Image" }, "@/state/useAppActive": appActive,
  "@/data/downloadedFaces": { useFaces: () => null }, "@/data/botLook": { lookOf: () => ({}), resolveLook: () => look },
  "@/state/prefs": prefs, "./useOnShow": onShow, "./faceMotion": face, "./reducedMotion": reduced, "./avatarMotion": { useAvatarMotion: () => false },
});
const grid = phoneModule("../src/ui/LoadingGrid", {
  "react-native": reactNative, "./theme": theme, "./useMotion": motion, "./faceMotion": face,
  "../../assets/cove/beacon-night.jpg": 1, "../../assets/cove/beacon-day.jpg": 1,
});
const skeleton = phoneModule("../src/ui/Skeleton", {
  "react-native": reactNative, "react-native-svg": svg, "@react-native-masked-view/masked-view": { __esModule: true, default: "Masked" },
  "@/state/prefs": prefs, "./theme": theme, "./useMotion": motion, "./faceMotion": face, "./LoadingGrid": grid,
});
const marks = phoneModule("../src/ui/WorkMarks", { "react-native": reactNative, "lucide-react-native": { CircleDashed: "Ring" }, "./useMotion": motion, "./faceMotion": face });
const liquid = phoneModule("../src/ui/liquid-glass/LiquidLoaders", {
  "react-native": reactNative, "react-native-reanimated": reanimated, "expo-linear-gradient": { LinearGradient: "Gradient" },
  "../Text": { T: "T" }, "../theme": theme, "../useMotion": motion, "../faceMotion": face,
});
const prompt = phoneModule("../src/ui/TextPrompt", { "react-native": reactNative, "./Button": { Button: "Button" }, "./Field": { Field: "Field" }, "./Text": { T: "T" }, "./theme": theme }, "android");
const pages = phoneModule("../src/features/face/layout/ChatPages", {
  "react-native": reactNative, "react-native-reanimated": reanimated,
  "@/ui": { useBackLayer() {}, useMotion: motion.useMotion, useTheme: theme.useTheme },
  "@/ui/Screen": { WorkPage: createContext(undefined) }, "@/ui/SwipeAway": { SwipeAway: ({ children }: { children: ReactNode }) => children },
});

const slider = phoneModule("../src/features/models/ThinkingSlider", {
  "react-native": { ...reactNative, useWindowDimensions: () => ({ width: 393, height: 852 }) }, "react-native-reanimated": reanimated,
  "react-native-gesture-handler": { GestureDetector: "Gesture", useCompetingGestures: (pan: unknown) => pan, usePanGesture: (pan: unknown) => pan, useTapGesture() {} },
  "react-native-worklets": { scheduleOnRN() {} }, "lucide-react-native": {}, "./ThinkingArt": { ThinkingArt: "Art" },
  "@/state/prefs": prefs, "@/state/models": { effortLabel: String }, "@/ui/faceMotion": face, "@/ui/useMotion": motion,
  "@/ui": { useTheme: () => ({ dark: false, colors: { canvas: "#ffffff", ink: "#000000" } }), Glass: "Glass", T: "T", Tap: "Tap", space: {}, haptic: { select() {} } },
});

/* ------------------------------------------------------------------ what moves */

/** One of each: a working bot's face, the thinking slider, the loaders and the working marks. */
const Moving = () => el("Moving", null,
  el(avatar.BotAvatar, { bot: { id: "b" }, state: "working", size: 84, animated: true }),
  el(grid.LoadingGrid, { delay: 0 }),
  el(skeleton.Skeleton, { delay: 0 }),
  el(marks.BreathDot, { color: "red" }),
  el(marks.TurningRing, { color: "red" }),
  el(liquid.LiquidPulseDots, { delay: 0 }),
  el(slider.ThinkingSlider, { preview: "bands", levels: ["low", "high"], value: "low", onChange() {} }));
const ALL = ["BotAvatar:blink", "BotAvatar:dots", "BotAvatar:loop", "BreathDot", "LiquidPulseDots", "LoadingGrid", "Skeleton", "ThinkingSlider", "TurningRing"];

/** Where each view is in the window, for the scroller: `frame` is the scroller, the rest move together. */
const boxes = { frame: [0, 100, 400, 600], element: [0, 200, 80, 80] };
const nodes = { createNodeMock: ({ props }: { props: { style?: { name?: string } } }) => ({ measureInWindow: (then: (...box: number[]) => void) => then(...boxes[props.style?.name === "frame" ? "frame" : "element"]) }) } as never;

async function show(t: TestContext, element: ReactNode) {
  routes = routes.slice(0, 1);
  AppState.currentState = "active";
  const screen = await mount(element as never, nodes);
  t.after(async () => {
    await screen.unmount();
    assert.equal(running(), 0, "nothing is left running once unmounted: " + owners().join());
  });
  // The skeleton's light and the thinking slider start once they know their size.
  const measure = async () => act(async () => {
    for (const node of screen.root.root.findAll((n) => typeof n.type === "string" && (n.props.importantForAccessibility === "no-hide-descendants" || n.props.accessibilityRole === "adjustable") && !!n.props.onLayout))
      node.props.onLayout({ nativeEvent: { layout: { width: 300, height: 200 } } });
  });
  await measure();
  return { ...screen, measure };
}

/* ------------------------------------------------------------------ the cases */

test("on show, every one of them moves", async (t) => {
  await show(t, el(Screen, null, el(Moving)));
  assert.deepEqual(owners(), ALL);
  assert.equal(native.size, 4, "the avatar's two native loops, the grid's and the Reanimated one");
});

test("another page over it stops everything, and coming back starts it again", async (t) => {
  await show(t, el(Screen, null, el(Moving)));
  await go("chat/[id]");
  assert.deepEqual(owners(), []);
  assert.equal(running(), 0);
  await go();
  assert.deepEqual(owners(), ALL);
});

test("the app in the background stops everything", async (t) => {
  await show(t, el(Screen, null, el(Moving)));
  await foreground(false);
  assert.deepEqual(owners(), []);
  assert.equal(running(), 0);
  await foreground(true);
  assert.deepEqual(owners(), ALL);
});

test("a sheet over it stops everything, and what is in the top sheet moves", async (t) => {
  await show(t, el(Screen, null, el(Moving)));
  await go("chat/model");
  assert.deepEqual(owners(), []);
  assert.equal(running(), 0);
  await go();
  assert.deepEqual(owners(), ALL);
});

test("the top sheet keeps moving, and rests under the next one", async (t) => {
  routes = routes.slice(0, 1);
  await act(async () => void (routes = [routes[0]!, { key: "chat/model", name: "chat/model" }]));
  const screen = await mount(el(Screen, { route: "chat/model", children: el(Moving) }), nodes);
  t.after(screen.unmount);
  await act(async () => {
    for (const node of screen.root.root.findAll((n) => typeof n.type === "string" && !!n.props.onLayout && (n.props.importantForAccessibility === "no-hide-descendants" || n.props.accessibilityRole === "adjustable")))
      node.props.onLayout({ nativeEvent: { layout: { width: 300, height: 200 } } });
  });
  assert.deepEqual(owners(), ALL);
  await go("chat/model", "chat/model-info");
  assert.deepEqual(owners(), []);
});

test("a modal over it stops everything", async (t) => {
  let ask: (options: { title: string; onSubmit: () => void }) => void;
  function Host() {
    const text = prompt.useTextPrompt();
    ask = text.ask;
    return el("Host", null, el(Moving), text.node);
  }
  const screen = await show(t, el(Screen, null, el(Host)));
  await act(async () => ask({ title: "Name", onSubmit() {} }));
  assert.deepEqual(owners(), []);
  assert.equal(running(), 0);
  await act(async () => screen.root.root.findByType("Modal").props.onRequestClose());
  await screen.measure();
  assert.deepEqual(owners(), ALL);
});

test("what is inside a modal, and inside a modal over that one, keeps moving", async (t) => {
  assert.ok(has("../src/ui/Modal.tsx"), "one Modal for the app, which covers what is under it");
  // Like React Native's: a modal that isn't visible draws nothing.
  const Native = ({ visible, children }: { visible: boolean; children: ReactNode }) => (visible ? children : null);
  const { Modal } = phoneModule("../src/ui/Modal", { "react-native": { Modal: Native } });
  const Tree = ({ first, second }: { first: boolean; second: boolean }) => el(Screen, null,
    el(Moving),
    el(Modal, { visible: first }, el("First", null, el(Moving), el(Modal, { visible: second }, el(Moving)))));
  const screen = await show(t, el(Tree, { first: false, second: false }));
  const count = () => owners().length;
  const set = async (first: boolean, second: boolean) => {
    await act(async () => screen.root.update(el(Tree, { first, second })));
    await screen.measure();
  };
  await set(true, false);
  assert.equal(count(), ALL.length, "only what is in the modal");
  await set(true, true);
  assert.equal(count(), ALL.length, "only what is in the top one");
  await set(true, false);
  assert.equal(count(), ALL.length);
  await set(false, false);
  assert.deepEqual(owners(), ALL);
  // Both at once: the inner one is on top, though its effect runs first.
  await set(true, true);
  assert.equal(count(), ALL.length);
  const host = screen.root.root.findByType("First");
  assert.equal(host.findAll((n) => n.type === "Moving").length, 2);
});

test("scrolled out of its scroller, everything stops", async (t) => {
  let onScroll: () => void;
  boxes.element = [0, 200, 80, 80];
  await show(t, el(Screen, null, el(face.FaceViewport, {
    style: { name: "frame" },
    children: (handlers: { onScroll: () => void }) => {
      onScroll = handlers.onScroll;
      return el(Moving);
    },
  })));
  const scrollTo = async (y: number) => {
    boxes.element = [0, y, 80, 80];
    await act(async () => {
      onScroll();
      await new Promise((done) => setTimeout(done, 150));
    });
  };
  assert.deepEqual(owners(), ALL);
  await scrollTo(-400);
  assert.deepEqual(owners(), []);
  assert.equal(running(), 0);
  await scrollTo(200);
  // The skeleton's light was taken away with it, and needs its size again.
  assert.deepEqual(owners(), ALL);
});

const layout = (kind: "single" | "table") => ({ kind, chat: { x: 0, y: 0, width: 400, height: 800 }, work: kind === "table" ? { x: 0, y: 0, width: 400, height: 400 } : null, fold: null });
const chatPages = (props: { pages: { key: string; node: ReactNode }[]; kind?: "single" | "table"; typing?: boolean; chat?: ReactNode }) => el(Screen, null, el(pages.ChatPages, {
  box: { width: 400, height: 800, insets: { left: 0, right: 0, top: 0, bottom: 0 }, shape: {} }, layout: layout(props.kind ?? "single"), typing: !!props.typing,
  active: true, hidden: false, chat: props.chat ?? null, pages: props.pages.map((page) => ({ ...page, close() {} })),
}));

test("a chat's page under another one, and a parked one, rest and stay mounted", async (t) => {
  const under = { key: "under", node: el(Moving) };
  const screen = await show(t, chatPages({ pages: [under] }));
  assert.deepEqual(owners(), ALL, "the page in front moves");
  await act(async () => screen.root.update(chatPages({ pages: [under, { key: "front", node: null }] })));
  assert.deepEqual(owners(), [], "a page under another one");
  assert.equal(running(), 0);
  assert.equal(screen.root.root.findAllByType("Moving").length, 1, "still mounted, with its draft and its scroll");
  await act(async () => screen.root.update(chatPages({ pages: [under], kind: "table", typing: true })));
  assert.deepEqual(owners(), [], "a parked page");
  await act(async () => screen.root.update(chatPages({ pages: [under], kind: "table" })));
  await screen.measure();
  assert.deepEqual(owners(), ALL);
});

test("the chat under a page over it rests", async (t) => {
  const screen = await show(t, chatPages({ chat: el(Moving), pages: [] }));
  assert.deepEqual(owners(), ALL);
  await act(async () => screen.root.update(chatPages({ chat: el(Moving), pages: [{ key: "front", node: null }] })));
  assert.deepEqual(owners(), []);
  assert.equal(running(), 0);
});

test("a live call, its working sound and picture in picture carry on in the background and under a modal", async (t) => {
  const heard: string[] = [];
  const meter: number[] = [];
  let emit: (value: object) => void;
  class Controller {
    subscribe(send: typeof emit) { emit = send; return () => {}; }
    start() { heard.push("call starts"); }
    end() { heard.push("call ends"); }
  }
  const { useLiveSession } = phoneModule("../src/features/voice/useLiveSession", {
    "react-native": { Platform: { OS: "ios" }, Animated: {
      Value: class { stopAnimation() {} },
      timing: (_: unknown, to: { toValue: number }) => ({ start: () => void meter.push(to.toValue) }),
    } },
    "@/state/hooks": { useCapability: () => true }, "@/data/botLook": { colorsOf: () => [], lookOf: () => ({}) },
    "@/ui": theme, "@/ui/useMotion": motion, "@/state/useAppActive": appActive,
    "./liveCall": {}, "./live/session": { LiveSessionController: Controller, phoneLiveKit: () => ({}) },
    "./workingSound": { phoneWorkingLevel() {}, liveWorkingSound: { start: () => void heard.push("sound"), stop: () => void heard.push("quiet"), onSound: () => () => {} } },
    "./botVoice": { effectiveLive: () => ({ provider: "openai" }) },
    "./pip": { createVoicePiPBridge: () => ({ start() {}, stop() {}, update: (value: { status: string }) => void heard.push("pip " + value.status) }), resolveBotPiPColors: () => [] },
    "../../../modules/botkins-audio": {}, "./native": { audioModule() {}, keepAwakeModule: () => null },
    "./state": { useVoiceSupported: () => true, useVoiceSettings: () => ({}) },
  });
  const { Modal } = phoneModule("../src/ui/Modal", { "react-native": { Modal: ({ children }: { children: ReactNode }) => children } });
  function Call() {
    useLiveSession({ callId: 1, chatId: "c", botId: "b", computer: "pc", typing: false });
    return null;
  }
  const tree = (covered: boolean) => el(Screen, null, el(Call), el(Modal, { visible: covered }));
  routes = routes.slice(0, 1);
  AppState.currentState = "active";
  const screen = await mount(tree(false));
  t.after(screen.unmount);
  const say = async (status: string, level: number) => {
    heard.length = 0;
    await act(async () => emit({ started: true, status, input: "conversation", metered: true, captions: [], muted: false, level }));
    return [...heard];
  };
  assert.deepEqual(await say("listening", 0.25), ["quiet", "pip listening"]);
  assert.deepEqual(meter, [0.75]);
  await foreground(false);
  assert.deepEqual(await say("thinking", 0.36), ["sound", "pip thinking"], "in the background");
  await foreground(true);
  await act(async () => screen.root.update(tree(true)));
  assert.deepEqual(await say("thinking", 0.49), ["sound", "pip thinking"], "under a modal");
  assert.deepEqual(await say("speaking", 0.64), ["quiet", "pip speaking"]);
  assert.deepEqual(meter, [0.75], "only the drawing rested");
});
