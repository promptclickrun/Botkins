import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { authorize, defaultTeam } from "../desktop/link/team.mjs";
import { recordActivity } from "../desktop/activity.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { REMOTE_METHODS, remoteArgs } from "../desktop/link/methods.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { remoteWindow } from "../desktop/remote-window.mjs";
import { routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { LinkHost } from "../desktop/link/index.mjs";
import { LinkClient, pair } from "../desktop/remote/link-client.mjs";

function setup(t, storage = "sqlite") {
  const dir = tempDir(t);
  const team = defaultTeam();
  team.roles.push({ id: "role", bots: ["pip"], perms: { agents: ["view", "chat"], chats: ["view"] } });
  team.groups.push({ id: "group", roleId: "role" });
  team.members.push({ id: "m_one", groupId: "group" });
  const open = () => new Workspace(dir, async () => ({}), () => {}, { team: () => team, storage });
  let ws = open();
  t.after(() => ws.close());
  return { ws, team, restart() { ws.close(); return ws = open(); } };
}
const draft = (patch) => ({ op: "save", id: randomUUID(), revision: 0, title: "Private draft", sharedWith: [], remindAt: null, ...patch });
const list = { op: "list" };
const complete = ({ id, revision }, done) => ({ op: "complete", id, revision, done });

for (const storage of ["sqlite", "json"]) test(`personal capture survives ${storage} restart, not in state, snapshots, tasks or another person's list`, (t) => {
  const f = setup(t, storage);
  const input = draft();
  assert.ok(f.ws.inboxTodos, "workspace keeps Inbox to-dos separately");
  const [item] = f.ws.inboxTodos.call(input).items;
  assert.deepEqual(item, { id: input.id, title: input.title, sharedWith: [], remindAt: null, revision: 1, done: false });
  const ws = f.restart();
  assert.deepEqual(ws.inboxTodos.call(list).items, [item]);
  assert.deepEqual(ws.inboxTodos.call(list, "m_one").items, []);
  assert.equal(ws.tasks.all.length, 0);
  assert.ok(!JSON.stringify(ws.state).includes(input.title));
  assert.ok(!JSON.stringify(ws.snapshot()).includes(input.title));
  assert.throws(() => ws.inboxTodos.call(complete(item, true), "m_one"));
  const [done] = ws.inboxTodos.call(complete(item, true)).items;
  assert.equal(done.done, true);
  assert.throws(() => ws.inboxTodos.call({ ...input, revision: 1, title: "Stale" }), /changed/);
  assert.equal(ws.inboxTodos.call(complete(done, false)).items[0].done, false);
});

test("only explicit assignment creates a task, once across retries, edits, completion, removal and restart", t => {
  const f = setup(t);
  const save = draft({ sharedWith: ["pip", "scout"] });
  const [row] = f.ws.inboxTodos.call(save).items;
  assert.equal(f.ws.tasks.all.length, 0);
  const assign = { ...save, revision: row.revision, sharedWith: [], assignTo: "patch" };
  let observed;
  f.ws.events.on("task.created", () => { observed = f.ws.inboxTodos.call(list).items[0].taskId; });
  const [assigned] = f.ws.inboxTodos.call(assign).items;
  assert.ok(assigned.taskId);
  assert.equal(observed, assigned.taskId);
  const ws = f.restart();
  assert.deepEqual(ws.inboxTodos.call(assign).items, [assigned]);
  const { assignTo: _, ...notAnAssignment } = assign;
  assert.throws(() => ws.inboxTodos.call(notAnAssignment), /changed/);
  const task = ws.tasks.get(assigned.taskId);
  assert.deepEqual([task.status, task.title, task.botId, task.review], ["ready", save.title, "patch", "person"]);
  assert.throws(() => ws.inboxTodos.call({ ...assign, revision: assigned.revision, assignTo: "scout" }));
  const [done] = ws.inboxTodos.call(complete(assigned, true)).items;
  assert.equal(task.status, "ready");
  assert.equal(ws.tasks.all.length, 1);
  ws.tasks.remove(task.id);
  assert.throws(() => ws.inboxTodos.call({ ...assign, revision: done.revision }));
  assert.equal(ws.tasks.all.length, 0);
});

test("a failed save cannot leave a dispatchable task, publish an event, or complete an item", t => {
  const { ws } = setup(t);
  const request = draft({ assignTo: "pip" });
  let events = 0;
  ws.events.on("task.created", () => events++);
  const fail = () => { throw new Error("disk failure with internal details"); };
  const write = ws.writer.save;
  ws.writer.save = fail;
  try {
    assert.throws(() => ws.inboxTodos.call(request), /Couldn’t save/);
    assert.equal(events, 0);
    assert.equal(ws.tasks.all.length, 0);
    assert.deepEqual(ws.inboxTodos.call(list).items, []);
  } finally { ws.writer.save = write; }
  const [item] = ws.inboxTodos.call(request).items;
  ws.writer.save = fail;
  try { assert.throws(() => ws.inboxTodos.call(complete(item, true)), /Couldn’t save/); }
  finally { ws.writer.save = write; }
  assert.deepEqual(ws.inboxTodos.call(list).items, [item]);
  assert.equal(events, 1);
});

test("a shared title is read-only in the selected bot's live one-to-one turn, checked again on each read", async t => {
  const { ws, team } = setup(t);
  ws.inboxTodos.call(draft());
  const shared = draft({ title: "Read only", sharedWith: ["pip", "scout"] });
  ws.inboxTodos.call(shared);
  ws.inboxTodos.call(draft({ title: "Another person's", sharedWith: ["pip"] }), "m_one");
  const turn = (botId, memberId) => {
    const chat = ws.chat(ws.createChat(botId, undefined, undefined, memberId));
    const run = { id: randomUUID(), chatId: chat.id, status: "Working", steps: [] };
    const task = { run, ...(memberId && { author: { memberId } }) };
    ws.active.set(chat.id, task);
    t.after(() => ws.active.delete(chat.id));
    const tool = () => ws.sessionTools(ws.bot(botId), chat, run, task).find(tool => tool.name === "shared_todos");
    const held = tool();
    return { run, chat, tool, read: async () => JSON.parse(await held.handler({})).items };
  };
  const selected = turn("pip");
  assert.ok(selected.tool());
  assert.equal(ws.toolCatalogByName.get("shared_todos")?.family, "board");
  const allowed = [{ title: shared.title, done: false }];
  assert.deepEqual(await selected.read(), allowed);
  assert.deepEqual(await turn("scout").read(), allowed);
  assert.deepEqual(await turn("patch").read(), []);
  const member = turn("pip", "m_one");
  assert.deepEqual(await member.read(), [{ title: "Another person's", done: false }]);
  team.roles.at(-1).bots = [];
  await assert.rejects(member.read);
  selected.run.scheduleId = 0;
  assert.equal(selected.tool(), undefined);
  await assert.rejects(selected.read);
  delete selected.run.scheduleId;
  ws.peopleOf = () => undefined; // A split workspace lost the current team cut.
  await assert.rejects(selected.read);
  ws.peopleOf = null;
  team.chats = { [selected.chat.id]: ["m_one"] };
  await assert.rejects(selected.read);
  team.chats = {};
  ws.setBotToolPolicy("pip", "shared_todos", "off", { scope: "tool" });
  assert.equal(selected.tool(), undefined);
  await assert.rejects(selected.read);
  ws.setBotToolPolicy("pip", "shared_todos", null, { scope: "tool" });
  ws.inboxTodos.call({ ...shared, revision: 1, sharedWith: [] });
  assert.deepEqual(await selected.read(), []);
  assert.equal(ws.tasks.all.length, 0);
});

test("activity records the read, never its titles", () => {
  const run = {};
  const log = (type, data) => recordActivity(run, { type: "tool." + type, data: { toolCallId: "t", toolName: "botkins_shared_todos", ...data } }, () => {});
  log("execution_start", { arguments: {} });
  log("execution_partial_result", { partialOutput: "Private title" });
  log("execution_complete", { result: { content: "Private title" }, success: true });
  assert.equal(run.steps[0].status, "Done");
  assert.ok(!JSON.stringify(run).includes("Private title"));
  for (const name of ["shared_todos", "botkins-shared_todos", "mcp__botkins__shared_todos"]) {
    const emit = (type, toolCallId, toolName, extra) => recordActivity(run,
      { type: "tool.execution_" + type, data: { toolCallId, toolName, ...extra } }, () => {});
    emit("start", name + "outer", "execute", { arguments: {} });
    emit("start", name, name, { arguments: {}, via: "execute" });
    emit("complete", name, name, { result: { content: "Private title" }, success: true });
    emit("complete", name + "outer", "execute", { result: { content: "Private title" }, success: true });
    assert.ok(!JSON.stringify(run).includes("Private title"));
  }
});

test("reminders use the existing owner channel without a title or ID, ignore completed rows and fire once", t => {
  const f = setup(t);
  const time = Date.now() + 60_000;
  const [first] = f.ws.inboxTodos.call(draft({ remindAt: time })).items;
  const [second] = f.ws.inboxTodos.call(draft({ remindAt: time })).items;
  f.ws.inboxTodos.call(complete(second, true));
  const ws = f.restart();
  ws.state.settings.notifications = { reminders: false };
  assert.deepEqual(ws.reminders.tick(time), []);
  ws.state.settings.notifications.reminders = true;
  assert.deepEqual(ws.reminders.tick(time - 1), []);
  const sent = ws.reminders.tick(time);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ownerOnly, true);
  assert.ok(!JSON.stringify(sent).includes(first.title) && !JSON.stringify(sent).includes(first.id));
  assert.deepEqual(f.restart().reminders.tick(time + 20 * 86400_000), []);
});

