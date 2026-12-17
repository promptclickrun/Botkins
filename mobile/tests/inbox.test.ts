import assert from "node:assert/strict";
import { test } from "node:test";
import { workAccess } from "../src/features/home/briefActivity";
import { inboxPinLayout, inboxRoster, inboxUpdates, progressText } from "../src/features/home/inbox";
import { scopeId } from "../src/state/unified";
import { phoneModule } from "./render-phone";

const viewer = { ...workAccess({}, true), main: true };
const second = (id: string) => scopeId("b", id);

test("Inbox centers small teams and snaps to a full last group when the row overflows", () => {
  for (const [width, count, visible] of [[400, 2, 2], [400, 3, 3], [360, 4, 3], [360, 7, 3], [280, 7, 2], [768, 7, 7]]) {
    const { inset, cell, steps } = inboxPinLayout(width, count);
    assert.ok(cell >= 96);
    assert.equal(steps, count - visible);
    assert.equal(2 * inset + count * cell - width, steps * cell);
    if (steps) assert.ok(inset > 0 && inset < cell / 2);
  }
});

test("Inbox uses only accessible pins across computers, or the first permitted bot on each live computer", () => {
  const bots = [
    { id: "hidden", hidden: true, pinned: true }, { id: "private", pinned: true },
    { id: "one" }, { id: "two" }, { id: second("one"), hostId: "b" }, { id: second("two"), hostId: "b" },
  ];
  const access = (id: string) => id === "private" ? { ...viewer, chat: false } : viewer;
  const roster = (items, get = access, chats = []) => inboxRoster(items, chats, get, "a").roster.map(entry => entry.bot.id);
  assert.deepEqual(roster(bots), ["one", second("one")]);
  assert.deepEqual(roster(bots, id => id === second("one") || id === second("two") ? { ...viewer, live: false } : access(id)), ["one"]);
  const pinned = bots.map(bot => bot.id === "two" ? { ...bot, pinned: true } : bot);
  assert.deepEqual(roster(pinned), ["two"]);
  const limited = () => ({ ...viewer, createChat: false, personId: "member" });
  assert.deepEqual(roster(pinned, limited, [{ id: "chat", botId: "two", main: true }]), []);
  assert.deepEqual(roster(pinned, limited, [{ id: "chat", botId: "two", main: true, createdBy: "member" }]), ["two"]);
  assert.deepEqual(roster(bots, () => ({ ...viewer, main: false })), []);
});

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

test("progress counts only completed steps of a current plan and never invents a total", () => {
  const run = { status: "Working", todos: [{ status: "done" }, { status: "in_progress", title: "Proofread" }, { status: "failed" }] };
  assert.equal(progressText(run), "1 of 3 done · Proofread");
  assert.equal(progressText({ ...run, status: "Completed" }), undefined);
  assert.equal(progressText({ status: "Working", stepCount: 3 }), "3 steps");
  assert.equal(progressText(undefined), undefined);
});
