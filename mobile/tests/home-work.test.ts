import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, Profiler, useRef } from "react";
import * as activity from "../src/state/sessionActivity";
import { useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";
import { setup } from "./smooth-link";
import { BotAvatar } from "./working-chat";

let scans = 0;
const hooks = phoneModule("../src/state/hooks", {
  "@/ui/useOnShow": {}, "./useAppActive": {}, "./link": {},
  "./sessionActivity": { ...activity, botActivity: (...args) => { scans++; return activity.botActivity(...args); } },
});
const places = phoneModule("../src/features/all/usePlaces", {
  "@/state/hooks": hooks, "@/features/spaces/data": { useSpacesOn: () => true },
});
const size = { height: 800, width: 390 };
const insets = { top: 0, bottom: 0, right: 0, left: 0, tabRoom: 0 };
const theme = { colors: {} };
// Any other part of the kit a screen draws stands in as its own name, so every state of Home can be mounted.
const ui = new Proxy({ useTheme: () => theme, useShape: () => ({ ...insets, viewport: { ...size, insets } }), space: {}, badgeColors: () => ({}), slopFor: () => 0,
  useFrozenWhenHidden: <T,>(v: T) => v, Loading: "Loading",
  BackdropLayer: "Backdrop", BotAvatar, Button: "Button", Chip: "Chip", Dot: "Dot", Group: "Group", HoldMenu: "Menu", Label: "Label",
  IconButton: "IconButton", IconTile: "IconTile", LinkBanner: "Banner", Row: "Row", T: "T", Tap: "Tap" },
  { get: (kit, name) => (name in kit ? kit[name] : typeof name === "string" && /^[A-Z]/.test(name) ? name : undefined) });
const animated = { __esModule: true, default: { ScrollView: "ScrollView", View: "View" }, FadeIn: { duration: () => 0 }, FadeOut: { duration: () => 0 },
  useAnimatedRef: () => useRef(null), useSharedValue: (value) => useRef({ value }).current, useAnimatedScrollHandler: () => undefined };
const native = { ActivityIndicator: "ActivityIndicator", ScrollView: "ScrollView", View: "View", useWindowDimensions: () => size };
// The link's own line draws icons when the link is not up: each stands in as its own name.
const icons = new Proxy({}, { get: (_, name) => (typeof name === "string" && /^[A-Z]/.test(name) ? name : undefined) });
const { ServerLinkStatus } = phoneModule("../src/features/home/ServerLinkStatus", {
  "lucide-react-native": icons, "react-native": native, "react-native-reanimated": animated, "@/state/link": {}, "@/ui": ui,
});
const pushed: unknown[] = [];
const openedChats: string[] = [];
// A drop's held order (useHeldOrder), with the same link the test gives Home.
const heldOrder = phoneModule("../src/features/home/useHeldOrder", { "@/state/link": {} });
const pool = [];
const Home = phoneModule("../src/features/home/Home", {
  "./NeedsYou": phoneModule("../src/features/home/NeedsYou", {
    "@/ui": ui, "react-native": native, "@/features/chat/A2uiSurface": { A2uiSurface: "A2uiSurface" },
    "expo-router": { router: { push: (target: unknown) => pushed.push(target) } },
  }),
  "@/features/all/usePlaces": places, "@/features/all/open": { openPlace: (id: string) => pushed.push(id) },
  "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": { pooledEntries: () => pool } }),
  "./useHeldOrder": heldOrder,
  "expo-router": { useScrollToTop() {}, router: { push: (target: unknown) => pushed.push(target) } },
  "lucide-react-native": {}, "react-native": native, "react-native-reanimated": animated,
  "react-native-safe-area-context": { useSafeAreaInsets: () => insets }, "react-native-worklets": {},
  "@react-native-menu/menu": { MenuView: "MenuView" }, "@/features/chat/request/logic": { looksDangerous: () => false },
  "@/features/chat/navigate": { openChat: (id: string) => openedChats.push(id) }, "@/features/chat/open": {},
  "@/features/spaces/data": { useSpacesOn: () => true, useSpaces: () => [] }, "@/features/spaces/HomePins": { HomePins: "Pins" },
  "@/features/today/Today": { makeSeenSignal: () => ({}) }, "@/state/link": { api: { importableAgents: async () => [] } }, "@/state/hooks": hooks,
  "@/state/prefs": { usePrefs: (select) => select({ backdrop: "clean", computerOrder: [] }) },
  "@/state/profile": { useProfileHosts: () => [] }, "@/ui": ui,
  "./BotBoard": { BotBoard: "Board", BotMenu: "Menu" }, "./computers": {}, "./ServerLinkStatus": { ServerLinkStatus },
}).default;

