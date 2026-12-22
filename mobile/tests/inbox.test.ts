import assert from "node:assert/strict";
import { test } from "node:test";
import { workAccess } from "../src/features/home/briefActivity";
import { inboxUpdates } from "../src/features/home/inbox";
import { scopeId } from "../src/state/unified";
import { phoneModule } from "./render-phone";

const viewer = { ...workAccess({}, true), main: true };
const second = (id: string) => scopeId("b", id);

const reply = { id: "reply", unread: true, title: "Visit", botId: "one", last: { role: "assistant", text: "Here is the map", time: 12 } };
const result = { id: "task", status: "done", title: "Notes", botId: "one", result: "Outline complete", updatedAt: 5, chatId: "task-chat", history: [{ to: "done", at: 5 }] };
const alert = { id: "alert", kind: "feed", botId: "one", status: "open", title: "Weather", body: "It may rain", proactiveRunId: "run", createdAt: 22 };

test("updates use final replies, real results and open alerts, without repeating pending work or the task thread", () => {
  const rows = inboxUpdates({
    chats: [reply, { ...reply, id: "asked" }, { ...reply, id: "active" }, { ...reply, id: "task-chat" },
      { ...reply, id: "interim", last: { ...reply.last, interim: true } }, { ...reply, id: "read", unread: false },
      { ...reply, id: "sent", last: { ...reply.last, role: "user" } }, { ...reply, id: "blank", last: { ...reply.last, text: "[SILENT]" } }],
    tasks: [result, { ...result, id: "missing", result: " " }, { ...result, id: "decision", status: "review" }],
    board: [alert, { ...alert, id: "seen", read: true }, { ...alert, id: "later", snoozedUntil: 90 }, { ...alert, id: "idea", kind: "idea" }],
    live: { active: ["active"], requests: [{ id: "q", kind: "question", chatId: "asked", time: 12 }] },
  }, () => viewer, "a", 30);
  assert.deepEqual(rows.map(row => [row.kind, row.title]), [["feed", "Weather"], ["chat", "Visit"], ["task", "Notes"]]);
  assert.equal(inboxUpdates({ chats: [reply], tasks: [result], board: [alert] }, () => undefined, "a", 30).length, 0);
  assert.equal(inboxUpdates({ chats: [reply], tasks: [result] }, () => ({ ...viewer, personId: "member", viewChats: false }), "a", 30).length, 0);
});

test("a pending chat card suppresses its own unread preview, not a later reply", () => {
  const action = { key: "vote", kind: "approval", at: 1, time: 10 };
  const updates = count => inboxUpdates({ chats: [{ ...reply, count, inboxActions: [action] }] }, () => viewer, "a", 30);
  assert.deepEqual(updates(2), []);
  assert.deepEqual(updates(3).map(row => row.id), [reply.id]);
});

test("only a current, answerable request takes precedence over today's unread reply", () => {
  const now = new Date(2026, 11, 12, 12).getTime();
  const chat = { ...reply, last: { ...reply.last, time: now } };
  const request = { id: "q", chatId: chat.id, kind: "question", time: now };
  const updates = changes => inboxUpdates({ chats: [chat], live: { requests: [{ ...request, ...changes }] } }, () => viewer, "a", now);
  for (const changes of [{ time: now - 8 * 86400000 }, { detached: true }, { choices: ["Got it"] }, { nodeJob: true }]) {
    assert.deepEqual(updates(changes).map(row => row.id), [chat.id]);
  }
  assert.deepEqual(updates({ choices: ["OK", "Change it"] }), []);
  assert.equal(chat.unread, true);
});

test("a large history, task edits and delegated jobs do not turn into new Inbox updates", () => {
  const today = new Date(2026, 10, 1).getTime();
  const now = new Date(2026, 10, 1, 23, 45).getTime();
  const fresh = { ...reply, last: { ...reply.last, time: today } };
  const history = Array.from({ length: 1200 }, (_, i) => ({ ...reply, id: `old-${i}`, time: now, last: { ...reply.last, time: today - i - 1 } }));
  const task = { ...result, updatedAt: now, history: [{ to: "done", at: now }] };
  const rows = inboxUpdates({
    chats: [...history, fresh, { ...fresh, id: "task-chat" }, { ...fresh, id: "read", unread: false },
      { ...fresh, id: "child" }, { ...fresh, id: "delegated" }, { ...fresh, id: "recent" }, { ...fresh, id: "routine", schedules: [{ routine: true }] }],
    tasks: [{ ...result, updatedAt: now }, { ...task, id: "seen", chatId: "read" }, { ...task, id: "child", chatId: "child", parentId: "epic" },
      { ...task, id: "delegated", chatId: "delegated", createdChatId: "parent" }, { ...task, id: "recent", chatId: "recent" }],
    board: [{ ...alert, createdAt: today - 1 }],
  }, () => viewer, "a", now);
  assert.deepEqual(rows.map(row => [row.kind, row.id]), [["task", "recent"], ["chat", "reply"]]);
});

test("a clear survives rehydration and a primary switch, but not a different viewer, host or new reply", () => {
  const key = (host: string, chat = reply, personId = "owner") => inboxUpdates({ chats: [chat] }, () => ({ ...viewer, personId }), host, 30)[0].key;
  const held = key("b");
  assert.equal(key("a", { ...reply, id: second(reply.id), hostId: "b" }), held);
  assert.notEqual(key("a"), held);
  assert.notEqual(key("b", reply, "member"), held);
  assert.notEqual(key("b", { ...reply, last: { ...reply.last, time: 13 } }), held);
  assert.ok(!held.includes(reply.id) && !held.includes(reply.title));
  const { readPrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  assert.deepEqual(readPrefs({ inboxCleared: [held, 12, "invalid", held] }).inboxCleared, [held]);
  assert.deepEqual(readPrefs({}).inboxCleared, []);
  const day = new Date().setHours(0, 0, 0, 0);
  assert.deepEqual(readPrefs({ inboxDismissed: { day, refs: [held, "invalid", 3, held] } }).inboxDismissed, { day, refs: [held] });
  assert.equal(readPrefs({ inboxDismissed: { day, refs: {} } }).inboxDismissed, undefined);
});

test("what the old Inbox saved is kept through a restart, and an old choice to open on it is ignored", async () => {
  const { readPrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  const day = new Date().setHours(0, 0, 0, 0);
  const held = "a".repeat(32);
  const saved = { inboxOrders: { unified: ["one", "two"] }, inboxCleared: [held], inboxDismissed: { day, refs: [held] } };
  const read = readPrefs({ ...saved, mainChat: "brief", startPromptSeen: false });
  for (const [key, value] of Object.entries(saved)) assert.deepEqual(read[key], value);
  assert.deepEqual(read, readPrefs(saved), "nothing reads the choice");
  assert.deepEqual(readPrefs(JSON.parse(JSON.stringify(read))), read);
});
