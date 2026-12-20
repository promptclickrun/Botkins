import { test } from "node:test";
import assert from "node:assert/strict";
import { act, createContext, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";
import { countPhoneTimers } from "./phone-timers";
import { fitHeaderWork, workActions, workMenu, workPlacement } from "../src/features/chat/duoActions";
import { CustomDock } from "../src/ui/windowRegion";
import { menuBounds, workSlots } from "../src/ui/duoLayout";

test("the active header owns portrait Duo and tablet work; only a ready Touch Bar takes it away", () => {
  const portrait = { duo: true, tablet: false, active: true, sheet: false, rail: false, ready: false };
  const header = { bar: true, native: false, header: true, agents: true };
  assert.deepEqual(workPlacement(portrait), header);
  assert.deepEqual(workPlacement({ ...portrait, rail: true }), header);
  assert.deepEqual(workPlacement({ ...portrait, ready: true }), header, "old ready event after rotation");
  assert.deepEqual(workPlacement({ ...portrait, rail: true, ready: true }), { bar: true, native: true, header: false, agents: false });
  assert.deepEqual(workPlacement({ ...portrait, rail: true, ready: true, sheet: true }), { ...header, bar: false });
  assert.deepEqual(workPlacement({ ...portrait, duo: false, tablet: true }), { ...header, bar: false });
  assert.deepEqual(workPlacement({ ...portrait, duo: false }), { ...header, bar: false, agents: false });
  assert.deepEqual(workPlacement({ ...portrait, active: false }), { bar: false, native: false, header: false, agents: false });
});

test("Duo native overflow and portrait chat work never duplicate the shortcuts", () => {
  const all = workActions({ todos: "1/3", agents: "2", activity: "", panes: 1, pulls: 1, queued: 1 });
  for (let count = 0; count <= all.length; count++) for (let slots = 1; slots <= 7; slots++) {
    const actions = all.slice(0, count);
    const { buttons, choices } = workMenu(actions, slots, true);
    const direct = buttons.filter(item => item.key !== "more");
    assert.equal(buttons.length, Math.min(count, slots));
    assert.equal(buttons.at(-1)?.key === "more", count > slots);
    assert.deepEqual([...direct, ...choices], actions);
    if (count > slots) assert.equal(buttons.at(-1)?.value, String(choices.length));
  }
  const fallback = workMenu(all, 0, false);
  assert.deepEqual(fallback.buttons, []);
  assert.deepEqual(fallback.choices.map(item => item.key), ["activity", "pr", "queue"]);
  assert.deepEqual(workMenu(all.slice(0, 3), 3, false).choices, []);
});

test("active Duo cover keeps Todos, Side panes and an ellipsis above four tabs", async t => {
  const { DuoBar, WorkChoices } = phoneModule("../src/features/chat/DuoWork", {
    "./useElapsedClock": { useElapsedClock: Date.now },
    "react-native-gesture-handler": {}, "@/ui/SwipeAway": {},
    expo: { requireNativeView: () => "Anchor" },
    "../../../modules/botkins-fold": { Fold: { hasWorkBar: () => true } },
    "react-native": {}, "lucide-react-native": { Users: "Users", Activity: "Activity", GitPullRequest: "PR" },
    "@/ui/Screen": {}, "@/ui": { Row: "Row", Sheet: "Sheet", useTheme: () => ({ colors: {} }) },
  });
  const actions = workActions({ todos: "3/4", panes: 1, agents: "1 done", activity: "", pulls: 1, queued: 0 });
  const { buttons, choices } = workMenu(actions, workSlots(678, 4), true);
  const picks: string[] = [];
  const pick = (key: string) => picks.push(key);
  const { root, unmount } = await mount(el(DuoBar, { actions: buttons, pick, onReady() {} }));
  t.after(unmount);
  const anchor = root.root.findByType("Anchor" as never);
  assert.deepEqual(anchor.props.items.map((item: { key: string }) => item.key), ["todos", "panes", "more"]);
  assert.equal(anchor.props.items[2].symbol, "ellipsis");
  assert.equal(anchor.props.items[2].value, "3");
  await act(() => anchor.props.onWorkPress({ nativeEvent: { key: "more" } }));
  assert.deepEqual(picks, ["more"]);
  await act(() => root.update(el(WorkChoices, { actions: choices, pick })));
  const rows = root.root.findAllByType("Row" as never);
  assert.deepEqual(rows.map(row => row.props.title), ["Agents, 1 done", "Activity", "Pull requests, 1"]);
  for (const row of rows) row.props.onPress();
  assert.deepEqual(picks, ["more", "agents", "activity", "pr"]);
});

test("the work targets never exceed the measured space, even with a long count or only one action", () => {
  for (const fraction of [undefined, "1/2", "12/345", "1200/22000"]) for (const agents of [true, false]) for (let width = 0; width <= 1024; width++) {
    const fit = fitHeaderWork(width, 206, fraction, agents);
    const count = Number(!!fraction) + Number(agents);
    assert.equal(Number(!!fit.todo) + Number(fit.agents), Math.max(0, Math.min(count, Math.floor((width - 206) / 44))));
    assert.ok(fit.used <= Math.max(0, width - 206));
    assert.equal(!!fit.todo !== fit.overflow.todos, !!fraction);
    assert.equal(fit.agents !== fit.overflow.agents, agents);
  }
});

test("an Agents swipe dismisses the keyboard before opening and never toggles the panel closed", async t => {
  const events: string[] = [];
  const record = (event: string) => { events.push(event); };
  let edge: { active: boolean; trailing: { open: () => void; label: string } | null };
  const { useWorkPicker } = phoneModule("../src/features/chat/DuoWork", {
    "./useElapsedClock": {},
    "react-native-gesture-handler": {}, "@/ui/SwipeAway": {},
    expo: {}, "../../../modules/botkins-fold": { Fold: null },
    "react-native": { Keyboard: { dismiss: () => record("dismiss") } },
    "lucide-react-native": {}, "@/ui/Screen": {},
    "@/ui": { useEdgePaneRegistration: (options: typeof edge) => { edge = options; } },
  });
  function Probe({ selected, tabs = 0, phone = false }: { selected?: string; tabs?: number; phone?: boolean }) {
    const pick = useWorkPicker({ focused: true, selected, close: () => record("close"), select: record,
      pane: { tabs, show: () => record("side pane") }, agents: phone ? () => record("ledger") : "panel" });
    return el("Header", { onPress: () => pick("agents") });
  }
  const { root, unmount } = await mount(el(Probe, {}));
  t.after(unmount);
  const swipe = () => { assert.ok(edge.active); edge.trailing!.open(); };
  const tap = () => root.root.findByType("Header").props.onPress();
  assert.deepEqual(events, [], "registration must not disturb typing");
  swipe();
  assert.deepEqual(events.splice(0), ["dismiss", "agents"]);
  tap();
  assert.deepEqual(events.splice(0), ["dismiss", "agents"]);
  await act(() => root.update(el(Probe, { selected: "agents" })));
  swipe();
  assert.ok(!events.includes("close"));
  events.length = 0;
  tap();
  assert.deepEqual(events.splice(0), ["close"]);
  await act(() => root.update(el(Probe, { tabs: 1 })));
  swipe();
  assert.deepEqual(events.splice(0), ["side pane"], "an attached pane keeps priority");
  await act(() => root.update(el(Probe, { phone: true })));
  swipe();
  assert.deepEqual(events, ["ledger"], "the phone ledger handles its own keyboard");
});

test("chat work uses one safe portal page and keeps escape local after resizing inline", async t => {
  const { WorkSurface } = phoneModule("../src/features/chat/DuoWork", {
    "./useElapsedClock": {},
    expo: {}, "../../../modules/botkins-fold": { Fold: null },
    "react-native": { Modal: "Modal", View: "View", Pressable: "Pressable", StyleSheet: {} },
    "react-native-gesture-handler": { GestureHandlerRootView: "GestureRoot" }, "@/ui/SwipeAway": { SwipeAway: "SwipeAway" },
    "lucide-react-native": {}, "@/ui/Screen": { WorkPage: createContext(null) }, "@/ui": { useTheme: () => ({ colors: {} }) },
  });
  const box = { width: 951, height: 669, insets: { top: 16, bottom: 21, left: 84, right: 0 },
    shape: { pose: "book", fold: { x: 465, y: 0, width: 21, height: 669 }, left: 84, right: 0, rail: "left", tabRoom: 0, wide: true } } as const;
  let closed = 0;
  const build = (modal: boolean) => el(WorkSurface, { box, modal, close: () => closed++ }, el("Body"));
  const { root, unmount } = await mount(build(true));
  t.after(unmount);
  const portal = root.root.findByProps({ accessibilityViewIsModal: true });
  assert.deepEqual(portal.props.style, { flex: 1, ...menuBounds(box) });
  assert.equal(portal.props.style.paddingLeft, 92);
  // Over the chat or beside it, the page is dragged away, and Android's Modal has a gesture root for it.
  assert.ok(root.root.findByType("GestureRoot" as never));
  const swipe = () => root.root.findByType("SwipeAway" as never).props;
  assert.equal(swipe().leaves, true);
  swipe().close();
  assert.equal(closed, 1);
  await act(() => root.update(build(false)));
  const page = root.root.findByType("Body").parent;
  assert.equal(page.props.style.marginRight, undefined, "the surrounding chat already placed the page");
  page.props.onAccessibilityEscape();
  swipe().close();
  assert.equal(closed, 3);
});

test("Duo never enters the regular iPhone control path while the first hinge sample is pending", async t => {
  for (const available of [true, false]) {
    let pushed = false;
    const { useShape } = phoneModule("../src/ui/useShape", {
      "react-native": { I18nManager: { isRTL: false }, Platform: { OS: "ios", isPad: false, select: () => 64 }, useWindowDimensions: () => ({ width: 466, height: 678 }) },
      "react-native-safe-area-context": { useSafeAreaFrame: () => ({ width: 466, height: 678 }), useSafeAreaInsets: () => ({ top: 0, left: 0, right: pushed && available ? 84 : 0, bottom: 0 }) },
      "../../modules/botkins-fold": { Fold: { available: () => available, addListener() {}, state: () => new Promise(() => {}) } },
      "./pageRoot": { usePageRoot: () => pushed },
    });
    function Probe() { return el("Shape", useShape()); }
    const screen = await mount(el(Probe));
    t.after(screen.unmount);
    assert.equal(screen.root.root.findByType("Shape" as never).props.duo, available);
    assert.equal(screen.root.root.findByType("Shape" as never).props.phoneDock, !available, "a late rail must not replace the tab navigator and remount Threads");
    pushed = true;
    await act(() => screen.root.update(el(Probe)));
    const page = screen.root.root.findByType("Shape" as never).props;
    assert.equal(page.rail, available ? "right" : null, "the headerless destination owns the same safe edges as its tab");
    assert.equal(page.tabRoom, 0);
    assert.equal(page.hasWorkRail, available, "the system bar still owns the work buttons");
  }
});

test("a late startup read cannot replace a newer hinge and toolbar event", async t => {
  let emit!: (state: any) => void, resolve!: (state: any) => void;
  const initial = new Promise(done => { resolve = done; });
  const { useShape } = phoneModule("../src/ui/useShape", {
    "react-native": { I18nManager: { isRTL: false }, Platform: { OS: "ios", isPad: false, select: () => 64 }, useWindowDimensions: () => ({ width: 951, height: 669 }) },
    "react-native-safe-area-context": { useSafeAreaFrame: () => ({ width: 951, height: 669 }), useSafeAreaInsets: () => ({ top: 0, left: 84, right: 0, bottom: 0 }) },
    "../../modules/botkins-fold": { Fold: { available: () => true, addListener(_: string, update: typeof emit) { emit = update; }, state: () => initial } },
    "./pageRoot": { usePageRoot: () => false },
  });
  function Probe() { return el("Shape", useShape()); }
  const screen = await mount(el(Probe));
  t.after(screen.unmount);
  await act(async () => emit({ hinge: "partial", edge: "leading", fold: { x: 465, y: 0, width: 21, height: 669 } }));
  await act(async () => resolve({ hinge: "open", edge: "trailing", fold: null }));
  const shape = screen.root.root.findByType("Shape" as never).props;
  assert.deepEqual([shape.pose, shape.rail], ["book", "left"]);
});

test("Duo actions are contextual, ordered, and never hide a pending decision in overflow", () => {
  const idle = { panes: 0, pulls: 0, queued: 0 };
  assert.deepEqual(workActions(idle), []);
  const all = workActions({ todos: "3/7", agents: "2", activity: "2:02", panes: 2, pulls: 1, queued: 3 });
  assert.deepEqual(all.map(item => item.key), ["todos", "panes", "agents", "activity", "pr", "queue"]);
  assert.deepEqual(workMenu(all, workSlots(466, 0), true).buttons.map(item => item.key), ["todos", "panes", "more"]);
  assert.equal(workMenu(all, workSlots(678, 4), true).buttons.at(-1)?.value, "4");
  assert.equal(workMenu(all, workSlots(951, 5), true).buttons, all);
  assert.deepEqual(workActions({ ...idle, activity: "" }).map(item => item.label), ["Activity"]);
});

test("Duo shares the elapsed clock only while Activity fits on the visible rail", async t => {
  let foreground = true;
  const elapsed = phoneModule("../src/features/chat/useElapsedClock", {
    "expo-router": { useIsFocused: () => true },
    "@/state/useAppActive": { useAppActive: (enabled: boolean) => enabled && foreground },
  });
  const { DuoBar } = phoneModule("../src/features/chat/DuoWork", {
    "react-native-gesture-handler": {}, "@/ui/SwipeAway": {},
    "./useElapsedClock": elapsed,
    expo: { requireNativeView: () => "Anchor" },
    "../../../modules/botkins-fold": { Fold: { hasWorkBar: () => true } },
    "react-native": {}, "lucide-react-native": {}, "@/ui/Screen": {}, "@/ui": {},
  });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 10_000 });
  const timers = countPhoneTimers(t);
  const actions = workActions({ todos: "1/3", panes: 1, agents: "2", activity: "", pulls: 1, queued: 1 });
  const build = (height: number) => el(DuoBar, { actions: workMenu(actions, workSlots(height, 4), true).buttons, since: 1_000, onReady() {}, pick() {} });
  const screen = await mount(build(678));
  t.after(screen.unmount);
  const clocks = () => timers.snapshot().active.filter(name => /DuoWork|useElapsedClock/.test(name));
  assert.deepEqual(clocks(), [], "Activity is in More");
  await act(async () => screen.root.update(build(951)));
  assert.deepEqual(clocks(), ["features/chat/useElapsedClock.ts"]);
  foreground = false;
  await act(async () => screen.root.update(build(951)));
  assert.deepEqual(clocks(), []);
  await act(async () => t.mock.timers.tick(60_000));
  foreground = true;
  await act(async () => screen.root.update(build(951)));
  const items = screen.root.root.findByType("Anchor" as never).props.items;
  assert.equal(items.find((item: { key: string }) => item.key === "activity").value, "1:09");
  await act(async () => screen.root.update(build(678)));
  assert.deepEqual(clocks(), []);
});

