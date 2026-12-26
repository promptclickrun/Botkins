import assert from "node:assert/strict";
import test from "node:test";
import { chatUpdates, isTucked, needsPerson, panelUpdates, tucksUpdates, updateOf, updatesLabel } from "../src/shared/chatUpdates.ts";
import { buildAttention, elsewhere, waitingCount } from "../src/shared/faceAttention.ts";

const mine = { role: "user", text: "Ship it", time: 10 };
const reply = { role: "assistant", text: "On it. The task update says it passed.", time: 11, runId: "r" };
const fromBot = { role: "user", text: "Tests passed.\nDetails follow.", time: 20, from: { kind: "bot", botId: "a", name: "Alfie" } };
const result = { role: "assistant", text: "Review", time: 21, taskResult: { title: "Fix login", workerName: "Glory", result: "Merged.", status: "done", autoAccepted: true } };
const routine = { role: "assistant", text: "## Morning brief\nThree meetings.", time: 22, fromRoutine: { name: "Morning brief" } };
const flow = { role: "assistant", text: "Posted", time: 23, fromWorkflow: { workflowName: "Deploy" } };
const approval = { ...flow, time: 24, actionCard: { needsYou: true, state: "open", title: "Approve deploy" } };
const offer = { role: "assistant", text: "Want me to renew it?", time: 25, proactiveRunId: "p", alert: { offer: "Renew" } };

test("what counts as an update, and what never does", () => {
  assert.deepEqual([fromBot, result, routine, flow].map((m) => [updateOf(m).kind, updateOf(m).who, updateOf(m).title]),
    [["bot", "Alfie", "Tests passed."], ["task", "Glory", "Fix login"], ["routine", "Morning brief", "Morning brief"], ["flow", "Deploy", "Posted"]]);
  for (const own of [mine, reply, { role: "user", text: "hi", from: { kind: "guest", name: "Sam" } }, { role: "command", text: "Reloaded" }, { ...fromBot, interim: true }]) assert.equal(updateOf(own), null, own.text);
});

test("a saved routine or flow post stays in place, including a file-only message and a page", () => {
  const posts = [routine, { ...routine, text: "MEDIA:/work/agenda.pdf" }, { ...routine, text: "Agenda\nMEDIA:/work/agenda.html" }, flow];
  for (const message of posts) assert.equal(isTucked(message, 50), false, message.text);
  assert.equal(isTucked(result, 50), true);
  assert.equal(isTucked(fromBot, 50), true);
  const chat = [fromBot, result, ...posts, { ...mine, time: 24 }];
  for (const routines of [true, false]) {
    const { all, unseen } = chatUpdates(chat, 50, 0, { routines });
    assert.deepEqual(at(all), [51, 50]);
    assert.deepEqual(at(unseen), [51, 50]);
  }
});

test("anything that needs an answer or approval stays in the chat", () => {
  const form = { ...routine, a2uiSurfaces: [{ components: [{ id: "go", component: "Button" }] }] };
  for (const waiting of [approval, offer, form]) assert.deepEqual([needsPerson(waiting), isTucked(waiting, 5)], [true, false]);
  assert.equal(isTucked({ ...offer, alert: { offer: "Renew", chosen: "offer" } }, 5), true, "answered");
  assert.equal(isTucked({ ...approval, actionCard: { needsYou: true, state: "dismissed" } }, 5), true);
  assert.equal(isTucked(fromBot, 0), false, "what opened the chat stays in it");
});

test("a project's result cards are updates; one waiting on the person stays", () => {
  const card = { role: "assistant", time: 30, projectCard: { kind: "task", state: "done", title: "Ship login", botId: "g", summary: "Merged #12." } };
  assert.deepEqual(updateOf(card, (id) => (id === "g" ? "Glory" : undefined)), { kind: "task", who: "Glory", botId: "g", title: "Ship login", line: "Merged #12." });
  assert.equal(needsPerson({ ...card, projectCard: { ...card.projectCard, state: "review", needsYou: true } }), true);
  assert.equal(needsPerson({ ...result, taskResult: { ...result.taskResult, status: "blocked" } }), true);
});

test("which chats keep updates out: the person's, not a routine's log or two bots talking", () => {
  const two = [fromBot, reply];
  assert.equal(tucksUpdates({ main: true }, two, 0), true);
  assert.equal(tucksUpdates({}, two, 0), false, "nobody wrote here");
  assert.equal(tucksUpdates({}, [mine, fromBot], 0), true);
  assert.equal(tucksUpdates({}, [{ role: "user", text: "Review this", taskCardId: "t" }, { role: "user", text: "Done", taskResult: {} }, fromBot], 0), false, "what the computer wrote for the person");
  assert.equal(tucksUpdates({ main: true, schedules: [{ routine: true }] }, [mine], 0), false);
  assert.equal(tucksUpdates(undefined, [mine], 0), false);
});

test("none, one, many, and the pill's words", () => {
  assert.deepEqual(chatUpdates([mine, reply], 0, undefined).unseen, []);
  const one = chatUpdates([mine, reply, fromBot], 0, undefined);
  assert.deepEqual(updatesLabel(one.unseen, 0), { text: "1 update", spoken: "1 update from Alfie" });
  const many = chatUpdates([mine, fromBot, result, routine, approval], 0, undefined);
  assert.deepEqual(many.unseen.map((u) => u.index), [2, 1], "newest first, without the delivery or approval");
  assert.deepEqual(updatesLabel(many.unseen, 1), { text: "1 needs you · 2 updates", spoken: "1 needs you, 2 updates from Glory and Alfie" });
});

