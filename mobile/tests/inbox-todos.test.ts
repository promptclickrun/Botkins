// My to-dos on Inbox (inbox-todos-v1): which computer and person a list belongs to, the save and
// complete requests the phone sends, the words it shows, and that an old answer never lands.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import * as logic from "../src/features/home/inboxTodoLogic";
import {
  INBOX_TODOS,
  TITLE_MAX,
  accessOf,
  assignWords,
  completeRequest,
  createLatest,
  isTodoId,
  previewItems,
  remindAtOf,
  removedSharing,
  saveRequest,
  todoError,
  todoGate,
  tomorrowMorning,
  type TodoDraft,
} from "../src/features/home/inboxTodoLogic";
import type { InboxTodo, InboxTodoRequest, InboxTodoView } from "../src/link/types";

const meta = (patch: Record<string, unknown> = {}) => ({ serverId: "studio", name: "Studio", capabilities: [INBOX_TODOS], ...patch });
const gate = (patch: Partial<Parameters<typeof todoGate>[0]> = {}) =>
  todoGate({ target: "studio", online: true, meta: meta(), memberPairing: false, isolated: false, canView: true, ...patch });
const item = (patch: Partial<InboxTodo> = {}): InboxTodo => ({ id: "a".repeat(20), revision: 3, title: "Call the vet", done: false, sharedWith: [], remindAt: null, ...patch });
const draft = (patch: Partial<TodoDraft> = {}): TodoDraft => ({ id: "b".repeat(20), revision: 0, title: "Look into it", access: "private", shared: [], reminder: "keep", ...patch });
const NOW = new Date(2026, 11, 12, 15, 30).getTime();
const pip = { id: "pip", name: "Pip" };
const scout = { id: "scout", name: "Scout" };
const view: InboxTodoView = { items: [], bots: [pip, scout], assignment: "ready", reminders: true };

test("a list belongs to the Settings computer and the person on it", () => {
  const owner = gate();
  const member = gate({ meta: meta({ you: { kind: "member", memberId: "m_one", name: "Sam" } }), memberPairing: true });
  assert.equal(owner.kind, "ready");
  assert.equal(member.kind, "ready");
  assert.ok(owner.kind === "ready" && member.kind === "ready" && owner.key !== member.key, "owner and member never share a key");
  const other = gate({ target: "home", meta: meta({ serverId: "home" }) });
  assert.ok(other.kind === "ready" && owner.kind === "ready" && other.key !== owner.key, "another computer is another list");
});

test("nothing is sent to a computer that is away, old, someone else's meta or a role that may not", () => {
  assert.equal(gate({ online: false }).kind, "offline");
  assert.equal(gate({ target: null }).kind, "loading");
  assert.equal(gate({ meta: meta({ serverId: "home" }) }).kind, "loading", "the meta held is another computer's");
  assert.equal(gate({ meta: undefined }).kind, "loading");
  assert.equal(gate({ memberPairing: true }).kind, "loading", "a member's phone waits for who it is");
  const old = gate({ meta: meta({ capabilities: [] }) });
  assert.deepEqual(old, { kind: "update", name: "Studio", hostId: "studio" });
  assert.equal(gate({ isolated: true, meta: meta({ you: { kind: "member", memberId: "m", name: "x" } }) }).kind, "denied");
  assert.equal(gate({ canView: false }).kind, "denied");
});

test("a new to-do has an opaque id the computer takes, kept with revision 0 on every retry", () => {
  assert.ok(isTodoId("3b241101-e2bb-4255-8caf-4136c566a962"), "a UUID fits the computer's pattern");
  assert.ok(!isTodoId("short"));
  assert.ok(!isTodoId("has space in it here!"));
  const request = saveRequest(draft({ title: "  Look into it  " }), undefined, NOW, view);
  assert.deepEqual(request, { op: "save", id: "b".repeat(20), revision: 0, title: "Look into it", sharedWith: [], remindAt: null });
  assert.deepEqual(saveRequest(draft(), undefined, NOW, view), request, "a retry sends the same request");
});

