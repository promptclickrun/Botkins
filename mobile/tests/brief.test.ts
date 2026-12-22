import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "zustand";
import { act, createElement as el } from "react";
import * as brief from "../src/features/home/briefActivity";
import { needsYou } from "../src/state/sessionActivity";
import { useApp } from "../src/state/store";
import { buildUnifiedHostsStatus, rescopeMobileResult, routeMobileCall, scopeId, scopePartsForHost } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";
import { IDLE_LIVE, makeChat, threadsScreen } from "./threads-screen";

const today = new Date().setHours(0, 0, 0, 0);
const pending = {
  id: "older", workflowId: "wf", workflowName: "Release", status: "waiting_approval", startedAt: today, steps: {},
  pendingApproval: { nodeId: "check", label: "Review changes", message: "Ship?" },
} as const;
const request = { id: "ask", botId: "pip", chatId: "chat", kind: "question", title: "Which day?" } as const;

test("a request sheet never replaces an answered question with another one in its thread", async (t) => {
  let closed = 0;
  const Sheet = phoneModule("../src/features/chat/RequestSheet", {
    "./navigate": {},
    "expo-router": { router: { back: () => closed++ }, useIsFocused: () => true, useLocalSearchParams: () => ({ id: "ask", chatId: "chat" }) },
    "react-native": { useWindowDimensions: () => ({ height: 820 }) },
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": {} }),
    "@/state/hooks": { useBot: () => undefined, useChat: () => undefined, useOnline: () => useApp((s) => s.link === "online") },
    "@/ui": { Sheet: "Sheet", EmptyState: "EmptyState", LinkBanner: "LinkBanner" },
    "./RequestPanel": { RequestPanel: "RequestPanel" },
  }).default;
  const other = { ...request, id: "other" };
  const live = { requests: [other, request] };
  useApp.setState({ link: "online", synced: true, parts: { live } });
  const screen = await mount(el(Sheet));
  t.after(() => screen.unmount());
  const panels = () => screen.root.root.findAllByType("RequestPanel");
  assert.equal(panels()[0].props.request.id, "ask");
  await act(async () => useApp.setState({ link: "offline", synced: false, parts: {} }));
  assert.equal(panels().length, 0);
  assert.equal(closed, 0);
  await act(async () => useApp.setState({ link: "online", synced: true, parts: { live: { requests: [other] } } }));
  assert.equal(panels().length, 0);
  assert.equal(closed, 1);
});

test("chat views only offers available destinations and closes before opening one", async (t) => {
  const events: string[] = [];
  const { ChatViews } = phoneModule("../src/features/chat/ChatViews", {
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 1 } },
    "@/ui": { T: "T", Tap: "Tap", space: { sm: 8 }, useTheme: () => ({ colors: {}, control: { icon: 40 } }) },
  });
  const screen = await mount(el(ChatViews, { onClose: () => events.push("close"), onPlan: () => events.push("plan") }));
  t.after(() => screen.unmount());
  const taps = screen.root.root.findAllByType("Tap");
  assert.deepEqual(taps.map((tap) => tap.props.accessibilityLabel), ["Thread", "Plan"]);
  taps[0].props.onPress();
  taps[1].props.onPress();
  assert.deepEqual(events, ["close", "close", "plan"]);
});
const member = {
  meta: { you: { kind: "member", memberId: "m_1" } },
  team: { me: { memberId: "m_1", role: { perms: { agents: ["view"], today: ["view"] } } } },
};

test("the badge counts decisions, including only actionable workflow approvals and this person's reviews", () => {
  const parts = {
    live: { requests: [request] },
    workflowRuns: [pending, { ...pending, id: "done", status: "completed" }, { ...pending, id: "stale", pendingApproval: null }],
    tasks: [
      { id: "review", status: "review", reviewers: [{ kind: "person", id: "m_1" }] },
      { id: "blocked", status: "blocked" },
      { id: "bot", status: "review", reviewerBotId: "pip" },
    ],
  };
  assert.equal(needsYou({ workflowRuns: parts.workflowRuns }), 1);
  assert.equal(needsYou(parts), 3);
  assert.equal(needsYou({ ...parts, ...member }), 1);
  assert.equal(needsYou({ ...parts, ...member, team: { me: { role: { perms: { agents: ["chat"], today: ["use"] } } } } }), 3);
});

test("running tasks own their chats, waiting work stays out, and resume skips background and active threads", () => {
  const task = { id: "task", title: "Write notes", botId: "pip", status: "working", chatId: "work", updatedAt: 10 };
  const chats = ["older", "continue", "work", "asking", "group", "idle", "panel", "archived", "routine"].map((id, time) => ({
    id, title: id, time, count: id === "idle" ? 0 : 2, botId: "pip", archived: id === "archived",
    panelId: id === "panel" ? "p" : undefined, schedules: id === "routine" ? [{ routine: true }] : [],
  }));
  const data = {
    chats, tasks: [task, { ...task, id: "askTask", chatId: "asking" }],
    live: { active: ["work", "asking"], streams: { work: true, group: false }, speakers: { group: "muse" }, requests: [{ ...request, chatId: "asking" }] },
  };
  const { progress, resume } = brief.briefThreads(data, () => brief.workAccess({}, true));
  assert.deepEqual(progress.map((row) => [row.kind, row.id, row.botId]), [["task", "task", "pip"], ["chat", "group", "muse"]]);
  assert.equal(resume?.id, "continue");
  const offline = () => brief.workAccess({}, false);
  assert.deepEqual(brief.briefThreads(data, offline).progress, []);
  assert.equal(needsYou({ ...data, workflowRuns: [pending] }, offline), 0);
  assert.deepEqual(brief.briefThreads(data, () => brief.workAccess(member, true)).progress, []);
});

test("a secondary computer's worktree and last speaker don't claim the primary computer's IDs", () => {
  const scoped = (id: string) => scopeId("second", id);
  const user = { id: "chat", title: "Trip", time: 1, count: 2, botId: "pip" };
  const result = brief.briefThreads({
    chats: [user, { ...user, id: scoped("chat") }, { ...user, id: scoped("plan"), lastAgent: "muse" }],
    tasks: [{ id: scoped("job"), title: "Write plan", status: "working", updatedAt: 2, threadChatId: "chat" }],
    live: { active: [scoped("chat"), scoped("plan")], streams: {}, speakers: {}, requests: [] },
  }, () => brief.workAccess({}, true));
  assert.deepEqual(result.progress.map((row) => row.id), [scoped("job"), scoped("plan")]);
  assert.equal(result.progress[1].botId, scoped("muse"));
  assert.equal(result.resume?.id, "chat");
});

