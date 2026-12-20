import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el, useState } from "react";
import { useApp } from "../src/state/store";
import { scopeId } from "../src/state/unified";
import { rowTop } from "../src/features/home/strip";
import { EDGE_SWIPE } from "../src/ui/edgeSwipe";
import { mount, phoneModule } from "./render-phone";

for (const inboxPinView of ["half", "full"]) test(`Inbox ${inboxPinView} chat resolves only this viewer’s Main and does not create offline`, async t => {
  const previous = useApp.getState();
  t.after(() => useApp.setState(previous));
  const events = [];
  const botId = scopeId("b", "bot");
  const viewer = { live: true, chat: true, view: true, main: true, personId: "m_1", createChat: true, viewChats: true };
  const meta = { you: { kind: "member", memberId: "m_1" }, capabilities: ["main-chat-v1"] };
  const team = { me: { role: { perms: { agents: ["view", "chat"] } } } };
  const held = { botId, id: scopeId("b", "mine"), main: true, createdBy: "m_1", time: 2 };
  const others = [{ ...held, id: "latest", main: false, time: 99 }, { ...held, id: "owner", createdBy: undefined, time: 8 }];
  useApp.setState({ unified: true, pairing: { serverId: "a" }, parts: { bots: [{ id: botId, hostId: "b" }], chats: [held, ...others] } });
  let current = true;
  const api = { mainChat: async id => { events.push(id); return scopeId("b", "created"); } };
  const { openInboxMain } = phoneModule("../src/features/chat/open", {
    "expo-router": {}, "./navigate": { openChat: (...args) => events.push(args) },
    "@/state/chatPrefs": { useChatPrefs: { getState: () => ({ inboxPinView, botTap: "new" }) } },
    "@/state/link": { boundApi: () => ({ api, isCurrent: () => current }), attempt: async p => p, hostView: () => ({ link: "online", parts: { meta, team } }) },
    "@/state/timezones": {}, "./compose": {},
  });
  const open = (overrides = {}, visible = true) => openInboxMain(botId, { ...viewer, ...overrides }, "b", () => visible);
  await open({ live: false, createChat: false });
  await open({ viewChats: false });
  await open({ chat: false });
  const presentation = inboxPinView === "full" ? { sheet: "1", expanded: "1" } : { sheet: "1" };
  assert.deepEqual(events, [[held.id, presentation]]);
  useApp.setState({ parts: { ...useApp.getState().parts, chats: others } });
  await open({ live: false });
  await open({ main: false });
  await open({ createChat: false });
  assert.equal(events.length, 1);
  await open();
  assert.deepEqual(events.slice(1), [botId, [scopeId("b", "created"), presentation]]);
  const pending = open();
  current = false;
  await pending;
  assert.equal(events.at(-1), botId);
  assert.equal(events.filter(Array.isArray).length, 2);
});

test("an open Inbox sheet never follows a raw chat ID into another computer or viewer", async t => {
  const previous = useApp.getState();
  const { default: Route } = phoneModule("../src/app/chat/[id]", {
    "expo-router": { useLocalSearchParams: () => ({ id: "same", sheet: "1", expanded: "1" }) },
    "@/features/chat/ChatScreen": "Chat",
    "@/features/chat/InboxChatSheet": { InboxChatSheet: ({ children, initiallyExpanded }) => children(initiallyExpanded ? 800 : 560, () => el("Header")) },
    "@/features/home/useInboxViewer": phoneModule("../src/features/home/useInboxViewer", {
      "./useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": {} }),
    }),
    "@/ui": { EmptyState: "Unavailable" },
  });
  const show = (host: string, memberId: string) => useApp.setState({ unified: false, pairing: { serverId: host }, parts: {
    meta: { you: { kind: "member", memberId } }, team: { me: { role: { perms: { agents: ["view", "chat"] } } } },
  } });
  show("a", "m_1");
  const screen = await mount(el(Route));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  assert.equal(tree.findByType("Chat").props.sheet.height, 800);
  await act(async () => show("b", "m_1"));
  assert.ok(tree.findByType("Unavailable"));
  assert.ok(tree.findByType("Header"), "the unavailable sheet can still be closed");
  await act(async () => show("a", "m_2"));
  assert.ok(tree.findByType("Unavailable"));
});