test("the empty first tab keeps setup on a computer where creation is allowed", async t => {
  const previous = useApp.getState();
  const meta = { serverId: "a", capabilities: [], you: { kind: "member", memberId: "m" } };
  pool.push({ pairing: { serverId: "a", member: true }, synced: true, link: "online", parts: { meta } },
    { pairing: { serverId: "b" }, synced: true, link: "online", parts: { meta: { serverId: "b", capabilities: [] } } });
  const unifiedHosts = pool.map(({ pairing }, i) => ({ id: pairing.serverId, included: true, primary: !i, state: "online" }));
  useApp.setState({ pairing: pool[0].pairing, parts: { meta, bots: [] }, synced: true, link: "online", unified: true, unifiedHosts });
  const screen = await mount(el(Home));
  t.after(async () => { await screen.unmount(); pool.length = 0; pushed.length = 0; useApp.setState(previous); });
  const tree = screen.root.root;
  tree.findByProps({ label: "New bot" }).props.onPress();
  tree.findByProps({ title: "Make your own" }).props.onPress();
  assert.deepEqual(pushed, ["/bot/new", "/bot/new"]);
  await act(async () => useApp.setState({ unifiedHosts: unifiedHosts.slice(0, 1) }));
  assert.equal(tree.findAllByProps({ label: "New bot" }).length, 0);
  assert.equal(tree.findAllByProps({ title: "Make your own" }).length, 0);
});

test("empty Home waits for a live role while connecting or offline and reserves access help for restricted members", async t => {
  const previous = useApp.getState();
  const meta = { serverId: "studio", capabilities: [], you: { kind: "owner" } };
  useApp.setState({ pairing: { serverId: "studio" }, unified: false, hydrated: true, synced: false, link: "connecting", parts: { meta, bots: [] } });
  const screen = await mount(el(Home));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const has = props => tree.findAllByProps(props).length > 0;
  const state = patch => act(async () => useApp.setState(patch));
  const pending = (offline = false) => {
    assert.equal(has({ title: "No bots are shared with you" }), false);
    assert.equal(has({ action: "Your access" }), false);
    assert.equal(has({ label: "New bot" }), false);
    assert.equal(has({ title: "Make your own" }), false);
    if (offline) assert.ok(has({ title: "Reconnect to see your bots" }));
    else assert.ok(tree.findAllByType("Loading").length);
  };
  pending();
  await state({ link: "online" });
  pending();
  await state({ synced: true, parts: { bots: [] } });
  pending();
  await state({ parts: { meta, bots: [] } });
  assert.ok(has({ title: "Make your own" }) && has({ label: "New bot" }));
  await state({ link: "offline" });
  pending(true);
  await state({ link: "online" });
  assert.ok(has({ title: "Make your own" }));
  const member = { ...meta, you: { kind: "member", memberId: "me" } };
  await state({ parts: { meta: member, bots: [] } });
  pending();
  await state({ parts: { meta: member, bots: [], team: { me: { memberId: "me", role: { perms: { agents: ["view"] } } } } } });
  assert.ok(has({ title: "No bots are shared with you" }) && has({ action: "Your access" }));
  assert.equal(has({ label: "New bot" }), false);
});

test("a bot's attention indicator clears at midnight even if no snapshot arrives", async t => {
  const now = new Date(2026, 11, 12, 23, 59, 59).getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const previous = useApp.getState();
  const request = { id: "q", botId: "one", kind: "question", chatId: "thread", time: now };
  const requests = [request, { ...request, id: "ack", botId: "two", choices: ["OK"] }];
  useApp.setState({ parts: { live: { requests, streams: {} } } });
  function Probe() {
    return el("Probe", { first: hooks.useBotActivity("one"), second: hooks.useBotActivity("two") });
  }
  const screen = await mount(el(Probe));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const states = () => screen.root.root.findByType("Probe").props;
  assert.deepEqual(states(), { first: "needs-input", second: "idle" });
  await act(async () => t.mock.timers.tick(1000));
  assert.deepEqual(states(), { first: "idle", second: "idle" });
});

