// Exercise the compiled screen effects with native drawing and network I/O replaced by counters.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el, useEffect, useImperativeHandle, useRef } from "react";
import { create } from "zustand";
import * as feedModel from "../src/features/chat/feedModel";
import { mount, phoneModule } from "./render-phone";
import { layoutBoxes } from "./yoga-layout";
import { useApp } from "../src/state/store";
import { scopeId } from "../src/state/unified";
import { formatCacheShort, cacheTone } from "../src/features/chat/cacheWindow";

const visible = () => create(() => ({ active: true, shown: true }));
function gates(state: ReturnType<typeof visible>) {
  return {
    "@/state/useAppActive": { useAppActive: (on: boolean) => state((s) => on && s.active) },
    "@/ui/useOnShow": { useOnShow: (on = true) => state((s) => on && s.shown) },
  };
}

test("a working task pauses when scrolled out of the window and resumes at partial visibility", async (t) => {
  let y = 820;
  function View({ ref, children }) {
    useImperativeHandle(ref, () => ({ measureInWindow: (read) => read(0, y, 40, 40) }));
    return children;
  }
  const { TaskScroll, WorkingFace } = phoneModule("../src/features/work/Work", {
    "@/features/home/InboxUpdates": {},
    "@/features/home/useWorkAccess": {},
    "@/features/bots/FaceScroll": { FaceScroll: "FaceScroll" },
    "expo-router": {}, "@react-native-menu/menu": {}, "lucide-react-native": {},
    "react-native": { View, useWindowDimensions: () => ({ height: 800 }) },
    "@/ui": { BotAvatar: "Face" },
    "@/state/link": {}, "@/state/prefs": {}, "@/state/hooks": {}, "@/features/chat/navigate": {},
    "@/features/projects/colors": {}, "./bits": {}, "./notifyTargets": {}, "./cron": {}, "./overview": {},
  });
  const screen = await mount(el(TaskScroll, null, el(WorkingFace, { bot: { id: "bot" } })));
  t.after(screen.unmount);
  const still = () => screen.root.root.findByType("Face").props.still;
  const scroll = (top: number) => act(async () => {
    y = top;
    screen.root.root.findByType("FaceScroll").props.onViewportChange();
  });
  assert.equal(still(), true);
  await scroll(790);
  assert.equal(still(), false);
  await scroll(-40);
  assert.equal(still(), true);
  await scroll(-39);
  assert.equal(still(), false);
});

test("a covered worker makes no reads, slow reads coalesce changes, and the final detail arrives", async (t) => {
  const visibility = visible();
  const hooks = gates(visibility);
  const work = create(() => ({ chatId: "c", id: "w", label: "Worker", status: "running", started: 0, steps: 1 }));
  const calls: ((value: null) => void)[] = [];
  const Worker = phoneModule("../src/features/chat/WorkerThread", {
    "@legendapp/list/react-native": { LegendList: "List" },
    "@react-native-menu/menu": { MenuView: "Menu" },
    "expo-router": { router: {}, useLocalSearchParams: () => ({ chatId: "c", id: "w" }) },
    "lucide-react-native": { ChevronDown: "Chevron", ChevronLeft: "Chevron", CircleDashed: "Circle", Wrench: "Wrench" },
    "react-native": { Platform: { select: () => "" }, StyleSheet: {}, View: "View" },
    "react-native-keyboard-controller": { KeyboardStickyView: "Sticky", useKeyboardState: () => 0 },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "@/state/link": { api: { childWorkDetail: () => new Promise((resolve) => calls.push(resolve)) }, hostView: () => ({}) },
    "@/state/hooks": { useBots: () => [], useCan: () => true, useChat: () => undefined, useHostCapability: () => true, useWatchedChat() {} },
    "@/state/store": { showToast() {}, useApp: (pick: (state: unknown) => unknown) => pick({ parts: {}, pairing: null }) },
    "@/state/unified": { hostOfId: () => "host" },
    ...hooks,
    "@/ui": { ...hooks["@/ui/useOnShow"], useTheme: () => ({ colors: {} }), space: {}, radius: {}, Page: "Page", Tap: "Tap", T: "Text", Badge: "Badge", Button: "Button", IconButton: "IconButton", EmptyState: "Empty" },
    "./CrewCard": {}, "./navigate": {}, "./RequestPanel": {}, "./RunActivity": {}, "./WorkerChatRows": {}, "./feedModel": feedModel,
    "./useElapsedClock": { useElapsedClock: () => Date.now() },
    "./workers": { DOT: {}, WorkerMark: "Mark", useChatWorkers: () => [], useChildWork: () => [work()] },
  }).default;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const screen = await mount(el(Worker));
  t.after(screen.unmount);
  await act(async () => visibility.setState({ shown: false }));
  for (let steps = 2; steps < 12; steps++) await act(async () => work.setState({ steps }));
  await act(async () => calls[0](null));
  assert.equal(calls.length, 1);
  await act(async () => visibility.setState({ shown: true, active: false }));
  await act(async () => t.mock.timers.tick(6000));
  assert.equal(calls.length, 1);
  await act(async () => visibility.setState({ active: true }));
  assert.equal(calls.length, 2);
  await act(async () => t.mock.timers.tick(4000));
  await act(async () => work.setState({ steps: 12 }));
  await act(async () => work.setState({ status: "completed" }));
  assert.equal(calls.length, 2, "never overlap slow reads");
  await act(async () => calls[1](null));
  assert.equal(calls.length, 3);
  await act(async () => calls[2](null));
  await act(async () => t.mock.timers.tick(4000));
  assert.equal(calls.length, 3);
  assert.equal(screen.root.root.findByType("List").props.data[0].key, "gone");
  assert.equal(screen.root.root.findByType("List").props.scrollsToTop, false, "worker history ignores native header taps too");
});