async function mountedSheet(t, initiallyExpanded = false, inset = 44, { platform = "ios", rtl = false, history = true, reduced = false } = {}) {
  const events = [];
  let insets = { top: inset, left: 0, right: 0, bottom: 20 };
  const ui = { space: { xs: 4, sm: 8 }, radius: { xl: 28 }, Glass: "Glass", Tap: "Tap", IconButton: "IconButton", useTheme: () => ({ colors: {} }) };
  let keyboard = false;
  let focused = true;
  // Keep shared values across React renders. Sample a timing animation before it reaches
  // its destination, using the actual worklet style, not a copy of the layout math.
  const clocks = [];
  function useSharedValue(initial) {
    return useState(() => {
      let value = initial, from = initial, target = initial;
      clocks.push(fraction => { value = from + (target - from) * fraction; });
      return {
        get value() { return value; },
        set value(next) {
          if (typeof next === "number") value = from = target = next;
          else { from = value; target = next.to; }
        },
      };
    })[0];
  }
  const WindowRegion = createContext({});
  const EdgeRail = createContext({ leading: 0, trailing: 0 });
  let region = {};
  const { InboxChatSheet } = phoneModule("../src/features/chat/InboxChatSheet", {
    "@/ui": ui,
    "@/ui/windowRegion": { WindowRegion, EdgeRail },
    "@/features/home/strip": { rowTop },
    "expo-router": {
      router: { back: () => events.push("back"), canGoBack: () => history, replace: path => events.push(path) },
      useIsFocused: () => focused, useNavigation: () => ({ isFocused: () => focused }),
    },
    "lucide-react-native": { X: "X", Maximize2: "Maximize2" },
    "react-native": { View: "View", StyleSheet: {}, I18nManager: { isRTL: rtl }, Platform: { OS: platform }, useWindowDimensions: () => ({ height: 800, width: 390 }), Keyboard: { dismiss: () => events.push("dismiss") } },
    "react-native-gesture-handler": { GestureDetector: "Detector", usePanGesture: config => config },
    "react-native-reanimated": { View: "AnimatedView", useSharedValue, withTiming: to => ({ to }), useAnimatedStyle: fn => fn, useReducedMotion: () => reduced },
    "react-native-worklets": { scheduleOnRN: fn => fn() },
    "react-native-keyboard-controller": { useKeyboardState: selector => selector({ isVisible: keyboard }) },
    "react-native-safe-area-context": { useSafeAreaInsets: () => insets },
  }, platform);
  let mounts = 0;
  function Chat({ header }) {
    const [state] = useState(() => ({ instance: ++mounts, draft: "", scroll: 0, stream: [] }));
    return el("Chat", { state }, header(el("Title")));
  }
  const render = () => el(EdgeRail.Provider, { value: { leading: region.rail ?? 0, trailing: 0 } },
    el(WindowRegion.Provider, { value: region }, el(InboxChatSheet, { initiallyExpanded }, (_, header) => el(Chat, { header }))));
  const screen = await mount(render());
  t.after(() => screen.unmount());
  const tree = screen.root.root;
  assert.ok(tree.findByType("Glass").findByType("Title"));
  const state = () => tree.findByType("Chat").props.state;
  Object.assign(state(), { draft: "Still typing", scroll: 714, stream: ["part"] });
  const headerDetector = () => tree.findAllByType("Detector").find(node => node.props.gesture.activeOffsetY);
  const gesture = () => headerDetector().props.gesture;
  const edge = () => tree.findAllByType("Detector").find(node => node.props.gesture.activeOffsetX)?.props.gesture;
  const setFocus = value => act(async () => { focused = value; screen.root.update(render()); });
  const swipe = (translationX, velocityX = 0, canceled = false) => act(async () => {
    const event = { translationX, velocityX, canceled };
    const pan = edge();
    pan.onUpdate?.(event);
    pan.onDeactivate(event);
  });
  const move = translationY => {
    gesture().onActivate?.({});
    gesture().onUpdate({ translationY });
  };
  const drag = (translationY, velocityY = 0, canceled = false) => act(async () => {
    move(translationY);
    const event = { translationY, velocityY, canceled };
    gesture().onDeactivate(event);
    gesture().onFinalize(event);
  });
  const frame = fraction => {
    clocks.forEach(tick => tick(fraction));
    const style = tree.findByType("AnimatedView").props.style.at(-1)();
    const y = style.transform?.[0].translateY ?? 0;
    return [style.marginTop, 800 + y];
  };
  const setKeyboard = visible => act(async () => { keyboard = visible; screen.root.update(render()); });
  const expand = () => tree.findAllByProps({ label: "Expand chat" });
  const setRegion = next => act(async () => { region = next; screen.root.update(render()); });
  const setInsets = next => act(async () => { insets = next; screen.root.update(render()); });
  const headerInsets = () => {
    const style = tree.findByType("AnimatedView").props.style.at(-1)();
    const header = headerDetector().findByType("View");
    assert.deepEqual(header.children.map(child => child.type), ["Glass"], "no grabber or spacer above the draggable bar");
    assert.equal(header.findByProps({ label: "Close chat" }).props.size, 44);
    const { paddingTop = 0, paddingLeft, paddingRight } = header.props.style;
    return [style.marginTop + style.paddingTop + paddingTop, paddingLeft, paddingRight];
  };
  return { events, expand, drag, state, frame, move, setKeyboard, setInsets, setRegion, headerInsets, edge, swipe, setFocus };
}

