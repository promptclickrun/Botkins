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
import { scopeId, scopePartsForHost } from "../src/state/unified";
import { decisionRef } from "../../desktop/src/shared/inboxDecisions";
import { waitingItems } from "../src/features/home/briefActivity";
import { fingerprint } from "../src/state/fingerprint";
import { create } from "zustand";
import { requestViews } from "./decision-kit";
import { mount, phoneModule } from "./render-phone";

const now = new Date().setHours(12, 0, 0, 0);
const bots = [{ id: "a", name: "Gordie" }, { id: "b", name: "Alfie" }];
const chat = (id: string, extra = {}) => ({ id, botId: "b", title: "Thread " + id, time: now, ...extra });
const ask = (id: string, kind = "question", extra = {}) => ({ id, kind, botId: "b", chatId: "t1", title: "Ask " + id, time: now - 1000, ...extra });
const run = { id: "run", workflowId: "flow", workflowName: "Invoices", status: "waiting_approval", startedAt: now, pendingApproval: { nodeId: "n", label: "Pay it?", message: "Studio, $420", requestedAt: now } };
const owner = { meta: { serverId: "one", you: { kind: "owner" } } };
const member = (perms: object) => ({ meta: { serverId: "one", you: { kind: "member", memberId: "mem_b" } }, team: { me: { memberId: "mem_b", role: { perms } } } });

const midnight = new Date().setHours(0, 0, 0, 0);
const phone = (saved: object = {}) => { const usePrefs = create<{ inboxDismissed?: { day: number; refs: string[] } }>(() => saved); return { usePrefs, setPrefs: usePrefs.setState }; };

function load(parts: Record<string, unknown>, state: Record<string, unknown> = {}, panel: unknown = "RequestPanel", prefs = phone(), pool: unknown[] = []) {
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
    "@/state/prefs": prefs,
    "@/state/link": { pooledEntries: () => pool }, "@/state/store": store, "@/state/unified": require("../src/state/unified"),
    "@/state/useInboxDay": { useInboxDay: () => new Date().setHours(0, 0, 0, 0) },
  });
  const { FaceAttention, HomeAttention } = phoneModule("../src/features/face/FaceAttention", {
    "@/state/prefs": prefs,
    "expo-router": { router: { push: (path: unknown) => calls.push("push " + JSON.stringify(path)) } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { View: box("View"), useWindowDimensions: () => ({ width: 390, height: 844 }) },
    "@/features/chat/navigate": { openChat: (id: string, extra?: { at?: string }) => calls.push("chat " + id + (extra?.at ? "@" + extra.at : "")) },
    "@/features/chat/RequestPanel": { RequestPanel: panel },
    "@/features/chat/request/logic": require("../src/features/chat/request/logic"),
    "@/state/hooks": { useCan: () => true },
    "@/state/link": { api: new Proxy({}, { get: (_, name) => async (...args: unknown[]) => { calls.push(String(name) + " " + JSON.stringify(args)); } }), attempt: (work: Promise<unknown>) => work },
    "@/state/pushRouting": require("../src/state/pushRouting"),
    "@/ui": { BotAvatar: "BotAvatar", Button: "Button", Group: box("Group"), IconButton: "IconButton", IconTile: "IconTile", InlineCard: box("InlineCard"), Label: box("Label"), Row: (props: Record<string, unknown>) => el("Row", props, props.trailing as never, props.action as never), space: {}, T: box("T"), Tap: box("Tap"), useTheme: () => ({ colors: {} }) },
    "./useFaceAttention": attention,
  });
  return { calls, FaceAttention, HomeAttention, prefs, count: attention.useAttentionCount, waits: attention.useMainWaiting,
    list: (id: string) => attention.faceAttention(app, midnight, prefs.usePrefs.getState().inboxDismissed).attentionFor(id) };
}
const rows = (root: ReactTestInstance) => root.findAll((node) => (node.type as unknown) === "Row");
const find = (root: ReactTestInstance, type: string) => root.findAll((node) => (node.type as unknown) === type);
const button = (root: ReactTestInstance, title: RegExp) => find(root, "Button").find((node) => title.test(node.props.title));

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
  await act(async () => button(root.root, /^Show \d+ more$/)!.props.onPress());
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

const shown = (root: ReactTestInstance) => [...find(root, "RequestPanel").map((panel) => panel.props.request.id), ...rows(root).map((row) => row.props.title)];

