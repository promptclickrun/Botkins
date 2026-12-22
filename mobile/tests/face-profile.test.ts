// A bot's profile on the phone (src/features/face/FaceProfile.tsx): each group shows only when it
// has something to say, a decision and then the current work come first, an unknown reading is never zero, every door and action keeps the
// permission it has elsewhere, and Main chat is offered from Home but not from the chat itself.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { EventEmitter } from "node:events";
import { act, createElement as el } from "react";
import { Interactions } from "../../desktop/desktop/interactions.mjs";
import { requestViews } from "./decision-kit";
import { mount, phoneModule } from "./render-phone";

const HOUR = 3_600_000;
const glory = { id: "a", name: "Glory", role: "Coder", hostId: "one", look: { head: "mallow", palette: "original" } };
const orbit = { id: "b", name: "Orbit", role: "", look: { head: "orbit", palette: "original" } };
const mainOf = (botId: string, extra = {}) => ({ id: "main-" + botId, botId, main: true, time: 1, ...extra });
const worker = (id: string, status: string, extra = {}) => ({ id, chatId: "main-b", label: "Worker " + id, status, kind: "subagent", started: Date.now() - 5000, steps: 1, model: "m", ...extra });
const ask = (id: string, extra = {}) => ({ id, botId: "b", chatId: "main-b", kind: "permission", title: "Run " + id, ...extra });
const quiet = { streams: {}, intents: {}, speakers: {}, requests: [] };

type Options = {
  bot?: string; from?: string; bots?: object[]; chats?: object[]; context?: object; view?: object; running?: object;
  workers?: object[]; usage?: object[]; can?: string[]; places?: string[]; member?: boolean; arrange?: boolean; viewer?: object | null; ready?: boolean;
  live?: object; runs?: object[]; model?: object; panel?: unknown; props?: object;
};

async function open(t: TestContext, options: Options = {}) {
  const calls: string[] = [];
  const said = (path: unknown) => (typeof path === "string" ? path : JSON.stringify(path));
  const alerts: { title: string; buttons: { text: string; onPress?: () => void }[] }[] = [];
  const can = options.can ?? ["manage", "create", "delete"];
  const bots = options.bots ?? [glory, orbit];
  const box = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);
  const state = { running: options.running ? { "main-b": options.running } : {}, contexts: { "main-b": options.context }, parts: { chats: options.chats ?? [mainOf("b", { title: "Main chat" })], live: { ...quiet, ...options.live }, runs: options.runs } as Record<string, never> };
  const { default: FaceProfile } = phoneModule("../src/features/face/FaceProfile", {
    "expo-router": {
      router: { push: (path: unknown) => calls.push("push " + said(path)), back: () => calls.push("back") },
      useLocalSearchParams: () => ({ bot: options.bot ?? "b", from: options.from ?? "home" }),
    },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { View: box("View"), useWindowDimensions: () => ({ width: 390, height: 844 }), Alert: { alert: (title: string, _: string, buttons: never) => alerts.push({ title, buttons }) } },
    "react-native-svg": { __esModule: true, default: box("Svg"), Circle: "Circle" },
    "@/features/chat/navigate": { openChat: (id: string) => calls.push("chat " + id) },
    "@/features/chat/RequestPanel": { RequestPanel: options.panel ?? "RequestPanel" },
    "@/features/all/usePlaces": { usePlaces: () => options.places ?? ["activity"] },
    "@/features/bots/menus": { toggleHidden: (bot: { id: string }) => calls.push("hide " + bot.id) },
    "@/features/chat/TodoList": { TodoList: "TodoList", TodoSummaryLine: "TodoSummaryLine" },
    "@/features/chat/workers": {
      openWorker: (row: { id: string }) => calls.push("worker " + row.id), useChildWork: () => options.workers, WorkerMark: "WorkerMark",
    },
    "@/features/chat/useElapsedClock": { useElapsedClock: () => Date.now() },
    "@/features/home/useWorkAccess": { useWorkAccess: () => () => options.viewer === null ? undefined : { live: true, view: true, chat: true, createChat: true, viewChats: true, personId: "owner", ...options.viewer } },
    "@/state/hooks": {
      useBot: (id: string) => bots.find((bot) => (bot as { id: string }).id === id), useBots: () => bots, useChats: () => state.parts.chats,
      useCan: (_: string, action: string) => can.includes(action), useCanArrange: () => options.arrange ?? true, useMember: () => !!options.member,
      useReady: () => options.ready ?? true, useWatchedChat: () => options.view, usePart: (key: string) => state.parts[key], useSettings: () => ({ model: options.model }),
    },
    "@/state/link": {
      api: new Proxy({}, { get: (_, name) => async (...args: unknown[]) => { calls.push(String(name) + " " + JSON.stringify(args)); } }),
      attempt: (work: Promise<unknown>) => work,
    },
    "@/state/providerUsage": { useProviderUsage: () => ({ items: options.usage }) },
    "@/state/store": { useApp: (pick: (value: typeof state) => unknown) => pick(state), chatContext: (s: typeof state, chat?: { id: string }) => (chat ? s.contexts["main-b"] : undefined) },
    "@/ui": {
      BotAvatar: "BotAvatar", EmptyState: "EmptyState", Group: box("Group"), IconButton: "IconButton", IconTile: "IconTile", Label: "Label", Loading: "Loading",
      radius: {}, Row: "Row", Sheet: box("Sheet"), space: {}, T: "T", Tap: box("Tap"), TurningRing: "TurningRing", useTheme: () => ({ colors: {} }),
    },
    "./FaceHome": {
      openFace: (id: string) => calls.push("main " + id),
      useFaceState: () => ({ status: { label: "Free", tone: "free" }, pose: "idle", colors: { fill: "#fff", ink: "#000" } }),
    },
    "./tokens": { FACE_TOUCH: 44, useFaceType: () => ({ title: {} }), useFaceRoles: () => ({ accent: "#b0305a" }) },
  });
  const screen = await mount(el(FaceProfile, options.props));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const all = (type: string) => screen.root.root.findAllByType(type as never);
  const row = (title: string) => all("Row").find((node) => node.props.title === title);
  return {
    calls, alerts, tree, all, row,
    /** The computer sent a new live state. */
    sync: (live: object) => act(async () => { state.parts.live = { ...quiet, ...live } as never; screen.root.update(el(FaceProfile, { key: "again" })); }),
    labels: all("Label").map((node) => node.props.children),
    rows: all("Row").map((node) => node.props.title),
    texts: all("T").map((node) => [node.props.children].flat().join("")),
    press: async (title: string) => { await act(async () => row(title)!.props.onPress()); return calls.splice(0); },
  };
}