test("titles are 1 to 120 characters", () => {
  assert.deepEqual(saveRequest(draft({ title: "   " }), undefined, NOW, view), { error: "Write a to-do first." });
  assert.ok("error" in saveRequest(draft({ title: "x".repeat(TITLE_MAX + 1) }), undefined, NOW, view));
  assert.ok(!("error" in saveRequest(draft({ title: "x".repeat(TITLE_MAX) }), undefined, NOW, view)));
});

test("sharing sends the computer's own bot ids once, and assigning is its own request", () => {
  const shared = saveRequest(draft({ access: "shared", shared: ["pip", "scout", "pip"] }), undefined, NOW, view);
  assert.ok(!("error" in shared) && shared.op === "save");
  assert.deepEqual(!("error" in shared) && shared.op === "save" && shared.sharedWith, ["pip", "scout"]);
  assert.deepEqual(saveRequest(draft({ access: "assign" }), undefined, NOW, view), { error: "Choose a bot to assign." });
  const assign = saveRequest(draft({ access: "assign", assignee: "pip", shared: ["scout"] }), undefined, NOW, view);
  assert.deepEqual(assign, { op: "save", id: "b".repeat(20), revision: 0, title: "Look into it", sharedWith: [], remindAt: null, assignTo: "pip" });
  const priv = saveRequest(draft({ access: "private", shared: ["pip"], assignee: "pip" }), undefined, NOW, view);
  assert.ok(!("error" in priv) && priv.op === "save" && priv.sharedWith.length === 0 && !("assignTo" in priv));
});

test("an assigned to-do keeps its title and bot; only its reminder changes", () => {
  const assigned = item({ taskId: "t1", assignedTo: "pip", remindAt: null });
  const request = saveRequest(draft({ id: assigned.id, revision: 3, title: "Another title", access: "shared", shared: ["scout"], reminder: "hour" }), assigned, NOW, view);
  assert.deepEqual(request, { op: "save", id: assigned.id, revision: 3, title: "Call the vet", sharedWith: [], remindAt: NOW + 3_600_000 });
});

test("reminder presets, and a reminder left alone when the computer has none", () => {
  const morning = new Date(tomorrowMorning(NOW));
  assert.deepEqual([morning.getDate(), morning.getHours(), morning.getMinutes()], [13, 9, 0]);
  assert.equal(remindAtOf("hour", undefined, NOW), NOW + 3_600_000);
  assert.equal(remindAtOf("none", item({ remindAt: NOW + 5 }), NOW), null);
  assert.equal(remindAtOf("keep", item({ remindAt: NOW - 5 }), NOW), NOW - 5, "an unchanged reminder is sent as it was");
  const off = saveRequest(draft({ reminder: "hour" }), item({ remindAt: 42 }), NOW, { ...view, reminders: false });
  assert.ok(!("error" in off) && off.op === "save" && off.remindAt === 42);
});

test("taking sharing away is found, so it can be confirmed", () => {
  const before = item({ sharedWith: ["pip", "scout"] });
  const after = saveRequest(draft({ access: "shared", shared: ["pip"] }), before, NOW, view);
  assert.ok(!("error" in after) && after.op === "save");
  assert.deepEqual(!("error" in after) && after.op === "save" && removedSharing(before, after), ["scout"]);
  const assign = saveRequest(draft({ access: "assign", assignee: "pip" }), before, NOW, view);
  assert.deepEqual(!("error" in assign) && assign.op === "save" && removedSharing(before, assign), ["pip", "scout"]);
  assert.deepEqual(removedSharing(undefined, { op: "save", id: "x", revision: 0, title: "t", sharedWith: [], remindAt: null }), []);
});

test("complete and reopen send the revision held", () => {
  assert.deepEqual(completeRequest(item(), true), { op: "complete", id: "a".repeat(20), revision: 3, done: true });
  assert.deepEqual(completeRequest(item({ done: true, revision: 4 }), false), { op: "complete", id: "a".repeat(20), revision: 4, done: false });
});