function screens(pool = []) {
  const usePrefs = create(() => ({ backdrop: "clean", inboxOrders: {}, inboxCleared: [] }));
  const prefs = { usePrefs, setPrefs: usePrefs.setState, INBOX_CLEAR_LIMIT: 400 };
  const opened: unknown[] = [];
  const open = (target: unknown) => opened.push(target);
  const hooks = phoneModule("../src/state/hooks", { "@/ui/useOnShow": {}, "./useAppActive": {}, "./link": { pooledEntries: () => pool } });
  const kit = new Proxy({
    useTheme: () => ({ colors: {}, control: { row: 54, icon: 40 } }),
    useTabReady: () => true, useFrozenWhenHidden: (value) => value, space: {}, radius: {}, lift: () => ({}),
    Page: ({ children, actions, title, onViewportChange, viewKey }) => el("Page", { title, onViewportChange, viewKey }, actions, children),
    DecisionModal: ({ children, actions, ...props }) => el("DecisionModal", props, children, actions),
  }, { get: (o, key) => key in o ? o[key] : String(key) });
  const imports = {
    "@/features/bots/FaceScroll": {},
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": { pooledEntries: () => pool } }),
    "expo-router": { router: { push: open }, useIsFocused: () => true },
    "@/state/useAppActive": { useAppActive: enabled => enabled },
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ height: 800 }), I18nManager: { isRTL: false } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@react-native-menu/menu": { MenuView: "Menu" },
    "@/ui": kit, "@/state/hooks": { ...hooks, useHostCapability: () => true }, "@/state/prefs": prefs,
    "@/state/link": { attempt: async result => result, api: { setBotFlags: (id, flags) => open({ id, flags }) } },
    "@/features/chat/navigate": { openChat: (id, params) => open({ id, params }) }, "@/features/chat/open": {},
    "@/features/chat/RequestPanel": { RequestPanel: "RequestPanel" },
    "@/features/projects/colors": { projectColor: () => "blue" },
    "@/features/all/open": phoneModule("../src/features/all/open", { "expo-router": { router: { navigate: open } }, "@/state/prefs": prefs }),
    "./bits": { SplitRow: "SplitRow", taskSubtitle: () => "" },
  };
  const presentation = phoneModule("../src/features/chat/open", {
    ...imports, "./navigate": imports["@/features/chat/navigate"], "./compose": {},
    "@/state/chatPrefs": {},
  });
  Object.assign(imports["@/features/chat/open"], { openInboxChat: presentation.openInboxChat });
  const updates = phoneModule("../src/features/home/InboxUpdates", {
    ...imports,
    "@/features/chat/A2uiSurface": { A2uiSurface: "A2uiSurface" },
    "react-native-gesture-handler": { GestureDetector: "GestureDetector", usePanGesture: config => config },
    "react-native-reanimated": { View: "AnimatedView", useSharedValue: value => ({ value }), useAnimatedStyle: () => ({}), withTiming: n => n },
    "react-native-worklets": { scheduleOnRN: fn => fn() },
  });
  const work = phoneModule("../src/features/work/Work", { ...imports, "@/features/home/InboxUpdates": updates });
  return { Work: work.default, opened, usePrefs, imports };
}

const item = { id: "learned", botId: "pip", kind: "feed", title: "Pip learned from recent chats", body: "Updated a skill.", status: "open", read: false, createdAt: today + 10 };
const parts = { meta: { serverId: "a" }, board: [item], chats: [], tasks: [] };
const online = { unified: false, pairing: { serverId: "a" }, synced: true, link: "online", parts };

async function mountUpdate(t, { initial = online, id = item.id, pool = [], clear = async () => {} } = {}) {
  const previous = useApp.getState();
  const { imports, opened, Work } = screens(pool);
  const calls = [];
  const errors = [];
  const empty = [];
  const back = () => opened.push("back");
  const listeners = new Map();
  const navigation = {
    isFocused: () => true, canGoBack: () => true, goBack: back,
    addListener(name, callback) { listeners.set(name, callback); return () => listeners.delete(name); },
  };
  const emit = (name, data?) => act(async () => { listeners.get(name)?.({ data }); });
  const todayModule = phoneModule("../src/features/today/Today", {
    ...imports, "expo-web-browser": {}, "react-native-reanimated": {}, "@/features/bots/AlertActions": { AlertActions: "Recommendation" },
    "../chat/A2uiSurface": { A2uiSurface: "Surface" }, "./GoalWorkspace": {}, "./FollowingUp": {}, "@/features/work/cron": {},
    "@/state/link": {
      attempt: p => p.catch(error => { errors.push(error.message); }),
      api: { boardAct: async (id, action) => { calls.push([id, action]); if (action === "clear") await clear(); } },
    },
  });
  const Route = phoneModule("../src/app/inbox-update", {
    ...imports, "expo-router": {
      ...imports["expo-router"], useLocalSearchParams: () => ({ id }),
      useNavigation: () => navigation, useIsFocused: () => navigation.isFocused(),
    },
    "@/ui": {
      Sheet: ({ onClose = back, children }) => el("Sheet", { onClose }, children), Loading: "Loading",
      EmptyState: ({ title }) => { empty.push(title); return el("EmptyState", { title }); },
    },
    "@/features/today/Today": todayModule,
    "@/features/home/useInboxViewer": phoneModule("../src/features/home/useInboxViewer", { "./useWorkAccess": imports["@/features/home/useWorkAccess"] }),
  }).default;
  useApp.setState(initial);
  const screen = await mount(el(Route));
  t.after(async () => { await screen.unmount(); await act(async () => useApp.setState(previous)); });
  const title = () => screen.root.root.findByType("EmptyState").props.title;
  const pressClear = () => act(async () => screen.root.root.findByProps({ title: "Clear" }).props.onPress());
  const show = (...board) => act(async () => useApp.setState({ parts: { ...parts, board } }));
  return { screen, Route, title, calls, opened, empty, errors, navigation, emit, pressClear, show, Work };
}

const read = { ...item, read: true };
const cleared = { ...read, status: "cleared" };

test("clearing the last Inbox update goes back once, without rendering an empty sheet", async t => {
  const { screen, calls, opened, empty, pressClear, show } = await mountUpdate(t);
  await show(read);
  const label = screen.root.root.findByProps({ panel: "label" });
  await pressClear();
  assert.deepEqual(calls, [[item.id, "read"], [item.id, "clear"]]);
  assert.deepEqual(opened, [], "read and RPC completion are not a confirmed board change");
  await show(cleared);
  assert.deepEqual(opened, ["back"]);
  assert.equal(screen.root.root.findByProps({ panel: "label" }), label, "the same card remains visible during dismissal");
  await show({ ...cleared });
  assert.deepEqual(opened, ["back"]);
  assert.deepEqual(empty, []);
});

test("a confirmed clear returns to the same list with unrelated updates still visible", async t => {
  const other = { ...item, id: "second", title: "A new update" };
  const recommendation = { ...item, alert: { runId: "suggestion", offer: "Check hours" } };
  const initial = { ...online, parts: { ...parts, board: [recommendation, other] } };
  const { screen, Work, opened, empty, calls, pressClear, show } = await mountUpdate(t, { initial });
  const inbox = await mount(el(Work));
  t.after(inbox.unmount);
  const page = inbox.root.root.findByType("Page");
  const viewKey = page.props.viewKey;
  await act(async () => page.findByProps({ title: "While you were away" }).props.onPress());
  const seen = { ...recommendation, read: true };
  await show(seen, other);
  const card = screen.root.root.findByType("Recommendation");
  await pressClear();
  await show(seen, other, { ...cleared, id: "third" });
  assert.deepEqual(opened, [], "the open sheet still has its own item");
  await show({ ...seen, status: "cleared" }, other);
  assert.equal(screen.root.root.findByType("Recommendation"), card);
  assert.deepEqual(calls, [[item.id, "read"], [item.id, "clear"]]);
  assert.deepEqual(opened, ["back"]);
  assert.deepEqual(empty, []);
  assert.equal(inbox.root.root.findByType("Page"), page);
  assert.equal(page.props.viewKey, viewKey);
  assert.ok(page.findByProps({ label: `Clear update: ${other.title}` }));
});

test("a failed clear keeps the update available for retry", async t => {
  let tries = 0;
  const { opened, errors, pressClear, show } = await mountUpdate(t, { clear: async () => {
    if (++tries === 1) throw new Error("Clear failed");
  } });
  await pressClear();
  assert.deepEqual(errors, ["Clear failed"]);
  assert.deepEqual(opened, []);
  await pressClear();
  assert.equal(tries, 2);
  await show(cleared);
  assert.deepEqual(opened, ["back"]);
});

test("closing an Update while Clear is pending cannot pop the next screen", async t => {
  const pending = Promise.withResolvers<void>();
  const { screen, opened, pressClear, show } = await mountUpdate(t, { clear: () => pending.promise });
  await pressClear();
  assert.deepEqual(opened, []);
  await act(async () => screen.root.root.findByType("Sheet").props.onClose());
  assert.deepEqual(opened, ["back"]);
  await act(async () => pending.resolve());
  await show(cleared);
  assert.deepEqual(opened, ["back"], "the route can remain mounted and focused as it animates out");
});

test("a native swipe owns the dismissal unless it is cancelled", async t => {
  const { emit, opened, pressClear, show } = await mountUpdate(t);
  await pressClear();
  await emit("transitionStart", { closing: true });
  await show(cleared);
  assert.deepEqual(opened, [], "the native stack still reports focus until the swipe finishes");
  await emit("gestureCancel");
  assert.deepEqual(opened, ["back"], "the clear still took effect");
});

