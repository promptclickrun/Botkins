import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ReactTestInstance } from "react-test-renderer";
import { act, createElement as el, Profiler, useRef } from "react";
import * as activity from "../src/state/sessionActivity";
import { hostOfId, scopeId } from "../src/state/unified";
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
const insets = { top: 0, bottom: 0, right: 0, left: 0 };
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
const link = { pooledEntries: () => pool };
const workAccess = phoneModule("../src/features/home/useWorkAccess", { "@/state/link": link });
const router = { push: (target: unknown) => pushed.push(target) };
const attention = phoneModule("../src/features/face/FaceAttention", {
  "expo-router": { router }, "lucide-react-native": icons, "react-native": native, "@/ui": ui, "@/state/hooks": hooks, "@/state/link": {},
  "@/features/chat/navigate": { openChat: (id: string) => openedChats.push(id) }, "@/features/chat/RequestPanel": { RequestPanel: "RequestPanel" },
  "./useFaceAttention": phoneModule("../src/features/face/useFaceAttention", { "@/state/link": link }),
});
const Home = phoneModule("../src/features/home/Home", {
  "@/features/face/FaceAttention": attention,
  "@/features/face/FaceMenu": { FaceMenu: "FaceMenu" },
  "@/features/all/usePlaces": places, "@/features/all/open": { openPlace: (id: string) => pushed.push(id) },
  "@/features/home/useWorkAccess": workAccess,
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

test("an empty Home keeps setup on a computer where creation is allowed", async t => {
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

const nodeAsk = { id: "node", chatId: "node-job-1", botId: "", kind: "permission", title: "Run\u202e backup", nodeJob: true, time: Date.now(), sourceBotName: "Alfie", sourceHostName: "Studio" };
const chatAsk = { id: "ask", chatId: "c", botId: "pip", kind: "question", title: "Which day?", time: Date.now() };
const pip = { id: "pip", name: "Pip" };
const owned = { serverId: "one", capabilities: [], you: { kind: "owner" } };
const asMember = (perms: object) => ({ meta: { ...owned, you: { kind: "member", memberId: "m" } }, team: { me: { memberId: "m", role: { perms } } } });
const waiting = (tree: ReactTestInstance) => tree.findAll(node => (node.type as unknown) === "Row" && /Needs approval|Has a question/.test(node.props.subtitle)).map(row => row.props);

async function homeWith(t: TestContext, parts: object, state: object = {}) {
  const previous = useApp.getState();
  useApp.setState({ link: "online", synced: true, unified: false, unifiedHosts: [], pairing: { serverId: "one" }, parts: { meta: owned, bots: [], chats: [], ...parts }, ...state } as never);
  const screen = await mount(el(Home));
  t.after(async () => { await screen.unmount(); pool.length = 0; pushed.length = 0; useApp.setState(previous); });
  return { tree: screen.root.root, set: (patch: object) => act(async () => useApp.setState(patch as never)) };
}
const live = (...requests: object[]) => ({ live: { requests, streams: {} } });

test("a computer with no bots shows its waiting request on Home, and the row opens that very request", async t => {
  const { tree, set } = await homeWith(t, live(nodeAsk));
  const [row, ...others] = waiting(tree);
  assert.equal(others.length, 0);
  assert.equal(row.title, "Run\\u{202e} backup");
  assert.equal(row.subtitle, "Needs approval · Alfie on Studio");
  row.onPress();
  assert.deepEqual(pushed, [{ pathname: "/node-approval", params: { request: "node", chat: "node-job-1" } }]);
  assert.ok(tree.findAllByProps({ title: "Make your own" }).length, "the first steps stay under it");
  await set({ parts: { meta: owned, bots: [], chats: [], ...live() } });
  assert.deepEqual(waiting(tree), [], "answered anywhere, it leaves Home");
});

test("with every bot hidden Home lists their requests too, and with one on Home the band has them", async t => {
  const chats = [{ id: "c", botId: "pip", title: "Trip", time: 1 }];
  const { tree, set } = await homeWith(t, { bots: [{ ...pip, hidden: true }], chats, ...live(nodeAsk, chatAsk) });
  assert.deepEqual(waiting(tree).map(row => row.title).sort(), ["Run\\u{202e} backup", "Which day?"]);
  waiting(tree).find(row => row.title === "Which day?").onPress();
  assert.deepEqual(pushed, [{ pathname: "/chat/request", params: { id: "ask", chatId: "c" } }]);
  await set({ parts: { meta: owned, bots: [pip], chats, ...live(nodeAsk, chatAsk) } });
  assert.deepEqual(waiting(tree), [], "never listed twice");
});

test("a member sees only what their role may answer on a Home with no bots", async t => {
  const { tree, set } = await homeWith(t, { ...asMember({ agents: ["view", "chat"] }), ...live(nodeAsk, chatAsk) });
  assert.deepEqual(waiting(tree).map(row => row.title), ["Which day?"], "a node approval is the owner's");
  await set({ parts: { ...asMember({ agents: ["view"] }), bots: [], chats: [], ...live(nodeAsk, chatAsk) } });
  assert.deepEqual(waiting(tree), []);
  await set({ pairing: { serverId: "one", member: true }, parts: { meta: owned, bots: [], chats: [], ...live(nodeAsk) } });
  assert.deepEqual(waiting(tree), [], "nor before the member's identity is known");
});

test("a request on an offline computer stays on Home, marked, beside one that can be answered", async t => {
  const ids = ["one", "two"];
  pool.push(...ids.map(id => ({ pairing: { serverId: id }, synced: true, link: "online", parts: { meta: { ...owned, serverId: id } } })));
  const hosts = (state: string) => ids.map((id, i) => ({ id, included: true, primary: !i, state: i ? state : "online" }));
  const away = { ...nodeAsk, id: scopeId("two", "node"), chatId: scopeId("two", "node-job-1"), title: "Restart", hostId: "two", hostName: "Mini" };
  const { tree, set } = await homeWith(t, live(nodeAsk, away), { unified: true, unifiedHosts: hosts("offline") });
  assert.equal(hostOfId(away.id, "one"), "two");
  assert.deepEqual(waiting(tree).map(row => / · Offline$/.test(row.subtitle)).sort(), [false, true]);
  await set({ unifiedHosts: hosts("online") });
  assert.ok(waiting(tree).every(row => !/Offline/.test(row.subtitle)));
});

test("a node approval can be answered only by the owner and only while its computer is there", async t => {
  const previous = useApp.getState();
  const answers: unknown[] = [];
  const Sheet = phoneModule("../src/features/node/NodeApprovalSheet", {
    "expo-router": { useLocalSearchParams: () => ({ request: "node" }), router: { canGoBack: () => true, back: () => pushed.push("back") } },
    "lucide-react-native": icons, "react-native": { ...native, Alert: {} }, "react-native-safe-area-context": { useSafeAreaInsets: () => insets },
    "@/features/chat/request/logic": { looksDangerous: () => false, wordsFor: () => ({ main: "Allow", quiet: "Deny" }) },
    "@/features/chat/request/parts": { Frame: ({ children, actions }) => el("Frame", {}, children, actions), Pair: ({ quiet, main }) => el("Pair", {}, quiet.render({}), main.render({})), Code: "Code", Disclosure: "Disclosure" },
    "@/features/open/opening": { whenSynced: async () => true }, "@/features/home/useWorkAccess": workAccess,
    "@/state/link": { api: { respond: async (...args) => { answers.push(args); } }, attempt: work => work },
    "@/ui": new Proxy({ useTheme: () => theme, space: {}, radius: {} }, { get: (kit, name) => (name in kit ? kit[name] : String(name)) }),
  }).default;
  const state = (parts: object, more: object = {}) => ({ link: "online", synced: true, unified: false, pairing: { serverId: "one" }, parts: { bots: [], ...live(nodeAsk), ...parts }, ...more });
  useApp.setState(state({ meta: owned }, { link: "offline" }) as never);
  const screen = await mount(el(Sheet));
  t.after(async () => { await screen.unmount(); pushed.length = 0; useApp.setState(previous); });
  const tree = screen.root.root;
  const says = (text: string) => tree.findAll(node => (node.type as unknown) === "T" && node.props.children === text).length > 0;
  const allow = () => tree.findAllByProps({ title: "Allow" });
  assert.ok(says("Waiting for your computer") && !allow().length);
  await act(async () => useApp.setState(state(asMember({ agents: ["view", "chat"] })) as never));
  assert.ok(says("Only the owner can answer this") && !allow().length);
  await act(async () => useApp.setState(state({ meta: owned }) as never));
  await act(async () => allow()[0]!.props.onPress());
  assert.deepEqual([answers, pushed], [[["node", { action: "approve" }]], ["back"]]);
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