for (const restartBeforeRetry of [false, true]) test(`a failed SQLite reminder tick stays private and retries once ${restartBeforeRetry ? "after restart" : "on the next tick"}`, t => {
  const f = setup(t);
  let { ws } = f;
  assert.equal(ws.writer, ws.sqlite);
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const due = tomorrow.setHours(12, 0, 0, 0);
  const drafts = [draft({ remindAt: due }), draft({ remindAt: due })];
  for (const input of drafts) ws.inboxTodos.call(input);
  const events = [];
  const record = reminder => events.push(reminder);
  ws.events.on("reminder", record);
  ws.state.settings.notifications = { reminders: true, quietHours: { enabled: true, from: "11:00", to: "12:01" } };
  assert.deepEqual(ws.reminders.tick(due), []);

  const now = due + 60_000;
  const save = ws.writer.save;
  let duringSave;
  ws.writer.save = () => {
    duringSave = ws.snapshot().reminders;
    throw new Error("write failed");
  };
  try { assert.throws(() => ws.reminders.tick(now), /write failed/); }
  finally { ws.writer.save = save; }
  assert.deepEqual(events, []);
  assert.deepEqual(ws.reminders.recent(now), [], "Link must not see an unsaved reminder");
  assert.deepEqual(duringSave, [], "no publication during the write");
  if (restartBeforeRetry) {
    ws.save(); // An unrelated save must not persist the failed attempt as sent.
    ws = f.restart();
    ws.events.on("reminder", record);
  }
  const delivered = ws.reminders.tick(now + 30_000);
  assert.equal(delivered.length, 1, "group both due rows");
  assert.equal(delivered[0].ownerOnly, true);
  assert.equal(delivered[0].person, "owner");
  for (const input of drafts) assert.ok(!JSON.stringify(delivered).includes(input.id) && !JSON.stringify(delivered).includes(input.title));
  assert.deepEqual(ws.reminders.recent(now + 30_000), delivered);
  assert.deepEqual(ws.reminders.tick(now + 60_000), []);
  assert.deepEqual(events, delivered);
  assert.deepEqual(f.restart().reminders.tick(now + 90_000), []);
});