test("a delayed clear cannot pop a screen covering the Update", async t => {
  const { navigation, opened, pressClear, show } = await mountUpdate(t);
  await pressClear();
  navigation.isFocused = () => false;
  await show(cleared);
  assert.deepEqual(opened, []);
});

test("a missing update and a stale link never trigger a dismissal", async t => {
  const { screen, Route, title, calls, opened, show } = await mountUpdate(t);
  await show();
  assert.equal(title(), "This update is no longer available");
  await act(async () => useApp.setState({ synced: false }));
  assert.ok(screen.root.root.findByType("Loading"));
  await act(async () => screen.root.update(el(Route, { key: "stale" })));
  await act(async () => useApp.setState({ synced: true, parts: { ...parts, board: [cleared] } }));
  assert.equal(title(), "This update is no longer available", "a stale link did not clear anything");
  assert.deepEqual(calls, [[item.id, "read"]]);
  assert.deepEqual(opened, []);
});

test("a revoked or switched computer ends the Inbox update even while unsynced", async t => {
  const { title, calls, opened } = await mountUpdate(t);
  await act(async () => useApp.setState({ link: "revoked", synced: false, parts: {} }));
  assert.equal(title(), "This update is no longer available");
  await act(async () => useApp.setState({ pairing: { serverId: "b" }, link: "connecting", synced: false }));
  assert.equal(title(), "This update is no longer available");
  await act(async () => useApp.setState({ ...online, parts: { ...parts, board: [{ ...item, status: "cleared" }] } }));
  assert.equal(title(), "This update is no longer available");
  assert.deepEqual(calls, [[item.id, "read"]]);
  assert.deepEqual(opened, []);
});

test("opening an Inbox update during reconnect cannot turn a stale row into a clear", async t => {
  const { title, calls, screen, opened } = await mountUpdate(t, { initial: { ...online, synced: false } });
  assert.ok(screen.root.root.findByType("Loading"));
  await act(async () => useApp.setState({ synced: true, link: "offline" }));
  assert.equal(title(), "Reconnect to check this update");
  await act(async () => useApp.setState({ link: "online", pendingBaselines: ["a"] }));
  assert.ok(screen.root.root.findByType("Loading"));
  assert.deepEqual(calls, []);
  await act(async () => useApp.setState({ pendingBaselines: [], parts: { ...parts, board: [{ ...item, status: "cleared" }] } }));
  assert.equal(title(), "This update is no longer available");
  assert.deepEqual(opened, []);
});

test("a Unified Inbox update waits only for its own computer to confirm the clear", async t => {
  const id = scopeId("b", item.id);
  const secondary = { pairing: { serverId: "b" }, synced: false, link: "online", parts: { meta: { serverId: "b" } } };
  const pool = [online, secondary];
  const hosts = () => buildUnifiedHostsStatus(pool.map(e => e.pairing), "a", [], new Map(pool.map(e => [e.pairing.serverId, e])));
  const initial = { ...online, unified: true, unifiedHosts: hosts() };
  const { screen, title, calls, opened, pressClear } = await mountUpdate(t, { initial, id, pool });
  assert.ok(screen.root.root.findByType("Loading"));
  assert.deepEqual(calls, [], "the primary has an item with the same raw ID");
  const row = { ...item, id, hostId: "b" };
  secondary.synced = true;
  await act(async () => useApp.setState({ unifiedHosts: hosts(), pendingBaselines: ["b"], parts: { ...parts, board: [row] } }));
  assert.deepEqual(calls, [], "a reconnect can still replace the row");
  await act(async () => useApp.setState({ pendingBaselines: [] }));
  await pressClear();
  assert.deepEqual(calls, [[id, "read"], [id, "clear"]]);
  await act(async () => useApp.setState({ pendingBaselines: ["b"], parts: { ...parts, board: [{ ...row, status: "cleared" }] } }));
  assert.ok(screen.root.root.findByType("Loading"));
  assert.deepEqual(opened, []);
  await act(async () => useApp.setState({ pendingBaselines: ["a"] }));
  assert.deepEqual(opened, ["back"]);
  await act(async () => useApp.setState({ pendingBaselines: [] }));
  assert.deepEqual(opened, ["back"]);
  secondary.link = "revoked";
  secondary.synced = false;
  secondary.parts = {};
  await act(async () => useApp.setState({ unifiedHosts: hosts(), parts }));
  assert.equal(title(), "This update is no longer available");
});

test("Needs you opens a pending card at its message and reconnects only from the real chat", async (t) => {
  const { Work, opened } = screens();
  const previous = useApp.getState();
  const chat = { id: "c", botId: "a", title: "Thread" };
  const inboxActions = [{ key: "one", kind: "form", at: 0, time: today + 10 }, { key: "two", kind: "connection", at: 7, time: today + 8 }];
  useApp.setState({ link: "online", synced: true, parts: { chats: [{ ...chat, inboxActions }] } });
  const screen = await mount(el(Work));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const actions = () => screen.root.root.findAllByType("Row").filter(row => row.props.title === "Chat cards");
  assert.equal(actions()[0].props.value, "2");
  await act(async () => actions()[0].props.onPress());
  const button = title => screen.root.root.findByProps({ title }).props.onPress();
  assert.equal(screen.root.root.findAllByProps({ title: "Respond" }).length, 0);
  button("Open request");
  await act(async () => button("Skip for now"));
  button("Open request");
  assert.deepEqual(opened, [{ id: "c", params: { at: "0" } }, { id: "c", params: { at: "7" } }]);
  await act(async () => useApp.setState({ parts: { chats: [chat] } }));
  assert.equal(actions().length, 0);
});

test("selective and bulk dismissal reconcile the list and its count without acting on requests", async t => {
  const { Work, usePrefs, opened } = screens();
  const previous = useApp.getState();
  const permission = { ...request, id: "perm", kind: "permission", title: "Publish?", time: today + 30 };
  const secure = { ...request, id: "sec", kind: "secure", title: "Private label", time: today + 40 };
  const card = { key: "ask", kind: "form", time: today + 20, at: 2 };
  const chat = { id: "chat", botId: "pip", title: "Trip", main: true, count: 3, time: today, inboxActions: [card] };
  const base = { meta: { serverId: "a", capabilities: ["main-chat-v1"] }, bots: [{ id: "pip", name: "Pip" }],
    chats: [chat], live: { active: [], streams: {}, speakers: {}, requests: [permission, secure] }, workflowRuns: [pending] };
  useApp.setState({ ...online, parts: base });
  const screen = await mount(el("App", {}, el(Work)));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const row = title => tree.findAllByType("Row").find(node => node.props.title === title);
  const badge = () => {
    const saved = usePrefs.getState().inboxDismissed;
    return needsYou(useApp.getState().parts, () => brief.workAccess(base, true), Date.now(), saved?.day === today ? new Set(saved.refs) : undefined);
  };
  const press = title => act(async () => tree.findByProps({ title }).props.onPress());
  const pick = title => act(async () => tree.findAllByType("Tap").find(node => node.props.accessibilityRole === "checkbox" && node.props.accessibilityLabel.startsWith(title)).props.onPress());
  const sync = parts => act(async () => useApp.setState({ parts }));
  assert.equal(badge(), 4);
  await press("Select");
  await press("Select all");
  await press("Deselect all");
  assert.equal(tree.findByProps({ title: "Dismiss 0" }).props.disabled, true);
  await press("Cancel");
  assert.equal(badge(), 4);
  await press("Select");
  assert.equal(tree.findAllByType("T").some(node => node.props.children === "Private label"), false);
  assert.equal(tree.findAllByType("Tap").some(node => node.props.accessibilityLabel?.includes("Private label")), false);
  assert.ok(tree.findAllByType("Tap").some(node => node.props.accessibilityLabel?.startsWith("Secure input")));
  await pick("Publish?");
  await pick("Complete a form");
  await press("Dismiss 2");
  assert.equal(badge(), 2);
  assert.equal(row("Approvals").props.value, "1");
  assert.equal(row("Chat cards"), undefined);
  await press("Undo");
  assert.equal(badge(), 4);
  await press("Select");
  await press("Select all");
  await sync({ ...base, live: { ...base.live, requests: [request, ...base.live.requests] } });
  await press("Dismiss 4");
  assert.equal(badge(), 1);
  assert.equal(row("Questions").props.value, "1");
  assert.doesNotMatch(JSON.stringify(usePrefs.getState().inboxDismissed), /Private label|Publish|perm|pip|Trip/);
  await sync(base);
  assert.equal(badge(), 0);
  await act(async () => screen.root.update(el("App", {}, el(Work, { key: "opened again" }))));
  assert.equal(row("Approvals"), undefined);
  await press("Restore dismissed (4)");
  assert.equal(badge(), 4);
  await press("Select");
  await pick("Complete a form");
  await press("Dismiss 1");
  const optional = revision => ({ ...base, chats: [{ ...chat, inboxActions: [{ ...card, revision, optional: true }] }] });
  await sync(optional(card.time));
  assert.equal(row("Chat cards"), undefined);
  await sync(optional(card.time + 1));
  assert.equal(row("Chat cards").props.value, "1");
  await sync({ ...base, chats: [{ ...chat, inboxActions: [{ ...card, revision: card.time + 1 }] }] });
  assert.equal(badge(), 4);
  assert.deepEqual(opened, []);
});