test("a quiet bot shows only its doors and what can be done with it", async (t) => {
  const page = await open(t);
  assert.deepEqual(page.labels, ["Manage"]);
  assert.deepEqual(page.rows, ["Main chat", "Orbit’s space", "Bot defaults", "Activity", "Pinned", "Make primary", "Duplicate", "Hide", "Delete bot"]);
  assert.ok(!page.texts.some((text) => /%|Unknown/.test(text)));
});

test("from Home it offers Main chat; from the chat it doesn't", async (t) => {
  const home = await open(t, { from: "home" });
  assert.deepEqual(await home.press("Main chat"), ["back", "main b"], "the profile closes before the chat opens");
  const chat = await open(t, { from: "chat" });
  assert.equal(chat.row("Main chat"), undefined);
  assert.ok(chat.row("Orbit’s space"));
});

test("in a chat's pane it uses the bot, chat and way out it is given, not the route", async (t) => {
  const closed: string[] = [];
  const chats = [mainOf("b", { title: "Main chat" }), { id: "side", botId: "b", title: "Book the ferry", time: 2 }];
  const pane = (chatId: string) => ({ bot: "a", from: "chat", chats, context: { current: 84_000, limit: 200_000 }, workers: [worker("1", "running")], props: { botId: "b", chatId, close: () => closed.push("closed") } });
  const page = await open(t, pane("main-b"));
  assert.ok(page.texts.includes("Orbit"), "the bot it was given, not the route's");
  assert.equal(page.row("Main chat"), undefined, "Main chat is already beside it");
  await act(async () => page.all("Sheet")[0].props.onClose());
  assert.equal(closed.splice(0).length, 1);
  assert.deepEqual(await page.press("Orbit’s space"), ['push {"pathname":"/bot/[id]","params":{"id":"b"}}'], "no router.back: that would leave the chat");
  assert.deepEqual(await page.press("Worker 1"), ["worker 1"]);
  await page.press("Delete bot");
  await act(async () => page.alerts[0].buttons[1].onPress!());
  assert.deepEqual(page.calls, ['deleteBot ["b"]']);
  assert.equal(closed.length, 3, "each way out closes the pane once");
  const side = await open(t, pane("side"));
  assert.ok(side.texts.includes("Book the ferry"), "the reading is the chat's beside it");
  assert.ok(side.row("Main chat"));
  await act(async () => side.all("Tap")[0].props.onPress());
  assert.deepEqual(side.calls, ['push {"pathname":"/chat/context","params":{"id":"side"}}']);
  const gone = await open(t, { props: { botId: "gone", close: () => closed.push("closed") } });
  await act(async () => gone.all("EmptyState")[0].props.onAction());
  assert.equal(closed.length, 4);
  assert.deepEqual(gone.calls, []);
});