test("a failed mixed tick retains previous deliveries and spends no reminder quota", t => {
  const { ws } = setup(t);
  const due = Date.now() + 60_000;
  const chatId = ws.createChat("pip");
  const question = id => ({ id, kind: "question", chatId, time: due - 3600_000 });
  const requests = [question("first")];
  ws.interactions.snapshot = () => requests;
  const previous = ws.reminders.tick(due - 1);
  assert.equal(previous.length, 1);
  ws.inboxTodos.call(draft({ remindAt: due }));
  requests.push(question("second"));
  const save = ws.writer.save;
  ws.writer.save = () => { throw new Error("write failed"); };
  try { assert.throws(() => ws.reminders.tick(due), /write failed/); }
  finally { ws.writer.save = save; }
  assert.equal(ws.reminders.state.owner.count, 1);
  assert.deepEqual(ws.reminders.recent(due), previous);
  const retry = ws.reminders.tick(due + 1);
  assert.deepEqual(retry.map(item => item.key), ["inbox:" + (due + 1), "request:second"]);
  assert.equal(ws.reminders.state.owner.count, 2);
  assert.deepEqual(ws.reminders.recent(due + 1), [...previous, ...retry]);
});

test("Link authenticates the person, not a request field, with no private state part", async t => {
  const { ws, team } = setup(t);
  const method = "inboxTodos";
  assert.ok(REMOTE_METHODS.has(method));
  assert.ok(linkCapabilities().includes("inbox-todos-v1"));
  assert.ok(!linkCapabilities(new Set([...REMOTE_METHODS].filter(m => m !== method))).includes("inbox-todos-v1"));
  const owner = { kind: "owner" };
  const member = { kind: "member", memberId: "m_one" };
  assert.equal(authorize(member, team, method, [list]), "");
  for (const env of [{ gadget: true }, { browser: true }]) assert.ok(authorize(owner, team, method, [list], env));
  const call = deviceCall({ workspace: ws, handlers: { inboxTodos: (...args) => ws.inboxTodos.call(...args) }, folders: {} });
  const request = draft({ sharedWith: ["pip"] });
  assert.deepEqual(remoteArgs(method, [request]), [request]);
  assert.throws(() => remoteArgs(method, [request, "owner"]));
  for (const invalid of [{ ...list, person: "owner" }, draft({ title: " " }), draft({ assignTo: "pip", sharedWith: ["pip"] }),
    draft({ sharedWith: "pip" }), draft({ status: "ready" }), draft({ taskId: "other" }), { op: "complete", done: 1, id: request.id, revision: 1 }]) {
    assert.throws(() => remoteArgs(method, [invalid]));
    assert.throws(() => ws.inboxTodos.call(invalid));
  }
  const memberView = await call(method, [request], { principal: member });
  assert.deepEqual(memberView.bots.map(bot => bot.id), ["pip"]);
  assert.equal(memberView.assignment, "none");
  assert.equal(memberView.reminders, false);
  assert.deepEqual((await call(method, [list], { principal: owner })).items, []);
  assert.ok(!JSON.stringify(baseParts(ws.snapshot(), {})).includes(request.title));
  for (const context of [{}, { principal: { kind: "member" } }, { principal: owner, gadget: true }, { principal: owner, browser: true }]) {
    await assert.rejects(call(method, [list], context));
  }
  for (const input of [draft({ assignTo: "pip" }), draft({ sharedWith: ["scout"] }), draft({ remindAt: Date.now() + 60_000 })]) {
    await assert.rejects(call(method, [input], { principal: member }));
  }
  team.members = [];
  await assert.rejects(call(method, [list], { principal: member }));
  assert.equal(ws.tasks.all.length, 0);
});