test("Unified dismissal names both computers and never reselects a workflow after reconnect", async t => {
  const previous = useApp.getState();
  const pool = ["a", "b"].map(serverId => ({ pairing: { serverId }, synced: true, link: "online", parts: { meta: { serverId } } }));
  const { Work, opened } = screens(pool);
  const hosts = state => [{ id: "a", primary: true, state: "online" }, { id: "b", state }];
  const workflowRuns = [{ ...pending, hostId: "a", hostName: "Studio" },
    { ...pending, id: scopeId("b", pending.id), workflowId: scopeId("b", pending.workflowId), hostId: "b", hostName: "Laptop" }];
  useApp.setState({ ...online, unified: true, unifiedHosts: hosts("online"), parts: { chats: [], workflowRuns } });
  const screen = await mount(el(Work));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const press = title => act(async () => tree.findByProps({ title }).props.onPress());
  const pick = host => tree.findAllByType("Tap").filter(node => node.props.accessibilityRole === "checkbox" && node.props.accessibilityLabel.includes(host));
  const sync = state => act(async () => useApp.setState({ unifiedHosts: hosts(state) }));
  await press("Select");
  assert.equal(pick("Laptop").length, 1);
  assert.equal(pick("Studio").length, 1);
  await act(async () => pick("Laptop")[0].props.onPress());
  await sync("offline");
  assert.equal(tree.findByProps({ title: "Dismiss 0" }).props.disabled, true);
  await act(async () => pick("Studio")[0].props.onPress());
  await sync("online");
  assert.equal(pick("Laptop").length, 0);
  await press("Dismiss 1");
  await press("Select");
  assert.equal(pick("Laptop")[0].props.accessibilityState.checked, false);
  assert.equal(pick("Studio").length, 0);
  assert.deepEqual(opened, []);
});

test("Work keeps assigned tasks reachable without owner controls and opens the exact workflow run", async (t) => {
  const { Work, opened } = screens();
  const previous = useApp.getState();
  const task = { id: "mine", title: "Collect notes", status: "ready", assignee: { kind: "person", id: "m_1" } };
  const other = { ...task, id: "theirs", title: "Private", assignee: { kind: "person", id: "m_2" } };
  useApp.setState({ link: "online", synced: true, parts: { ...member, tasks: [task, other], workflowRuns: [pending] } });
  const screen = await mount(el(Work));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const assigned = tree.findByType("SplitRow");
  assert.equal(assigned.props.accessory, undefined);
  assigned.props.onPress();
  assert.equal(tree.findAllByType("Menu").length, 0);
  assert.equal(tree.findAllByType("Row").some((node) => node.props.title === pending.workflowName), false);
  await act(async () => useApp.setState({ parts: { ...member, tasks: [other] } }));
  assert.equal(tree.findAllByType("SplitRow").length, 0);
  assert.equal(tree.findAllByType("Row").some((node) => node.props.title === "New task"), false);
  await act(async () => useApp.setState({ parts: { workflowRuns: [pending], projects: [] } }));
  await act(async () => tree.findByProps({ title: "Approvals" }).props.onPress());
  tree.findByProps({ title: "Respond" }).props.onPress();
  assert.deepEqual(opened, [
    { pathname: "/task/[id]", params: { id: "mine" } },
    { pathname: "/workflow/[id]", params: { id: "wf", runId: "older" } },
  ]);
});

test("an ordinary chat opens as a page from an update and a review card, and a Main chat as a sheet", async t => {
  const { Work, opened } = screens();
  const previous = useApp.getState();
  const time = Date.now();
  const chat = { id: "chosen", botId: "pip", count: 2, title: "Second conversation", time };
  const answered = { unread: true, last: { role: "assistant", text: "Answer", time } };
  const show = (...chats: object[]) => act(async () => useApp.setState({ link: "online", synced: true, parts: { meta: { serverId: "a" }, bots: [{ id: "pip", name: "Pip" }], chats } } as never));
  await show({ ...chat, ...answered }, { ...chat, ...answered, id: "main", title: "Main", main: true });
  const screen = await mount(el(Work));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  await act(async () => tree.findByProps({ title: "While you were away" }).props.onPress());
  for (const title of [chat.title, "Main"]) tree.findAllByType("Tap").find(tap => tap.props.accessibilityLabel?.startsWith(title + ","))!.props.onPress();
  await show({ ...chat, inboxActions: [{ key: "one", kind: "form", at: 0, time }] });
  await act(async () => tree.findByProps({ title: "Chat cards" }).props.onPress());
  assert.equal(tree.findAllByProps({ title: "Respond" }).length, 0);
  tree.findByProps({ title: "Open request" }).props.onPress();
  assert.deepEqual(opened, [{ id: chat.id, params: undefined }, { id: "main", params: { sheet: "1" } }, { id: chat.id, params: { at: "0" } }]);
});

test("Review advances on resolution, keeps skipped items pending and routes protected requests through their own screens", async (t) => {
  const { Work, opened } = screens();
  const previous = useApp.getState();
  const data = {
    meta: { serverId: "a", capabilities: ["main-chat-v1"] },
    bots: [{ id: "hidden", name: "Hidden", hidden: true }, { id: "pip", name: "Pip" }],
    chats: [{ id: "recent", botId: "pip", title: "Route home", count: 2, time: 4 }],
    projects: [{ id: "old", name: "Last trip", todos: [], lastUsed: 2 }, { id: "trip", name: "Weekend", todos: [], lastUsed: 10 }],
    live: { active: [], streams: {}, speakers: {}, requests: [{ ...request, time: today + 50 }, { ...request, id: "later", title: "Second question", time: today + 40 },
      { ...request, id: "node", chatId: "node-job-1", title: "Computer", nodeJob: true, kind: "permission", time: today + 10 },
      { ...request, id: "secure", title: "Sign in", kind: "secure", time: today + 30 }] },
    workflowRuns: [pending],
  };
  useApp.setState({ link: "online", synced: true, parts: data });
  const screen = await mount(el(Work));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const tap = (label: string) => act(async () => tree.findAllByType("Tap").find((node) => node.props.accessibilityLabel === label)!.props.onPress());
  const press = (label: string) => tree.findAllByType("Button").find(node => node.props.title === label)!.props.onPress();
  const row = (title: string) => tree.findAllByType("Row").find((node) => node.props.title === title);
  assert.equal(row("Questions")?.props.value, "3");
  assert.equal(row("Approvals")?.props.value, "2");
  await act(async () => press("Respond"));
  assert.equal(tree.findByType("RequestPanel").props.request.id, "ask");
  const arrived = { ...request, id: "new", time: today + 100 };
  const sync = requests => act(async () => useApp.setState({ parts: { ...data, live: { ...data.live, requests } } }));
  await sync([arrived, ...data.live.requests]);
  assert.equal(tree.findByType("RequestPanel").props.request.id, "ask");
  await sync([arrived, ...data.live.requests.slice(1)]);
  assert.equal(tree.findByType("RequestPanel").props.request.id, "later");
  const panel = tree.findByType("RequestPanel");
  assert.equal(typeof panel.props.close, "function", "open the decision immediately without another Review button");
  await act(async () => panel.props.skip());
  assert.equal(tree.findAllByType("RequestPanel").length, 0);
  press("Respond");
  await tap("Done");
  assert.equal(row("Questions")?.props.value, "3");
  await act(async () => row("Approvals").props.onPress());
  press("Respond");
  await act(async () => press("Skip for now"));
  press("Respond");
  await act(async () => useApp.setState({ parts: { ...data, live: undefined, workflowRuns: [] } }));
  assert.equal(tree.findAllByType("Button").some(node => node.props.title === "Respond"), false);
  assert.deepEqual(opened, [{ pathname: "/chat/request", params: { chatId: "chat", id: "secure" } },
    { pathname: "/node-approval", params: { request: "node", chat: "node-job-1" } },
    { pathname: "/workflow/[id]", params: { id: "wf", runId: "older" } }]);
});

