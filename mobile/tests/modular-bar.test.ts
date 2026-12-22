// The bar a person arranges: the tab layout, All's tiles with a drag run by hand (the gesture's own
// functions, called as the phone calls them, with the UI thread's values as plain objects), a
// tile's menu, and the first tab's bot. Native views and the gesture library are stand-ins.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { act, createElement as el, useContext, useRef } from "react";
import { create } from "zustand";
import { type GridMetrics, layoutOf, moved } from "../src/features/all/grid";
import { allItems, CAPS, placesFor } from "../src/features/all/places";
import { homeBots, homeChat, pickHomeBot } from "../src/features/home/homeBot";
import { NativeTabCount } from "../src/ui/windowRegion";
import { ThreadsTabPress } from "../src/features/chat/threadsTab";
import { InboxTabPress } from "../src/features/home/inboxTab";
import { STRIP } from "../src/features/home/strip";
import * as activity from "../src/state/sessionActivity";
import { useApp } from "../src/state/store";
import { USUAL_BAR } from "../src/state/tabs";
import { mount, phoneModule } from "./render-phone";

const START = { startPrimary: false, barLayout: [] as string[], carouselOrders: {} as Record<string, string[]>, bar: ["chats", "work"] as typeof USUAL_BAR, allOrder: [] as string[], allHidden: [] as string[], homeBot: null as string | null, nameTag: true, backdrop: "clean", mainChat: "carousel" };
const usePrefs = create(() => ({ ...START }));
const { startPath } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
const prefs = { usePrefs, startPath, setPrefs: (patch: object) => usePrefs.setState(patch) };
const workAccess = phoneModule("../src/features/home/useWorkAccess", { "@/state/link": { pooledEntries: () => [] } });
const spaces = { useSpacesOn: () => true, useAppShortcuts: () => new Map() };
const hooks = phoneModule("../src/state/hooks", { "@/ui/useOnShow": {}, "./useAppActive": {}, "./link": {}, "./sessionActivity": activity });
const places = phoneModule("../src/features/all/usePlaces", {
  "@/state/hooks": hooks, "@/features/spaces/data": { useSpacesOn: () => true },
});
const insets = { top: 0, bottom: 0, right: 0, left: 0, tabRoom: 0 };
const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 };
const ui = {
  useBackLayer() {},
  useTheme: () => ({ colors: {}, dark: false, type: { headline: { fontSize: 16, lineHeight: 22 }, footnote: { fontSize: 13, lineHeight: 18 }, label: { lineHeight: 16 } } }), useShape: () => ({ ...insets, viewport: { width: 390, height: 800, insets } }), space, radius: { lg: 20 }, tint: () => "", badgeColors: () => ({}), brand: {}, haptic: { tap() {}, select() {} },
  BackdropLayer: "Backdrop", BotAvatar: "Avatar", Dot: "Dot", EmptyState: "Empty", Glass: "Glass", HoldMenu: "Menu", IconButton: "IconButton", IconTile: "IconTile",
  Label: "Label", LinkBanner: "Banner", Loading: "Loading", T: "T", Tap: "Tap",
  CompactHeader: ({ actions, ...props }: Record<string, unknown>) => el("CompactHeader", props, actions as never),
};
// The UI thread's values as plain objects, an animation that is over at once, and a call back to React that is made at once.
const animated = {
  __esModule: true, default: { ScrollView: "ScrollView", View: "View" },
  useAnimatedRef: () => useRef(null), useSharedValue: (value: unknown) => useRef({ value }).current, useAnimatedScrollHandler: () => undefined,
  useAnimatedStyle: () => ({}), useAnimatedReaction: () => {}, useFrameCallback: () => ({ setActive() {} }), scrollTo() {}, useDerivedValue: () => ({ value: 0 }),
  withTiming: (value: unknown, _config?: unknown, done?: () => void) => { done?.(); return value; },
  // A wait that is not over yet, told apart from a value: { after, then }.
  withDelay: (after: number, then: unknown) => ({ after, then }),
};
// React Native's own Animated, as far as the row's tuck uses it: a value, a timing, and views that take both.
const still = { interpolate: () => 0 };
const native = { ScrollView: "ScrollView", View: "View", useWindowDimensions: () => ({ height: 800, width: 390, fontScale: 1 }),
  Animated: { View: "View", timing: () => ({ start() {}, stop() {} }) }, Easing: { out: (curve: unknown) => curve, cubic: () => 0 }, useAnimatedValue: () => still };
const gestures = { GestureDetector: "Detector", GestureStateManager: {}, usePanGesture: (config: unknown) => config };
const safeArea = { useSafeAreaInsets: () => insets };

const M: GridMetrics = { columns: 2, gap: space.md, tile: 112, head: 26, section: space.lg };
const WIDTH = 350;
const OWNER = placesFor({ member: false, spaces: true, today: true });

for (const platform of ["ios", "android"] as const) test(`${platform}: launch, switch and go back on both phone layouts`, async () => {
  const { TabRouter } = createRequire(import.meta.url)("../node_modules/expo-router/build/react-navigation/routers/TabRouter.js");
  const opened: string[] = [];
  let segments = ["(tabs)"];
  let back: (() => void) | undefined;
  const expo = { Redirect: "Redirect", Tabs: Object.assign((p: object) => el("Tabs", p), { Screen: "Screen" }), useSegments: () => segments,
    router: { navigate: (to: string) => opened.push(to) } };
  const { startPath } = phoneModule("../src/state/prefs", { "@/state/keep": {} }, platform);
  const Start = phoneModule("../src/app/index", { "expo-router": expo, "@/state/prefs": { ...prefs, startPath } }, platform).default;
  const Layout = phoneModule("../src/app/(tabs)/_layout", {
    "@/features/spaces/data": spaces,
    "expo-router": expo, "expo-router/native-tabs": {}, "expo-symbols": { SymbolView: "Symbol" },
    "react-native": { ...native, Platform: { OS: platform, isPad: false }, StyleSheet: { absoluteFill: {} } },
    "react-native-safe-area-context": safeArea, "@/state/prefs": prefs,
    "@/features/home/useWorkAccess": { useWaitingCount: () => 3 }, "@/features/all/usePlaces": { usePlaces: () => OWNER },
    "@/features/all/PhoneDock": {}, "@/features/chat/unread": { isChatsPageUnread: () => false },
    "@/ui": { ...ui, useShape: () => ({ phoneDock: true }),
      useBackLayer: (kind: string, handler: () => void, active: boolean) => {
        assert.equal(kind, "tab");
        back = active ? handler : undefined;
      } },
  }, platform).default;
  for (const custom of [false, true]) for (const mainChat of ["carousel", "list", "brief"]) {
    usePrefs.setState({ ...START, mainChat, bar: custom ? ["projects", "chats"] : USUAL_BAR,
      barLayout: custom ? ["all", "projects", "inbox", "chats", "index"] : [] });
    const root = await mount(el(Start));
    const initial = root.root.root.findByType("Redirect").props.href.slice(1);
    await root.unmount();
    assert.equal(initial, mainChat === "brief" ? "brief" : "conversation");
    segments = ["(tabs)", initial];
    const layout = await mount(el(Layout));
    const visible = layout.root.root.findAllByType("Screen").filter(node => !node.props.options.hidden);
    assert.deepEqual(visible.map(node => node.props.options.title), custom ? ["More", "Projects", "Inbox", "Threads", "Chat"] : ["Chat", "Threads", "Inbox", "More"]);
    assert.equal(visible.find(node => node.props.name === "brief")!.props.options.tabBarBadge, 3);
    const router = TabRouter({ backBehavior: layout.root.root.findByType("Tabs").props.backBehavior });
    const routeNames = visible.map(node => node.props.name);
    assert.ok(routeNames.includes(initial));
    const config = { routeNames, routeParamList: {}, routeGetIdList: {} };
    const other = initial === "brief" ? "conversation" : "brief";
    let state = { type: "tab", key: "tabs", routeKeySeq: 2, index: 0, routeNames, routes: [{ name: initial, key: initial + ":1" }] };
    for (const name of [other, "chats"]) {
      state = router.getStateForAction(state, { type: "JUMP_TO", payload: { name } }, config).state;
      assert.equal(state.routes[state.index].name, name);
    }
    assert.equal(router.getStateForAction(state, { type: "GO_BACK" }, config).state, undefined, "no stale tab trail");
    const show = async (...next: string[]) => {
      segments = next;
      await act(async () => layout.root.update(el(Layout)));
    };
    await show("(tabs)", "chats");
    assert.ok(back);
    back();
    assert.equal(opened.at(-1), "/" + initial, "one Back returns to the chosen start, even with More first");
    await show("(tabs)", initial);
    assert.equal(back, undefined);
    await show("settings", "chat");
    assert.equal(back, undefined, "a real page has its own Back");
    await layout.unmount();
  }
});

