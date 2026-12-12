import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "zustand";
import { act, createElement as el } from "react";
import * as brief from "../src/features/home/briefActivity";
import { needsYou } from "../src/state/sessionActivity";
import { useApp } from "../src/state/store";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const pending = {
  id: "older", workflowId: "wf", workflowName: "Release", status: "waiting_approval", startedAt: 1, steps: {},
  pendingApproval: { nodeId: "check", label: "Review changes", message: "Ship?" },
} as const;
const request = { id: "ask", botId: "pip", chatId: "chat", kind: "question", title: "Which day?" } as const;

test("a request sheet never replaces an answered question with another one in its thread", async (t) => {
  let closed = 0;
  const Sheet = phoneModule("../src/features/chat/RequestSheet", {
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
  const usePrefs = create(() => ({ backdrop: "clean", inboxOrders: {} }));
  const prefs = { usePrefs, setPrefs: usePrefs.setState };
  const opened: unknown[] = [];
  const open = (target: unknown) => opened.push(target);
  const hooks = phoneModule("../src/state/hooks", { "@/ui/useOnShow": {}, "./useAppActive": {}, "./link": {} });
  const kit = new Proxy({
    useTheme: () => ({ colors: {}, control: { row: 54, icon: 40 } }),
    useTabReady: () => true, useFrozenWhenHidden: (value) => value, space: {}, radius: {},
    Page: ({ children, actions, title }) => el("Page", { title }, actions, children),
  }, { get: (o, key) => key in o ? o[key] : String(key) });
  const imports = {
    "@/features/home/useWorkAccess": phoneModule("../src/features/home/useWorkAccess", { "@/state/link": { pooledEntries: () => pool } }),
    "expo-router": { router: { push: open } },
    "react-native": { View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 1 } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@react-native-menu/menu": { MenuView: "Menu" },
    "@/ui": kit, "@/state/hooks": hooks, "@/state/link": {}, "@/state/prefs": prefs,
    "@/features/chat/navigate": { openChat: open }, "@/features/chat/open": { openBotChat: open },
    "@/features/projects/colors": { projectColor: () => "blue" }, "@/features/all/open": { openPlace: open },
    "@/features/projects/StudioCover": { StudioCover: "StudioCover" },
    "./Search": { openSearch: () => open("/search") }, "./bits": { SplitRow: "SplitRow", taskSubtitle: () => "" },
  };
  const work = phoneModule("../src/features/work/Work", imports);
  const inbox = phoneModule("../src/features/home/InboxBots", {
    ...imports,
    "react-native-reanimated": { ScrollView: "ScrollView" },
    "@/features/spaces/useSortScroll": { useSortScroll: () => ({}) },
    "@/features/spaces/sortable": {
      useSorter: ({ build, onDrop }) => ({ items: build(), sorter: { onDrop } }),
      SortArea: "SortArea", SortHandle: "SortHandle", SortCell: "SortCell",
    },
  });
  const loadBrief = () => phoneModule("../src/features/home/Brief", { ...imports, "./InboxBots": inbox, "@/features/work/Work": work }).default;
  return { Work: work.default, loadBrief, opened, usePrefs };
}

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
  tree.findAllByType("Row").find((node) => node.props.title === pending.workflowName)!.props.onPress();
  assert.deepEqual(opened, [
    { pathname: "/task/[id]", params: { id: "mine" } },
    { pathname: "/workflow/[id]", params: { id: "wf", runId: "older" } },
  ]);
});

test("Brief caps the queue, keeps node approvals separate, and resumes a real chat when the queue clears", async (t) => {
  const { loadBrief, opened } = screens();
  const Brief = loadBrief();
  const previous = useApp.getState();
  const data = {
    bots: [{ id: "hidden", name: "Hidden", hidden: true }, { id: "pip", name: "Pip" }],
    chats: [{ id: "recent", botId: "pip", title: "Route home", count: 2, time: 4 }],
    projects: [{ id: "old", name: "Last trip", todos: [], lastUsed: 2 }, { id: "trip", name: "Weekend", todos: [], lastUsed: 10 }],
    live: { active: [], streams: {}, speakers: {}, requests: [request, { ...request, id: "later", title: "Second question" },
      { ...request, id: "node", chatId: "node-job-1", title: "Computer", nodeJob: true, kind: "permission" }] },
    workflowRuns: [pending],
  };
  useApp.setState({ link: "online", synced: true, parts: data });
  const screen = await mount(el(Brief));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const tap = (label: string) => tree.findAllByType("Tap").find((node) => node.props.accessibilityLabel === label)!.props.onPress();
  const row = (title: string) => tree.findAllByType("Row").find((node) => node.props.title === title);
  assert.equal(row(pending.workflowName), undefined);
  assert.equal(row("Computer"), undefined);
  assert.equal(row("Route home"), undefined);
  assert.ok(tree.findAllByType("BotAvatar").every((node) => node.props.bot.id === "pip" && node.props.still));
  tap("Pip, Needs you");
  tap("All bots");
  for (const label of ["Search", "New chat"]) tree.findAllByType("IconButton").find((node) => node.props.label === label)!.props.onPress();
  row(request.title)!.props.onPress();
  const staleTap = row(request.title)!.props.onPress;
  row("Second question")!.props.onPress();
  await act(async () => useApp.setState({ parts: { ...data, live: { ...data.live, requests: [request, data.live.requests[2]] } } }));
  row("Computer")!.props.onPress();
  tap("See all requests");
  row("Weekend")!.props.onPress();
  assert.equal(row("Last trip"), undefined);
  await act(async () => useApp.setState({ parts: { ...data, live: undefined, workflowRuns: [] } }));
  staleTap();
  row("Route home")!.props.onPress();
  const sheet = (id: string) => ({ pathname: "/chat/request", params: { chatId: "chat", id } });
  assert.deepEqual(opened, ["pip", { pathname: "/place/[id]", params: { id: "home" } }, "/search", "/chat/new",
    sheet("ask"), sheet("later"),
    { pathname: "/node-approval", params: { request: "node", chat: "node-job-1" } }, "work",
    { pathname: "/projects/[id]", params: { id: "trip" } }, sheet("ask"), "recent"]);
  await act(async () => useApp.setState({ parts: { ...data, ...member } }));
  assert.equal(row("Weekend"), undefined);
  assert.equal(row(request.title), undefined);
  assert.equal(tree.findAllByType("IconButton").some((node) => node.props.label === "New chat"), false);
  tap("Pip");
  assert.deepEqual(opened.at(-1), { pathname: "/bot/[id]", params: { id: "pip" } });
});

test("Inbox keeps unified bots tappable during reconnect and reorders pins with matching local ids", async (t) => {
  const previous = useApp.getState();
  const second = scopeId("b", "pip");
  const pool = ["a", "b"].map((serverId, index) => ({
    pairing: { serverId }, synced: !index, link: index ? "connecting" : "online", parts: { meta: { you: { kind: "owner" } } },
  }));
  const { loadBrief, opened, usePrefs } = screens(pool);
  const bots = [
    { id: "pip", hostId: "a", name: "First" },
    { id: second, hostId: "b", name: "Second", pinned: true },
    ...["3", "4", "5"].map(id => ({ id, name: id, hostId: "a", pinned: true })),
  ];
  useApp.setState({ unified: true, unifiedHosts: [{ id: "a", primary: true }, { id: "b" }], link: "online", synced: true, parts: { bots, chats: [] } });
  const screen = await mount(el(loadBrief()));
  t.after(async () => { await screen.unmount(); useApp.setState(previous); });
  const tree = screen.root.root;
  const buttons = () => tree.findAllByType("Tap").filter(node => node.props.accessibilityActions);
  const labels = () => buttons().map(node => node.props.accessibilityLabel);
  assert.equal(tree.findByType("Page").props.title, "Inbox");
  assert.deepEqual(labels(), ["First", "Second", "3", "4", "5"]);
  assert.ok(!buttons()[1].props.disabled);
  buttons()[1].props.onPress();
  assert.deepEqual(opened, [second]);
  await act(async () => buttons()[1].props.onAccessibilityAction({ nativeEvent: { actionName: "left" } }));
  assert.deepEqual(labels(), ["Second", "First", "3", "4", "5"]);
  const last = tree.findAllByType("SortHandle").at(-1).props.itemKey;
  await act(async () => tree.findByType("SortArea").props.sorter.onDrop(last, "bots", 0));
  assert.deepEqual(labels(), ["5", "Second", "First", "3", "4"]);
  assert.equal(usePrefs.getState().inboxOrders.unified.length, 5);
  await act(async () => useApp.setState({ parts: { bots: bots.filter(bot => bot.hostId === "a") } }));
  await act(async () => useApp.setState({ parts: { bots } }));
  assert.deepEqual(labels(), ["5", "Second", "First", "3", "4"]);
});

test("offline bot taps use the right person's cached main thread and avoid writes", async (t) => {
  const previous = useApp.getState();
  t.after(() => useApp.setState(previous));
  const opened = [];
  const botId = scopeId("second", "pip");
  const { openBotChat } = phoneModule("../src/features/chat/open", {
    "expo-router": { router: { push: target => opened.push(target) } },
    "./navigate": { openChat: id => opened.push(id) }, "@/state/chatPrefs": {}, "@/state/link": {},
    "@/state/timezones": {}, "./compose": {},
  });
  useApp.setState({ parts: { chats: [
    { botId, id: "wrong", time: 12, main: true },
    { botId, id: "mine", time: 3, main: true, createdBy: "me" },
  ] } });
  const viewer = { live: false, main: true, personId: "me", createChat: true, viewChats: true };
  await openBotChat(botId, "main", viewer);
  await openBotChat("other", "main", viewer);
  assert.deepEqual(opened, ["mine", { pathname: "/bot/[id]", params: { id: "other" } }]);
});
