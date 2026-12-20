import assert from "node:assert/strict";
import test from "node:test";
import { act, createContext, createElement as el, useImperativeHandle } from "react";
import { mount, phoneModule } from "./render-phone";

test("discarding a draft defers follow-up navigation and cannot pop a different screen", async t => {
  const events: string[] = [];
  let focused = true;
  let discard: () => void;
  const { useDraftExit } = phoneModule("../src/ui/useDraftExit", {
    "expo-router": {
      useNavigation: () => ({ isFocused: () => focused, canGoBack: () => true, goBack: () => events.push("back") }),
      usePreventRemove: () => () => events.push("disable"),
    },
    "react-native": { Alert: { alert: (_title, _text, buttons) => { discard = buttons.find(item => item.style === "destructive").onPress; } } },
  });
  function Editor() { return el("Editor", useDraftExit(true)); }
  const screen = await mount(el(Editor));
  t.after(screen.unmount);
  const leave = () => screen.root.root.findByType("Editor").props.leave(() => events.push("chat"));
  leave();
  assert.deepEqual(events, []);
  focused = false;
  await act(async () => discard());
  assert.deepEqual(events, []);
  focused = true;
  leave();
  await act(async () => discard());
  assert.deepEqual(events, ["disable", "back", "chat"]);
});

function screens(backdrop: string, pushedTab = false, KeyboardAwareScrollView = "KeyboardScroll", phoneDock = true) {
  const shape = { useShape: () => ({ left: 0, right: 0, tabRoom: 64, phoneDock, viewport: { insets: { top: 59, bottom: 34 } } }) };
  const root = { usePageRoot: () => pushedTab };
  const menu = phoneModule("../src/ui/PhoneMenu", {
    "expo-router": { useIsFocused: () => true, router: { push: (route: string) => route } },
    "lucide-react-native": { Menu: "Menu", ChevronLeft: "Back" }, "./Button": { IconButton: "IconButton" },
    "./useShape": shape, "./pageRoot": root, "./EdgeSwipeHost": { useEdgePaneRegistration() {} },
  });
  return phoneModule("../src/ui/Screen", {
    "expo-router": { useScrollToTop() {}, Stack: { Screen: "NativeOptions" } },
    "./pageRoot": root, "./PhoneMenu": menu,
    "expo-router/react-navigation": { HeaderHeightContext: createContext(103) },
    "react-native": { View: "View", ScrollView: "Scroll", Platform: { OS: "ios" }, useWindowDimensions: () => ({ width: 669, fontScale: 2 }) },
    "react-native-keyboard-controller": { KeyboardAwareScrollView },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 59, bottom: 34 }) },
    "./useShape": shape,
    "./List": { WrapRows: createContext(false) }, "./Backdrop": { BackdropLayer: "Backdrop" },
    "./theme": { useTheme: () => ({ colors: {}, control: { sheetButton: 34 }, type: { headline: { fontSize: 20 } } }), slopFor: () => 5, space: { xs: 4, sm: 8, md: 12, xl: 20, xxl: 24 } },
    "./Text": { T: "Text" }, "@/state/prefs": { usePrefs: (pick) => pick({ backdrop }) },
    "lucide-react-native": { X: "X" }, "./Glass": {}, "./LoadingGrid": {}, "./Tap": { Tap: "Tap" }, "./backHandler": {},
    "@/state/appUpdate": {}, "@/state/link": {}, "@/state/store": {}, "@/state/launch": {}, "@/state/useLaunchTiming": {},
  });
}

const page = (...args: Parameters<typeof screens>) => screens(...args).Page;

test("a large work title scrolls on a short page; Close and the action remain pinned", async t => {
  const { WorkPage, Sheet } = screens("clean");
  let closed = 0;
  const screen = await mount(el(WorkPage.Provider, { value: () => closed++ },
    el(Sheet, { title: "A very long work title", action: "Save changes" }, el("Rows"))));
  t.after(screen.unmount);
  const root = screen.root.root;
  const list = root.findByType("KeyboardScroll");
  assert.equal(list.findAllByProps({ accessibilityRole: "header" }).length, 1);
  assert.equal(list.findAllByType("Tap").length, 0);
  assert.equal(root.findByProps({ accessibilityLabel: "Save changes" }).findByType("Text").props.numberOfLines, 1);
  root.findByProps({ accessibilityLabel: "Close" }).props.onPress();
  assert.equal(closed, 1);
});