test("each door opens its own place", async (t) => {
  const page = await open(t);
  assert.deepEqual(await page.press("Orbit’s space"), ["back", 'push {"pathname":"/bot/[id]","params":{"id":"b"}}']);
  assert.deepEqual(await page.press("Bot defaults"), ['push {"pathname":"/chat/model","params":{"scope":"bot","id":"b"}}']);
  assert.deepEqual(await page.press("Activity"), ["back", "push /work/activity"]);
  const edit = page.all("IconButton")[0];
  assert.equal(edit.props.label, "Edit Orbit");
  await act(async () => edit.props.onPress());
  assert.deepEqual(page.calls, ['push {"pathname":"/bot/[id]/edit","params":{"id":"b"}}']);
});

test("context shows the Main chat's own reading, and nothing when there is none", async (t) => {
  const page = await open(t, { context: { current: 84_000, limit: 200_000 } });
  assert.deepEqual(page.labels, ["Context", "Manage"]);
  assert.ok(page.texts.includes("42%"));
  assert.ok(page.texts.includes("84K of 200K used"), "what is held and the window it is held in");
  await act(async () => page.all("Tap")[0].props.onPress());
  assert.deepEqual(page.calls, ['push {"pathname":"/chat/context","params":{"id":"main-b"}}']);
  for (const options of [{ context: { current: 5, limit: 0 } }, { context: { current: 9, limit: 10 }, chats: [mainOf("b", { createdBy: "someone-else" })] }, { context: { current: 9, limit: 10 }, chats: [mainOf("b", { archived: true })] }, { context: { current: 9, limit: 10 }, viewer: null }])
    assert.deepEqual((await open(t, options)).labels, ["Manage"]);
});

test("plan usage says what is left and when it resets; an unknown reading is never zero", async (t) => {
  const page = await open(t, { usage: [
    { provider: "claude", plan: "Max", updatedAt: Date.now(), limits: [{ id: "w", label: "Weekly", primary: true, percentRemaining: 62, resetAt: Date.now() + 200 * HOUR }] },
    { provider: "codex", name: "Codex", limits: [{ id: "s", label: "Session", primary: true }] },
    { provider: "key", account: "api-key", limits: [{ id: "k", label: "Key", percentRemaining: 5 }] },
    { provider: "silent", limits: [{ id: "x", label: "Nothing known" }] },
  ] });
  assert.deepEqual(page.labels, ["Plan limits", "Manage"]);
  assert.ok(page.texts.includes("62% left"));
  assert.ok(page.texts.includes("Max · Weekly"));
  assert.ok(page.texts.some((text) => /^Resets \w+.* · Updated just now$/.test(text)), page.texts.join("|"));
  assert.ok(page.texts.includes("Unknown"));
  assert.ok(!page.texts.some((text) => /(^|\D)0%/.test(text)));
  const bars = page.tree.findAll((node) => node.type === ("View" as never) && typeof node.props.style?.width === "string");
  assert.deepEqual(bars.map((bar) => bar.props.style.width), ["62%"], "no bar for the unknown plan");
  assert.ok(!page.texts.includes("key") && !page.texts.includes("silent"));
  assert.ok((await open(t, { usage: [{ provider: "claude", limits: [{ id: "w", label: "Weekly", percentRemaining: 0 }] }] })).texts.includes("0% left"), "a real zero is still said");
});

test("todos follow the chat's own rule and stay compact", async (t) => {
  const todos = Array.from({ length: 8 }, (_, i) => ({ id: "t" + i, title: "Step " + i, status: i ? "pending" : "done" }));
  const page = await open(t, { running: { id: "r", status: "Working", todos } });
  assert.deepEqual(page.labels, ["Todos", "Manage"]);
  assert.equal(page.all("TodoList")[0].props.todos.length, 6);
  assert.deepEqual(await page.press("See all 8"), ['push {"pathname":"/chat/todos","params":{"id":"main-b"}}']);
  const carried = { messages: [], runs: {}, todos: todos.slice(0, 2) };
  assert.equal((await open(t, { view: carried })).all("TodoList")[0].props.todos.length, 2);
  assert.deepEqual((await open(t, { view: { ...carried, todos: todos.slice(0, 1) } })).labels, ["Manage"], "a finished list is not carried forward");
});