test("Home opens the exact request sheet and routes node jobs to node approval", async (t) => {
  const previous = useApp.getState();
  useApp.setState({
    link: "online",
    synced: false,
    parts: {
      live: { requests: [
        { id: "chat-request", chatId: "chat-1", botId: "bot", kind: "permission", title: "Chat approval" },
        { id: "node-request", chatId: "node-job-1", botId: "bot", kind: "permission", title: "Node approval", nodeJob: true,
          sourceBotName: "Alfie", sourceHostName: "Studio" },
      ] },
    },
  });
  const screen = await mount(el(Home));
  t.after(async () => {
    await screen.unmount();
    useApp.setState(previous);
  });
  const [chat, node] = screen.root.root.findAllByProps({ title: "Respond" });
  const panels = screen.root.root.findAllByType("A2uiSurface");
  assert.ok(panels[1].props.surface.components.some(c => c.text === "Alfie on Studio needs approval"));
  chat.props.onPress();
  node.props.onPress();
  assert.deepEqual(openedChats, []);
  assert.deepEqual(pushed, [
    { pathname: "/chat/request", params: { id: "chat-request", chatId: "chat-1" } },
    { pathname: "/node-approval", params: { request: "node-request", chat: "node-job-1" } },
  ]);
});

// The app closed when "Operate all bots in one view" was switched while Home was mounted: Home read
// the computer's name with a hook only when unified mode was off, so the number of hooks changed with
// the mode and React threw while drawing. Every hook now runs on every render.
test("Home stays up when unified mode goes off and on under it", async (t) => {
  const previous = useApp.getState();
  const pairing = { serverId: "h1", name: "Studio" };
  const hosts = [{ id: "h1", included: true, state: "online" }, { id: "h2", included: true, state: "online" }];
  const bots = [{ id: "bot", name: "Pip" }];
  useApp.setState({ link: "online", synced: true, pairing, pairings: [pairing, { serverId: "h2", name: "Mini" }], unified: true, unifiedHosts: hosts, parts: { bots, chats: [] } } as never);
  const screen = await mount(el(Home));
  t.after(async () => {
    await screen.unmount();
    useApp.setState(previous);
  });
  const pill = () => screen.root.root.findAllByType("Tap").map((tap) => tap.props.accessibilityLabel).find((label) => / connected/.test(label ?? ""));
  assert.match(pill()!, /^All computers, connected/);
  // Switched off: the link starts over on one computer, as startOver does (src/state/link.ts).
  await act(async () => useApp.setState({ unified: false, unifiedHosts: [], link: "connecting", route: null, synced: false, parts: {}, texts: {}, chats: {}, running: {} } as never));
  assert.match(pill()!, /^Studio, not connected/);
  // That computer answers.
  await act(async () => useApp.setState({ link: "online", synced: true, parts: { bots, chats: [] } } as never));
  assert.match(pill()!, /^Studio, connected/);
  // And on again.
  await act(async () => useApp.setState({ unified: true, unifiedHosts: hosts } as never));
  assert.match(pill()!, /^All computers, connected/);
});

for (const busy of [false, true]) {
  test("Home with three pinned bots " + (busy ? "working in other chats" : "at rest"), async (t) => {
    const { backend, wire, timers, start, advance, step } = await setup(t);
    backend.state.bots = backend.state.bots.slice(0, 3).map((bot) => ({ ...bot, pinned: true }));
    if (!busy) {
      backend.state.streams = {};
      backend.state.runs = backend.state.runs.filter((run) => run.status !== "Working");
    }
    backend.changed();
    await start();
    useApp.setState({ link: "online" });
    let renders = 0;
    const screen = await mount(el(Profiler, { id: "home", onRender: () => { renders++; } }, el(Home)));
    t.after(screen.unmount);
    // A direct phone follows on one stream ("sync-stream-v1"): count what arrives, polled or pushed.
    const deliveries = () => wire.syncs + wire.pushes;
    const before = deliveries();
    let stores = 0;
    t.after(useApp.subscribe(() => stores++));
    renders = scans = 0;
    timers.reset();
    for (let n = 0; n < 100; n++) {
      if (busy) step();
      await act(() => advance(busy ? 100 : 1000));
    }
    const stats = timers.snapshot();
    t.diagnostic(JSON.stringify({ seconds: busy ? 10 : 100, deliveries: deliveries() - before, requests: wire.requests, stores, renders, scans, timers: stats }));
    assert.equal(renders, 0);
    assert.equal(stores, busy ? 10 : 0);
    assert.equal(deliveries() - before, busy ? 10 : 4);
    assert.equal(scans, 0, "the pinned rows skip the activity scan when only step counts changed");
    assert.deepEqual(stats.active, ["link/client.ts"]);
    assert.deepEqual(stats.fired, {});
  });
}