test("the tile drag can call every drop-position helper on the UI thread", () => {
  const grid = phoneModule("../src/features/all/grid", {});
  type Worklet = { name: string; __workletHash?: number; __closure?: Worklet[] };
  function check(fn: Worklet) {
    assert.equal(typeof fn.__workletHash, "number", fn.name + " must run on the UI thread during a drag");
    for (const helper of fn.__closure ?? []) if (typeof helper === "function") check(helper);
  }
  check(grid.pickPlace);
});

test("the native side rail keeps the person's tabs and counts what waits off the bar on All", async (t) => {
  const left: string[] = [];
  let segments = ["(tabs)", "all"];
  const tabs = Object.assign((props: object) => el("Tabs", { ...props, tabCount: useContext(NativeTabCount), threads: useContext(ThreadsTabPress), presses: useContext(InboxTabPress) }), { Trigger: Object.assign((props: object) => el("Trigger", props), { Badge: "Badge", Label: "Label", Icon: "Icon" }) });
  const { default: Layout } = phoneModule("../src/app/(tabs)/_layout", {
    "@/features/home/useWorkAccess": workAccess,
    "@/features/all/usePlaces": places,
    "expo-router": { router: { navigate: (to: string) => void left.push(to), push: (to: string) => void left.push(to) }, useSegments: () => segments },
    "react-native": { ...native, Platform: { OS: "ios", isPad: false } }, "react-native-safe-area-context": safeArea,
    "expo-symbols": { SymbolView: "Symbol" },
    "expo-router/native-tabs": { NativeTabs: tabs }, "@/state/hooks": hooks, "@/ui": { ...ui, useShape: () => ({ rail: "right" }) }, "@/state/prefs": prefs,
    "@/features/all/PhoneDock": {},
    "@/features/spaces/data": spaces,
    "@/features/chat/unread": { isChatsPageUnread: (chat: { unread?: boolean }) => !!chat.unread },
  });
  usePrefs.setState({ ...START });
  useApp.setState({ synced: true, link: "online" });
  useApp.setState({ parts: { bots: [{ id: "a", name: "Chief of Staff" }, { id: "b", name: "Glory" }], chats: [{ id: "1", unread: true }, { id: "2", unread: true }], tasks: [{ id: "task", status: "review" }] } } as never);
  const screen = await mount(el(Layout));
  t.after(screen.unmount);
  const triggers = () => screen.root.root.findAllByType("Trigger").map((node) => ({
    name: node.props.name as string, hidden: !!node.props.hidden,
    label: node.findByType("Label").props.children as string, badge: node.findAllByType("Badge")[0]?.props.children as string | undefined,
  }));
  const tabCount = () => screen.root.root.findByType("Tabs").props.tabCount;
  assert.equal(tabCount(), 5);
  // A saved carousel with Work still opens the bot's Main chat.
  assert.deepEqual(triggers().filter((tab) => !tab.hidden).map((tab) => tab.name), ["conversation", "brief", "chats", "work", "all"]);
  assert.deepEqual(triggers().filter((tab) => tab.hidden).map((tab) => tab.name).sort(), ["market", "spaces", "studio"]);
  assert.equal(triggers().find((tab) => tab.name === "chats")!.label, "Threads");
  assert.equal(triggers()[0].label, "Chat");
  assert.equal(triggers()[1].badge, "1");
  assert.equal(triggers().find((tab) => tab.name === "work")!.badge, undefined);
  assert.equal(triggers().find((tab) => tab.name === "chats")!.badge, "2");
  assert.equal(triggers().find((tab) => tab.name === "all")!.badge, undefined, "nothing waits off the bar");
  await act(async () => usePrefs.setState({ bar: ["work"], homeBot: "b" }));
  assert.deepEqual(triggers().filter((tab) => !tab.hidden).map((tab) => tab.name), ["conversation", "brief", "work", "all"]);
  assert.equal(triggers()[0].label, "Chat");
  assert.equal(triggers().find((tab) => tab.name === "all")!.badge, "2", "unread chats, while Threads is off the bar");
  await act(async () => usePrefs.setState({ bar: ["chats"] }));
  assert.equal(triggers().find((tab) => tab.name === "chats")!.badge, "2");
  assert.equal(triggers().find((tab) => tab.name === "all")!.badge, undefined, "Inbox always carries waiting items");
  await act(async () => usePrefs.setState({ bar: ["chats", "work"] }));
  assert.equal(triggers().find((tab) => tab.name === "all")!.badge, undefined);
  const before = useApp.getState().parts;
  const member = { meta: { you: { kind: "member" } }, team: { me: { role: { perms: { projects: ["view"] } } } } };
  await act(async () => useApp.setState({ parts: member as never }));
  assert.deepEqual(triggers().filter((tab) => !tab.hidden).map((tab) => tab.name), ["conversation", "brief", "work", "all"]);
  assert.equal(tabCount(), 4, "hidden pins reserve no space on the native rail");
  assert.deepEqual(usePrefs.getState().bar, ["chats", "work"], "switching roles preserves personal pins");
  await act(async () => useApp.setState({ parts: before }));
  assert.deepEqual(triggers().filter((tab) => !tab.hidden).map((tab) => tab.name), ["conversation", "brief", "chats", "work", "all"]);
  assert.deepEqual(left, [], "the tab on show is still on the bar");
  segments = ["settings", "tabs"];
  await act(async () => usePrefs.setState({ bar: ["chats"] }));
  assert.deepEqual(left, [], "a page is over the tabs");
  segments = ["(tabs)", "chats"];
  await act(async () => usePrefs.setState({ bar: [] }));
  assert.deepEqual(left, ["/conversation"], "removing the active pin returns to Chat");
  await act(async () => usePrefs.setState({ mainChat: "brief", bar: USUAL_BAR }));
  assert.deepEqual(triggers().filter((tab) => !tab.hidden).map((tab) => tab.name), ["conversation", "chats", "brief", "all"]);
  assert.equal(triggers()[2].label, "Inbox");
  assert.equal(triggers()[2].badge, "1");
  await act(async () => usePrefs.setState({ bar: ["chats", "projects"], barLayout: ["all", "chats", "projects", "inbox", "index"] }));
  const visible = triggers().filter(tab => !tab.hidden);
  assert.deepEqual(visible.map(tab => tab.name), ["all", "chats", "studio", "brief", "conversation"]);
  assert.equal(visible[3].badge, "1");
  assert.equal(visible[1].badge, "2");
  const trigger = (name: string) => screen.root.root.findAllByType("Trigger").find(node => node.props.name === name)!;
  const presses = () => screen.root.root.findByType("Tabs").props.presses;
  assert.equal(presses(), 0);
  await act(async () => trigger("brief").props.listeners.tabPress());
  assert.equal(presses(), 1, "opening Inbox from another tab");
  await act(async () => trigger("brief").props.listeners.tabPress());
  assert.equal(presses(), 2, "reselecting Inbox");
  const threads = () => screen.root.root.findByType("Tabs").props.threads;
  const press = () => trigger("chats").props.listeners.tabPress();
  await act(async () => press());
  assert.equal(threads(), 1, "entering Threads from another tab shows the list, not the chat left open");
  segments = ["(tabs)", "chats"];
  await act(async () => screen.root.update(el(Layout)));
  await act(async () => press());
  assert.equal(threads(), 2, "reselecting Threads shows the list");
  await act(async () => usePrefs.setState({ mainChat: "carousel", startPrimary: true }));
  await act(async () => useApp.setState({ browsingHome: "b" }));
  await act(async () => trigger("conversation").props.listeners.tabPress());
  assert.equal(useApp.getState().browsingHome, undefined, "tapping Chat returns to the primary agent");
  assert.equal(usePrefs.getState().homeBot, "b", "the previous Last used choice stays available");
  assert.equal(trigger("all").props.disabled, true);
  assert.equal(trigger("chats").props.disableAutomaticContentInsets, true);
  assert.equal(trigger("conversation").props.disableAutomaticContentInsets, true);
  await act(async () => trigger("all").props.listeners.tabPress({ type: "tabPress" }));
  assert.equal(left.at(-1), "/drawer");
});