test("the bot's own provider comes first, with each window, and says when it gave no reading", async (t) => {
  const claude = { provider: "claude", plan: "Max", limits: [{ id: "w", label: "Weekly", percentRemaining: 50 }] };
  const codex = { provider: "codex", plan: "Pro", limits: [{ id: "s", label: "Session", percentRemaining: 41 }, { id: "w", label: "Weekly", percentRemaining: 80 }, { id: "m", label: "One model", model: "x", percentRemaining: 1 }] };
  const titles = (page: { texts: string[] }) => page.texts.filter((text) => / · (Weekly|Session|One model)$/.test(text));
  assert.deepEqual(titles(await open(t, { usage: [claude, codex], model: { model: "m", provider: "codex" } })), ["Pro · Session", "Pro · Weekly", "Max · Weekly"]);
  const silent = await open(t, { usage: [claude, { provider: "copilot", name: "Copilot", limits: [] }], model: { model: "m", provider: "copilot" } });
  assert.ok(silent.texts.indexOf("Copilot") < silent.texts.indexOf("Max · Weekly"));
  assert.ok(silent.texts.includes("Unknown"));
});

test("helpers at work say who, what, how it stands and the latest result, and open their history", async (t) => {
  const page = await open(t, {
    chats: [mainOf("b"), { id: "side", botId: "b", time: 2 }, mainOf("a")],
    workers: [
      worker("1", "running", { intent: "Check the links", latest: { id: "s", label: "Read 4 pages" } }),
      worker("2", "waiting", { chatId: "side", kind: "task", label: "Ship the site", workerBotId: "a", detail: "Needs approval" }),
      worker("3", "done"), worker("4", "running", { chatId: "main-a" }),
    ],
  });
  assert.deepEqual(page.labels, ["Helpers at work", "Manage"]);
  assert.equal(page.row("Worker 3"), undefined, "a finished one is not at work");
  assert.equal(page.row("Worker 4"), undefined, "another bot's helper is not this one's");
  assert.equal(page.row("Worker 1")!.props.subtitle, "Check the links\nRead 4 pages");
  assert.match(page.row("Worker 1")!.props.value, /^Running · \d+s$/);
  assert.equal(page.row("Glory")!.props.subtitle, "Ship the site\nNeeds approval");
  assert.match(page.row("Glory")!.props.value, /^Needs you/);
  assert.deepEqual(await page.press("Worker 1"), ["back", "worker 1"]);
  assert.deepEqual((await open(t, { workers: [worker("3", "done")] })).labels, ["Manage"]);
});

test("while it works, the current assignment comes first and opens that turn", async (t) => {
  const page = await open(t, {
    context: { current: 1, limit: 10 },
    chats: [mainOf("b", { title: "Main chat" }), { id: "group", botId: "a", botIds: ["a", "b"], title: "Group", time: 3 }, { id: "side", botId: "b", title: "Side", time: 2 }],
    live: { streams: { "main-b": false, group: false, side: true }, intents: { "main-b": "Reading the brief" }, speakers: { group: "a" } },
    runs: [{ id: "old", chatId: "main-b", status: "Completed", title: "Old" }, { id: "r1", chatId: "main-b", status: "Working", title: "Plan the trip" }],
  });
  assert.deepEqual(page.labels, ["Working on", "Context", "Manage"]);
  assert.equal(page.row("Plan the trip")!.props.subtitle, "Reading the brief");
  assert.equal(page.row("Group"), undefined, "another bot is speaking there");
  assert.deepEqual(await page.press("Plan the trip"), ['push {"pathname":"/chat/activity","params":{"chatId":"main-b","runId":"r1"}}']);
  assert.deepEqual(await page.press("Side"), ["back", "chat side"], "without its turn yet, the chat");
});

test("a waiting decision comes before everything, as the original request", async (t) => {
  const first = ask("r1"), second = ask("r2", { chatId: "side" });
  const page = await open(t, {
    chats: [mainOf("b", { title: "Main chat" }), { id: "side", botId: "b", title: "Book the ferry", time: 2 }],
    live: { streams: { "main-b": false }, requests: [ask("other", { botId: "a" }), first, second, ask("gone", { expiresAt: 1 })] },
  });
  assert.deepEqual(page.labels, ["Needs you", "Working on", "Manage"]);
  assert.equal(page.all("RequestPanel").length, 1);
  assert.equal(page.all("RequestPanel")[0].props.request, first, "the same request, not a copy");
  assert.ok(page.texts.includes("In Main chat"));
  assert.equal(page.row("Run r2")!.props.subtitle, "In Book the ferry");
  assert.deepEqual(await page.press("Run r2"), ['push {"pathname":"/chat/request","params":{"id":"r2","chatId":"side"}}']);
  for (const options of [{ viewer: { live: false } }, { viewer: { personId: "sam" }, member: true }])
    assert.equal((await open(t, { live: { requests: [first] }, ...options })).all("RequestPanel").length, 0, "only who may answer sees it");
});