test("project menus share a read and only finishing work in the same folder invalidates the counts", async (t) => {
  const visibility = visible();
  const chats = [
    { id: "mine", projectId: "p" }, { id: "other", projectId: "q" },
    { id: "shared", projectId: "shared", folder: "a" }, { id: "remote", projectId: scopeId("other-host", "p"), folder: "a" },
    { id: "sibling", projectId: "p", folder: "a" }, { id: "elsewhere", projectId: "p", folder: "b" },
  ];
  const parts = { projects: [{ id: "p", folder: "a" }], chats };
  useApp.setState({ pairing: { serverId: "host" }, parts } as never);
  const update = (...active: string[]) => act(async () => useApp.setState({ parts: { ...parts, live: { active } } } as never));
  let calls = 0;
  const { useChangeCounts, readProjectChanges } = phoneModule("../src/features/chat/useChangeCounts", {
    ...gates(visibility),
    "@/state/link": { api: { projectChanges: async (_project: string, _folder: string, detail?: string) =>
      detail === "counts" ? { repo: true, added: ++calls, removed: 0 } : { repo: true, added: 37, removed: 9 } } },
  });
  function Menu() { return el("Counts", useChangeCounts("p", "a")); }
  const screen = await mount(el("Menus", {}, el(Menu), el(Menu)));
  t.after(screen.unmount);
  assert.equal(calls, 1);
  await update("elsewhere", "other", "remote");
  await update("sibling");
  assert.equal(calls, 1);
  await update("other");
  assert.equal(calls, 2, "same size active list, sibling finished");
  await act(async () => { await readProjectChanges("p", "a"); });
  assert.deepEqual(screen.root.root.findAllByType("Counts").map((item) => item.props.added), [37, 37]);
  await act(async () => visibility.setState({ active: false }));
  await update("mine");
  await update();
  assert.equal(calls, 2);
  await act(async () => visibility.setState({ active: true }));
  assert.equal(calls, 3);
  await update("shared");
  await update();
  assert.equal(calls, 4, "another project edited this checkout");
});

test("two cache labels share deadlines, skip hidden updates and resume at the correct warning and expiry", async (t) => {
  const visibility = visible();
  const { useCacheClock, useCacheVisible, nextCacheChange } = phoneModule("../src/features/chat/useCacheClock", gates(visibility));
  const cache = { status: "warm", ttlObserved: "5m", expiresAt: 180_000 } as const;
  assert.equal(nextCacheChange(cache, 0), 30_001);
  assert.equal(nextCacheChange({ ...cache, status: "estimated" }, 0), 180_000);
  assert.equal(nextCacheChange({ ...cache, status: "broken" }, 0), Infinity);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const starts = t.mock.method(global, "setTimeout");
  function Label() {
    const now = useCacheClock(cache, useCacheVisible());
    return el("Label", { text: formatCacheShort(cache, now), tone: cacheTone(cache, now) });
  }
  const screen = await mount(el("Labels", {}, el(Label), el(Label)));
  t.after(screen.unmount);
  const labels = () => screen.root.root.findAllByType("Label").map((r) => r.props.text + "/" + r.props.tone);
  const tick = (ms: number) => act(async () => t.mock.timers.tick(ms));
  assert.equal(starts.mock.calls.filter((c) => c.arguments[1] === 30_001).length, 1);
  await tick(30_001);
  assert.deepEqual(labels(), ["2m left/success", "2m left/success"]);
  await tick(29_999);
  assert.deepEqual(labels(), ["2m left/warning", "2m left/warning"]);
  await act(async () => visibility.setState({ shown: false }));
  const before = starts.mock.callCount();
  await tick(60_001);
  assert.equal(starts.mock.callCount(), before);
  await act(async () => visibility.setState({ shown: true }));
  assert.deepEqual(labels(), ["<1m left/warning", "<1m left/warning"]);
  await tick(59_999);
  assert.deepEqual(labels(), ["expired/muted", "expired/muted"]);
});

