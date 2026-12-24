import assert from "node:assert/strict";
import test from "node:test";
import { chatUpdates, isTucked, needsPerson, tucksUpdates, updateOf, updatesLabel, waitingHere } from "../src/shared/chatUpdates.ts";
import { waitingCount } from "../src/shared/faceAttention.ts";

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
  assert.deepEqual(updatesLabel(one.unseen, one.waiting.length), { text: "1 update", spoken: "1 update from Alfie" });
  const many = chatUpdates([mine, fromBot, result, routine, approval], 0, undefined);
  assert.deepEqual(many.unseen.map((u) => u.index), [3, 2, 1], "newest first, without the approval");
  assert.deepEqual(updatesLabel(many.unseen, many.waiting.length), { text: "1 needs you · 3 updates", spoken: "1 needs you, 3 updates from Morning brief, Glory and Alfie" });
});

test("what was seen is one time, so a reload and a second device agree; old chats open with no pile", () => {
  const chat = [mine, fromBot, result, mine, routine];
  // Nothing saved: what came before the person last wrote is old.
  assert.deepEqual(chatUpdates([mine, fromBot, result, { ...mine, time: 30 }, { ...routine, time: 31 }], 0, undefined).unseen.length, 1);
  const first = chatUpdates(chat, 0, 0);
  assert.equal(first.unseen.length, 3);
  const after = chatUpdates(chat, 0, first.latest);
  assert.deepEqual([after.unseen.length, after.all.length], [0, 3], "seen, and still there to open");
  // Seeing one that needs you answers nothing: it waits until the person writes again.
  assert.equal(chatUpdates([mine, approval], 0, approval.time).needsYou, true);
  assert.equal(chatUpdates([mine, approval, { ...mine, time: 30 }], 0, undefined).needsYou, false);
  // One arrives while the panel is open.
  const next = chatUpdates([...chat, { ...fromBot, time: 40 }], 0, first.latest);
  assert.deepEqual([next.unseen.length, next.latest], [1, 40]);
  // A later page of a long chat has no first message to keep.
  assert.equal(chatUpdates([fromBot], 50, 0).all.length, 1);
});

test("the pill also counts what waits outside the chat: requests, questions, tasks, other threads and other bots", () => {
  const items = [{ group: "decision", title: "Publish?" }, { group: "decision", title: "Which photo?" }, { group: "failure", title: "Fix login", task: {} }, { group: "answer", title: "Island" }, { group: "update", title: "News" }];
  const count = waitingCount(items, [{ count: 2 }]);
  assert.deepEqual(count, { needs: 5, news: 2, tasks: ["Fix login"] });
  assert.deepEqual(updatesLabel([], count.needs, count.news), { text: "5 need you · 2 updates", spoken: "5 need you, 2 updates" });
  assert.equal(updatesLabel([], 1).text, "1 needs you");
  assert.equal(updatesLabel([], 0, 1).text, "1 update");
  // A blocked task is listed itself, so its notice in the chat isn't a second one.
  const blocked = { ...result, taskResult: { ...result.taskResult, status: "blocked" } };
  const { waiting } = chatUpdates([mine, blocked, approval], 0, undefined);
  assert.equal(waiting.length, 2);
  assert.deepEqual(waitingHere(waiting, count.tasks).map((one) => one.update.title), ["Approve deploy"]);
});