test("the access sign says who can see a to-do with the computer's names", () => {
  const bots = [{ id: "pip", name: "Pip" }, { id: "scout", name: "Scout" }];
  assert.deepEqual(accessOf(item(), bots), { kind: "private", label: "Private" });
  assert.deepEqual(accessOf(item({ sharedWith: ["pip", "gone"] }), bots), { kind: "shared", label: "Shared with Pip and a bot that isn't available" });
  assert.deepEqual(accessOf(item({ taskId: "t", assignedTo: "scout" }), bots), { kind: "assigned", label: "Assigned to Scout" });
});

test("assignment words follow what the computer allows", () => {
  assert.equal(assignWords("ready").button, "Assign task");
  assert.match(assignWords("ready").line, /task/);
  assert.equal(assignWords("proposal").allowed, false);
  assert.equal(assignWords("none").allowed, false);
});

test("errors show the computer's own known words, plain words otherwise, never a raw error", () => {
  const remote = (message: string) => Object.assign(new Error(message), { code: "remote" });
  const stale = todoError(remote("This to-do changed. Refresh your list and try again."));
  assert.equal(stale.stale, true);
  assert.match(stale.text, /changed/);
  assert.equal(todoError(remote("Choose available bots on this computer.")).text, "Choose available bots on this computer.");
  assert.equal(todoError(remote("Couldn’t save this to-do. Try again.")).text, "Couldn’t save this to-do. Try again.");
  assert.equal(todoError(remote("SQLITE_BUSY at /Users/someone/data.db")).text, "That didn't work. Try again.");
  assert.equal(todoError(new TypeError("undefined is not a function")).text, "That didn't work. Try again.");
  assert.match(todoError(Object.assign(new Error("socket hang up"), { code: "offline" })).text, /reach/);
});

test("only the newest answer for the same computer and person lands", () => {
  const latest = createLatest();
  const first = latest.start("A");
  const second = latest.start("A");
  assert.equal(first("A"), false, "an older answer is dropped");
  assert.equal(second("A"), true);
  const third = latest.start("A");
  assert.equal(third("B"), false, "an answer after a switch of computer or person is dropped");
});

test("the Inbox preview shows open to-dos first, at most three", () => {
  const items = [item({ id: "1".repeat(16), done: true }), item({ id: "2".repeat(16) }), item({ id: "3".repeat(16) }), item({ id: "4".repeat(16) }), item({ id: "5".repeat(16) })];
  assert.deepEqual(previewItems(items).map((row) => row.id[0]), ["2", "3", "4"]);
  assert.deepEqual(previewItems([items[0]]).map((row) => row.id[0]), ["1"]);
});

test("shared edits send only currently available bots and retain the original grants for confirmation", () => {
  const before = item({ sharedWith: [pip.id, scout.id], remindAt: NOW + 42 });
  const edit = { ...logic.draftOf(before, () => assert.fail()), title: "New title" };
  const partial = saveRequest(edit, before, NOW, { ...view, bots: [scout] });
  assert.ok(!("error" in partial));
  assert.deepEqual(partial.sharedWith, [scout.id]);
  assert.equal(partial.remindAt, before.remindAt);
  assert.equal(partial.title, edit.title);
  assert.deepEqual(removedSharing(before, partial), [pip.id]);
  assert.ok("error" in saveRequest(edit, before, NOW, { ...view, bots: [] }));
  assert.ok("error" in saveRequest({ ...edit, access: "assign", assignee: pip.id }, before, NOW, { ...view, bots: [scout] }));
});