test("one busy host only accelerates its own update checks", async (t) => {
  const times = new Map<string, number>();
  const state = { results: { h0: { kind: "restarting" } }, updates: {} };
  const { useFleetUpdates } = phoneModule("../src/features/settings/useFleet", {
    "@/state/hooks": {}, "@/state/link": {}, "@/state/prefs": {}, "@/ui": { useOnShow: () => true },
    "@/state/useAppActive": { useAppActive: () => true },
    "@/state/fleet": {
      useFleet: (select) => select(state),
      readHostUpdate: (id: string) => times.set(id, (times.get(id) ?? 0) + 1),
    },
  });
  const hosts = Array.from({ length: 5 }, (_, i) => ({ id: "h" + i, state: i ? "online" : "offline" }));
  function Settings() { useFleetUpdates(hosts); return null; }
  t.mock.timers.enable({ apis: ["setInterval"] });
  const screen = await mount(el(Settings));
  t.after(screen.unmount);
  times.clear();
  t.mock.timers.tick(60_000);
  assert.deepEqual([...times.values()].sort((a, b) => a - b), [2, 2, 2, 2, 20]);
});

test("the resting action never rescans 500 steps as the dots move", async (t) => {
  const { WorkingChat } = await import("./working-chat");
  let scans = 0;
  const steps = new Proxy(Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: "read", status: "Done", started: i })), {
    get(target, key) {
      if (key === "filter" || key === "499") scans++;
      return Reflect.get(target, key);
    },
  });
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 10_000 });
  useApp.setState({ running: { c: { id: "r", chatId: "c", status: "Working", time: 1000, steps } }, parts: {} } as never);
  const screen = await mount(el(WorkingChat, { chatId: "c" }));
  t.after(screen.unmount);
  const spoken = () => screen.root.root.findAllByProps({ testID: "live-bubble" })[0].props.accessibilityLabel;
  const first = spoken();
  assert.equal(first, "Working");
  assert.ok(scans > 0);
  scans = 0;
  for (let i = 0; i < 3; i++) await act(async () => t.mock.timers.tick(1000));
  assert.equal(spoken(), first);
  assert.equal(scans, 0);
});

test("scrolling an image job away removes its loader and keeps the progress and size", async (t) => {
  const { ImageGenRow } = phoneModule("../src/features/chat/ImageGenRow", {
    "expo-image": {}, "expo-router": {}, "lucide-react-native": {}, "react-native": { View: "View" },
    "@/state/link": {}, "@/ui": {
      useMotion: () => true, useTheme: () => ({ colors: {} }), space: {}, radius: {}, LoadingGrid: "Grid", T: "T",
    },
    "../artifacts/data": { useMessageLinks: () => ({ media: [] }) }, "./feedLook": { useFeedWidth: () => 360 },
  });
  const item = { id: "i", prompt: "forest", count: 1, status: "working", width: 512, height: 512, runWorking: true, progress: "Drawing" };
  const row = (inView: boolean) => el(ImageGenRow, { item, inView });
  const screen = await mount(row(true));
  t.after(screen.unmount);
  const box = () => screen.root.root.find((n) => !!n.props.accessibilityState?.busy).props;
  const size = box().style;
  assert.equal(screen.root.root.findAllByType("Grid").length, 1);
  await act(async () => screen.root.update(row(false)));
  assert.equal(screen.root.root.findAllByType("Grid").length, 0);
  assert.deepEqual(box().style, size);
  assert.match(JSON.stringify(screen.root.toJSON()), /Drawing/);
  await act(async () => screen.root.update(row(true)));
  assert.equal(screen.root.root.findAllByType("Grid").length, 1);
});