for (const full of [false, true]) test(`a leading-edge swipe closes only the top ${full ? "full" : "compact"} chat`, async t => {
  const { edge, events, swipe, frame, state, setKeyboard, setFocus } = await mountedSheet(t, full);
  const before = state();
  assert.ok(edge()?.enabled, "the whole chat sheet accepts an edge swipe");
  assert.deepEqual(edge().hitSlop, { left: 0, width: 44 });
  assert.equal(edge().activeOffsetX, 8);
  assert.deepEqual(edge().failOffsetY, [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y]);
  await swipe(24);
  await swipe(140, 750, true);
  await swipe(-120, -800);
  assert.deepEqual(frame(1), [full ? 0 : 240, 800]);
  assert.equal(state(), before);
  assert.equal(state().draft, "Still typing");
  const pending = edge();
  await setFocus(false);
  assert.equal(edge().enabled, false);
  pending.onDeactivate({ translationX: 150, velocityX: 0, canceled: false });
  assert.deepEqual(events, [], "a covered sheet cannot pop the chat above it");
  await setFocus(true);
  await setKeyboard(true);
  await swipe(full ? 24 : 95, full ? 650 : 0);
  await swipe(120);
  assert.deepEqual(events, ["dismiss", "back"]);
});

test("the chat edge mirrors in RTL, respects Reduce Motion and uses the same no-history fallback as Close", async t => {
  const { edge, events, frame, swipe, setRegion } = await mountedSheet(t, true, 44, { rtl: true, reduced: true, history: false });
  await setRegion({ rail: 84 });
  assert.deepEqual(edge().hitSlop, { right: 0, width: 128 });
  assert.equal(edge().activeOffsetX, -8);
  edge().onUpdate?.({ translationX: -60 });
  assert.deepEqual(frame(1), [0, 800]);
  await swipe(120);
  assert.deepEqual(events, []);
  await swipe(-100);
  assert.deepEqual(events, ["dismiss", "/"]);
});

test("Android keeps the OS back gesture and can still drag the chat header down", async t => {
  const { edge, events, drag } = await mountedSheet(t, true, 44, { platform: "android" });
  assert.ok(!edge()?.enabled);
  await drag(120);
  assert.deepEqual(events, ["dismiss", "back"]);
});

test("the chat header clears the Dynamic Island throughout expansion without a handle row", async t => {
  const { headerInsets, move, drag, frame } = await mountedSheet(t, false, 62);
  assert.deepEqual(headerInsets(), [244, 8, 8]);
  move(-210);
  assert.deepEqual(headerInsets(), [64, 8, 8]);
  await drag(-210);
  frame(1);
  assert.deepEqual(headerInsets(), [64, 8, 8]);
});

test("full chat follows the cutout as the phone rotates without remounting", async t => {
  const { headerInsets, setInsets, state } = await mountedSheet(t, true);
  const chat = state();
  assert.deepEqual(headerInsets(), [46, 8, 8]);
  await setInsets({ top: 0, left: 44, right: 0, bottom: 20 });
  assert.deepEqual(headerInsets(), [4, 52, 8]);
  await setInsets({ top: 0, left: 0, right: 44, bottom: 20 });
  assert.deepEqual(headerInsets(), [4, 8, 52]);
  assert.equal(state(), chat);
});