type AlertChoice = { text: string; onPress?: () => void };
// Use the release compiler for the real fleet hook, not just the sheet. A host
// ID survives reconnects, but neither its link state nor its permissions do.
for (const unified of [false, true]) test(`New to-do follows a live ${unified ? "Unified peer" : "single computer"} across first sync and reconnect`, async t => {
  const id = "studio";
  const pairing = { serverId: id, name: "Studio" };
  const parts = { meta: meta() };
  const statuses = (state: string) => [{ id, state, included: true }];
  const useApp = create(() => ({
    pairing: unified ? { serverId: "home", name: "Home" } : pairing,
    pairings: [pairing], unified, settingsHostId: unified ? id : null,
    link: unified ? "online" : "connecting", synced: unified, unifiedHosts: statuses("connecting"),
    parts: unified ? { meta: meta({ serverId: "home" }) } : {},
  }));
  let peer = { pairing, parts: {}, synced: false, link: "connecting" };
  const requests: unknown[][] = [];
  const errors: string[] = [];
  const link = {
    hostView: (key: string) => { assert.equal(key, id); return { ...peer }; },
    pooledEntries: () => unified ? [peer] : [],
    callHost: async (...args: unknown[]) => { requests.push(args); return view; },
  };
  const modules = {
    "@/state/store": { useApp }, "@/state/link": link, "@/state/fleet": {}, "@/state/hooks": {}, "@/state/prefs": {},
    "@/state/useAppActive": { useAppActive: () => true }, "@/state/team": { can: () => true },
    "@/ui": { T: "T", Tap: "Tap", Sheet: "Sheet", Button: "Button", Field: "Field", IconButton: "IconButton", Segmented: "Segmented",
      useTheme: () => ({ colors: {} }), space: {}, useOnShow: () => true },
    "react-native": { Modal: "Modal", View: "View", StyleSheet: { hairlineWidth: 0.5 }, Alert: { alert: (_: string, message: string) => errors.push(message) } },
  };
  const fleet = phoneModule("../src/features/settings/useFleet", { ...modules, "./fleet": {} });
  const settings = phoneModule("../src/features/settings/SettingsGate", { ...modules, "@/ui/List": {}, "./directory": {} });
  const { InboxTodos } = phoneModule("../src/features/home/InboxTodos", {
    ...modules, "@/features/settings/SettingsGate": settings, "@/features/settings/useFleet": fleet,
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }), "expo-crypto": { randomUUID: () => "c".repeat(20) }, "./inboxTodoLogic": logic,
  });
  const consumed = { current: 0 };
  const screen = await mount(el(InboxTodos, { newItem: 0, consumed }));
  t.after(screen.unmount);
  const status = async (state: string) => act(async () => {
    peer = { pairing, parts, link: state, synced: true };
    useApp.setState({ link: unified ? "online" : state, synced: true, unifiedHosts: statuses(state), parts: { ...parts } });
  });
  const root = screen.root.root;
  if (unified) {
    await act(async () => screen.root.update(el(InboxTodos, { newItem: 1, consumed })));
    await act(async () => root.findByProps({ title: "Cancel" }).props.onPress());
    await status("online");
    assert.equal(root.findAllByType("Field").length, 0, "cancelling a pending tap prevents a delayed editor");
    peer = { pairing, parts: {}, synced: false, link: "connecting" };
    await act(async () => useApp.setState({ parts: {}, unifiedHosts: statuses("connecting") }));
    requests.length = 0;
    await act(async () => screen.root.update(el(InboxTodos, { newItem: 2, consumed })));
  }
  assert.deepEqual(requests, []);
  await status("online");
  if (!unified) await act(async () => screen.root.update(el(InboxTodos, { newItem: 1, consumed })));
  assert.deepEqual(errors, []);
  assert.equal(consumed.current, unified ? 2 : 1);
  const field = () => root.findByType("Field").props;
  const sheet = () => root.findByType("Sheet").props;
  await act(async () => field().onChangeText("Keep my draft"));
  await status("connecting");
  assert.equal(field().value, "Keep my draft");
  assert.equal(sheet().actionDisabled, true);
  await act(async () => field().onSubmitEditing());
  assert.ok(requests.every(([host, , r]) => host === id && (r as InboxTodoRequest).op === "list"));
  await status("online");
  assert.equal(field().value, "Keep my draft");
  await act(async () => sheet().onAction());
  assert.deepEqual(requests.filter(([, , r]) => (r as InboxTodoRequest).op === "save"), [[id, "inboxTodos", {
    op: "save", id: "c".repeat(20), revision: 0, title: "Keep my draft", sharedWith: [], remindAt: null,
  }]]);
  assert.equal(root.findAllByType("Field").length, 0);
});

