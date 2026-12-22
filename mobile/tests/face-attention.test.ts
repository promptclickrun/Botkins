// What waits on the person, on the phone (src/features/face/FaceAttention.tsx, useFaceAttention.ts): the
// first decision is answered in place, every other kind opens its original, and nothing is read by being listed.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { act, createElement as el } from "react";
import type { ReactTestInstance } from "react-test-renderer";
import { Interactions } from "../../desktop/desktop/interactions.mjs";
import { attentionStatus, countAttention } from "../../desktop/src/shared/faceAttention";
import { routeForNotification } from "../src/state/pushRouting";
import { requestViews } from "./decision-kit";
import { mount, phoneModule } from "./render-phone";

const now = new Date().setHours(12, 0, 0, 0);
const bots = [{ id: "a", name: "Gordie" }, { id: "b", name: "Alfie" }];
const chat = (id: string, extra = {}) => ({ id, botId: "b", title: "Thread " + id, time: now, ...extra });
const ask = (id: string, kind = "question", extra = {}) => ({ id, kind, botId: "b", chatId: "t1", title: "Ask " + id, time: now - 1000, ...extra });
const run = { id: "run", workflowId: "flow", workflowName: "Invoices", status: "waiting_approval", startedAt: now, pendingApproval: { nodeId: "n", label: "Pay it?", message: "Studio, $420", requestedAt: now } };
const owner = { meta: { serverId: "one", you: { kind: "owner" } } };
const member = (perms: object) => ({ meta: { serverId: "one", you: { kind: "member", memberId: "mem_b" } }, team: { me: { memberId: "mem_b", role: { perms } } } });

function load(parts: Record<string, unknown>, state: Record<string, unknown> = {}, panel: unknown = "RequestPanel") {
  const calls: string[] = [];
  const box = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);
  const { requests, ...rest } = parts;
  const app = { link: "online", unified: false, unifiedHosts: [], pairing: { serverId: "one" }, ...state,
    parts: { bots, chats: [chat("main-b", { main: true }), chat("t1")], tasks: [], workflowRuns: [], runs: [], board: [], ...owner, ...rest, live: { requests: requests ?? [] } } };
  const store = { useApp: Object.assign((pick: (value: typeof app) => unknown) => pick(app), { getState: () => app }) };
  const attention = phoneModule("../src/features/face/useFaceAttention", {
    "@/features/home/homeBot": { homeBots: (list: typeof bots) => list },
    "@/features/home/briefActivity": phoneModule("../src/features/home/briefActivity", {
      "@/features/chat/sections": {}, "@/state/team": require("../src/state/team"), "@/state/unified": require("../src/state/unified"),
    }),
    "@/state/link": { pooledEntries: () => [] }, "@/state/store": store, "@/state/unified": require("../src/state/unified"),
    "@/state/useInboxDay": { useInboxDay: () => new Date().setHours(0, 0, 0, 0) },
  });
  const { FaceAttention } = phoneModule("../src/features/face/FaceAttention", {
    "expo-router": { router: { push: (path: unknown) => calls.push("push " + JSON.stringify(path)) } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { View: box("View"), useWindowDimensions: () => ({ width: 390, height: 844 }) },
    "@/features/chat/navigate": { openChat: (id: string, extra?: { at?: string }) => calls.push("chat " + id + (extra?.at ? "@" + extra.at : "")) },
    "@/features/chat/RequestPanel": { RequestPanel: panel },
    "@/features/chat/request/logic": require("../src/features/chat/request/logic"),
    "@/state/hooks": { useCan: () => true },
    "@/state/link": { api: new Proxy({}, { get: (_, name) => async (...args: unknown[]) => { calls.push(String(name) + " " + JSON.stringify(args)); } }), attempt: (work: Promise<unknown>) => work },
    "@/state/pushRouting": require("../src/state/pushRouting"),
    "@/ui": { BotAvatar: "BotAvatar", Button: "Button", Group: box("Group"), IconButton: "IconButton", IconTile: "IconTile", InlineCard: box("InlineCard"), Row: "Row", space: {}, T: box("T"), Tap: box("Tap"), useTheme: () => ({ colors: {} }) },
    "./useFaceAttention": attention,
  });
  return { calls, FaceAttention, list: (id: string) => attention.faceAttention(app, new Date().setHours(0, 0, 0, 0)).attentionFor(id) };
}
const rows = (root: ReactTestInstance) => root.findAll((node) => (node.type as unknown) === "Row");
const find = (root: ReactTestInstance, type: string) => root.findAll((node) => (node.type as unknown) === type);