test("silent or hidden voice strips skip animation without interrupting audio or iOS PiP updates", async (t) => {
  const visibility = visible();
  const targets: number[] = [];
  const levels: number[] = [];
  let starts = 0;
  let stops = 0;
  let emit: (state: object) => void;
  class Controller {
    subscribe(send: typeof emit) { emit = send; return () => {}; }
    start() { starts++; }
    end() { stops++; }
  }
  const { useLiveSession } = phoneModule("../src/features/voice/useLiveSession", {
    "react-native": { Platform: { OS: "ios" }, Animated: {
      Value: class { stopAnimation() {} },
      timing: (_, opts) => ({ start: () => targets.push(opts.toValue) }),
    } },
    "@/state/hooks": { useCapability: () => true },
    "@/data/botLook": { colorsOf: () => [], lookOf: () => ({}) },
    "@/ui": { useTheme: () => ({}) },
    "@/ui/useMotion": { useMotion: () => visibility((s) => s.shown) },
    "@/state/useAppActive": { useAppActive: () => false },
    "./liveCall": {}, "./live/session": { LiveSessionController: Controller, phoneLiveKit: () => ({}) },
    "./workingSound": { liveWorkingSound: { start() {}, stop() {}, onSound: () => () => {} }, phoneWorkingLevel() {} },
    "./botVoice": { effectiveLive: () => ({ provider: "openai" }) },
    "./pip": {
      createVoicePiPBridge: () => ({ start() {}, stop() {}, update: (s) => levels.push(s.level) }),
      resolveBotPiPColors: () => [],
    },
    "../../../modules/botkins-audio": {}, "./native": { audioModule() {} },
    "./state": { useVoiceSupported: () => true, useVoiceSettings: () => ({}) },
  });
  function Dock() {
    const call = useLiveSession({ callId: 1, chatId: "c", botId: "b", computer: "pc", typing: false });
    return el("Dock", { status: call.status });
  }
  const screen = await mount(el(Dock));
  t.after(screen.unmount);
  const state = { started: true, status: "listening", input: "conversation", metered: true, captions: [], muted: false };
  const sample = (level: number, extra = {}) => act(async () => emit({ ...state, level, ...extra }));
  await sample(0.25);
  await sample(0.25);
  await sample(0.36, { muted: true });
  await sample(0.49, { input: "push", holding: false });
  await act(async () => visibility.setState({ shown: false }));
  await sample(0.4, { status: "speaking" });
  assert.deepEqual(targets, [0.75]);
  assert.deepEqual(levels, [0.25, 0.25, 0.36, 0.49, 0.4]);
  assert.equal(screen.root.root.findByType("Dock").props.status, "speaking");
  await act(async () => visibility.setState({ shown: true }));
  await sample(0.25, { input: "push", holding: true });
  assert.deepEqual(targets, [0.75, 0.75]);
  assert.equal(starts, 1);
  assert.equal(stops, 0);
});