function phoneSheet(callHost: (...args: unknown[]) => Promise<InboxTodoView>, alert = (_title: string, _message: string, _choices: AlertChoice[]) => {}) {
  const state = { target: "studio", active: true, link: "online", you: { kind: "owner" } as { kind: string; memberId?: string }, woken: [] as string[] };
  const useApp = Object.assign((read: (s: object) => unknown) => read({}), { getState: () => ({}) });
  const hostView = () => ({ parts: { meta: meta({ serverId: state.target, you: state.you }) }, link: state.link });
  const { InboxTodos } = phoneModule("../src/features/home/InboxTodos", {
    "react-native": { Modal: "Modal", View: "View", Alert: { alert }, StyleSheet: { hairlineWidth: 0.5 } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "expo-crypto": { randomUUID: () => "b".repeat(20) },
    "@/ui": { T: "T", Tap: "Tap", Sheet: "Sheet", Button: "Button", Field: "Field", IconButton: "IconButton", Segmented: "Segmented",
      useTheme: () => ({ colors: {} }), space: {}, useOnShow: () => true },
    "@/state/useAppActive": { useAppActive: () => state.active }, "@/state/store": { useApp }, "@/state/team": { can: () => true },
    "@/features/settings/SettingsGate": { settingsTarget: () => state.target, settingsOnline: () => state.link === "online" },
    "@/features/settings/useFleet": { useHostView: hostView }, "./inboxTodoLogic": logic,
    "@/state/link": { hostView, callHost, wakeShortcutHost: (id: string) => state.woken.push(id) },
  });
  return { InboxTodos, state };
}

test("phone sheet uses the chosen computer, keeps retries stable and never assigns on Return", async t => {
  const sent: unknown[][] = [];
  const { InboxTodos, state } = phoneSheet(async (...args) => {
    if ((args[2] as { op: string }).op === "save") {
      sent.push(args);
      if (sent.length === 1) throw new Error("lost reply");
    }
    return view;
  });
  const screen = await mount(el(InboxTodos, { newItem: 1 }));
  t.after(screen.unmount);
  const root = screen.root.root;
  const field = () => root.findByType("Field").props;
  await act(async () => field().onChangeText("One task"));
  await act(async () => root.findByType("Segmented").props.onChange("assign"));
  await act(async () => root.findByProps({ accessibilityLabel: "Pip" }).props.onPress());
  await act(async () => field().onSubmitEditing?.());
  assert.equal(sent.length, 0);
  await act(async () => root.findByType("Sheet").props.onAction());
  await act(async () => root.findByType("Sheet").props.onAction());
  assert.deepEqual(sent[0], ["studio", "inboxTodos", { op: "save", id: "b".repeat(20), revision: 0, title: "One task", sharedWith: [], remindAt: null, assignTo: "pip" }]);
  assert.deepEqual(sent[1], sent[0]);
  await act(async () => screen.root.update(el(InboxTodos, { newItem: 2 })));
  assert.equal(field().value, "");
  state.target = "other";
  await act(async () => screen.root.update(el(InboxTodos, { newItem: 2 })));
  assert.equal(root.findAllByType("Sheet").length, 0);
  const consumed = { current: 2 };
  await act(async () => screen.root.update(null));
  await act(async () => screen.root.update(el(InboxTodos, { newItem: 2, consumed })));
  assert.equal(screen.root.root.findAllByType("Sheet").length, 0, "reconnecting does not replay New");
  await act(async () => screen.root.update(el(InboxTodos, { newItem: 3, consumed })));
  assert.equal(consumed.current, 3);
  assert.equal(screen.root.root.findAllByType("Sheet").length, 1);
});

for (const scenario of ["partial", "reselect", "private"]) test(`phone sheet rechecks shared access after refresh: ${scenario}`, async t => {
  const original = item({ sharedWith: [pip.id, scout.id], remindAt: NOW + 60_000 });
  let bots = view.bots;
  const writes: InboxTodoRequest[] = [];
  const prompts: AlertChoice[][] = [];
  const { InboxTodos, state } = phoneSheet(async (_host, _method, input) => {
    const request = input as InboxTodoRequest;
    if (request.op !== "list") writes.push(request);
    return { ...view, items: [original], bots };
  }, (title, _message, actions) => {
    assert.equal(title, "Remove read access?");
    prompts.push(actions);
  });
  const screen = await mount(el(InboxTodos));
  t.after(screen.unmount);
  const root = screen.root.root;
  const sheet = () => root.findByType("Sheet").props;
  const field = () => root.findByType("Field").props;
  await act(async () => root.findAllByType("Tap").find(tap => tap.props.accessibilityLabel?.startsWith("Edit "))!.props.onPress());
  await act(async () => field().onChangeText("New title"));
  await act(async () => root.findAllByProps({ accessibilityRole: "radio" })[1].props.onPress()); // No reminder
  bots = scenario === "partial" ? [scout] : scenario === "reselect" ? [{ id: "other", name: "Other" }] : [];
  for (const active of [false, true]) {
    state.active = active;
    await act(async () => screen.root.update(el(InboxTodos)));
  }
  if (scenario !== "partial") {
    assert.equal(sheet().actionDisabled, true);
    await act(async () => field().onSubmitEditing?.());
    await act(async () => sheet().onAction());
    assert.equal(prompts.length, 0);
    assert.deepEqual(writes, []);
    assert.equal(root.findByType("Segmented").props.value, "shared");
    if (scenario === "private") await act(async () => root.findByType("Segmented").props.onChange("private"));
    else await act(async () => root.findByProps({ accessibilityLabel: "Other" }).props.onPress());
  }
  assert.ok(!sheet().actionDisabled);
  await act(async () => field().onSubmitEditing());
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0][0].text, "Cancel");
  await act(async () => prompts[0][0].onPress?.());
  assert.deepEqual(writes, []);
  assert.equal(field().value, "New title");
  await act(async () => sheet().onAction());
  assert.equal(prompts.length, 2);
  await act(async () => prompts[1][1].onPress!());
  assert.deepEqual(writes, [{ op: "save", id: original.id, revision: original.revision, title: "New title", remindAt: null,
    sharedWith: scenario === "partial" ? [scout.id] : scenario === "reselect" ? ["other"] : [] }]);
  assert.deepEqual(original.sharedWith, [pip.id, scout.id]);
});