test("iPad presents the same ordered tabs and badges and More prevents tab selection", async (t) => {
  const opened: string[] = [];
  const { default: Layout } = phoneModule("../src/app/(tabs)/_layout", {
    "@/features/all/PhoneDock": {},
    "@/features/home/useWorkAccess": workAccess,
    "@/features/all/usePlaces": places,
    "expo-router": { Tabs: Object.assign((p: object) => el("BottomTabs", p), { Screen: "Screen" }), useSegments: () => ["(tabs)", "index"], router: { push: path => opened.push(path) } },
    "expo-router/native-tabs": { NativeTabs: Object.assign((p: object) => el("NativeTabs", p), { Trigger: Object.assign((p: object) => el("Trigger", p), { Label: "Label", Icon: "Icon", Badge: "Badge" }) }) },
    "expo-symbols": { SymbolView: "Symbol" },
    "react-native": { ...native, Platform: { OS: "ios", isPad: true }, StyleSheet: { absoluteFill: {} } },
    "react-native-safe-area-context": safeArea, "@/state/hooks": hooks, "@/ui": ui, "@/state/prefs": prefs,
    "@/features/spaces/data": spaces,
    "@/features/chat/unread": { isChatsPageUnread: (chat: { unread?: boolean }) => !!chat.unread },
  });
  usePrefs.setState({ ...START, bar: ["work", "chats"] });
  useApp.setState({ parts: { bots: [{ id: "a", name: "Pip" }], chats: [{ id: "1", unread: true }], tasks: [] } } as never);
  const screen = await mount(el(Layout));
  t.after(screen.unmount);
  const bar = screen.root.root.findByType("BottomTabs");
  assert.equal(bar.props.screenOptions.tabBarPosition, "bottom");
  assert.equal(bar.props.screenOptions.headerShown, false);
  assert.equal(bar.props.screenOptions.tabBarStyle.marginHorizontal, 8);
  const visible = screen.root.root.findAllByType("Screen").filter((route) => !route.props.options.hidden);
  assert.deepEqual(visible.map((route) => route.props.options.title), ["Chat", "Inbox", "Work", "Threads", "More"]);
  assert.equal(String(visible[3].props.options.tabBarBadge), "1");
  await act(async () => visible[4].props.listeners.tabPress({ type: "tabPress", preventDefault: () => opened.push("prevented") }));
  assert.deepEqual(opened, ["prevented", "/drawer"]);
  await act(async () => usePrefs.setState({ mainChat: "brief" }));
  assert.equal(typeof screen.root.root.findAllByType("Screen").find(node => node.props.name === "brief")!.props.listeners.tabPress, "function");
});

test("a wide iPhone window (the Duo opened) keeps the native tabs; the tablet bar goes by isTablet", async (t) => {
  const { default: Layout } = phoneModule("../src/app/(tabs)/_layout", {
    "@/features/all/PhoneDock": {},
    "@/features/home/useWorkAccess": workAccess,
    "@/features/all/usePlaces": places,
    "expo-router": { Tabs: Object.assign((p: object) => el("BottomTabs", p), { Screen: "Screen" }), useSegments: () => ["(tabs)", "index"], router: {} },
    "expo-router/native-tabs": { NativeTabs: Object.assign((p: object) => el("NativeTabs", p), { Trigger: Object.assign((p: object) => el("Trigger", p), { Label: "Label", Icon: "Icon", Badge: "Badge" }) }) },
    "expo-symbols": { SymbolView: "Symbol" },
    // The test build inlines Platform.OS as "ios", so Android tablets are covered by isTablet in shape.test.ts.
    "react-native": { ...native, useWindowDimensions: () => ({ width: 951, height: 900 }), Platform: { OS: "ios", isPad: false }, StyleSheet: { absoluteFill: {} } },
    "react-native-safe-area-context": safeArea, "@/state/hooks": hooks, "@/ui": { ...ui, useShape: () => ({ wide: true }) }, "@/state/prefs": prefs,
    "@/features/spaces/data": spaces,
    "@/features/chat/unread": { isChatsPageUnread: (chat: { unread?: boolean }) => !!chat.unread },
  });
  usePrefs.setState({ ...START, bar: ["work", "chats"] });
  useApp.setState({ parts: { bots: [{ id: "a", name: "Pip" }], chats: [], tasks: [] } } as never);
  const screen = await mount(el(Layout));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findAllByType("BottomTabs").length, 0);
  assert.equal(screen.root.root.findAllByType("NativeTabs").length, 1);
});

async function mountPhoneDock(withApp = false) {
  const visited: string[] = [];
  const listeners = new Map<string, () => void>();
  const keyboard = (event: string) => act(async () => { listeners.get(event)?.(); });
  const router = { push: (path: string) => visited.push(path), navigate: (to: string | { pathname: string; params: { destination: string } }) => visited.push(typeof to === "string" ? to : `${to.pathname}:${to.params.destination}`) };
  const { PhoneDock } = phoneModule("../src/features/all/PhoneDock", {
    "@/features/spaces/data": {
      useAppShortcuts: () => withApp ? new Map([["app:p1", { app: { id: "p1", title: "Ledger" }, space: { id: "s" } }]]) : new Map(),
      openPanel: (spaceId: string, id: string) => visited.push(`app:${spaceId}/${id}`),
    },
    "@/features/spaces/icons": { coverIcon: () => "LedgerIcon" },
    "expo-router": { router, useIsFocused: () => true },
    "react-native": { ...native, Pressable: "Pressable", StyleSheet: { absoluteFill: {} }, BackHandler: { addEventListener: () => ({ remove() {} }) } },
    "react-native-keyboard-controller": {
      KeyboardController: { isVisible: () => false },
      KeyboardEvents: { addListener(event: string, listener: () => void) {
        listeners.set(event, listener);
        return { remove: () => listeners.delete(event) };
      } },
    },
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", {
      "@/state/link": { pooledEntries: () => [{ pairing: { serverId: "other" }, synced: true, link: "online", parts: { meta: { serverId: "other" } } }] },
    }),
    "react-native-reanimated": animated,
    "@/ui": { ...ui, useMotion: () => false, useBackLayer() {} }, "@/state/hooks": hooks, "@/state/prefs": prefs,
    "./usePlaces": places, "./open": phoneModule("../src/features/all/open", { "expo-router": { router }, "@/state/prefs": prefs }),
    "./placeIcons": { PLACE_ICONS: new Proxy({}, { get: () => "Icon" }) },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
  });
  usePrefs.setState({ ...START, bar: USUAL_BAR, allOrder: ["wiki", "files", "tasks"], allHidden: ["files"] });
  if (withApp) prefs.setPrefs({ bar: ["app:p1", "chats"], barLayout: ["all", "app:p1", "chats", "inbox", "index"] });
  const before = usePrefs.getState();
  useApp.setState({ parts: {}, link: "online", synced: true });
  const routes = ["all", "chats", "brief", "conversation"].map(name => ({ name, key: name }));
  const descriptors = Object.fromEntries(routes.map(({ name }) => [name, { options: { title: name === "all" ? "More" : name } }]));
  const screen = await mount(el(PhoneDock, { state: { routes, index: 3 }, descriptors, insets,
    emitter: { emit: ({target}: {target: string}) => { visited.push("press:" + target); return {}; } }, navigateToTab: (key: string) => visited.push(key) }));
  const buttons = () => screen.root.root.findAllByType("Tap");
  const labels = () => buttons().map(node => node.props.accessibilityLabel);
  const tap = (label: string) => act(async () => { buttons().find(node => node.props.accessibilityLabel === label)!.props.onPress(); });
  return { screen, visited, keyboard, listeners, labels, tap, before };
}

test("a Space in a custom tab slot opens directly and remains in the dock under the drawer", async t => {
  const { screen, labels, tap, visited } = await mountPhoneDock(true);
  t.after(screen.unmount);
  assert.equal(labels()[1], "Ledger");
  await tap("Ledger");
  assert.deepEqual(visited, ["app:s/p1"]);
  await tap("More");
  assert.equal(visited.at(-1), "/drawer");
  assert.equal(labels().filter(label => label === "Ledger").length, 1);
});