test("the recap and review queue roll over at local midnight without waiting for a new sync", async t => {
  const now = new Date(2026, 2, 8, 23, 59, 59).getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const previous = useApp.getState();
  const { Work } = screens();
  const chat = { id: "c", botId: "bot", title: "Trip", unread: true, last: { role: "assistant", text: "Ready", time: now } };
  useApp.setState({ link: "online", synced: true, parts: { chats: [chat], live: { requests: [{ ...request, time: now }] } } });
  const screen = await mount(el(Work));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const updates = () => screen.root.root.findAllByType("Row").filter(row => row.props.title === "While you were away").length;
  const questions = () => screen.root.root.findAllByType("Row").filter(row => row.props.title === "Questions").length;
  assert.equal(questions(), 1);
  assert.equal(updates(), 1);
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(questions(), 0);
  assert.equal(updates(), 0);
  assert.equal(useApp.getState().parts.chats[0].unread, true);
});

test("Unified New bot uses the eligible computer even with no bots and a read-only Settings role", async t => {
  const previous = useApp.getState();
  const entry = (serverId, role = { meta: {} }) => ({ pairing: { serverId }, synced: true, link: "online",
    parts: { ...role, meta: { ...role.meta, serverId, capabilities: [] } } });
  const creator = { ...member, team: { me: { memberId: "m_1", role: { perms: { agents: ["view", "create"] } } } } };
  const pool = [entry("a", member), entry("b", creator), entry("c"), entry("d")];
  const hosts = () => pool.map(({ pairing, link }) => ({ id: pairing.serverId, name: "Computer " + pairing.serverId,
    included: pairing.serverId !== "d", primary: pairing.serverId === "a", state: link }));
  pool[2].link = "offline";
  useApp.setState({ pairing: pool[0].pairing, unified: true, unifiedHosts: hosts(), settingsHostId: "a", synced: true, link: "online",
    parts: { ...pool[0].parts, bots: [{ id: "pip", name: "Pip", hostId: "a" }] } });
  const { imports, opened } = screens(pool);
  t.after(() => act(async () => useApp.setState(previous)));

  const writes = [];
  const agentCalls = [];
  const ctx = { primaryId: "a", settingsHostId: "a", poolIds: ["a", "b", "c"] };
  const callHost = async (id, method, ...args) => {
    agentCalls.push([id, method, ...args]);
    return method === "importAgents" ? ["copy"] : [{ key: "key", name: "Helper", providerName: "Local", role: "", summary: "", instructions: "" }];
  };
  const api = { importableAgents: () => callHost("a", "importableAgents"), addBot: async bot => {
    const route = routeMobileCall("addBot", [bot], ctx);
    writes.push([route.hostId, route.args[0].name]);
    return rescopeMobileResult("addBot", "fresh", route.hostId, ctx.primaryId);
  } };
  const NewBot = phoneModule("../src/features/bots/NewBot", { ...imports,
    "expo-router": { router: { replace: target => opened.push(target) }, useLocalSearchParams: () => ({}), usePreventRemove: () => () => {} },
    "react-native-keyboard-controller": { KeyboardAwareScrollView: "Scroll", KeyboardAvoidingView: "Footer" },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 24 }) },
    "react-native": { ...imports["react-native"], Alert: { alert: (_, __, actions) => actions.find(a => a.text === "Replace").onPress() } },
    "@/state/files": {}, "@/features/market/agents/calls": {},
    "@/data/botLook": { randomLook: () => ({}), lookForHost: look => look, sameLook: (a, b) => a === b },
    "@/ui/useDraftExit": {},
    "./BotStudio": { Studio: "Studio" },
    "./MarketTemplates": {}, "./TemplateBundle": { TemplateBundle: "TemplateBundle" },
    "@/ui": Object.assign(imports["@/ui"], { useTextPrompt: () => ({}), useTheme: () => ({ colors: {}, control: { field: 44, button: { lg: 50 } } }),
      Sheet: ({ children, footer, ...props }) => el("Sheet", props, children, footer) }),
    "@/state/link": { api, callHost, hostView: id => pool.find(entry => entry.pairing.serverId === id), attempt: async result => result },
  }).default;
  const editor = await mount(el(NewBot));
  t.after(editor.unmount);
  let tree = editor.root.root;
  const reopen = async key => {
    await act(async () => editor.root.update(el(NewBot, { key })));
    tree = editor.root.root;
  };
  const press = title => act(async () => tree.findByProps({ title }).props.onPress());
  await press("Computer");
  const choices = tree.findAllByType("Row");
  assert.deepEqual(choices.map(row => row.props.title), ["Computer b"]);
  assert.ok(choices[0].props.trailing);
  await press("Computer b");
  assert.deepEqual(agentCalls, [], "the agent lookup is deferred until Import opens");
  await act(async () => tree.findByProps({ label: "Name" }).props.onChangeText("Mira"));
  pool[1].link = "offline";
  await act(async () => useApp.setState({ unifiedHosts: hosts() }));
  assert.equal(tree.findAllByProps({ title: "Create bot" }).length, 0);
  pool[1].link = "online";
  await act(async () => useApp.setState({ unifiedHosts: hosts() }));
  assert.equal(tree.findByProps({ label: "Name" }).props.value, "Mira", "a reconnect must not discard a draft");
  await press("Create bot");
  assert.deepEqual(writes, [["b", "Mira"]]);
  assert.deepEqual(opened.at(-1), { pathname: "/bot/[id]", params: { id: scopeId("b", "fresh") } });
  await reopen("import");
  await press("Start from");
  await press("Import");
  assert.deepEqual(agentCalls, [["b", "importableAgents"]]);
  await press("Helper");
  await press("Create bot");
  assert.deepEqual(agentCalls.at(-1), ["b", "importAgents", ["key"]]);
  assert.deepEqual(opened.at(-1), { pathname: "/bot/[id]", params: { id: scopeId("b", "copy") } });
  await reopen("draft");
  await act(async () => tree.findByProps({ label: "Name" }).props.onChangeText("Another bot"));
  assert.equal(tree.findByProps({ title: "Create bot" }).props.disabled, false);
  pool[1] = entry("b", member);
  pool[2].link = "online";
  await act(async () => useApp.setState({ unifiedHosts: hosts() }));
  assert.equal(tree.findByProps({ title: "Create bot" }).props.disabled, true, "do not silently retarget an open draft");
  await press("Create bot");
  assert.equal(writes.length, 1);
  pool[2].link = "offline";
  await act(async () => useApp.setState({ unifiedHosts: hosts() }));
  assert.equal(tree.findAllByProps({ title: "Create bot" }).length, 0);
});