// The list over a link that says "online" while calls fail (#1356). `fail` is what the next calls get.
async function todoList(t: TestContext, fail: (request: InboxTodoRequest) => string | undefined) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: InboxTodoRequest[] = [];
  const { InboxTodos, state } = phoneSheet(async (_host, _method, input) => {
    const request = input as InboxTodoRequest;
    sent.push(request);
    const code = fail(request);
    if (code) throw Object.assign(new Error("socket hang up"), { code });
    return { ...view, items: [item()] };
  });
  const screen = await mount(el(InboxTodos));
  t.after(screen.unmount);
  const root = screen.root.root;
  return {
    sent, state, root,
    rows: () => root.findAllByProps({ accessibilityRole: "checkbox" }).length,
    error: () => root.findAllByProps({ accessibilityRole: "alert" }).map((node) => node.props.children).join(),
    press: (find: Record<string, unknown>) => act(async () => root.findByProps(find).props.onPress()),
    change: (patch: Partial<typeof state> = {}) => act(async () => { Object.assign(state, patch); screen.root.update(el(InboxTodos)); }),
    /** Long enough for every retry, one at a time: each is scheduled when the one before has failed. */
    wait: async (seconds = 60) => { for (let i = 0; i < seconds; i++) await act(async () => t.mock.timers.tick(1000)); },
  };
}

