// Rich question and approval cards (desktop/ask.mjs, approval-fields.mjs, interactions.mjs):
// a plain request keeps its old view, rich fields are cleaned, several questions answer at once,
// and ask_person is kept out wherever ask_user is.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { questionView } from "../desktop/ask.mjs";
import { riskOf } from "../desktop/approval-fields.mjs";
import { Interactions } from "../desktop/interactions.mjs";
import { answerReceipt } from "../desktop/transcript.mjs";
import { askOf } from "../desktop/link/cards.mjs";
import { isDeniedByTurn } from "../desktop/tool-policy.mjs";

test("one sealed stage holds five independent operations until one durable decision", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const { chat, events, ws, interactions } = setup();
  const task = { run: { id: "r1" } };
  let wakes = 0, executions = 0, notifications = 0, saved;
  ws.save = () => { saved = structuredClone(interactions.groupState()); };
  events.on("request", () => notifications++);
  const pending = interactions.stage(chat, task, [
    ...["A", "B", "C"].map(title => ({ kind: "permission", request: { title, kind: "write" } })),
    { kind: "question", request: { question: "Which?", choices: ["One", "Two"], allowFreeform: false } },
    { kind: "question", request: { question: "Name?" } },
  ]).then(results => {
    wakes++;
    executions += results.filter(result => result.allow).length;
    return results;
  });
  const [view] = interactions.snapshot();
  assert.equal(notifications, 1);
  assert.equal(askOf(view), "open");
  assert.equal(saved.interactionGroups.pending.length, 1);
  t.mock.timers.tick(601000);
  assert.equal(interactions.snapshot().length, 1);
  const { groupId, revision, items } = view.group;
  const responses = items.map(({ id }, i) => ({ requestId: id, action: ["approve", "deny", "approve", "answer", "answer"][i], ...(i >= 3 && { value: i === 3 ? "Two" : "custom" }) }));
  const submit = { action: "submitGroup", groupId, revision, submissionId: "send-1", responses };
  assert.throws(() => interactions.respond(groupId, { action: "approve" }), /together/);
  assert.throws(() => interactions.respond(groupId, submit, true, "member"), /owner/);
  for (const invalid of [{ revision: 0 }, { responses: responses.slice(1) }, { responses: [...responses.slice(0, 4), responses[0]] },
    { responses: responses.map((r, i) => i === 3 ? { ...r, value: "Other" } : r) }]) {
    assert.throws(() => interactions.respond(groupId, { ...submit, ...invalid }));
  }
  const save = ws.save;
  ws.save = () => { throw new Error("Disk full"); };
  assert.throws(() => interactions.respond(groupId, submit), /Disk full/);
  ws.save = save;
  await Promise.resolve();
  assert.deepEqual([executions, wakes, chat.messages.length], [0, 0, 0]);
  const receipt = interactions.respond(groupId, submit);
  assert.deepEqual(interactions.respond(groupId, submit), receipt);
  assert.throws(() => interactions.respond(groupId, { ...submit, submissionId: "other" }), /closed/);
  const restored = new Interactions(ws);
  restored.restoreGroups(saved.interactionGroups);
  assert.deepEqual(restored.respond(groupId, submit), receipt);
  const results = await pending;
  assert.deepEqual(results.map(r => r.allow ?? r.answer), [true, false, true, "Two", "custom"]);
  assert.deepEqual([executions, wakes, chat.messages.length, interactions.snapshot().length], [2, 1, 1, 0]);
  assert.doesNotMatch(JSON.stringify([saved, chat.messages]), /custom/);
});