test("private desktop IPC binds to exactly one live host, never scans a title or falls back", async () => {
  const sent = [];
  const bound = { name: "Remote", capabilities: ["inbox-todos-v1"], still: () => true, call: (name, args) => sent.push(args) };
  const remote = { selection: 2, isUnified: () => true, inUse: () => null, bindHost: id => { assert.equal(id, "selected"); return bound; } };
  const api = remoteWindow({ remote, host: {}, local: () => assert.fail("local fallback") });
  const input = draft({ title: "elsewhere~bot~text" });
  const guard = { hostId: "selected", selection: 2 };
  const invoke = () => api.call("inboxTodos", [input, guard], "selected");
  assert.equal((await invoke()).handled, true);
  assert.deepEqual(sent, [[input]]);
  assert.equal(routeUnifiedCall("inboxTodos", [input], { settingsHost: "elsewhere" }).kind, "unavailable");
  await assert.rejects(api.call("inboxTodos", [input, guard], "elsewhere"));
  remote.selection++;
  await assert.rejects(invoke());
  remote.selection--;
  bound.capabilities = [];
  await assert.rejects(invoke(), /Update/);
  assert.equal(sent.length, 1);
});

test("a paired phone captures through sealed Link and the desktop sees the same row", async t => {
  const { ws } = setup(t);
  const logs = [];
  const host = new LinkHost({ dir: tempDir(t), port: 0, relay: false, log: line => logs.push(line), backend: {
    info: () => ({ app: "botkins" }), capabilities: linkCapabilities(),
    snapshot: () => ws.snapshot(), subscribe: () => () => {},
    call: deviceCall({ workspace: ws, handlers: { inboxTodos: (...args) => ws.inboxTodos.call(...args) }, folders: {} }),
  } });
  t.after(() => host.stop());
  await host.setEnabled(true);
  const device = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Phone", platform: "ios" });
  const client = new LinkClient(device, { fetch });
  t.after(() => client.stop());
  const input = draft();
  const result = await client.call("inboxTodos", input);
  assert.deepEqual(result, ws.inboxTodos.call(list));
  assert.equal(result.items[0].title, input.title);
  await assert.rejects(client.call("inboxTodos", { ...input, person: "owner" }));
  assert.ok(!logs.join(" ").includes(input.title));
  const [updated] = ws.inboxTodos.call(complete(result.items[0], true)).items;
  assert.deepEqual((await client.call("inboxTodos", list)).items, [updated]);
});