test("the Chat dock returns at keyboard dismissal without remounting, even after a quick refocus", async () => {
  const { screen, keyboard, listeners, tap } = await mountPhoneDock();
  const dock = () => screen.root.root.findByType("View").props;
  const tabList = () => screen.root.root.findByProps({ role: "tablist" });
  const tabs = tabList();
  await keyboard("keyboardWillShow");
  assert.ok(dock().style[1].transform[0].translateY >= native.useWindowDimensions().height);
  assert.equal(dock().pointerEvents, "none");
  assert.equal(dock()["aria-hidden"], true);
  assert.equal(tabList(), tabs);
  await keyboard("keyboardWillHide");
  assert.ok(!dock().style[1]);
  assert.equal(dock().pointerEvents, "box-none");
  assert.equal(dock()["aria-hidden"], false);
  assert.equal(tabList(), tabs);
  await keyboard("keyboardWillShow");
  assert.equal(dock().pointerEvents, "none");
  await keyboard("keyboardDidHide");
  assert.equal(dock().pointerEvents, "box-none");
  assert.equal(tabList(), tabs);
  await tap("More");
  await keyboard("keyboardWillShow");
  await keyboard("keyboardWillHide");
  assert.ok(!dock().accessibilityViewIsModal);
  assert.ok(tabList());
  await screen.unmount();
  assert.equal(listeners.size, 0);
});

test("More opens the drawer without replacing the selected screen or rebuilding the dock", async t => {
  const { screen, visited, labels, tap, before } = await mountPhoneDock();
  t.after(screen.unmount);
  const previous = labels();
  await tap("More");
  assert.deepEqual(visited, ["/drawer"]);
  assert.deepEqual(labels(), previous);
  assert.equal(screen.root.root.findByProps({ accessibilityLabel: "conversation" }).props.accessibilityState.selected, true);
  const member = { meta: { you: { kind: "member" } }, team: { me: { role: { perms: { projects: ["view"] } } } } };
  await act(async () => useApp.setState({ parts: member as never }));
  await tap("More");
  assert.ok(!labels().some(name => ["Wiki", "Tasks", "New thread"].includes(name)));
  await act(async () => useApp.setState({ unified: true, unifiedHosts: [{ id: "other", included: true, state: "online" }], parts: { ...member, bots: [{ id: "rh~other~permitted" }] } } as never));
  assert.ok(!labels().includes("New thread"), "on Chat the header already starts a thread");
  assert.equal(usePrefs.getState(), before);
  await act(async () => prefs.setPrefs({ mainChat: "list" }));
  assert.ok(labels().includes("New thread"), "the bot list still offers a new thread for a connected computer");
  await act(async () => useApp.setState({ parts: { bots: [{ id: "restricted" }] } as never }));
  assert.ok(!labels().includes("New thread"), "the settings computer cannot grant chat to another computer");
  await act(async () => useApp.setState({ unified: false, unifiedHosts: [] }));
  assert.deepEqual(usePrefs.getState(), { ...before, mainChat: "list" });
});

test("the hamburger opens the chosen destination on native tabs and the compact dock", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const icons = new Proxy({}, { get: (_, name) => String(name) });
  const visited: unknown[] = [];
  const visit = (route: unknown) => { visited.push(route); };
  const expo = {
    router: { canGoBack: () => true, back: () => visit("back"), push: visit, navigate: visit },
    useLocalSearchParams: () => ({}),
    useRootNavigationState: () => ({ routes: [{ name: "(tabs)", state: { routes: [{ name: "chats" }] } }, { name: "drawer" }] }),
  };
  const open = phoneModule("../src/features/all/open", { "expo-router": expo, "@/state/prefs": prefs });
  const before = useApp.getState();
  const saved = usePrefs.getState();
  usePrefs.setState({ ...START });
  useApp.setState({ parts: {}, unifiedHosts: [], pairings: [] });
  try {
    for (const phoneDock of [false, true]) {
      const Drawer = phoneModule("../src/features/home/Drawer", {
        "expo-router": expo, "lucide-react-native": icons,
        "react-native": { ...native, StyleSheet: {}, I18nManager: { isRTL: false } },
        "react-native-gesture-handler": gestures, "react-native-safe-area-context": safeArea,
        "react-native-reanimated": { ...animated, useReducedMotion: () => true, Easing: native.Easing },
        "react-native-worklets": {}, "@/ui/drawerOffset": { useDrawerOffset: () => null },
        "@/features/all/open": open, "@/features/all/usePlaces": { usePlaces: () => OWNER },
        "@/features/all/placeIcons": { PLACE_ICONS: icons }, "@/features/settings/Tabs": {},
        "@/features/spaces/data": { ...spaces, useSpaces: () => [] }, "@/features/spaces/icons": {},
        "@/state/computers": { computerActions: () => [] }, "@/state/hooks": hooks, "@/state/link": {},
        "@/state/prefs": prefs, "@/state/profile": { useProfileHosts: () => [] },
        "@/features/settings/channels/ui": { useIsChannelsOwner: () => false },
        "@/features/chat/ChannelIcon": phoneModule("../src/features/chat/ChannelIcon", { "lucide-react-native": icons }),
        "@/features/chat/useTopicChannelAccess": { useCanCreateTopicChannel: () => true },
        "@/features/chat/navigate": { openChat: visit }, "./computers": {},
        "./useWorkAccess": { useWaitingCount: () => 0, useWorkAccess: () => () => undefined },
        "./useCarousel": { useCarousel: () => ({ bot: hooks.useBots()[0] }) }, "./homeBot": { showsBotList: () => false },
        "@/ui": { ...ui, useShape: () => ({ phoneDock }), leadingDirection: () => 1, EDGE_SWIPE: {}, useBackLayer() {},
          useTheme: () => ({ ...ui.useTheme(), control: { row: 54, button: { md: 46 } } }) },
      }).default;
      const page = (id: string) => ({ pathname: "/place/[id]", params: { id } });
      for (const [title, target] of [
        ["Chat", "/conversation"], ["Inbox", "/brief"], ["All bots", page("home")],
        ["New channel", "/topic-channel"],
        ["Search", "/search"], ["Settings", "/settings"],
        ["Threads", "/chats"], ["Work", "/work"], ["Projects", "/projects"],
        ["Market", page("market")], ["Spaces", page("spaces")], ["Tasks", "/work/tasks"],
        ["Routines", "/work/routines"], ["Activity", "/work/activity"],
        ["Files", "/artifacts"], ["Wiki", "/wiki"], ["Usage", "/settings/usage"],
      ] as const) {
        const screen = await mount(el(Drawer));
        assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "More" }).length, 0);
        const press = screen.root.root.findByProps(title === "Search" || title === "Settings" ? { label: title } : { accessibilityLabel: title }).props.onPress;
        press();
        press();
        t.mock.timers.tick(0);
        await screen.unmount();
        assert.deepEqual(visited.splice(0), ["back", target], title);
      }
      useApp.setState({ parts: { chats: [
        { id: "c1", title: "Trip ideas", botId: "bot", unread: true, time: 1 },
        { id: "c2", title: "Old trip", botId: "bot", unread: true, archived: true, time: 0 },
        { id: "c3", title: "Launch hub", topicChannel: { purpose: "Opening day" }, botId: "bot", time: 2 },
        { id: "main", title: "Private chat", main: true, botId: "bot", time: 3 },
      ], bots: [{ id: "bot", name: "Pip" }] } as never });
      const menu = await mount(el(Drawer));
      const row = (accessibilityLabel: string) => menu.root.root.findByProps({ accessibilityLabel });
      assert.equal(row("Threads, 1 unread").props.accessibilityState.selected, true);
      assert.equal(row("More destinations").props.accessibilityState.expanded, true);
      await act(async () => row("More destinations").props.onPress());
      assert.equal(row("More destinations").props.accessibilityState.expanded, false);
      assert.equal(menu.root.root.findAllByProps({ accessibilityLabel: "Tasks" }).length, 0);
      // All bots sits right under Inbox, so collapsing More leaves it in reach.
      const labels = menu.root.root.findAll(node => typeof node.type === "string" && !!node.props.accessibilityLabel)
        .map(node => node.props.accessibilityLabel);
      assert.equal(labels[labels.indexOf("Inbox") + 1], "All bots");
      row("Trip ideas, Pip, Unread").props.onPress();
      t.mock.timers.tick(0);
      assert.deepEqual(visited.splice(0), ["back", "c1"]);
      await menu.unmount();
      for (const [title, target] of [["Pip, Main chat", "/conversation"], ["Launch hub, Opening day", "c3"]]) {
        const screen = await mount(el(Drawer));
        assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "Private chat, Pip" }).length, 0);
        assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "Launch hub, Pip" }).length, 0);
        screen.root.root.findByProps({ accessibilityLabel: title }).props.onPress();
        t.mock.timers.tick(0);
        assert.deepEqual(visited.splice(0), ["back", target]);
        await screen.unmount();
      }
      useApp.setState({ parts: {} });
    }
  } finally {
    useApp.setState(before);
    usePrefs.setState(saved);
  }
});