test("what was seen is one time, so a reload and a second device agree; old chats open with no pile", () => {
  const chat = [mine, fromBot, result, mine, routine];
  // Nothing saved: what came before the person last wrote is old.
  assert.deepEqual(chatUpdates([mine, fromBot, result, { ...mine, time: 30 }, { ...fromBot, time: 31 }], 0, undefined).unseen.length, 1);
  const first = chatUpdates(chat, 0, 0);
  assert.equal(first.unseen.length, 2);
  const after = chatUpdates(chat, 0, first.latest);
  assert.deepEqual([after.unseen.length, after.all.length], [0, 2], "seen, and still there to open");
  // One arrives while the panel is open.
  const next = chatUpdates([...chat, { ...fromBot, time: 40 }], 0, first.latest);
  assert.deepEqual([next.unseen.length, next.latest], [1, 40]);
  // A later page of a long chat has no first message to keep.
  assert.equal(chatUpdates([fromBot], 50, 0).all.length, 1);
});

test("the pill also counts what waits outside the chat: requests, questions, tasks, other threads and other bots", () => {
  const items = [{ group: "decision", title: "Publish?" }, { group: "decision", title: "Which photo?" }, { group: "failure", title: "Fix login", task: {} }, { group: "answer", title: "Island" }, { group: "update", title: "News" }];
  const count = waitingCount(items, [{ count: 2 }]);
  assert.deepEqual(count, { needs: 5, news: 2 });
  assert.deepEqual(updatesLabel([], count.needs, count.news), { text: "5 need you · 2 updates", spoken: "5 need you, 2 updates" });
  assert.equal(updatesLabel([], 1).text, "1 needs you");
  assert.equal(updatesLabel([], 0, 1).text, "1 update");
});

const at = (list) => list.map((one) => one.index);
const button = [{ surfaceId: "s", components: [{ id: "go", component: "Button" }] }];
const chosen = { ...offer, alert: { ...offer.alert, chosen: "later" } };

test("a message is in the chat or in the pill, never both", () => {
  const turnHere = (id) => id === "here";
  const alert = { role: "assistant", text: "Status", proactiveRunId: "p", time: 22 };
  const chat = [mine, routine, { ...alert, runId: "here" }, { ...alert, runId: "gone" }, { ...alert, a2uiSurfaces: button }, offer, approval, chosen,
    { role: "assistant", time: 30, runId: "here", projectCard: { kind: "task", state: "done", title: "Ship login" } }, { ...fromBot, runId: "here" }];
  const { all } = chatUpdates(chat, 0, 0, { turnHere });
  // A turn this app doesn't hold, an answered alert, and notices only filed under a turn.
  assert.deepEqual(at(all), [9, 8, 7, 3]);
  assert.deepEqual(chat.flatMap((message, index) => (isTucked(message, index, turnHere) ? index : [])), at(all).toReversed(), "what the chat leaves out is what the pill has");
});

test("an alert is in the chat until it is answered, and then it is not news", () => {
  assert.deepEqual(chatUpdates([mine, offer], 0, 0).all, []);
  const after = chatUpdates([mine, chosen, fromBot], 0, 0);
  assert.deepEqual([at(after.all), at(after.unseen)], [[2, 1], [2]]);
  assert.deepEqual(at(panelUpdates(after.all, after.since).earlier), [1], "still there to read");
  assert.deepEqual(chatUpdates([mine, { ...approval, actionCard: { ...approval.actionCard, state: "dispatched" } }], 0, 0).unseen, [], "an approval too");
});

test("a routine's card posted in a chat is counted once, on two computers, and its other news follows Routines", () => {
  const now = Date.now();
  const action = { key: "vote", kind: "form", time: now, optional: true };
  const bots = [{ id: "a", hostId: "one" }, { id: "b", hostId: "two" }];
  const chats = bots.flatMap(({ id: botId, hostId }) => {
    const own = { botId, hostId, time: now };
    const flow = (id, deliver, actions = [action]) => ({ ...own, id: id + botId, title: "Morning brief", schedules: [{ routine: true, ...(deliver && { deliver }) }], inboxActions: actions });
    return [{ ...own, id: "main-" + botId, title: "Main", main: true, inboxActions: [action] }, flow("posts-", { to: "chat" }), flow("keeps-"),
      flow("app-", { to: "chat" }, [{ key: "gmail", kind: "connection", time: now }])];
  });
  const board = bots.map(({ id: botId, hostId }) => ({ id: "feed-" + botId, botId, hostId, kind: "feed", status: "open", read: false, title: "News", createdAt: now, ...(botId === "b" && { source: "Morning brief" }) }));
  const access = (_, { hostId }) => ({ hostId, live: true, personId: "owner", chat: true, work: true, useSpace: true, useWorkflow: true, review: true });
  const { attentionFor } = buildAttention({ bots, chats, board }, access, now);
  for (const [id, off] of [["a", 1], ["b", 0]]) {
    const items = elsewhere(attentionFor(id), "main-" + id);
    assert.deepEqual(items.map((item) => item.itemId === "feed-" + id ? "feed" : item.chatId).toSorted(), ["app-" + id, "feed", "keeps-" + id], "not the original of the card Main shows");
    assert.deepEqual(waitingCount(items, []), { needs: 1, news: 2 });
    assert.deepEqual(waitingCount(items, [], false), { needs: 1, news: off }, "an app to reconnect still counts");
  }
});