for (const code of ["closed", "offline", "not-found"]) test(`a list call that fails once with "${code}" recovers with no error and no tap`, async t => {
  let failures = 1;
  const list = await todoList(t, () => failures-- > 0 ? code : undefined);
  assert.equal(list.error(), "", "a first failure is not shown");
  await list.wait();
  assert.equal(list.rows(), 1);
  assert.equal(list.error(), "");
  assert.deepEqual(list.sent, [{ op: "list" }, { op: "list" }]);
});

test("to-dos already loaded stay through a short failure, and a lasting one ends in the error and Refresh", async t => {
  let down = false;
  const list = await todoList(t, () => down ? "offline" : undefined);
  await list.change({ link: "connecting" });
  assert.equal(list.rows(), 1, "a blip of the link keeps the rows");
  assert.equal(list.root.findByProps({ accessibilityRole: "checkbox" }).props.disabled, true, "but nothing can be sent");
  down = true;
  list.sent.length = 0;
  await list.change({ link: "online" });
  assert.equal(list.error(), "");
  assert.equal(list.rows(), 1);
  await list.wait();
  assert.match(list.error(), /Can't reach your computer/);
  assert.equal(list.rows(), 1);
  assert.equal(list.sent.length, 1 + logic.LIST_RETRY_MS.length, "the retries are bounded");
  await list.press({ title: "Refresh" });
  assert.match(list.error(), /Can't reach your computer/);
  down = false;
  await list.press({ title: "Refresh" });
  assert.equal(list.error(), "");
});

test("a computer that goes offline between retries shows the error, and coming back clears it", async t => {
  let down = true;
  const list = await todoList(t, () => down ? "closed" : undefined);
  await list.change({ link: "offline" });
  assert.match(list.error(), /Can't reach your computer/);
  await list.press({ title: "Refresh" });
  assert.deepEqual(list.state.woken, ["studio"], "Refresh looks for the computer again");
  await list.wait();
  assert.equal(list.sent.length, 1, "nothing is sent while it is away");
  down = false;
  await list.change({ link: "online" });
  assert.equal(list.error(), "");
  assert.equal(list.rows(), 1);
});

for (const [name, patch, after] of [
  ["hidden or in the background", { active: false }, 0],
  ["offline", { link: "offline" }, 0],
  // The new list makes its own first call and its own retries. The old one adds none.
  ["on another computer", { target: "other" }, 1 + 3],
  ["another person", { you: { kind: "member", memberId: "m_one" } }, 1 + 3],
] as const) test(`no retry of the old list runs once the page is ${name}`, async t => {
  const list = await todoList(t, () => "closed");
  assert.equal(list.sent.length, 1);
  await list.change(patch);
  await list.wait();
  assert.equal(list.sent.length, 1 + after);
});

test("a failed write is sent once, also when the list was about to be retried", async t => {
  let down = false;
  const list = await todoList(t, () => down ? "offline" : undefined);
  down = true;
  await list.change({ active: false });
  await list.change({ active: true });
  list.sent.length = 0;
  await list.press({ accessibilityRole: "checkbox" });
  await list.wait();
  assert.deepEqual(list.sent, [completeRequest(item(), true)]);
  assert.match(list.error(), /Can't reach your computer/, "its error stays until the person acts");
  assert.equal(list.rows(), 1);
});

test("an answer from the computer is never retried, even when it is a refusal", async t => {
  const list = await todoList(t, () => "remote");
  await list.wait();
  assert.equal(list.sent.length, 1);
  assert.equal(list.error(), "That didn't work. Try again.");
});