test("legacy destination links recheck access and never reopen the card menu", async t => {
  const { TabRouter } = createRequire(import.meta.url)("../node_modules/expo-router/build/react-navigation/routers/TabRouter.js");
  const tabs = TabRouter({ backBehavior: "history" });
  const routeNames = ["brief", "all", "conversation"];
  const config = { routeNames, routeParamList: {}, routeGetIdList: {} };
  let state = { type: "tab", key: "tabs", routeKeySeq: 2, index: 0, routeNames, routes: [{ name: "brief", key: "brief:1", params: {} }] };
  const More = phoneModule("../src/features/all/More", {
    "expo-router": { Redirect: "Redirect", useLocalSearchParams: () => state.routes[state.index].params ?? {} },
    "@/ui": { useShape: () => ({ phoneDock: true }) }, "@/state/hooks": hooks, "./usePlaces": places,
    "./All": "Editor", "@/features/artifacts/ArtifactList": "Files", "@/features/chat/ChatList": "Threads",
    "@/features/market/Market": "Market", "@/features/projects/Projects": { ProjectsTab: "Projects" },
    "@/features/settings/Usage": "Usage", "@/features/spaces/Spaces": "Spaces", "@/features/wiki/Wiki": "Wiki",
    "@/features/work/Activity": "Activity", "@/features/work/TasksPage": "OwnerTasks", "@/features/work/TeamWork": "Shared",
    "@/features/work/Work": {}, "@/features/workflows/Flows": { FlowsPage: "Flows" },
  }).default;
  const go = (destination?: string) => {
    state = tabs.getStateForAction(state, { type: "NAVIGATE", payload: { name: "all", params: destination ? { destination } : {} } }, config).state;
  };
  useApp.setState({ parts: {} });
  go("projects");
  const screen = await mount(el(More));
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findAllByType("Projects").length, 1);
  const switchTo = (id?: string) => act(async () => { go(id); screen.root.update(el(More)); });
  await switchTo("usage");
  assert.equal(root.findByType("Usage").props.dock, true);
  assert.equal(root.findAllByType("Projects").length, 0);
  await act(async () => useApp.setState({ parts: { meta: { you: { kind: "member" } }, team: { me: { role: { perms: { projects: ["view"], tasks: ["view"] } } } } } as never }));
  assert.equal(root.findAllByType("Usage").length, 0);
  await switchTo("tasks");
  assert.equal(root.findByType("Shared").props.tasks, true);
  await switchTo();
  assert.equal(root.findAllByType("Editor").length, 0);
  assert.equal(root.findByType("Redirect").props.href, "/conversation");
  state = tabs.getStateForAction(state, { type: "GO_BACK" }, config).state;
  assert.equal(state.routes[state.index].name, "brief");
});

const opened: string[] = [];
const went: string[] = [];
const { TileGrid } = phoneModule("../src/features/all/TileGrid", {
  "react-native": native, "react-native-gesture-handler": gestures, "react-native-reanimated": animated,
  "react-native-worklets": { scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args) }, "@/ui": ui,
});
const All = phoneModule("../src/features/all/All", {
  "./usePlaces": places,
  "./placeIcons": { PLACE_ICONS: {} },
  "@/features/home/useWorkAccess": workAccess,
  "expo-router": { useScrollToTop() {}, router: { navigate: (to: string) => void went.push(to) } }, "lucide-react-native": { Search: "SearchIcon" }, "react-native": native, "react-native-reanimated": animated,
  "react-native-safe-area-context": safeArea, "@/features/home/Home": { SettingsButton: "SettingsButton" }, "@/features/home/Search": { openSearch() {} },
  "@/features/spaces/data": { useSpaces: () => [], useSpacesOn: () => true }, "@/state/hooks": hooks, "@/state/prefs": prefs, "@/ui": ui,
  "./open": { openPlace: (id: string) => opened.push(id) }, "./TileGrid": { TileGrid },
}).default;

async function showAll(t: { after: (fn: () => unknown) => void }) {
  usePrefs.setState({ ...START });
  useApp.setState({ parts: { bots: [{ id: "a", name: "Pip" }], chats: [{ id: "1", unread: true }], tasks: [], live: { requests: ["a", "b"].map(id => ({ id, chatId: "1", kind: "question" })) } } } as never);
  const screen = await mount(el(All));
  t.after(screen.unmount);
  // The grid learns its width as it is laid out.
  const frame = screen.root.root.findAll((node) => node.type === "View" && typeof node.props.onLayout === "function" && !node.props.scrollEnabled)[0];
  await act(async () => frame.props.onLayout({ nativeEvent: { layout: { width: WIDTH } } }));
  const menus = () => screen.root.root.findAllByType("Menu");
  const menu = (title: string) => menus().find((node) => node.props.title === title)!;
  const gesture = (title: string) => screen.root.root.findAllByType("Detector").find((node) => node.findByType("Menu").props.title === title)!.props.gesture;
  const state = () => ({ bar: usePrefs.getState().bar, order: usePrefs.getState().allOrder, hidden: usePrefs.getState().allHidden });
  /** Hold `title`'s tile, move its middle to the middle of place `index` of `zone`, and let go. */
  const drag = async (title: string, zone: string, index: number, canceled = false) => {
    // A tile's key is its place's id: Threads is the place "chats".
    const key = title === "Threads" ? "chats" : title.toLowerCase();
    const items = allItems(state(), OWNER, true);
    const from = layoutOf(allItems(state(), OWNER), WIDTH, M);
    const to = layoutOf(moved(items, key, zone, index, CAPS), WIDTH, M);
    const [a, b] = [from.keys.indexOf(key), to.keys.indexOf(key)];
    await act(async () => gesture(title).onActivate({ absoluteX: 200, absoluteY: 400 }));
    await act(async () => gesture(title).onUpdate({ absoluteX: 200 + to.xs[b] - from.xs[a], absoluteY: 400 + to.ys[b] - from.ys[a] }));
    await act(async () => gesture(title).onFinalize({ canceled }));
  };
  return { screen, menu, menus, drag, gesture, state };
}

test("All shows every place as a tile with its line, and a tap opens it", async (t) => {
  const { menus, menu } = await showAll(t);
  assert.deepEqual(menus().map((node) => node.props.title).slice(0, 5), ["Threads", "Work", "Spaces", "Market", "Projects"]);
  assert.equal(menus().length, OWNER.length);
  assert.ok(!menus().some((node) => node.props.title === "Home"), "Home is no tile: it is the first tab's other look");
  const threads = menu("Threads").findByType("Tap");
  assert.equal(threads.props.accessibilityLabel, "Threads, 1 unread, on your bar");
  threads.props.onPress();
  menu("Wiki").findByType("Tap").props.onPress();
  assert.deepEqual(opened.splice(0), ["chats", "wiki"]);
});

test("All leaves bottom padding for a wrapped summary and uses the same height for dragging", async (t) => {
  t.mock.method(native, "useWindowDimensions", () => ({ height: 800, width: 390, fontScale: 1.6 }));
  t.mock.method(ui, "useTheme", () => ({ colors: {}, type: { headline: { fontSize: 20, lineHeight: 28 }, footnote: { fontSize: 16, lineHeight: 23 }, label: { lineHeight: 20 } } }));
  const { screen, menu } = await showAll(t);
  const tile = menu("Wiki");
  const frame = tile.findAllByType("View").map(node => [node.props.style].flat()[0]).find(style => style?.padding);
  const metrics = screen.root.root.findByType(TileGrid).props.metrics;
  assert.equal(tile.findAllByType("T")[1].props.numberOfLines, 2);
  assert.equal(metrics.tile, frame.height);
  assert.ok(frame.height - frame.padding - 36 - space.sm - 38 - 2 * 32 >= frame.padding);
  assert.ok(metrics.head >= 27 + space.sm);
});

