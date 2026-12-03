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