test("a swipe or its button clears one update here only, a canceled swipe does not, and Undo brings it back", async t => {
  const previous = useApp.getState();
  const { Work, usePrefs } = screens();
  const feed = { id: "item", botId: "bot", kind: "feed", title: "Update", body: "Notes", status: "open", createdAt: Date.now() };
  useApp.setState({ link: "online", synced: true, parts: { meta: { serverId: "a" }, bots: [{ id: "bot", name: "A" }], board: [feed] } });
  const screen = await mount(el(Work));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const cleared = () => usePrefs.getState().inboxCleared.length;
  const showUpdates = () => act(async () => tree.findByProps({ title: "While you were away" }).props.onPress());
  await showUpdates();
  const swipe = tree.findByType("GestureDetector").props.gesture;
  await act(async () => swipe.onDeactivate({ translationX: -100, velocityX: 0, canceled: true }));
  assert.equal(cleared(), 0);
  await act(async () => swipe.onDeactivate({ translationX: -100, velocityX: 0, canceled: false }));
  assert.equal(cleared(), 1);
  await act(async () => tree.findByProps({ title: "Undo" }).props.onPress());
  assert.equal(cleared(), 0);
  await showUpdates();
  await act(async () => tree.findByProps({ label: "Clear update: Update" }).props.onPress());
  assert.equal(cleared(), 1);
  assert.deepEqual(useApp.getState().parts.board, [feed]);
});

test("clear all hides only optional cards and updates; Undo preserves earlier clears and new arrivals", async t => {
  const previous = useApp.getState();
  const { Work, usePrefs, opened } = screens();
  const card = { key: "personal", optional: true, kind: "question", time: today + 15, revision: today + 20, at: 0 };
  const chat = { id: "c", botId: "bot", title: "Travel", inboxActions: [card, { ...card, key: "approval", kind: "approval" }] };
  const feed = { botId: "bot", kind: "feed", title: "Update", status: "open", createdAt: Date.now() };
  const board = Array.from({ length: 405 }, (_, i) => ({ ...feed, id: `f${i}` }));
  const parts = { meta: { serverId: "a" }, chats: [chat], board, live: { requests: [request] } };
  useApp.setState({ link: "online", synced: true, parts });
  const earlier = "a".repeat(32);
  usePrefs.setState({ inboxCleared: [earlier] });
  const work = await mount(el(Work));
  t.after(async () => { await work.unmount(); useApp.setState(previous); });
  const tree = work.root.root;
  const tap = label => act(async () => tree.findByProps({ accessibilityLabel: label }).props.onPress());
  await tap("Clear all 406");
  assert.equal(tree.findAllByProps({ title: "While you were away" }).length, 0);
  assert.ok(tree.findAllByProps({ title: "Respond", variant: "accent" }).length);
  assert.equal(usePrefs.getState().inboxCleared.length, 407);
  await act(async () => useApp.setState({ parts: { ...parts, board: [...board, { ...feed, id: "new" }] } }));
  assert.equal(tree.findByProps({ title: "While you were away" }).props.value, "1");
  await act(async () => tree.findByProps({ title: "Undo" }).props.onPress());
  assert.deepEqual(usePrefs.getState().inboxCleared, [earlier]);
  assert.equal(tree.findByProps({ title: "While you were away" }).props.value, "406");
  assert.equal(tree.findByProps({ title: "Chat cards" }).props.value, "1");
  assert.deepEqual(opened, []);
  assert.equal(useApp.getState().parts.chats[0], chat);
});

async function newChatPicker(t, kind: "one" | "group", bots, projects = [], pool = [], { defaultProject, project, threads, result, focused = () => true, savesMode = false }: {
  defaultProject?: string; project?: string; threads?: ReturnType<typeof threadsScreen>; result?: string; focused?: () => boolean; savesMode?: boolean;
} = {}) {
  const previous = useApp.getState();
  const { imports } = screens(pool);
  const calls = [];
  const route = threads?.routes.at(-1);
  const record = method => async (...args) => { calls.push([method, ...args]); return result; };
  const api = { createChat: record("one"), createGroupChat: record("group"), startProjectChat: record("project"), updateProject: record("mode") };
  const link = { attempt: async p => p, api, boundApi: () => ({ api, isCurrent: () => true }) };
  const alerts = [];
  const Alert = { alert: (title, message, buttons) => alerts.push({ title, message, buttons }) };
  const NewChat = phoneModule("../src/features/chat/NewChat", { ...imports,
    "react-native": { ...imports["react-native"], ActivityIndicator: "ActivityIndicator" },
    "./ChatProject": phoneModule("../src/features/chat/ChatProject", { ...imports,
      "react-native": { ...imports["react-native"], Alert }, "@/state/link": link,
    }),
    "./navigate": threads?.navigate ?? {},
    "expo-router": {
      useLocalSearchParams: () => ({ project, ...(typeof route === "object" && route.params) }),
      useNavigation: () => ({ isFocused: focused }),
      router: threads?.router ?? { replace() {} },
    },
    "@/state/chatPrefs": { useChatPrefs: select => select({ defaultProject }) },
    "@/state/hooks": { ...imports["@/state/hooks"], useHostCapability: () => savesMode },
    "@/state/link": link,
    "../projects/ProjectFolders": { FolderChoice: "FolderChoice" },
  }).default;
  await act(async () => useApp.setState({ pairing: { serverId: "a" }, link: "online", synced: true, unified: pool.length > 0,
    unifiedHosts: pool.map(({ pairing }) => ({ id: pairing.serverId, primary: pairing.serverId === "a" })), parts: { ...previous.parts, meta: { serverId: "a", capabilities: [] }, settings: {}, bots, projects } }));
  const screen = await mount(el(NewChat));
  t.after(async () => { await screen.unmount(); await act(async () => useApp.setState(previous)); });
  const tree = screen.root.root;
  if (kind === "group") await act(async () => tree.findByType("Segmented").props.onChange("group"));
  const pick = (label: string) => act(async () => tree.findByProps({ accessibilityLabel: label }).props.onPress());
  const update = parts => act(async () => useApp.setState(s => ({ parts: { ...s.parts, ...parts } })));
  const checked = () => tree.findAllByType("Tap").filter(node => node.props.accessibilityState?.checked).map(node => node.props.accessibilityLabel);
  const start = () => act(async () => tree.findByType("Sheet").props.onAction());
  const menu = () => tree.findByType("Menu").props;
  const projectChoice = title => menu().actions.find(action => action.title === title);
  const select = title => act(async () => menu().onPressAction({ nativeEvent: { event: projectChoice(title).id } }));
  return { tree, pick, update, checked, start, projectChoice, select, calls, alerts };
}

test("the ordinary New thread picker hides read-only computers and sends to the permitted computer", async t => {
  const pool = [
    { pairing: { serverId: "a", member: true }, synced: true, link: "online", parts: {
      meta: { serverId: "a", you: { kind: "member", memberId: "me" } },
      team: { me: { memberId: "me", role: { perms: { agents: ["view", "chat"], chats: ["view"] } } } },
    } },
    { pairing: { serverId: "b" }, synced: true, link: "online", parts: { meta: { serverId: "b" } } },
  ];
  const bots = [{ id: "one", hostId: "a", name: "Restricted" }, { id: scopeId("b", "one"), hostId: "b", name: "Allowed" }];
  const { tree, pick, calls } = await newChatPicker(t, "one", bots, [], pool);
  assert.equal(tree.findAllByProps({ accessibilityLabel: "Restricted" }).length, 0);
  await pick("Allowed");
  assert.deepEqual(calls, [["one", scopeId("b", "one")]]);
});

test("New group chat only submits bots on the same permitted computer", async t => {
  const pool = ["a", "b"].map(serverId => ({ pairing: { serverId }, synced: true, link: "online", parts: { meta: { capabilities: [] } } }));
  const bots = ["a", "b"].flatMap(hostId => ["1", "2"].map(n => ({ id: hostId === "a" ? n : scopeId(hostId, n), hostId, name: hostId + n })));
  const { tree, pick, start, calls } = await newChatPicker(t, "group", bots, [], pool);
  assert.equal(tree.findByType("Segmented").props.value, "group");
  await pick("b1");
  assert.ok(tree.findByProps({ accessibilityLabel: "a1" }).props.disabled);
  assert.match(tree.findByProps({ accessibilityLabel: "a1" }).props.accessibilityValue.text, /same computer/);
  await pick("b2");
  await start();
  assert.deepEqual(calls, [["group", [scopeId("b", "1"), scopeId("b", "2")]]]);
});