test("a tile dragged onto the bar is pinned there, and a full bar gives up its last tab", async (t) => {
  const { drag, state, menu } = await showAll(t);
  went.length = 0;
  await drag("Spaces", "bar", 0);
  assert.deepEqual(state().bar, ["spaces", "chats"]);
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(went, [], "editing the bar never navigates to a menu tab");
  assert.match(menu("Spaces").findByType("Tap").props.accessibilityLabel, /on your bar$/);
  await drag("Market", "bar", 1);
  assert.deepEqual(state().bar, ["spaces", "market"]);
  assert.equal(state().order[0], "chats", "the tab that came off is first in More");
  await drag("Threads", "bar", 0);
  assert.deepEqual(state().bar, ["chats", "spaces"]);
});

test("canceling an Activity tile drag restores scrolling and keeps the saved layout", async (t) => {
  const { drag, state, screen } = await showAll(t);
  const before = state();
  await drag("Activity", "hidden", 0, true);
  assert.deepEqual(state(), before);
  assert.equal(screen.root.root.findByType("ScrollView").props.scrollEnabled, true);
});

test("a tile is dragged off the bar, among the others, and into Hidden; one that is no tab never lands on the bar", async (t) => {
  const { drag, state, menus, gesture } = await showAll(t);
  await drag("Threads", "more", 2);
  assert.deepEqual(state().bar, ["work"]);
  assert.deepEqual(state().order.slice(0, 3), ["spaces", "market", "chats"]);
  went.length = 0;
  await drag("Usage", "more", 0);
  assert.equal(state().order[0], "usage");
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(went, [], "a move that leaves the bar as it is rebuilds nothing");
  await drag("Wiki", "hidden", 0);
  assert.deepEqual(state().hidden, ["wiki"]);
  assert.equal(menus().find((node) => node.props.title === "Wiki")!.findByType("Tap").props.accessibilityLabel, "Wiki, Pages your bots keep, hidden");
  // Held over the bar's first place, a tile that is no tab lands on the nearest place it may go to.
  const before = state().bar;
  const key = "files";
  const from = layoutOf(allItems(state(), OWNER), WIDTH, M);
  const at = from.keys.indexOf(key);
  await act(async () => gesture("Files").onActivate({ absoluteX: 200, absoluteY: 400 }));
  await act(async () => gesture("Files").onUpdate({ absoluteX: 200 - from.xs[at], absoluteY: 400 + (M.head + M.tile / 2) - (from.ys[at] + M.tile / 2) }));
  await act(async () => gesture("Files").onFinalize({ canceled: false }));
  assert.deepEqual(state().bar, before);
  assert.equal(state().order[0], "files", "the top of More");
});

test("a tile's menu makes the same moves, and offers only the ones that can be made", async (t) => {
  const { menu, state } = await showAll(t);
  const ids = (title: string) => menu(title).props.actions.map((action: { id: string }) => action.id);
  const pick = (title: string, id: string) => act(async () => menu(title).props.onPressAction({ nativeEvent: { event: id } }));
  assert.deepEqual(ids("Threads"), ["unpin", "later", "hide"]);
  assert.deepEqual(ids("Spaces"), ["pin", "later", "hide"]);
  assert.ok(ids("Projects").includes("pin"));
  assert.deepEqual(ids("Wiki"), ["earlier", "later", "hide"], "no pin for a place that is no tab");
  assert.deepEqual(menu("Wiki").findByType("Tap").props.accessibilityActions.map((action: { name: string }) => action.name), ids("Wiki"));
  await pick("Spaces", "pin");
  assert.deepEqual(state().bar, ["chats", "spaces"]);
  await pick("Spaces", "earlier");
  assert.deepEqual(state().bar, ["spaces", "chats"]);
  await pick("Threads", "unpin");
  assert.deepEqual(state().bar, ["spaces"]);
  assert.equal(state().order[0], "chats");
  await pick("Usage", "hide");
  assert.deepEqual(state().hidden, ["usage"]);
  assert.deepEqual(ids("Usage"), ["show"]);
  await pick("Usage", "show");
  assert.deepEqual(state().hidden, []);
  assert.equal(state().order[0], "usage");
});

test("the first tab offers the primary bot first and keeps the bot a person chose", () => {
  const bots = [{ id: "a", hidden: true }, { id: "b" }, { id: "c" }, { id: "d", pinned: true }];
  assert.deepEqual(homeBots(bots).map((bot) => bot.id), ["b", "d", "c"], "a hidden primary hands over to the next bot; pinned bots follow");
  assert.equal(pickHomeBot(homeBots(bots), null)?.id, "b");
  assert.equal(pickHomeBot(homeBots(bots), "c")?.id, "c");
  assert.equal(pickHomeBot(homeBots(bots), "a")?.id, "b", "a bot that is hidden now");
  assert.equal(pickHomeBot(homeBots([]), "a"), undefined);
  const chats = [{ id: "main", botId: "b", main: true, time: 1, count: 0 }, { id: "new", botId: "b", time: 9, count: 3 }, { id: "old", botId: "b", time: 2, count: 1, archived: true }];
  assert.deepEqual(homeChat(chats as never, "b", true), { id: "main" });
  assert.deepEqual(homeChat(chats as never, "b", false), { id: "new" }, "a computer without Main chats: the latest one");
  assert.deepEqual(homeChat(chats as never, "c", true), { make: "main" });
  assert.deepEqual(homeChat(chats as never, "c", false), { make: "ask" }, "an ordinary chat is made on a tap, never by itself");
  assert.deepEqual(homeChat(chats as never, "b", true, "member-1"), { make: "main" }, "Main chat is each person's own");
});

test("the first tab is the row of bots or the list of bots, as the person chose, and each opens the other", async (t) => {
  const other: string[] = [];
  let bots = [{ id: "a", name: "Pip" }];
  let canChat = true;
  const Main = phoneModule("../src/features/home/Main", {
    "./useWorkAccess": workAccess,
    "@/features/all/open": { openOtherMain: (now: string) => other.push(now) },
    "@/state/hooks": { useBots: () => bots, useCan: () => canChat },
    "@/state/prefs": { usePrefs },
    "./BotHome": { __esModule: true, default: "Carousel" },
    "./Home": { __esModule: true, default: "List" },
  }).default;
  usePrefs.setState({ mainChat: "carousel" } as never);
  const screen = await mount(el(Main));
  t.after(screen.unmount);
  const shown = () => (screen.root.root.findAllByType("Carousel").length ? "carousel" : "list");
  assert.equal(shown(), "carousel", "the row of bots over a chat, unless the person chose the list");
  await act(async () => usePrefs.setState({ mainChat: "list" } as never));
  assert.equal(shown(), "list");
  // The list's top-left button opens the row of bots as a page; the choice in Settings stays as it is.
  screen.root.root.findByType("List").props.onMain();
  assert.deepEqual(other, ["list"]);
  assert.equal(usePrefs.getState().mainChat, "list");
  await act(async () => usePrefs.setState({ mainChat: "brief" }));
  assert.equal(shown(), "list", "Inbox with no target leaves Chat on the list");
  await act(async () => useApp.setState({ pairing: { serverId: "desk" } as never }));
  const target = { host: "desk", person: "owner", bot: "a" };
  await act(async () => prefs.setPrefs({ startBot: target }));
  assert.equal(shown(), "carousel");
  await act(async () => prefs.setPrefs({ startBot: { ...target, bot: "gone" } }));
  assert.equal(shown(), "list", "a missing target never opens a different bot");
  await act(async () => prefs.setPrefs({ startBot: null }));
  // No bot to show, or no right to chat: the row would only be this list again, so the list offers no way to it.
  const again = async () => {
    await act(async () => usePrefs.setState({ mainChat: "carousel" } as never));
    await act(async () => usePrefs.setState({ mainChat: "list" } as never));
  };
  canChat = false;
  await again();
  assert.equal(screen.root.root.findByType("List").props.onMain, undefined);
  canChat = true;
  bots = [];
  await again();
  assert.equal(screen.root.root.findByType("List").props.onMain, undefined);
  await act(async () => usePrefs.setState({ mainChat: "carousel" }));
});

function carousel(carried: unknown[] = []) {
  return phoneModule("../src/features/home/useCarousel", {
    "@/state/prefs": prefs, "@/state/useLaunchTiming": { useHomeBotWait: () => false },
    "./useHeldOrder": { useHeldOrder: (list: unknown[]) => ({ shown: list, carry: (id: string, plan: unknown) => void carried.push([id, plan]) }) },
  });
}