test("a restarted provider must rebind exactly the same stage, and cannot replay it", async () => {
  const { ws, chat, interactions } = setup();
  const task = { run: { id: "restore" } };
  const stage = { stageId: "provider-call" };
  const items = ["One", "Two"].map(title => ({ kind: "permission", request: { title, preview: "private-operation-preview" } }));
  const original = interactions.stage(chat, task, items, stage);
  const [{ group }] = interactions.snapshot();
  const id = group.groupId;
  interactions.respond(id, { action: "draftGroup", groupId: id, revision: 1, requestId: group.items[0].id, stepId: "", indices: [1], skipped: false });
  ws.closing = true;
  interactions.cancel(undefined, { keep: true, detached: true });
  assert.deepEqual(await original, [{ allow: false }, { allow: false }]);
  const checkpoint = JSON.stringify(interactions.groupState());
  assert.doesNotMatch(checkpoint, /private-operation-preview/);
  ws.closing = false;
  const restored = new Interactions(ws);
  restored.restoreGroups(JSON.parse(checkpoint).interactionGroups);
  assert.equal(restored.snapshot().length, 0);
  await assert.rejects(restored.stage(chat, task, items.toReversed(), stage), /changed/);
  const pending = restored.stage(chat, task, items, stage);
  const [current] = restored.snapshot();
  assert.equal(current.id, id);
  assert.deepEqual(current.group.items, group.items);
  assert.deepEqual(Object.values(current.group.draft), [{ indices: [1], skipped: false }]);
  const submit = { action: "submitGroup", groupId: id, revision: 2, submissionId: "test", responses: group.items.map(item => ({ requestId: item.id, action: "deny" })) };
  assert.throws(() => restored.respond(id, submit), /Review/);
  restored.respond(id, { ...submit, revision: 3 });
  assert.deepEqual(await pending, [{ allow: false }, { allow: false }]);
  await assert.rejects(restored.stage(chat, task, items, stage), /already/);
});

test("a provider without resumable calls offers revalidation but never restores an approval", async () => {
  const { ws, chat, interactions } = setup();
  const task = { run: { id: "recheck" } };
  const original = interactions.stage(chat, task, ["A", "B"].map(title => ({ kind: "permission", request: { title } })));
  const [{ id }] = interactions.snapshot();
  const saved = structuredClone(interactions.groupState());
  interactions.cancel(chat.id);
  assert.deepEqual(await original, [{ allow: false }, { allow: false }]);
  const restored = new Interactions(ws);
  restored.restoreGroups(saved.interactionGroups);
  const pending = restored.recover(chat, task);
  const [request] = restored.snapshot();
  assert.equal(request.id, id);
  assert.ok(request.ownerOnly && request.restored);
  assert.throws(() => restored.respond(id, { action: "approve" }), /recheck/);
  assert.throws(() => restored.respond(id, { action: "answer", value: "Recheck requests" }, true, "member"), /recheck/);
  restored.respond(id, { action: "answer", value: "Recheck requests" });
  assert.match((await pending).prompt, /present fresh requests/);
  assert.deepEqual(restored.groupState(), {});
  assert.equal(restored.accepted.size, 0);
});

test("stopped and expired groups cannot release approvals", async () => {
  for (const expired of [false, true]) {
    const { chat, interactions } = setup();
    const task = { run: { id: "r1" } };
    const pending = interactions.stage(chat, task, ["A", "B"].map(title => ({ kind: "permission", request: { title, ...(expired && { expiresAt: Date.now() - 1000 }) } })));
    const [{ group: { groupId, revision, items } }] = interactions.snapshot();
    task.stopped = !expired;
    assert.throws(() => interactions.respond(groupId, { action: "submitGroup", groupId, revision, submissionId: "send", responses: items.map(item => ({ requestId: item.id, action: "approve" })) }), /closed/);
    interactions.cancel(chat.id);
    assert.deepEqual(await pending, [{ allow: false }, { allow: false }]);
    assert.equal(chat.messages.length, 0);
  }
});

function setup() {
  const events = new EventEmitter();
  const chat = { id: "c1", botId: "b1", messages: [] };
  const ws = { events, notify() {}, save() {}, state: { chats: [chat], settings: {} }, projects: { folderFor: () => "/work/app" } };
  return { events, chat, ws, interactions: new Interactions(ws) };
}

test("a plain question makes exactly the view it always made", () => {
  assert.deepEqual(questionView({ question: "Which one?", choices: ["A", "B"], allowFreeform: false }), { kind: "question", title: "Which one?", choices: ["A", "B"], freeform: false });
  assert.deepEqual(questionView({ question: "Name?" }), { kind: "question", title: "Name?", choices: [], freeform: true });
});

test("rich fields are cleaned: bad links, empty sections and duplicate options are dropped", () => {
  const view = questionView({
    question: "Deploy where?",
    summary: "Two targets are ready.",
    options: [{ label: "Staging", description: "Safe", recommended: true }, { label: "Staging" }, { label: "" }, "Production"],
    context: [{ heading: "Builds", table: { columns: ["Env", "Status"], rows: [["staging", "green"]] } }, { heading: "Empty" }],
    links: [{ label: "Run", url: "https://ci.example/1" }, { url: "javascript:alert(1)" }],
  });
  assert.deepEqual(view.choices, ["Staging", "Production"]);
  assert.deepEqual(view.options, [{ label: "Staging", description: "Safe", recommended: true }, { label: "Production" }]);
  assert.equal(view.context.length, 1);
  assert.deepEqual(view.links, [{ label: "Run", url: "https://ci.example/1" }]);
});