const pickerBots = ["1", "2", "3"].map(id => ({ id, name: id }));

test("New thread keeps selected bots and project while searching by name, role or computer", async t => {
  const bots = [...pickerBots, { id: "4", name: "Camélia", role: "Writer" }, { id: "5", name: "Scout", hostName: "Kitchen" },
    { id: "6", name: "Pip" }, { id: "7", name: "Kit" }];
  const { tree, pick, select, checked, calls, start } = await newChatPicker(t, "group", bots, [{ id: "p", name: "Notes" }]);
  const search = text => act(async () => tree.findByType("LiquidSearchField").props.onChangeText(text));
  assert.equal(tree.findByType("Sheet").props.title, "New thread");
  await select("Notes");
  await search("@camelia");
  await pick("Camélia, Writer");
  await search("WRITER");
  assert.deepEqual(checked(), ["Camélia, Writer"]);
  await search("kitchen");
  assert.equal(tree.findAllByType("Tap").length, 1);
  await pick("Scout");
  await search("missing");
  assert.ok(tree.findByProps({ children: "Selected · Camélia, Scout" }));
  await act(async () => tree.findByType("EmptyState").props.onAction());
  assert.deepEqual(checked(), ["Camélia, Writer", "Scout"]);
  await start();
  assert.deepEqual(calls, [["project", ["4", "5"], "p", "default", undefined]]);
});

for (const savesMode of [true, false]) {
  test(`New thread explains automatic approvals before changing ${savesMode ? "the project default" : "this thread"}`, async t => {
    const project = { id: "p", name: "Notes", folder: "Work" };
    const { tree, pick, calls, alerts, update } = await newChatPicker(t, "one", pickerBots, [project], [], { savesMode, project: "p" });
    await pick("Thread options");
    const mode = () => tree.findAllByType("Segmented").at(-1).props;
    const choose = () => act(async () => mode().onChange("yolo"));
    assert.equal(mode().options.find(o => o.value === "yolo").label, "Auto-approve");
    await choose();
    assert.match(alerts[0].message, savesMode ? /default for new threads/ : /this thread/);
    assert.equal(alerts[0].buttons[0].style, "cancel");
    assert.equal(mode().value, "default");
    assert.deepEqual(calls, []);
    await choose();
    await act(async () => alerts[1].buttons[1].onPress());
    assert.deepEqual(calls, savesMode ? [["mode", "p", { mode: "yolo" }]] : []);
    if (savesMode) await update({ projects: [{ ...project, mode: "yolo" }] });
    assert.equal(mode().value, "yolo");
    await pick("Thread options");
    assert.equal(tree.findByProps({ children: "Runs commands without asking." }).props.color, "warning");
    await pick("1");
    assert.deepEqual(calls.at(-1), ["project", ["1"], "p", "yolo", undefined]);
  });
}

for (const kind of ["one", "group", "project", "empty", "tablet", "phone"] as const) {
  test(`Threads > New chat: ${kind} returns to the right conversation without keeping the picker`, async t => {
    const wide = ["group", "project", "tablet"].includes(kind);
    const chats = kind === "empty" ? [] : [makeChat({ id: "older", botId: "1" })];
    const threads = threadsScreen({ bots: pickerBots, chats, wide, duo: kind !== "tablet" && kind !== "phone", tablet: kind === "tablet" });
    await threads.setWindow(wide ? { width: 1006, height: 800 } : { width: 466, height: 678 });
    const view = await threads.show();
    t.after(view.unmount);
    await act(async () => {
      if (kind === "empty") view.root().findByProps({ title: "No threads yet" }).props.onAction();
      else view.root().findByProps({ label: "New thread" }).props.onPress();
      threads.visibility.setState({ focused: false });
    });
    const [route] = threads.routes;
    assert.equal(typeof route === "string" ? route : route.pathname, "/chat/new");
    const id = "created-" + kind;
    const picker = await newChatPicker(t, "one", pickerBots, [{ id: "p", name: "Project P" }], [], { threads, result: id });
    if (kind === "project") await picker.select("Project P");
    if (kind === "group") {
      await act(async () => picker.tree.findByType("Segmented").props.onChange("group"));
      await picker.pick("1");
    }
    await picker.pick("2");
    if (kind === "group") await picker.start();
    assert.equal(picker.calls[0][0], kind === "project" || kind === "group" ? kind : "one");
    assert.deepEqual(threads.routes, [], "only the New chat sheet was popped");
    await act(async () => threads.visibility.setState({ focused: true }));
    if (kind === "phone") {
      assert.deepEqual(threads.routes, [{ pathname: "/chat/[id]", params: { id } }]);
      assert.equal(threads.useChatSplit.getState().pushed, id);
      return;
    }
    await picker.update({ chats: [...chats, makeChat({ id, botId: "2" })] });
    const pane = () => view.root().findByType("ChatPane" as never);
    const selected = pane();
    assert.equal(selected.props.id, id, "a late chat list must not select its first row");
    assert.deepEqual(threads.opened, [id]);
    if (kind === "tablet") assert.ok(view.root().findByType("IPadThreadsSplit" as never));
    if (kind !== "one") return;
    assert.equal(selected.props.covered, false);
    assert.equal(typeof selected.props.onList, "function", "the way back to Threads");
    await picker.update({ live: { ...IDLE_LIVE, active: [id] } });
    await threads.setWindow({ width: 1006, height: 800 });
    await threads.setShape({ wide: true });
    await picker.update({ live: IDLE_LIVE });
    assert.equal(pane().props.beside, true);
    assert.equal(view.row("Chat " + id).props.accessibilityState.selected, true);
    await threads.setWindow({ width: 800, height: 1006 });
    await threads.setShape({ wide: false });
    assert.equal(pane(), selected);
    await act(async () => pane().props.onList());
    assert.equal(pane().props.covered, true, "Back shows Threads");
    assert.deepEqual(threads.routes, []);
    await act(async () => view.row("Chat older").props.onPress());
    assert.equal(pane().props.id, "older");
    assert.equal(pane().props.covered, false);
  });
}

for (const source of ["threads", "project", "dock", "dismissed"]) {
  test(`New chat from ${source}: only a live picker can take the new thread to Threads`, async t => {
    const threads = threadsScreen({ chats: [], split: { active: false, id: "held" } });
    threads.routes.push("/chat/new");
    const picker = await newChatPicker(t, "one", pickerBots, [{ id: "p", name: "Project P" }], [], {
      threads, result: "created", project: source === "project" ? "p" : undefined, focused: () => source !== "dismissed",
    });
    await picker.pick("1");
    assert.equal(threads.useChatSplit.getState().id, source === "dismissed" ? "held" : "created");
    assert.deepEqual(threads.routes, [source === "dismissed" ? "/chat/new" : "/chats"]);
  });
}

test("Threads starts with the phone's project, respects a one-off choice and clears a lost project", async t => {
  const projects = [{ id: "p", name: "First" }, { id: "q", name: "Second" }];
  const { pick, select, projectChoice, update, calls } = await newChatPicker(t, "one", pickerBots, projects, [], { defaultProject: scopeId("a", "p") });
  assert.equal(projectChoice("First").state, "on");
  await pick("1");
  await select("No project");
  await pick("2");
  await select("Second");
  await pick("3");
  await update({ projects: [projects[0]] });
  await pick("1");
  assert.deepEqual(calls, [["project", ["1"], "p", "default", undefined], ["one", "2"], ["project", ["3"], "q", "default", undefined], ["one", "1"]]);
});

