import assert from "node:assert/strict";
import { test } from "node:test";
import { workAccess } from "../src/features/home/briefActivity";
import { inboxRoster, inboxUpdates, progressText } from "../src/features/home/inbox";
import { scopeId } from "../src/state/unified";
import { phoneModule } from "./render-phone";

const viewer = { ...workAccess({}, true), main: true };
const second = (id: string) => scopeId("b", id);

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
const result = { id: "task", status: "done", title: "Notes", botId: "one", result: "Outline complete", updatedAt: 5, chatId: "task-chat" };
const alert = { id: "alert", kind: "feed", botId: "one", status: "open", title: "Weather", body: "It may rain", proactiveRunId: "run", createdAt: 22 };

test("updates use final replies, real results and open alerts, without repeating pending work or the task thread", () => {
  const rows = inboxUpdates({
    chats: [reply, { ...reply, id: "asked" }, { ...reply, id: "active" }, { ...reply, id: "task-chat" },
      { ...reply, id: "interim", last: { ...reply.last, interim: true } }, { ...reply, id: "read", unread: false },
      { ...reply, id: "sent", last: { ...reply.last, role: "user" } }, { ...reply, id: "blank", last: { ...reply.last, text: "[SILENT]" } }],
    tasks: [result, { ...result, id: "missing", result: " " }, { ...result, id: "decision", status: "review" }],
    board: [alert, { ...alert, id: "seen", read: true }, { ...alert, id: "later", snoozedUntil: 90 }, { ...alert, id: "idea", kind: "idea" }],
    live: { active: ["active"], requests: [{ chatId: "asked" }] },
  }, () => viewer, "a", 30);
  assert.deepEqual(rows.map(row => [row.kind, row.title]), [["feed", "Weather"], ["chat", "Visit"], ["task", "Notes"]]);
  assert.equal(inboxUpdates({ chats: [reply], tasks: [result], board: [alert] }, () => undefined, "a").length, 0);
  assert.equal(inboxUpdates({ chats: [reply], tasks: [result] }, () => ({ ...viewer, personId: "member", viewChats: false }), "a").length, 0);
});

test("a clear survives rehydration and a primary switch, but not a different viewer, host or new reply", () => {
  const key = (host: string, chat = reply, personId = "owner") => inboxUpdates({ chats: [chat] }, () => ({ ...viewer, personId }), host)[0].key;
  const held = key("b");
  assert.equal(key("a", { ...reply, id: second(reply.id), hostId: "b" }), held);
  assert.notEqual(key("a"), held);
  assert.notEqual(key("b", reply, "member"), held);
  assert.notEqual(key("b", { ...reply, last: { ...reply.last, time: 13 } }), held);
  assert.ok(!held.includes(reply.id) && !held.includes(reply.title));
  const { readPrefs } = phoneModule("../src/state/prefs", { "@/state/keep": {} });
  assert.deepEqual(readPrefs({ inboxCleared: [held, 12, "invalid", held] }).inboxCleared, [held]);
  assert.deepEqual(readPrefs({}).inboxCleared, []);
});

test("progress counts only completed steps of a current plan and never invents a total", () => {
  const run = { status: "Working", todos: [{ status: "done" }, { status: "in_progress", title: "Proofread" }, { status: "failed" }] };
  assert.equal(progressText(run), "1 of 3 done · Proofread");
  assert.equal(progressText({ ...run, status: "Completed" }), undefined);
  assert.equal(progressText({ status: "Working", stepCount: 3 }), "3 steps");
  assert.equal(progressText(undefined), undefined);
});