test("one hundred unrelated store changes leave the tab badges' chat and task counts alone", async (t) => {
  let chatChecks = 0;
  let taskCounts = 0;
  const tabs = Object.assign((props) => el("Tabs", props), { Screen: "Screen" });
  const { default: Layout } = phoneModule("../src/app/(tabs)/_layout", {
    "@/features/all/usePlaces": places,
    "expo-router": { Tabs: tabs, router: { navigate() {} }, useSegments: () => ["(tabs)"] },
    "@/features/all/PhoneDock": { PhoneDock: "PhoneDock" },
    "react-native": { ...native, Platform: { OS: "ios", isPad: false }, StyleSheet: { absoluteFill: {} } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => insets },
    "expo-symbols": { SymbolView: "Symbol" },
    "expo-router/native-tabs": {}, "@/state/hooks": hooks, "@/ui": { ...ui, useBackLayer() {}, tint: () => "", useShape: () => ({ phoneDock: true }) },
    "@/state/prefs": { startPath: () => "/conversation", usePrefs: (select) => select({ bar: ["chats", "work"], homeBot: null, backdrop: "clean" }) },
    "@/features/spaces/data": { useSpacesOn: () => true, useAppShortcuts: () => new Map() },
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", {
      "@/state/link": { pooledEntries: () => [] },
      "@/state/sessionActivity": { ...activity, needsYou: (parts, access) => { taskCounts++; return activity.needsYou(parts, access); } },
    }),
    "@/features/chat/unread": { isChatsPageUnread: (chat) => { chatChecks++; return !chat.archived && chat.unread; } },
  });
  const chats = Array.from({ length: 300 }, (_, i) => ({ id: String(i), unread: i === 0 }));
  useApp.setState({ synced: true, link: "online", parts: { chats, tasks: [{ id: "task", status: "review" }] } });
  const screen = await mount(el(Layout));
  t.after(screen.unmount);
  chatChecks = taskCounts = 0;
  for (let i = 0; i < 100; i++) await act(async () => useApp.setState({ texts: { c: { stream: String(i) } } }));
  t.diagnostic(JSON.stringify({ chatChecks, taskCounts }));
  assert.deepEqual([chatChecks, taskCounts], [0, 0]);
  const badges = () => screen.root.root.findAllByType("Screen").filter(node => !node.props.options.hidden && node.props.options.tabBarBadge).map(node => String(node.props.options.tabBarBadge));
  assert.deepEqual(badges(), ["1", "1"]);
  const requests = ["a", "b"].map(id => ({ id, chatId: "0", kind: "question" }));
  await act(async () => useApp.setState({ parts: { chats: [], tasks: [], live: { requests } } }));
  assert.deepEqual(badges(), ["2"]);
  const chat = { id: "0", inboxActions: [{ key: "one", kind: "approval", time: Date.now() }] };
  await act(async () => useApp.setState({ parts: { chats: [chat] } }));
  assert.deepEqual(badges(), ["1"]);
  await act(async () => useApp.setState({ parts: { chats: [{ id: "0" }] } }));
  assert.deepEqual(badges(), []);
  // The primary bot's Main chat is counted on Chat; everything else unread is counted on Threads.
  const tab = name => screen.root.root.findAllByType("Screen").find(node => node.props.name === name).props.options.tabBarBadge;
  const bots = [{ id: "pip" }, { id: "kit" }];
  const mains = [["pip-main", "pip"], ["kit-main", "kit"], ["sam-main", "pip", "sam"]].map(([id, botId, createdBy]) => ({ id, botId, createdBy, main: true, unread: true }));
  await act(async () => useApp.setState({ parts: { bots, chats: [...mains, { id: "thread", botId: "pip", unread: true }] } }));
  assert.deepEqual([tab("conversation"), tab("chats")], [1, 3]);
  await act(async () => useApp.setState({ parts: { bots, meta: { you: { kind: "member", memberId: "sam" } }, chats: mains } }));
  assert.deepEqual([tab("conversation"), tab("chats")], [1, 2]);
});