test("several questions are one card; the bot gets every answer keyed by question and the receipt quotes them", async () => {
  const { events, chat, interactions } = setup();
  const task = { run: { id: "r1" } };
  const asked = once(events, "request");
  const reply = interactions.question(chat, task, {
    questions: [
      { id: "env", prompt: "Which environment?", header: "Env", options: ["Staging", "Production"], allowCustom: false },
      { id: "notes", prompt: "Release notes?", skippable: true },
    ],
    defaultIfSkipped: "generate them",
  });
  const [view] = await asked;
  assert.equal(view.questions.length, 2);
  assert.equal(askOf(view), "open", "a notification never answers a card of several questions");
  assert.throws(() => interactions.respond(view.id, { action: "answer", answers: { env: "Moon" } }), /Choose an answer/);
  assert.throws(() => interactions.respond(view.id, { action: "answer", answers: { env: "Staging", other: "x" } }), /doesn't ask/);
  assert.throws(() => interactions.respond(view.id, { action: "answer", answers: { notes: "x" } }), /Answer "Env"/);
  interactions.respond(view.id, { action: "answer", answers: { env: "Staging" } });
  const answer = await reply;
  assert.deepEqual(answer.answers, { env: "Staging" });
  assert.match(answer.answer, /Q: Which environment\?\nA: Staging/);
  assert.match(answer.answer, /A: \(skipped: use your default, generate them\)/);
  assert.equal(chat.messages.at(-1).text, "Env: Staging\nRelease notes?: Skipped");
});

test("a detached rich question is restored with its rich fields, an old one exactly as it was", () => {
  const { chat, interactions } = setup();
  interactions.restore([
    { id: "q1", kind: "question", chatId: chat.id, title: "Pick", choices: ["A"], freeform: true, summary: "Why", options: [{ label: "A", recommended: true }], context: "bad" },
    { id: "q2", kind: "question", chatId: chat.id, title: "Old", choices: [] },
  ]);
  const [rich, old] = interactions.snapshot();
  assert.equal(rich.summary, "Why");
  assert.deepEqual(rich.options, [{ label: "A", recommended: true }]);
  assert.equal(rich.context, undefined);
  assert.deepEqual(old, { id: "q2", kind: "question", chatId: chat.id, title: "Old", choices: [], detached: true });
});

test("an approval carries its risk, tool, action and folder; Always allow maps to remember", async () => {
  const { events, chat, interactions } = setup();
  const asked = once(events, "request");
  const decision = interactions.permission(chat, {}, { kind: "shell", toolName: "bash", title: "Run?", preview: "rm -rf build", remember: ["this exact command", "rm -rf build"] });
  const [view] = await asked;
  assert.equal(view.risk, "high");
  assert.equal(view.toolName, "bash");
  assert.equal(view.action, "run a command");
  assert.equal(view.cwd, "/work/app");
  interactions.respond(view.id, { action: "remember" });
  assert.deepEqual(await decision, { allow: true, interactive: true });
  assert.equal(chat.approvals.length, 1);
  assert.equal(riskOf({ kind: "read", readOnly: true }), "low");
  assert.equal(answerReceipt({ kind: "question", questions: [{ id: "a", prompt: "Your API key?" }] }, { action: "answer", answers: { a: "sk-123" } }), "Your API key?: Answered");
});

test("ask_person is denied wherever ask_user is", () => {
  for (const [chat, run] of [
    [{ id: "c" }, { panelId: "p" }],
    [{ id: "c" }, { scheduleId: "s" }],
    [{ id: "c" }, { taskId: "t" }],
    [{ id: "c", helper: true }, {}],
    [{ id: "c", channel: "slack" }, {}],
  ]) {
    const deny = (name) => isDeniedByTurn({}, { id: "b" }, chat, run, {}, name);
    assert.equal(deny("ask_person"), deny("ask_user"), JSON.stringify({ chat, run }));
    assert.equal(deny("ask_person"), true);
  }
  assert.equal(isDeniedByTurn({}, { id: "b" }, { id: "c" }, {}, {}, "ask_person"), false);
});