test("Todos and Activity live only in the native Touch Bar, including while attaching and rotating", async t => {
  const { DuoBar } = phoneModule("../src/features/chat/DuoWork", {
    "./useElapsedClock": { useElapsedClock: Date.now },
    "react-native-gesture-handler": {}, "@/ui/SwipeAway": {},
    expo: { requireNativeView: () => "Anchor" },
    "../../../modules/botkins-fold": { Fold: { hasWorkBar: () => true } },
    "react-native": { ScrollView: "ScrollView", View: "View", Modal: "Modal" },
    "lucide-react-native": { ListChecks: "Check", PanelRight: "Panes", Ellipsis: "Ellipsis", Activity: "Activity" },
    "@/ui": { Glass: "Glass", T: "Text", Tap: "Tap", space: {}, useTheme: () => ({ colors: {} }) },
    "@/ui/Screen": {},
  });
  const picks: string[] = [], ready: boolean[] = [];
  const actions = workActions({ todos: "3/7", panes: 2, pulls: 0, queued: 0, activity: "2:02" });
  const build = (vertical: boolean, idle = false) => el(DuoBar, { actions: idle || !vertical ? [] : actions, pick: (key: string) => picks.push(key), onReady: (value: boolean) => ready.push(value) });
  const { root, unmount } = await mount(build(true));
  t.after(unmount);
  const taps = () => root.root.findAllByType("Tap" as never);
  const anchor = () => root.root.findByType("Anchor" as never);
  assert.equal(taps().length, 0, "no inline button flash before native attachment");
  assert.equal(anchor().props.style.position, "absolute");
  assert.deepEqual(anchor().props.items.map((item: {key: string}) => item.key), ["todos", "panes", "activity"]);
  await act(async () => anchor().props.onWorkReady({ nativeEvent: { ready: true } }));
  assert.equal(taps().length, 0, "no duplicate chat pills while attached");
  assert.equal(anchor().props.items[0].value, "3/7");
  await act(async () => anchor().props.onWorkPress({ nativeEvent: { key: "todos" } }));
  await act(async () => anchor().props.onWorkPress({ nativeEvent: { key: "activity" } }));
  assert.deepEqual(picks, ["todos", "activity"]);
  await act(async () => anchor().props.onWorkReady({ nativeEvent: { ready: false } }));
  assert.equal(taps().length, 0, "detachment never promotes actions into chat");
  assert.deepEqual(ready, [true, false]);
  const detached = anchor().props;
  await act(async () => root.update(build(false)));
  const beforeLate = ready.length;
  detached.onWorkReady({ nativeEvent: { ready: true } });
  detached.onWorkPress({ nativeEvent: { key: "todos" } });
  assert.equal(ready.length, beforeLate, "ignore events from the previous bar");
  assert.deepEqual(picks, ["todos", "activity"]);
  assert.equal(root.toJSON(), null, "no rail means no work row or reserved space");
  await act(async () => root.update(build(true)));
  assert.equal(taps().length, 0);
  assert.equal(anchor().props.items.length, 3);
  await act(async () => root.update(build(true, true)));
  assert.equal(root.toJSON(), null, "no space for an empty toolbar");
});