test("Usage from More keeps the drawer, period picker and dock room; a Settings push keeps Back", async t => {
  for (const tab of [true, false]) {
    const screen = await mount(el(page("clean"), { title: "Usage", tab, pinned: el("Period"), quietLink: true }, el("Summary")));
    t.after(screen.unmount);
    const root = screen.root.root;
    const list = root.findByType("Scroll");
    assert.equal(root.findAllByType("Period").length, 1);
    assert.equal(list.findAllByType("Period").length, 0);
    assert.equal(list.props.contentContainerStyle[0].paddingBottom, 34 + 24 + (tab ? 64 : 0));
    assert.equal(root.findAllByType("NativeOptions").length, tab ? 0 : 1);
    assert.equal(root.findAllByType("IconButton").length, tab ? 1 : 0);
    if (tab) assert.equal(root.findByType("IconButton").props.onPress(), "/drawer");
  }
});

test("main destinations have one title and one leading drawer button on the dock, wide tabs and standalone pages", async () => {
  for (const [tab, pushed, dock] of [[true, false, true], [true, false, false], [true, true, false], [false, false, false]]) {
    const Page = page("clean", pushed, "KeyboardScroll", dock);
    for (const title of ["Threads", "Inbox", "Projects", "Tasks", "Spaces", "Work", "Market", "Automations", "Wiki", "Usage", "Activity"]) {
      const screen = await mount(el(Page, { title, tab, destination: !tab, quietLink: true, actions: el("Add") }));
      const root = screen.root.root;
      const buttons = root.findAllByType("IconButton");
      assert.deepEqual(buttons.map(n => n.props.label), pushed || !tab ? ["Menu", "Back"] : ["Menu"], title);
      assert.equal(buttons[0].props.onPress(), "/drawer");
      assert.equal(buttons[0].props.size, 44);
      assert.deepEqual(root.findAllByType("Text").map(n => n.props.children), [title]);
      assert.equal(root.findAllByType("NativeOptions").length, 0);
      assert.equal(root.findAllByType("Add").length, 1);
      await screen.unmount();
    }
  }
});

test("pushed pages and off-bar tabs put the title in the native bar once and retain the caption", async t => {
  for (const tab of [false, true]) {
    const screen = await mount(el(page("clean", tab), { tab, title: "Tools", caption: "Alfie", quietLink: true }, el("Rows")));
    t.after(screen.unmount);
    const root = screen.root.root;
    assert.equal(root.findByType("NativeOptions").props.options.title, "Tools");
    assert.deepEqual(root.findAllByType("Text").map(node => node.props.children), ["Alfie"]);
  }
});

test("a keyboard-aware tab keeps its menu above the scroller and clears the Island only once", async t => {
  const screen = await mount(el(page("clean"), { title: "Projects", tab: true, keyboard: true, quietLink: true, actions: el("Add") }, el("Search")));
  t.after(screen.unmount);
  const root = screen.root.root;
  const list = root.findByType("KeyboardScroll");
  assert.equal(list.findAllByType("Add").length, 0);
  assert.equal(list.findAllByType("Search").length, 1);
  assert.equal(root.findByType("Add").parent?.parent?.parent?.props.style.paddingTop, 61);
  assert.equal(list.props.contentContainerStyle[0].paddingTop, 0);
  assert.equal(list.props.contentInsetAdjustmentBehavior, "never");
});

test("a pinned picker clears only a transparent native bar and leaves the list flush", async t => {
  for (const backdrop of ["clean", "sky"]) {
    const screen = await mount(el(page(backdrop), { quietLink: true, pinned: el("Picker") }, el("Rows")));
    t.after(screen.unmount);
    const root = screen.root.root;
    assert.equal(root.findByType("Picker").parent?.props.style.paddingTop, backdrop === "clean" ? 4 : 107);
    const list = root.findByType("Scroll");
    assert.equal(list.findAllByType("Picker").length, 0);
    assert.equal(list.props.contentInsetAdjustmentBehavior, "never");
    assert.equal(list.props.contentContainerStyle[0].paddingTop, 0);
  }
});

test("a new Inbox tab press scrolls the mounted keyboard-aware page to zero, while refresh preserves position", async t => {
  const moves: object[] = [];
  const Page = page("clean", false, ({ ref, children }) => {
    useImperativeHandle(ref, () => ({ scrollTo: (target: object) => moves.push(target) }));
    return children;
  });
  const render = (press: number) => el(Page, { tab: true, keyboard: true, quietLink: true, viewKey: String(press) }, el("Rows"));
  const screen = await mount(render(0));
  t.after(screen.unmount);
  await act(async () => screen.root.update(render(0)));
  assert.deepEqual(moves, []);
  await act(async () => screen.root.update(render(1)));
  assert.deepEqual(moves, [{ y: 0, animated: false }]);
});