test("Full chat starts expanded on the first frame, stays full after typing and closes once", async t => {
  const { events, frame, expand, setKeyboard, drag, state } = await mountedSheet(t, true);
  assert.deepEqual(frame(0), [0, 800]);
  assert.equal(expand().length, 0);
  await setKeyboard(true);
  await setKeyboard(false);
  assert.deepEqual(frame(1), [0, 800]);
  assert.equal(state().instance, 1);
  await drag(100);
  assert.deepEqual(events, ["dismiss", "back"]);
});

test("sheet drags stay on the same mounted chat, preserve reading state, and dismiss once", async t => {
  const { events, expand, drag, state, frame } = await mountedSheet(t);
  await drag(-110, -20, true);
  assert.deepEqual(frame(1), [240, 800]);
  await drag(15, 800);
  assert.deepEqual(frame(1), [240, 800]);
  assert.equal(expand().length, 1);
  await drag(-120);
  assert.equal(expand().length, 0);
  state().stream.push("two");
  assert.deepEqual(state(), { instance: 1, draft: "Still typing", scroll: 714, stream: ["part", "two"] });
  assert.deepEqual(events, []);
  await drag(100);
  assert.deepEqual(events, ["dismiss", "back"]);
});

for (const trigger of ["header", "button", "keyboard"]) {
  test(`sheet bottom stays anchored during ${trigger} expansion and a canceled drag`, async t => {
    const { drag, move, expand, frame, setKeyboard, state, events } = await mountedSheet(t);
    assert.deepEqual(frame(1), [240, 800]);
    await drag(-60, 0, true);
    assert.deepEqual(frame(0.5), [210, 800]);
    assert.deepEqual(frame(1), [240, 800]);
    if (trigger === "header") await drag(-120);
    if (trigger === "button") await act(async () => expand()[0].props.onPress());
    if (trigger === "keyboard") await setKeyboard(true);
    assert.equal(expand().length, 0);
    assert.deepEqual(frame(0.5), [trigger === "header" ? 60 : 120, 800]);
    assert.deepEqual(frame(1), [0, 800]);
    move(42);
    assert.deepEqual(frame(1), [0, 842]);
    await drag(42, 0, true);
    assert.deepEqual(frame(1), [0, 800]);
    if (trigger === "keyboard") {
      await setKeyboard(false);
      assert.equal(expand().length, 1);
      assert.deepEqual(frame(0.5), [120, 800]);
      assert.deepEqual(frame(1), [240, 800]);
    }
    assert.equal(state().instance, 1);
    assert.deepEqual(events, []);
  });
}

test("Duo sheets follow the display and leave both corner insets to the stack", async t => {
  const { headerInsets, setRegion, state } = await mountedSheet(t, true);
  const start = state();
  for (const [width, height, left, right, top] of [[466, 678, 84, 24, 0], [678, 466, 24, 84, 0], [951, 669, 84, 24, 0], [669, 951, 0, 0, 48]]) {
    await setRegion({ viewport: { width, height, insets: { left, top, right, bottom: 20 } } });
    assert.deepEqual(headerInsets(), [rowTop(top), 8, 8]);
    assert.equal(state(), start);
  }
});

test("a half sheet takes the new display height without first animating from the previous fold", async t => {
  const { headerInsets, setRegion, state } = await mountedSheet(t);
  const start = state();
  const insets = { left: 22, right: 84, top: 0, bottom: 16 };
  await setRegion({ viewport: { width: 466, height: 678, insets } });
  assert.deepEqual(headerInsets(), [Math.round(678 * 0.3) + 4, 8, 8]);
  await setRegion({ viewport: { width: 678, height: 466, insets } });
  assert.deepEqual(headerInsets(), [4, 8, 8]);
  await setRegion({ viewport: { width: 669, height: 951, insets }, marginBottom: 486 });
  assert.deepEqual(headerInsets(), [4, 8, 8]);
  await setRegion({ viewport: { width: 669, height: 951, insets } });
  assert.deepEqual(headerInsets(), [Math.round(951 * 0.3) + 4, 8, 8]);
  assert.equal(state(), start);
});