test("answering in the profile answers the chat's own request once, and clears it there too", async (t) => {
  const chat = { ...mainOf("b", { title: "Main chat" }), messages: [] as { receipt?: boolean }[] };
  const task = { run: { id: "turn" } };
  const host = new Interactions({ events: new EventEmitter(), active: new Map([[chat.id, task]]), notify() {}, save() {}, state: { chats: [chat], settings: {} } } as never);
  t.after(() => host.cancel(chat.id));
  let continued = 0;
  const pending = host.permission(chat as never, task as never, { title: "Send the proof?", kind: "tool" }).then((answer: unknown) => { continued++; return answer; });
  const asked = host.snapshot()[0].id;
  const replies: unknown[][] = [];
  const { RequestPanel } = requestViews(async (...args) => { replies.push(args); return host.respond(...(args as [string, object])); });
  const page = await open(t, { chats: [chat], live: { requests: host.snapshot() }, panel: RequestPanel });
  assert.equal(page.labels[0], "Needs you");
  assert.equal(page.all("Button").length, 0, "nothing is approved from the glance itself");
  const respond = page.all("Tap").find((node) => node.findAll((one) => one.props.children === "Respond").length > 0)!;
  await act(async () => respond.props.onPress());
  await act(async () => {
    const body = page.all("ScrollView")[0].props;
    body.onLayout({ nativeEvent: { layout: { height: 400 } } });
    body.onContentSizeChange(320, 150);
  });
  const approve = page.all("Button").find((node) => /^(Allow|Approve)/.test(node.props.title))!;
  await act(async () => { approve.props.onPress(); approve.props.onPress(); });
  await pending;
  assert.equal(replies.length, 1, "a double tap answers once");
  assert.equal(replies[0][0], asked);
  assert.equal(continued, 1, "the turn goes on once");
  assert.equal(chat.messages.filter((message) => message.receipt).length, 1);
  assert.equal(host.snapshot().length, 0);
  await page.sync({ requests: host.snapshot() });
  assert.ok(!page.all("Label").some((node) => node.props.children === "Needs you"));
});

test("pin, primary, duplicate and hide go to the computer; delete asks first", async (t) => {
  const page = await open(t);
  await act(async () => page.row("Pinned")!.props.onToggle(true));
  assert.deepEqual(page.calls.splice(0), ['setBotFlags ["b",{"pinned":true}]']);
  assert.deepEqual(await page.press("Make primary"), ['makePrimary ["b"]']);
  assert.deepEqual(await page.press("Duplicate"), ['duplicateBot ["b"]']);
  assert.deepEqual(await page.press("Hide"), ["hide b"]);
  assert.deepEqual(await page.press("Delete bot"), [], "nothing is deleted before the answer");
  assert.equal(page.alerts[0].title, "Delete Orbit?");
  assert.equal(page.alerts[0].buttons[0].onPress, undefined);
  await act(async () => page.alerts[0].buttons[1].onPress!());
  assert.deepEqual(page.calls, ["back", 'deleteBot ["b"]']);
});

test("a role sees only what it may do", async (t) => {
  const viewer = await open(t, { can: [], arrange: false, member: true, places: [], viewer: { createChat: false } });
  assert.deepEqual(viewer.rows, ["Orbit’s space"]);
  assert.deepEqual(viewer.labels, []);
  assert.equal(viewer.all("IconButton").length, 0);
  const member = await open(t, { can: ["manage"], member: true });
  assert.ok(member.row("Pinned") && member.row("Hide") && member.row("Bot defaults"));
  for (const title of ["Make primary", "Duplicate", "Delete bot"]) assert.equal(member.row(title), undefined, title);
});

test("the primary bot can't be hidden or made primary, and the only bot can't be deleted", async (t) => {
  const page = await open(t, { bot: "a", bots: [glory] });
  assert.equal(page.row("Make primary"), undefined);
  assert.equal(page.row("Hide")!.props.disabled, true);
  assert.equal(page.row("Delete bot")!.props.disabled, true);
  const member = await open(t, { bot: "a", member: true });
  assert.equal(member.row("Hide")!.props.disabled, false, "a member's list is their own");
});

test("a bot that is gone says so once the computer has answered", async (t) => {
  assert.equal((await open(t, { bot: "gone" })).all("EmptyState")[0].props.title, "This bot is gone");
  assert.equal((await open(t, { bot: "gone", ready: false })).all("Loading").length, 1);
});