test("New thread from a project wins over the default", async t => {
  const projects = [{ id: "p", name: "First" }, { id: "q", name: "Second" }];
  const { pick, update, calls } = await newChatPicker(t, "one", pickerBots, [], [], { defaultProject: scopeId("a", "p"), project: "q" });
  await pick("2");
  assert.deepEqual(calls, [], "Don't start outside the requested project while it loads.");
  await update({ projects });
  await pick("2");
  assert.deepEqual(calls, [["project", ["2"], "q", "default", undefined]]);
});

test("New thread in a project uses its settings without a folder or mode prompt", async t => {
  const project = { id: "p", name: "First", folders: ["a", "b"], folder: "a", mode: "plan" };
  const { tree, pick, calls } = await newChatPicker(t, "one", pickerBots, [project], [], { project: "p", savesMode: true });
  assert.equal(tree.findByProps({ accessibilityLabel: "Thread options" }).props.accessibilityState.expanded, false);
  assert.equal(tree.findAllByType("FolderChoice").length, 0);
  assert.equal(tree.findAllByType("Segmented").length, 0);
  await pick("1");
  assert.deepEqual(calls, [["project", ["1"], "p", "plan", undefined]]);
});

test("an intentional folder override survives closing Thread options", async t => {
  const project = { id: "p", name: "First", folders: ["a", "b"], folder: "a" };
  const { tree, pick, calls } = await newChatPicker(t, "one", pickerBots, [project], [], { project: "p" });
  await pick("Thread options");
  await act(async () => tree.findByType("FolderChoice").props.change("b"));
  await pick("Thread options");
  assert.equal(tree.findByProps({ accessibilityLabel: "Thread options" }).props.accessibilityValue.text, "Custom folder");
  await pick("1");
  assert.deepEqual(calls, [["project", ["1"], "p", "default", "b"]]);
});

test("Unified matches the computer and checks its own grants before selecting the default", async t => {
  const pool = ["a", "b"].map(serverId => ({
    pairing: { serverId }, synced: true, link: "online",
    parts: scopePartsForHost({
      meta: { serverId, name: serverId, capabilities: [] }, settings: { access: { allBots: serverId === "a" } },
      bots: [{ id: "1", name: serverId + "1", access: { projects: ["p"] } }, { id: "2", name: serverId + "2" }],
      projects: [{ id: "p", name: serverId }],
    }, serverId, serverId, "a"),
  }));
  const bots = pool.flatMap(h => h.parts.bots);
  const projects = pool.flatMap(h => h.parts.projects);
  const { tree, projectChoice, pick, calls } = await newChatPicker(t, "one", bots, projects, pool, { defaultProject: scopeId("b", "p") });
  assert.equal(projectChoice("b").state, "on");
  for (const name of ["a1", "b2"]) assert.ok(tree.findByProps({ accessibilityLabel: name }).props.disabled);
  assert.match(tree.findByProps({ accessibilityLabel: "b2" }).props.accessibilityValue.text, /No access to this project/);
  await pick("b1");
  assert.deepEqual(calls, [["project", [scopeId("b", "1")], scopeId("b", "p"), "default", undefined]]);
});

test("a group drops its default project if it gains a folder", async t => {
  const projects = [{ id: "p", name: "First" }, { id: "q", name: "Second" }];
  const { pick, start, projectChoice, update, calls } = await newChatPicker(t, "group", pickerBots, projects, [], { defaultProject: scopeId("a", "p") });
  assert.equal(projectChoice("First").state, "on");
  await pick("1");
  await pick("2");
  await start();
  await update({ projects: [{ ...projects[0], folder: "/work" }, projects[1]] });
  assert.equal(projectChoice("No project").state, "on");
  await start();
  assert.deepEqual(calls, [["project", ["1", "2"], "p", "default", undefined], ["group", ["1", "2"]]]);
});

test("group count and submission follow live visibility without restoring removed choices", async t => {
  const { tree, pick, update, checked, start, calls } = await newChatPicker(t, "group", pickerBots);
  await pick("1");
  await pick("2");
  await update({ bots: pickerBots.map(bot => ({ ...bot, hidden: bot.id === "1" })) });
  assert.deepEqual(checked(), ["2"]);
  assert.equal(tree.findByType("Sheet").props.actionDisabled, true);
  await pick("3");
  assert.deepEqual(checked(), ["2", "3"]);
  assert.equal(tree.findByType("Label").props.children, "Pick 2 to 6 · 2 chosen");
  assert.equal(tree.findByType("Sheet").props.actionDisabled, false);
  await update({ bots: pickerBots });
  assert.deepEqual(checked(), ["2", "3"]);
  await start();
  assert.deepEqual(calls, [["group", ["2", "3"]]]);
});

test("loss of group availability offers an explicit switch to a single chat", async t => {
  const { tree, pick, update, calls } = await newChatPicker(t, "group", pickerBots);
  await pick("2");
  await update({ bots: pickerBots.slice(0, 1) });
  assert.equal(tree.findByType("EmptyState").props.action, "Choose one bot");
  await act(async () => tree.findByType("EmptyState").props.onAction());
  assert.deepEqual(calls, []);
  await pick("1");
  assert.deepEqual(calls, [["one", "1"]]);
});

test("the project menu selects and clears a project before starting a chat", async t => {
  const { tree, pick, select, projectChoice, calls } = await newChatPicker(t, "one", pickerBots, [{ id: "p", name: "First" }]);
  await select("First");
  assert.equal(projectChoice("First").state, "on");
  assert.equal(tree.findByType("Row").props.value, "First");
  await select("No project");
  assert.equal(projectChoice("No project").state, "on");
  await pick("2");
  assert.deepEqual(calls, [["one", "2"]]);
});

test("a vanished sole project clears its folder and mode, leaves No project visible and allows a normal chat", async t => {
  const project = { id: "p", name: "First", folders: ["a", "b"], folder: "a" };
  const { tree, pick, update, projectChoice, select, calls } = await newChatPicker(t, "one", pickerBots, [project]);
  await select("First");
  await pick("Thread options");
  await act(async () => tree.findByType("FolderChoice").props.change("b"));
  await act(async () => tree.findAllByType("Segmented").at(-1).props.onChange("plan"));
  await update({ projects: [] });
  assert.equal(projectChoice("No project").state, "on");
  assert.equal(tree.findByProps({ accessibilityLabel: "2" }).props.disabled, false);
  await pick("2");
  assert.deepEqual(calls, [["one", "2"]]);
  await update({ projects: [project, { ...project, id: "q", name: "Second" }] });
  assert.equal(projectChoice("First").state, "off");
  await select("Second");
  assert.equal(tree.findAllByType("FolderChoice").length, 0);
  await pick("Thread options");
  assert.equal(tree.findByType("FolderChoice").props.value, undefined);
  assert.equal(tree.findAllByType("Segmented").at(-1).props.value, "default");
  await pick("1");
  assert.deepEqual(calls.at(-1), ["project", ["1"], "q", "default", undefined]);
});

test("a replacement computer with the same local ids cannot inherit selected bots or project", async t => {
  const project = { id: "p", name: "First" };
  const { tree, pick, select, projectChoice, checked, calls } = await newChatPicker(t, "group", pickerBots, [project]);
  await select("First");
  await pick("1");
  await pick("2");
  await act(async () => useApp.setState({ pairing: { serverId: "b" }, parts: { meta: { serverId: "b", capabilities: [] }, settings: {}, bots: pickerBots, projects: [project] } }));
  assert.deepEqual(checked(), []);
  assert.equal(projectChoice("No project").state, "on");
  assert.equal(tree.findByType("Sheet").props.actionDisabled, true);
  assert.deepEqual(calls, []);
});

test("a removed folder cannot be submitted when the selected project remains", async t => {
  const project = { id: "p", name: "First", folders: ["a", "b"], folder: "a" };
  const { tree, pick, update, select, calls } = await newChatPicker(t, "one", pickerBots, [project]);
  await select("First");
  await pick("Thread options");
  await act(async () => tree.findByType("FolderChoice").props.change("b"));
  await update({ projects: [{ ...project, folders: ["a"] }] });
  await pick("1");
  assert.deepEqual(calls, [["project", ["1"], "p", "default", undefined]]);
});