test("Dismiss hides a request on this phone for today, everywhere it is listed or counted, and answers nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, FaceAttention, prefs, list, count } = load({ requests: [ask("first", "permission", { time: now - 9000 }), ask("q")], workflowRuns: [run] });
  let band: unknown;
  function Band() { band = attentionStatus("idle", count("b"), now, now).status.label; return null; }
  const { root, unmount } = await mount(el("App", null, el(FaceAttention, { bot: bots[1], mainId: "main-b" }), el(Band)));
  t.after(unmount);
  assert.deepEqual([shown(root.root), band], [["first", "Ask q"], "Needs you"]);
  await act(async () => button(root.root, /^Dismiss for today$/)!.props.onPress());
  assert.deepEqual(shown(root.root), ["q"], "the next one takes its place");
  await act(async () => button(root.root, /^Dismiss for today$/)!.props.onPress());
  assert.deepEqual([shown(root.root), list("b"), band], [[], [], "Free"], "list, count and band agree");
  assert.doesNotMatch(JSON.stringify(prefs.usePrefs.getState()), /Ask|first|t1/, "no title or id is saved");

  await act(async () => button(root.root, /^Undo$/)!.props.onPress());
  assert.deepEqual([shown(root.root), band], [["q"], "Needs you"], "Undo is for the last one");
  await act(async () => button(root.root, /^Dismiss for today$/)!.props.onPress());
  await act(async () => t.mock.timers.tick(10_000));
  assert.equal(find(root.root, "Button").length, 0, "Main then keeps no line for it");
  assert.deepEqual(calls, [], "the computer was asked for nothing");
});

test("Restore dismissed is on the bot's profile, and brings back its requests only", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, FaceAttention, prefs, list } = load({ requests: [ask("q"), ask("r"), ask("other", "question", { botId: "a", chatId: "t9" })] });
  const { root, unmount } = await mount(el("App", null, ...bots.map((bot) => el(FaceAttention, { key: bot.id, bot }))));
  t.after(unmount);
  for (let i = 0; i < 3; i++) await act(async () => button(root.root, /^Dismiss for today$/)!.props.onPress());
  assert.equal(prefs.usePrefs.getState().inboxDismissed!.refs.length, 3);
  assert.deepEqual([list("a"), list("b")], [[], []]);
  await act(async () => t.mock.timers.tick(10_000));
  await act(async () => button(root.root, /^Restore dismissed \(2\)$/)!.props.onPress());
  assert.deepEqual([list("a").length, list("b").length], [0, 2]);
  assert.deepEqual(calls, []);
});

test("what was dismissed before the update stays hidden that day, and a new round of it shows", () => {
  const asked = [ask("q")];
  const card = { key: "vote", kind: "approval", time: now, at: 3 };
  const parts = { requests: asked, chats: [chat("main-b", { main: true }), chat("t1"), chat("card", { inboxActions: [card] })] };
  // Exactly what the old Inbox saved: a fingerprint of each decision's ref.
  const refs = waitingItems({ ...owner, live: { requests: asked }, chats: parts.chats } as never, undefined, now).map((item) => fingerprint(decisionRef(item)));
  assert.equal(refs.length, 2);
  const saved = phone({ inboxDismissed: { day: midnight, refs } });
  assert.deepEqual(load(parts, {}, undefined, saved).list("b"), []);
  const ids = (next: object) => load({ ...parts, ...next }, {}, undefined, saved).list("b").map((item: { key: string }) => JSON.parse(item.key)[3]);
  assert.deepEqual(ids({ chats: [...parts.chats.slice(0, 2), chat("card", { inboxActions: [{ ...card, revision: now + 1 }] })] }), ["card"], "a fresh prompt on the same card");
  assert.deepEqual(ids({ requests: [...asked, ask("new")] }), ["new"]);
  assert.equal(load(parts, {}, undefined, phone({ inboxDismissed: { day: midnight - 1, refs } })).list("b").length, 2, "yesterday's are over");
});