test("every request type: the first is answered in Main, and each other one opens the exact original", async (t) => {
  const { calls, FaceAttention, list } = load({
    requests: [ask("first", "permission", { time: now - 9000 }), ask("q"), ask("f", "form"), ask("s", "secure", { title: "Bank PIN" }), ask("node", "permission", { nodeJob: true, chatId: "node-job-1" }), ask("own", "question", { chatId: "main-b" })],
    chats: [chat("main-b", { main: true }), chat("t1"), chat("card", { inboxActions: [{ key: "vote", kind: "approval", time: now, at: 3 }] }), chat("new", { unread: true })],
    tasks: [{ id: "rev", title: "Review me", status: "review", botId: "b", reviewers: [{ kind: "person", id: "owner" }], updatedAt: now }],
    board: [{ id: "feed", kind: "feed", status: "open", read: false, botId: "b", title: "News", createdAt: now }],
  });
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[1], mainId: "main-b", openBot: () => {} }));
  t.after(unmount);
  assert.deepEqual(find(root.root, "RequestPanel").map((panel) => panel.props.request.id), ["first"]);
  assert.equal(rows(root.root).length, 2, "the rest waits behind Show more");
  await act(async () => find(root.root, "Button")[0]!.props.onPress());
  const titles = rows(root.root).map((row) => row.props.title);
  assert.ok(titles.includes("Secure input") && !titles.includes("Bank PIN"), "a secret's words stay in its own field");
  assert.ok(!titles.includes("Ask own"), "Main shows its own request itself");
  assert.deepEqual(calls, [], "listing them read and answered nothing");
  for (const row of rows(root.root)) row.props.onPress();
  const opened = calls.join("\n");
  for (const want of ['"id":"q"', '"id":"f"', '"id":"s"', '"/node-approval"', "chat card@3", "chat new", '"/task/[id]","params":{"id":"rev"}', '"/inbox-update","params":{"id":"feed"}']) assert.ok(opened.includes(want), want);
  assert.equal(calls.length, list("b").length - 2, "each item once, but for the one answered here and Main's own");
});

test("everything else Inbox held opens its exact original too: cards, apps to reconnect, failures, reviews, flows and updates", async (t) => {
  const action = (key: string, kind: string, extra = {}) => ({ inboxActions: [{ key, kind, time: now, at: 2, ...extra }] });
  const { calls, FaceAttention } = load({
    requests: [ask("first", "permission", { time: now - 9000 })],
    workflowRuns: [{ ...run, hostId: "one" }],
    chats: [chat("main-a", { main: true, botId: "a" }), chat("app", { botId: "a", ...action("gmail", "connection") }), chat("form", { botId: "a", ...action("form", "form") }),
      chat("optional", { botId: "a", ...action("pick", "question", { optional: true }) }), chat("broke", { botId: "a", unread: true })],
    runs: [{ id: "r", chatId: "broke", time: now, status: "Failed", detail: "No network" }],
    tasks: [{ id: "stuck", title: "Blocked job", status: "blocked", botId: "a", updatedAt: now },
      { id: "shared", title: "Shared review", status: "review", sharedReview: true, projectId: "p", botId: "a", updatedAt: now }],
    board: [{ id: "gone-bot", kind: "feed", status: "open", read: false, botId: "deleted", title: "News", createdAt: now }],
  });
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[0], mainId: "main-a" }));
  t.after(unmount);
  const more = find(root.root, "Button").find((button) => /^Show \d+ more$/.test(button.props.title));
  await act(async () => more!.props.onPress());
  // The flow is decided here, and its own link opens the run.
  find(root.root, "Tap").find((tap) => tap.props.accessibilityLabel === "Open Invoices")!.props.onPress();
  for (const row of rows(root.root)) row.props.onPress();
  const opened = calls.join("\n");
  for (const want of ["chat app@2", "chat form@2", "chat optional@2", "chat broke", '"/task/[id]","params":{"id":"stuck"}',
    '"/work/tasks","params":{"projectId":"p","taskId":"shared"}', '"/inbox-update","params":{"id":"gone-bot"}']) assert.ok(opened.includes(want), want + " in\n" + opened);
  assert.match(opened, /"\/workflow\/\[id\]","params":\{"id":"flow","runId":"run"\}/);
});