test("a missing native view cannot create a second work toolbar", async t => {
  const { DuoBar } = phoneModule("../src/features/chat/DuoWork", {
    "./useElapsedClock": { useElapsedClock: Date.now },
    "react-native-gesture-handler": {}, "@/ui/SwipeAway": {},
    expo: {}, "../../../modules/botkins-fold": { Fold: null }, "react-native": {},
    "lucide-react-native": {}, "@/ui/Screen": {}, "@/ui": { useTheme: () => ({ colors: {} }) },
  });
  const { root, unmount } = await mount(el(DuoBar, { actions: workActions({ todos: "1/3", panes: 0, pulls: 0, activity: "", queued: 0 }), pick: assert.fail }));
  t.after(unmount);
  assert.equal(root.toJSON(), null);
});

test("Duo rotation pairs corner insets with their frame and ignores a late division from another display", async t => {
  let emit!: (state: object) => void;
  let frame = { width: 466, height: 678 };
  let dimensions = frame;
  let raw = { top: 0, bottom: 21, left: 0, right: 84 };
  let adapted = { ...raw, left: 26 };
  const { useShape } = phoneModule("../src/ui/useShape", {
    "react-native": { I18nManager: { isRTL: false }, Platform: { OS: "ios", isPad: false, select: () => 64 }, useWindowDimensions: () => dimensions },
    "react-native-safe-area-context": {
      useSafeAreaFrame: () => frame,
      useSafeAreaInsets: (options?: { cornerAdaptation?: string }) => options?.cornerAdaptation === "horizontal" ? adapted : raw,
    },
    "../../modules/botkins-fold": { Fold: { available: () => true, addListener(_: string, update: typeof emit) { emit = update; }, state: () => new Promise(() => {}) } },
    "./pageRoot": { usePageRoot: () => false },
  });
  function Probe() { return el("Shape", useShape()); }
  const screen = await mount(el(Probe));
  t.after(screen.unmount);
  const read = () => screen.root.root.findByType("Shape" as never).props;
  const render = () => act(() => screen.root.update(el(Probe)));
  const initial = read().viewport;
  assert.deepEqual(initial.insets, adapted);
  assert.equal(read().rail, "right");
  dimensions = { width: 678, height: 466 };
  await render();
  assert.deepEqual(read().viewport, initial, "never combine new width and old corners");
  frame = dimensions;
  for (const left of [84, 0]) {
    raw = { top: 0, bottom: 16, left, right: 84 - left };
    adapted = { ...raw, left: left || 30, right: raw.right || 32 };
    await render();
    assert.deepEqual(read().viewport, { ...frame, insets: adapted });
    assert.equal(read().wide, false);
    assert.equal(read().rail, left ? "left" : "right");
    assert.equal(read().tabRoom, 0);
  }
  const book = { width: 951, height: 669 };
  const fold = { x: 465, y: 0, width: 21, height: 669 };
  const division = { kind: "division", frame: fold, active: true };
  const sample = { window: book, edge: "trailing", hinge: null, regions: [division] };
  await act(() => emit(sample));
  assert.equal(read().pose, "flat");
  frame = book;
  await render();
  assert.equal(read().pose, "book", "use the active region without waiting for a hinge angle");
  assert.equal(read().hasWorkRail, true);
  assert.deepEqual(read().margins, { marginRight: book.width - adapted.right - fold.x });
  await act(() => emit({ ...sample, regions: [] }));
  assert.equal(read().pose, "flat");
  assert.equal(read().top, 0);
  frame = { width: 669, height: 951 };
  raw = { left: 0, right: 0, top: 44, bottom: 34 };
  adapted = raw;
  await act(() => emit({ ...sample }));
  assert.equal(read().rail, null);
  assert.equal(read().pose, "flat");
  await act(() => emit({ window: frame, edge: null, regions: [{ ...division, frame: { x: 0, y: 465, width: 669, height: 21 } }] }));
  assert.equal(read().pose, "laptop");
  assert.deepEqual(read().margins, { marginBottom: 486 });
  assert.equal(read().phoneDock, false);

  // Folding from the inner display may update the outer safe area before the native edge.
  frame = { width: 466, height: 678 };
  raw = { top: 0, bottom: 21, left: 0, right: 84 };
  adapted = { ...raw, left: 26 };
  await render();
  assert.equal(read().hasWorkRail, false, "a stale inner sample cannot attach buttons over the cover");
  await act(() => emit({ window: frame, edge: "leading" }));
  assert.equal(read().hasWorkRail, false, "the wrong side has no space for the bar");
  await act(() => emit({ window: frame, edge: "trailing" }));
  assert.equal(read().hasWorkRail, true);
  await act(() => emit({ window: frame, edge: null }));
  assert.equal(read().hasWorkRail, false, "a lingering edge inset alone cannot own the controls");

  await act(() => emit({ window: frame, edge: "trailing" }));
  await act(() => screen.root.update(el(CustomDock, { value: true }, el(Probe))));
  assert.equal(read().phoneDock, true, "a pinned Space uses its custom dock even with a vertical bar");
  assert.equal(read().tabRoom + adapted.bottom, 52 + 13, "composer stops exactly above the floating dock");
  assert.equal(read().right, 84);
});