test("the drawer and Chat fall back to the first accessible bot in synced carousel order", async t => {
  const { useCarousel } = carousel();
  const bots = [{ id: "a", hostId: "desk" }, { id: "rh~other~b", hostId: "other" }, { id: "restricted" }];
  const access = (id: string) => ({ chat: true, view: true, viewChats: true, createChat: id !== "restricted" });
  function Shortcut() {
    const result = useCarousel(bots, access);
    return el("Shortcut", { id: result.bot.id, first: result.shown[0].id });
  }
  const before = useApp.getState();
  usePrefs.setState({ ...START, homeBot: "gone" });
  useApp.setState({ unified: true, parts: { settings: { carouselOrder: ["restricted", "other::b", "desk::a"] } } } as never);
  const screen = await mount(el(Shortcut));
  t.after(async () => { await screen.unmount(); useApp.setState(before); });
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "rh~other~b");
  await act(async () => usePrefs.setState({ startPrimary: true }));
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "a", "the primary stays the landing chat");
  assert.equal(screen.root.root.findByType("Shortcut").props.first, "rh~other~b", "the carousel keeps its own order");
  await act(async () => useApp.setState({ browsingHome: "rh~other~b" }));
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "rh~other~b", "a swipe can still switch agents");
  await act(async () => useApp.setState({ browsingHome: undefined }));
  await act(async () => usePrefs.setState({ startPrimary: false, homeBot: "a" }));
  assert.equal(screen.root.root.findByType("Shortcut").props.id, "a");
});