test("the thinking scene stops offscreen, under a sheet, in background, with less motion and on close", async () => {
  const state = create(() => ({ focused: true, active: true, shown: true, setting: true, reduced: false }));
  let y = 40, loops = 0, taps = 0, springs = 0;
  const frames = new Set<(event: { timestamp: number }) => void>();
  const changes: string[] = [];
  function View({ ref, children, ...props }) {
    useImperativeHandle(ref, () => ({ measureInWindow: (read) => read(0, y, 224, 70) }));
    return el("View", props, children);
  }
  const { ThinkingSlider, useThinkingViewport } = phoneModule("../src/features/models/ThinkingSlider", {
    "react-native": { View, useWindowDimensions: () => ({ width: 320, height: 640 }) },
    "expo-router": { useIsFocused: () => state((s) => s.focused) },
    "react-native-gesture-handler": { GestureDetector: "Gesture", useCompetingGestures: (pan) => pan, usePanGesture: (pan) => pan, useTapGesture() {} },
    "react-native-worklets": { scheduleOnRN: (fn, ...args) => fn(...args) }, "lucide-react-native": {},
    "react-native-reanimated": {
      __esModule: true, default: { View: "Animated" }, cancelAnimation() {},
      useSharedValue: (value) => useRef({ value }).current, useAnimatedStyle: (fn) => fn(),
      withTiming: (v) => v, withSpring: (v) => { springs++; return v; },
      useFrameCallback: (callback) => useEffect(() => { frames.add(callback); return () => { frames.delete(callback); }; }, [callback]),
    },
    "./ThinkingArt": { ThinkingArt: "Art" },
    "@/state/prefs": { usePrefs: (read) => read({ thinkingStyle: "coast", avatarAnimations: true }) },
    "@/ui": { useTheme: () => ({ colors: {} }), Glass: "Glass", T: "T", Tap: "Tap", space: {}, haptic: { select() { taps++; } } },
    "@/ui/useMotion": {
      useMotion: (enabled = true) => state((s) => enabled && s.active && s.shown && s.setting && !s.reduced),
      useLoopLedger: (_, run) => useEffect(() => { if (run) { loops++; return () => { loops--; }; } }, [run]),
    },
  });
  function Page({ value, levels = ["lite", "balanced", "ultra"] }) {
    const viewport = useThinkingViewport();
    return el("Page", { scroll: viewport.measure }, el(ThinkingSlider, { viewport, levels, value, onChange: (v) => changes.push(v) }));
  }
  const screen = await mount(el(Page, { value: "balanced" }));
  const slider = () => screen.root.root.findByProps({ accessibilityRole: "adjustable" }).props;
  const check = (n) => assert.deepEqual([frames.size, loops], [n, n]);
  await act(async () => slider().onLayout({ nativeEvent: { layout: { width: 224 } } }));
  check(1);
  const phase = screen.root.root.findByType("Art").props.phase;
  const tick = (timestamp) => frames.forEach((f) => f({ timestamp }));
  tick(100); tick(160);
  const before = phase.value;
  tick(180); assert.equal(phase.value, before);
  tick(220); assert.ok(phase.value > before);
  const scroll = (top) => act(async () => { y = top; screen.root.root.findByType("Page").props.scroll(); });
  await scroll(640); check(0);
  await scroll(-69); check(1);
  await scroll(-70); check(0);
  await scroll(100); check(1);
  for (const key of ["focused", "shown", "active", "setting", "reduced"]) {
    await act(async () => state.setState({ [key]: key === "reduced" })); check(0);
    await act(async () => state.setState({ [key]: key !== "reduced" })); check(1);
  }
  await act(async () => state.setState({ reduced: true }));
  const prior = springs;
  assert.equal(slider().accessibilityValue.text, "Balanced");
  slider().onAccessibilityAction({ nativeEvent: { actionName: "increment" } });
  await act(async () => screen.root.update(el(Page, { value: "ultra" })));
  assert.equal(slider().accessibilityValue.text, "Ultra");
  slider().onAccessibilityAction({ nativeEvent: { actionName: "increment" } });
  slider().onAccessibilityAction({ nativeEvent: { actionName: "decrement" } });
  assert.deepEqual(changes, ["ultra", "balanced"]);
  assert.equal(taps, 2);
  const drag = screen.root.root.findByType("Gesture").props.gesture;
  drag.onActivate({ x: 209, velocityX: 0 });
  drag.onUpdate({ x: 69, velocityX: -400 });
  await act(async () => screen.root.update(el(Page, { value: "lite" })));
  assert.ok(screen.root.root.findByType("Art").props.effort.value > 0, "a parent update during reduced-motion drag doesn't snap early");
  drag.onUpdate({ x: 66, velocityX: -20 });
  const effort = screen.root.root.findByType("Art").props.effort;
  assert.ok(effort.value > 0 && effort.value < 0.25, "direct scrubbing between stops");
  drag.onFinalize({ x: 59, canceled: false });
  assert.equal(effort.value, 0);
  assert.equal(changes.at(-1), "lite");
  assert.equal(taps, 3, "only a stop change taps");
  assert.equal(springs, prior);
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
  await act(async () => screen.root.update(el(Page, { value: "xhigh", levels })));
  for (const width of [356, 296]) {
    await act(async () => slider().onLayout({ nativeEvent: { layout: { width } } }));
    const buttons = screen.root.root.findAllByType("Tap");
    const text = () => layoutBoxes(screen.root.toJSON(), width, 300).then(boxes => boxes.filter(box => box.label.includes(":T(")));
    const measured = await text();
    await act(async () => buttons.forEach((button, i) => button.findByType("T").props.onLayout({ nativeEvent: { layout: measured[i] } })));
    const captions = await text();
    for (const [i, caption] of captions.entries()) {
      const notch = 28 + i * (width - 56) / 6;
      assert.ok(Math.abs(caption.x + caption.width / 2 - notch) < 0.5, caption.label);
      assert.equal(buttons[i].props.accessibilityState.selected, i === 3);
      if (i !== 3) {
        buttons[i].props.onPress();
        assert.equal(changes.at(-1), levels[i]);
      }
    }
    assert.equal(captions.length, 7);
    check(0);
  }
  await act(async () => state.setState({ reduced: false })); check(1);
  await screen.unmount(); check(0);
});