test("two computers with the same ids are dismissed apart", async (t) => {
  const second = scopePartsForHost({ meta: { serverId: "two" }, requests: undefined, live: { requests: [ask("q")] } } as never, "two", "one") as { live: { requests: object[] } };
  const pool = ["one", "two"].map((serverId) => ({ pairing: { serverId }, synced: true, link: "online", parts: { meta: { serverId, you: { kind: "owner" } } } }));
  const requests = [ask("q", "question", { hostId: "one" }), ...second.live.requests.map((request) => ({ ...request, hostId: "two" }))];
  const both = [...bots, { id: scopeId("two", "b"), name: "Alfie", hostId: "two" }];
  const { FaceAttention, list } = load({ requests, bots: both }, { unified: true, unifiedHosts: [{ id: "one", primary: true, state: "online" }, { id: "two", state: "online" }] }, undefined, phone(), pool);
  const here = "b", there = scopeId("two", "b");
  assert.deepEqual([list(here).length, list(there).length], [1, 1]);
  const { root, unmount } = await mount(el(FaceAttention, { bot: both[2] }));
  t.after(unmount);
  await act(async () => button(root.root, /^Dismiss for today$/)!.props.onPress());
  assert.deepEqual([list(here).length, list(there).length], [1, 0]);
});

test("a request no bot carries can be dismissed and restored on Home too", async (t) => {
  const node = ask("node", "permission", { botId: "gone", chatId: "node-job-1", nodeJob: true });
  const { calls, HomeAttention } = load({ bots: [], requests: [node] });
  const { root, unmount } = await mount(el(HomeAttention));
  t.after(unmount);
  assert.equal(rows(root.root).length, 1);
  await act(async () => find(rows(root.root)[0]!, "IconButton")[0]!.props.onPress());
  assert.equal(rows(root.root).length, 0);
  await act(async () => button(root.root, /^Undo$/)!.props.onPress());
  assert.equal(rows(root.root).length, 1);
  assert.deepEqual(calls, []);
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
  assert.deepEqual(find(root.root, "Button").map((node) => node.props.title), ["Dismiss for today"], "nothing is approved from the glance itself");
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
  assert.deepEqual(rows(root.root).map((row) => [row.props.title, row.props.subtitle]), [["Alfie needs you", "2 waiting"]]);
  rows(root.root)[0]!.props.onPress();
  assert.deepEqual(opened, ["b"]);
});

test("Main folds its own things past three, and never another bot that waits", async (t) => {
  const own = ["one", "two", "three", "four"].map((id) => chat(id, { botId: "a", unread: true }));
  const { FaceAttention } = load({ requests: [ask("q")], chats: own });
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[0], mainId: "main-a", openBot() {} }));
  t.after(unmount);
  const more = () => find(root.root, "Button").find((node) => /^Show /.test(node.props.title))!.props;
  assert.equal(rows(root.root).length, 4);
  assert.deepEqual([rows(root.root).at(-1)!.props.title, rows(root.root).at(-1)!.props.subtitle], ["Alfie needs you", undefined], "in sight before anything is opened");
  assert.equal(more().title, "Show 1 more", "its own fourth");
  await act(async () => more().onPress());
  assert.equal(rows(root.root).length, 5);
  assert.equal(rows(root.root).at(-1)!.props.title, "Alfie needs you");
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
      "@/state/aiPermit": { requireAI: async () => {} },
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

test("the pill counts what Main's panel lists, and the panel lists all of it", async (t) => {
  const { FaceAttention, waits } = load({
    requests: [ask("first", "permission", { time: now - 9000 }), ask("q"), ask("f", "form"), ask("s", "secure"), ask("own", "question", { chatId: "main-b" })],
    chats: [chat("main-b", { main: true }), chat("t1"), chat("new", { unread: true })],
    board: [{ id: "feed", kind: "feed", status: "open", read: false, botId: "b", title: "News", createdAt: now, source: "Morning brief" }],
  });
  let count: unknown;
  function Pill({ routines }: { routines: boolean }) { count = waits("b", "main-b", routines); return null; }
  const pill = await mount(el(Pill, { routines: true }));
  t.after(pill.unmount);
  assert.deepEqual(count, { needs: 4, news: 2 }, "not Main's own question, which is in the chat");
  await act(async () => pill.root.update(el(Pill, { routines: false })));
  assert.deepEqual(count, { needs: 4, news: 1 }, "a routine's feed entry is listed but not counted with Routines off");
  let left = 0;
  const { root, unmount } = await mount(el(FaceAttention, { bot: bots[1], mainId: "main-b", room: 500, leave: (open: () => void) => { left++; open(); } }));
  t.after(unmount);
  assert.equal(find(root.root, "RequestPanel")[0]!.props.maxHeight, 500);
  assert.equal(rows(root.root).length, 5, "no Show more");
  rows(root.root)[0]!.props.onPress();
  assert.equal(left, 1, "the panel closes before something opens");
});