test("a flow is approved or rejected by its own run and step", async (t) => {
  const { calls, FaceAttention } = load({ workflowRuns: [run] });
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[0], mainId: "main-a", openBot: () => {} }));
  t.after(unmount);
  await act(async () => find(root.root, "Button").find((button) => button.props.title === "Approve")!.props.onPress());
  assert.deepEqual(calls, ['workflowRespondApproval ["run","n","approved"]']);
});

test("answering here answers the thread's own request once, and it is gone from the list", async (t) => {
  const thread = { ...chat("t1"), messages: [] as { receipt?: boolean }[] };
  const task = { run: { id: "turn" } };
  const host = new Interactions({ events: new EventEmitter(), active: new Map([[thread.id, task]]), notify() {}, save() {}, state: { chats: [thread], settings: {} } } as never);
  t.after(() => host.cancel(thread.id));
  let continued = 0;
  const pending = host.permission(thread as never, task as never, { title: "Send the proof?", kind: "tool" }).then(() => { continued++; });
  const asked = host.snapshot()[0].id;
  const replies: unknown[][] = [];
  const { RequestPanel } = requestViews(async (...args) => { replies.push(args); return host.respond(...(args as [string, object])); });
  const { FaceAttention, list } = load({ requests: host.snapshot() }, {}, RequestPanel);
  assert.deepEqual(list("b").map((item: { requestId: string }) => item.requestId), [asked]);
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[1], mainId: "main-b" }));
  t.after(unmount);
  assert.equal(find(root.root, "Button").length, 0, "nothing is approved from the glance itself");
  const respond = find(root.root, "Tap").find((node) => node.findAll((one) => one.props.children === "Respond").length > 0)!;
  await act(async () => respond.props.onPress());
  await act(async () => {
    const body = find(root.root, "ScrollView")[0]!.props;
    body.onLayout({ nativeEvent: { layout: { height: 400 } } });
    body.onContentSizeChange(320, 150);
  });
  const approve = find(root.root, "Button").find((node) => /^(Allow|Approve)/.test(node.props.title))!;
  await act(async () => { approve.props.onPress(); approve.props.onPress(); });
  await pending;
  assert.deepEqual([replies.length, replies[0]![0], continued], [1, asked, 1], "a double tap answers once, and the turn goes on once");
  assert.equal(thread.messages.filter((message) => message.receipt).length, 1);
  assert.deepEqual(load({ requests: host.snapshot() }).list("b"), []);
});

test("the primary's Main points at the bot that needs the person", async (t) => {
  const opened: string[] = [];
  const { FaceAttention } = load({ requests: [ask("q"), ask("r")] });
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[0], mainId: "main-a", openBot: (id: string) => opened.push(id) }));
  t.after(unmount);
  assert.deepEqual(rows(root.root).map((row) => [row.props.title, row.props.subtitle]), [["Alfie needs you", "2 things waiting"]]);
  rows(root.root)[0]!.props.onPress();
  assert.deepEqual(opened, ["b"]);
});