test("the first tab shows the bot's chat under the row of bots, and Home while there is no bot", async (t) => {
  const asked: string[] = [];
  const pages: unknown[] = [];
  const carried: unknown[] = [];
  const select = t.mock.method(ui.haptic, "select");
  const nativeScroll = t.mock.fn((_ref: unknown, _x: number, _y: number, _animated: boolean) => {});
  // The small pill draws an icon itself: each icon stands in as its own name.
  const icons = new Proxy({}, { get: (_, name) => (typeof name === "string" && /^[A-Z]/.test(name) ? name : undefined) });
  const rail = phoneModule("../src/features/home/BotRail", {
    "react-native": native, "react-native-gesture-handler": gestures,
    "expo-router": { router: { push: (to: unknown) => pages.push(to) } },
    "@/state/hooks": hooks, "@/ui": { ...ui, useMotion: () => true },
    "react-native-reanimated": { ...animated, scrollTo: nativeScroll, useAnimatedScrollHandler: (handler: unknown) => handler },
    "react-native-worklets": { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args), scheduleOnUI: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
  });
  const BotHome = phoneModule("../src/features/home/BotHome", {
    "@/features/chat/BotChatHeader": { BotChatHeader: "BotHeader" },
    "./useWorkAccess": { useWorkAccess: () => (id: string) => ({ chat: true, view: true, viewChats: true, createChat: id !== "restricted", main: true, live: true }) },
    "@/features/voice/VoiceAvatarTransition": { VoiceAvatarAnchor: "VoiceAvatarAnchor" },
    "lucide-react-native": icons, "react-native": native, "react-native-safe-area-context": safeArea,
    "react-native-reanimated": { ...animated, scrollTo: nativeScroll, useAnimatedScrollHandler: (handler: unknown) => handler },
    "react-native-gesture-handler": gestures,
    "react-native-worklets": { scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args), scheduleOnUI: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) },
    "./useCarousel": carousel(carried),
    "expo-router": { router: { push: (to: unknown) => pages.push(to), back: () => opened.push("back") }, useIsFocused: () => true },
    "@/features/all/open": { openOtherMain: (now: string) => opened.push("other than " + now) }, "@/features/chat/ChatScreen": { ChatPane: "ChatPane" },
    "@/features/chat/navigate": { openChat() {} }, "@/state/hooks": hooks, "@/state/prefs": prefs, "@/ui": { ...ui, useEdgePaneRegistration: () => {}, openDrawer: () => opened.push("drawer") },
    "@/state/link": { api: { mainChat: async (id: string) => void asked.push(id), createChat: async () => "x" }, attempt: (call: Promise<unknown>) => call },
    "./Home": { __esModule: true, default: "HomeBoard" },
  }).default;
  usePrefs.setState({ ...START });
  const meta = { capabilities: ["main-chat-v1"] };
  useApp.setState({ synced: true, link: "online", parts: { meta, bots: [] } } as never);
  const screen = await mount(el(BotHome));
  t.after(screen.unmount);
  const has = (type: string) => screen.root.root.findAllByType(type).length;
  assert.equal(has("HomeBoard"), 1, "no bots yet: Home, with its first steps");
  const bots = [{ id: "a", name: "Pip", role: "Chief of staff" }, { id: "b", name: "Patch", role: "" }];
  await act(async () => useApp.setState({ parts: { meta, bots, chats: [{ id: "main-a", botId: "a", main: true, time: 1, count: 0 }] } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-a");
  assert.deepEqual(asked, [], "a Main chat that is there is not asked for");

  const bar = async () => {
    const props = screen.root.root.findByType("ChatPane").props.bar;
    const drawn = await mount(el("View", null, el(rail.BotRail, { ...props, unread: new Set(), onPreview() {}, onBusy() {}, width: 312 })));
    t.after(drawn.unmount);
    return drawn.root.root;
  };
  let row = await bar();
  const scroller = row.findByType("ScrollView");
  assert.equal(scroller.props.snapToInterval, STRIP.slot, "the row rests on a bot");
  assert.deepEqual(scroller.props.contentOffset, { x: 0, y: 0 }, "the bot on show starts in the middle");
  assert.equal(scroller.props.contentContainerStyle.width, 312 - STRIP.slot + 2 * STRIP.slot, "room at both ends, so the first and last bot can reach the middle too");
  assert.equal(scroller.props.scrollEnabled, true);
  const faces = () => row.findAllByType("Tap").filter((tap) => tap.props.accessibilityState);
  assert.deepEqual(faces().map((face) => [face.props.accessibilityLabel, face.props.accessibilityState.selected]), [["Pip", true], ["Patch", false]]);
  // Only the bot on show is drawn as the moving face; every face is the large size, scaled where it stands.
  assert.deepEqual(row.findAllByType("Avatar").map((face) => [face.props.size, face.props.animated]), [[STRIP.face, true], [STRIP.face, false]]);
  // So is a hold on any face in the row, the bot on show or another: the name tag can be switched off.
  faces()[0].props.onLongPress();
  faces()[1].props.onLongPress();
  assert.deepEqual(pages.splice(0), [{ pathname: "/bot/[id]", params: { id: "a" } }, { pathname: "/bot/[id]", params: { id: "b" } }]);
  assert.equal(usePrefs.getState().homeBot, null, "and a hold opens a page without changing the bot on show");
  // Two bots: the primary stays first, so there is nowhere to move the other, and no face can be carried.
  assert.equal(row.findAllByType("Detector").length, 0);

  // A swipe that comes to rest on Patch: its name shows at once, and its chat opens.
  select.mock.resetCalls();
  const scroll = (slots: number) => act(async () => scroller.props.onScroll.onScroll({ contentOffset: { x: slots * STRIP.slot } }));
  scroller.props.onScroll.onBeginDrag({ contentOffset: { x: 0 } });
  await scroll(-0.2);
  await scroll(0.4);
  assert.equal(select.mock.callCount(), 0, "staying on Pip is quiet");
  await scroll(0.6);
  await scroll(0.9);
  assert.equal(select.mock.callCount(), 1, "one selection tick as Patch becomes centered");
  await scroll(0.3);
  assert.equal(select.mock.callCount(), 2, "swiping back across the boundary ticks for Pip");
  scroller.props.onScroll.onEndDrag({ velocity: { x: 1 }, contentOffset: { x: 0.3 * STRIP.slot } });
  await scroll(1);
  await scroll(1.2);
  await act(async () => scroller.props.onScroll.onMomentumEnd({ contentOffset: { x: STRIP.slot } }));
  assert.equal(select.mock.callCount(), 3, "momentum ticks once for Patch, including overscroll and settling");
  assert.equal(usePrefs.getState().homeBot, "b");
  assert.equal(has("ChatPane"), 0, "Patch has no Main chat yet");
  assert.equal(has("Loading"), 1);
  assert.deepEqual(asked, ["b"], "so the computer is asked for it, once");
  await act(async () => useApp.setState({ parts: { meta, bots, chats: [{ id: "main-a", botId: "a", main: true, time: 1, count: 0 }, { id: "main-b", botId: "b", main: true, time: 2, count: 0 }] } } as never));
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-b");
  assert.deepEqual(asked, ["b"]);
  row = await bar();
  assert.deepEqual(row.findByType("ScrollView").props.contentOffset, { x: STRIP.slot, y: 0 }, "Patch's bar starts with Patch in the middle");
  const patchRow = row.findByType("ScrollView").props;
  nativeScroll.mock.resetCalls();
  patchRow.onContentSizeChange(patchRow.contentContainerStyle.width, STRIP.face);
  assert.deepEqual(nativeScroll.mock.calls.map(call => call.arguments.slice(1)), [[STRIP.slot, 0, false]], "a remounted chat restores the actual scroll offset once the native content has a size");

  // iOS can deliver the first drag event already across the boundary from the centered bot.
  const returning = row.findByType("ScrollView").props.onScroll;
  returning.onBeginDrag({ contentOffset: { x: 0.4 * STRIP.slot } });
  patchRow.onContentSizeChange(patchRow.contentContainerStyle.width, STRIP.face);
  assert.equal(nativeScroll.mock.callCount(), 1, "a layout callback cannot pull the row out from under a swipe");
  await act(async () => returning.onScroll({ contentOffset: { x: 0.3 * STRIP.slot } }));
  assert.equal(select.mock.callCount(), 4, "the first crossing counts even when the drag began reporting late");
  await act(async () => returning.onEndDrag({ velocity: { x: 0 }, contentOffset: { x: STRIP.slot } }));
  assert.equal(select.mock.callCount(), 5, "a final crossing on release counts once");

  // A tap on the other bot: it takes the middle, and its chat opens when the row has stopped there.
  await act(async () => faces()[0].props.onPress());
  assert.equal(usePrefs.getState().homeBot, "b", "not before the row stops");
  await act(async () => row.findByType("ScrollView").props.onScroll.onScroll({ contentOffset: { x: 0 } }));
  await act(async () => row.findByType("ScrollView").props.onScroll.onMomentumEnd({ contentOffset: { x: 0 } }));
  assert.equal(select.mock.callCount(), 5, "scrolling to a tapped face adds no swipe haptic");
  assert.equal(usePrefs.getState().homeBot, "a");
  assert.equal(screen.root.root.findByType("ChatPane").props.id, "main-a");

  // Three bots or more: every face but the primary bot's can be carried to a new place (hold, then slide),
  // and VoiceOver has the same moves as actions. The computer is asked for the new order.
  const trio = [...bots, { id: "c", name: "Dot", role: "" }];
  await act(async () => useApp.setState({ parts: { meta, bots: trio, chats: [{ id: "main-a", botId: "a", main: true, time: 1, count: 0 }] } } as never));
  row = await bar();
  assert.deepEqual(faces().map((face) => face.props.accessibilityActions.map((action: { name: string }) => action.name)), [["longpress"], ["longpress", "left", "right"], ["longpress", "left", "right"]]);
  assert.equal(row.findAllByType("Detector").length, 2, "the primary bot's face is not one to carry");
  await act(async () => faces()[1].props.onAccessibilityAction({ nativeEvent: { actionName: "right" } }));
  assert.deepEqual(carried.splice(0), [["b", { order: ["a", "c", "b"] }]]);
  assert.deepEqual(Object.values(usePrefs.getState().carouselOrders), [["a", "c", "b"]], "the phone saves the move before the host answers");
  await act(async () => faces()[2].props.onAccessibilityAction({ nativeEvent: { actionName: "right" } }));
  await act(async () => faces()[1].props.onAccessibilityAction({ nativeEvent: { actionName: "left" } }));
  assert.deepEqual(carried, [], "nothing past the end, and nothing before the primary bot");
  row = await bar();
  assert.deepEqual(faces().map((face) => face.props.accessibilityLabel), ["Pip", "Dot", "Patch"], "a fresh chat bar restores the saved order");
  // Unified view: the whole row is the phone's own order. The first face moves too, and a move
  // asks no computer for anything.
  const previous = useApp.getState().parts;
  await act(async () => useApp.setState({ unified: true, parts: { ...previous, bots: [{ id: "restricted", name: "Read only" }, ...previous.bots!] } } as never));
  row = await bar();
  assert.ok(!faces().some(face => face.props.accessibilityLabel === "Read only"));
  assert.equal(row.findAllByType("Detector").length, 3, "every face can be carried, the first too");
  await act(async () => faces()[2].props.onAccessibilityAction({ nativeEvent: { actionName: "left" } }));
  await act(async () => faces()[1].props.onAccessibilityAction({ nativeEvent: { actionName: "left" } }));
  assert.deepEqual(carried, [], "no computer is asked to reorder its bots");
  row = await bar();
  assert.equal(faces()[0].props.accessibilityLabel, "Patch", "a bot can take the first place");
  await act(async () => useApp.setState({ unified: false } as never));
  // A role that may not arrange the bots, or no link to the computer: nothing to carry.
  await act(async () => useApp.setState({ link: "offline" } as never));
  row = await bar();
  assert.equal(row.findAllByType("Detector").length, 0);
  await act(async () => useApp.setState({ link: "online" } as never));

  await act(async () => useApp.setState({ parts: { meta: { capabilities: [] }, bots, chats: [] } } as never));
  assert.equal(screen.root.root.findByType("Empty").props.action, "Start a chat", "without Main chats, a first chat waits for a tap");
});

test("Settings arranges tabs, links to the destination editor and restores the usual order", async t => {
  const visited: string[] = [];
  const Tabs = phoneModule("../src/features/settings/Tabs", {
    "expo-router": { router: { push: (path: string) => visited.push(path) } },
    "react-native": { ...native, StyleSheet: { hairlineWidth: 1 } }, "react-native-reanimated": animated,
    "lucide-react-native": new Proxy({}, { get: (_, key) => key }),
    "@/features/all/usePlaces": places,
    "@/features/all/placeIcons": { PLACE_ICONS: Object.fromEntries(OWNER.map(id => [id, "Icon"])) },
    "@/features/spaces/useSortScroll": { useSortScroll: () => ({}) },
    "@/features/spaces/sortable": { useSorter: ({ build, onDrop }) => ({ items: build(), sorter: { onDrop } }),
      SortArea: "Area", SortCell: "Cell", SortHandle: "Handle" },
    "@/features/spaces/data": spaces, "@/features/spaces/icons": { coverIcon: () => "Icon" }, "@/state/hooks": hooks, "@/state/prefs": prefs,
    "@/ui": { ...ui, Page: "Page", Button: "Button", useTheme: () => ({ control: { row: 44 }, colors: {} }) },
  }).default;
  usePrefs.setState({ ...START, mainChat: "brief", bar: USUAL_BAR });
  useApp.setState({ parts: {} });
  const screen = await mount(el(Tabs));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const drop = (id, zone, to) => act(async () => tree.findByType("Area").props.sorter.onDrop(id, zone, to));
  await drop("all", "bar", 0);
  assert.deepEqual(usePrefs.getState().barLayout, ["all", "index", "chats", "inbox"]);
  const inbox = tree.findAllByType("View").find(row => row.props.accessibilityLabel?.startsWith("Inbox"));
  assert.deepEqual(inbox.props.accessibilityActions.map(a => a.name), ["up"]);
  await act(async () => inbox.props.onAccessibilityAction({ nativeEvent: { actionName: "up" } }));
  assert.deepEqual(usePrefs.getState().barLayout, ["all", "index", "inbox", "chats"]);
  await drop("index", "bar", 3);
  await drop("index", "more", 0);
  await drop("inbox", "more", 0);
  assert.deepEqual(usePrefs.getState().barLayout, ["all", "inbox", "chats", "index"]);
  await drop("projects", "bar", 1);
  assert.deepEqual(usePrefs.getState().bar, ["projects", "chats"]);
  await act(async () => tree.findByProps({ title: "Edit destinations" }).props.onPress());
  assert.deepEqual(visited, ["/settings/destinations"]);
  await act(async () => tree.findByProps({ title: "Usual tabs" }).props.onPress());
  assert.deepEqual(usePrefs.getState().barLayout, []);
  assert.deepEqual(usePrefs.getState().bar, USUAL_BAR);
});