test("a computer that is away lists its request as a row, with no answer to press", async (t) => {
  const { FaceAttention } = load({ requests: [ask("q")] }, { link: "offline" });
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[1], mainId: "main-b" }));
  t.after(unmount);
  assert.equal(find(root.root, "RequestPanel").length, 0);
  assert.match(rows(root.root)[0]!.props.subtitle, /Offline/);
});

test("a team member is offered only what their role may answer, and nothing before it is known", () => {
  const requests = [ask("q"), ask("p", "permission"), ask("s", "secure"), ask("o", "question", { ownerOnly: true })];
  const seen = (parts: object, state = {}) => load({ requests, workflowRuns: [run], ...parts }, state).list("b").map((item: { requestId: string }) => item.requestId);
  assert.deepEqual(seen(member({ agents: ["view", "chat"] })), ["q"]);
  assert.deepEqual(seen(member({ agents: ["view"] })), []);
  assert.deepEqual(seen(owner, { pairing: { serverId: "one", member: true } }), []);
  assert.deepEqual(load({ workflowRuns: [run], ...member({ workflows: ["approve"] }) }).list("a").map((item: { itemId: string }) => item.itemId), ["run"]);
});

test("the band reads the same list", () => {
  const state = (parts: Record<string, unknown>) => attentionStatus("idle", countAttention(load(parts).list("b")), now, now).status.label;
  assert.equal(state({ requests: [ask("q")] }), "Needs you");
  assert.equal(state({ chats: [chat("new", { unread: true })] }), "Has an answer");
  assert.equal(state({}), "Free");
});

test("a reminder opens the very request, and a to-do's opens the to-dos", () => {
  const input = { kind: "reminder", host: "one", activeHostId: "one", pairedHostIds: ["one"] } as const;
  assert.deepEqual(routeForNotification({ ...input, chatId: "t1", requestId: "q", pairedHostIds: ["one"] }).route, { pathname: "/chat/request", params: { id: "q", chatId: "t1", host: "one" } });
  assert.deepEqual(routeForNotification({ ...input, chatId: "t1", pairedHostIds: ["one"] }).route, { pathname: "/chat/[id]", params: { id: "t1" } });
  assert.equal(routeForNotification({ ...input, pairedHostIds: ["one"] }).route, "/face-todos");
});

test("opening a bot's Main leaves its other threads unread; opening its latest chat still clears them", async () => {
  const seen = async (tap: string) => {
    const calls: string[] = [];
    const chats = [chat("main-b", { main: true }), chat("t1", { unread: true })];
    const client = new Proxy({}, { get: (_, name) => async (...args: unknown[]) => { calls.push(String(name) + " " + JSON.stringify(args)); } });
    const { openBotChat } = phoneModule("../src/features/chat/open", {
      "expo-router": { router: { push: () => {} } },
      "./navigate": { openChat: (id: string) => calls.push("open " + id) },
      "./compose": {}, "./habits": { chatForTap: (list: { id: string }[]) => list[0] },
      "./unread": require("../src/features/chat/unread"),
      "@/features/home/briefActivity": {}, "@/state/byId": {}, "@/state/timezones": {}, "@/state/unified": {},
      "@/state/chatPrefs": { useChatPrefs: { getState: () => ({ botTap: tap }) } },
      "@/state/homeTarget": { primaryMainChatId: () => undefined },
      "@/state/link": { api: client, attempt: (work: Promise<unknown>) => work, boundApi: () => ({ api: client, isCurrent: () => true }), defaultThreadProject: () => undefined },
      "@/state/store": { showToast: () => {}, useApp: { getState: () => ({ parts: { chats, meta: { capabilities: ["main-chat-v1"], you: { kind: "owner" } } } }) } },
    });
    await openBotChat("b", tap);
    await new Promise((done) => setTimeout(done, 20));
    return calls.join("\n");
  };
  assert.equal(await seen("main"), "open main-b");
  assert.match(await seen("latest"), /t1/);
});
