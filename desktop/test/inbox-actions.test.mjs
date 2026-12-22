import assert from "node:assert/strict";
import { test } from "node:test";
import { withInboxActions } from "../desktop/inbox-actions.mjs";
import { handleChatA2uiAction, handleChatA2uiPatchData } from "../desktop/a2ui-host.mjs";
import { A2UI_BOTKINS_CATALOG_ID, a2uiAnswerField, applyA2uiMessages } from "../desktop/link/a2ui.mjs";

const event = name => ({ event: { name } });
const question = { id: "root", component: "QuestionCard", questions: [{ id: "q", prompt: "Pick", options: [{ id: "x", label: "X" }] }] };
const surface = (id, ...components) => ({ surfaceId: id, components, dataModel: { value: "private content" } });
const msg = (...a2uiSurfaces) => ({ role: "assistant", time: 10, a2uiSurfaces });
const project = (messages, runs = []) => withInboxActions([{ id: "c", messages, activeFork: "now" }], runs)[0].inboxActions ?? [];

const vote = { id: "vote", component: "ApprovalCard", title: "Review", approveAction: event("approve") };
test("an approval exposes a fresh bot prompt revision but not a data edit or its contents", () => {
  const approval = { ...surface("publish", { ...vote, id: "root" }), createdAt: 10, promptAt: 20 };
  const [before] = project([msg(approval)]);
  assert.equal(before.revision, 20);
  assert.equal(before.optional, undefined);
  assert.doesNotMatch(JSON.stringify(before), /private content/);
  assert.deepEqual(project([msg({ ...approval, updatedAt: 25 })]), [before]);
  assert.deepEqual(project([msg({ ...approval, promptAt: 30 })]), [{ ...before, revision: 30 }]);
});
const step = { id: "decision", label: "Decide", child: vote.id };
const deck = { id: "root", component: "CardDeck", completedPath: "/finished", steps: [step] };

test("acknowledgments stay in chat; a meaningful choice, approval or dispatch still qualifies", () => {
  const info = { id: "root", component: "ActionRow", actions: [{ label: "Got it!", action: event("confirm") }] };
  const ok = { ...question, questions: [{ ...question.questions[0], options: [{ label: { "@path": "/ok" } }] }] };
  const cards = [surface("notice", info), { ...surface("ok", ok), dataModel: { ok: " OK " } },
    surface("plain", { ...info, actions: [{ label: "OK", action: event("ack") }, { label: "Review", action: event("review") }] }),
    surface("vote", { ...vote, id: "root", approveLabel: "OK" }), { ...surface("start", { ...info, actions: [{ label: "OK", action: event("dispatch") }] }), dispatch: { prompt: "Start" } }];
  assert.deepEqual(project([msg(...cards)]).map(row => row.kind), ["action", "approval", "action"]);
  assert.equal(cards[1].state, undefined);
});
const list = { id: "root", component: "List", children: { componentId: vote.id, path: "/items" } };

test("workflow output alone is not an action; an explicit trigger stays pending until its receipt", () => {
  const output = { workflowId: "report", runId: "run" };
  const notice = { ...surface("notice", { ...question, questions: [{ prompt: "Published", options: [{ label: "OK" }] }] }), workflow: output };
  const start = { ...surface("start", { id: "root", component: "Button", labelTemplate: "Run report", action: event("run_report") }), workflow: output };
  assert.deepEqual(project([msg(notice, start)]), []);
  start.workflow = { ...output, onAction: "trigger" };
  assert.deepEqual(project([msg(notice, start)]).map(item => item.kind), ["action"]);
  start.acted = { "start:root:run_report:0": { route: "workflow" } };
  assert.deepEqual(project([msg(notice, start)]), []);
  assert.deepEqual(project([msg({ ...notice, workflow: start.workflow })]).map(item => item.kind), ["question"]);
});

test("a local Keep patch clears its own repeated Inbox item without starting a turn", () => {
  const row = { id: "plan", component: "ActionRow", title: "Plan", actions: [
    { id: "change", label: "Change", action: event("change_plan") }, { id: "keep", label: "Keep", nextStatus: "dismissed" },
  ] };
  const card = { ...surface("plans", { id: "root", component: "List", children: { componentId: "plan", path: "/items" } }, row), dataModel: { items: [{}, {}] } };
  const chat = { id: "c", messages: [] };
  const runs = [{ id: "r", chatId: "c", status: "Working", a2uiSurfaces: [card] }];
  const ws = { chat: () => chat, state: { runs }, submit: () => assert.fail("unexpected turn"), save: () => {} };
  const before = project([], runs);
  assert.equal(before.length, 2);
  const { path } = a2uiAnswerField(row, "status", card.dataModel, { scopePath: "/items/1" });
  const result = handleChatA2uiPatchData(ws, "c", { surfaceId: "plans", path, value: "dismissed" });
  assert.equal(result.ok, true);
  assert.deepEqual(project([], runs), [before[0]]);
});

test("a domain button settles a form even with decline or an unconfigured dispatch beside it", () => {
  for (const [save, other] of [["deploy", "decline"], ["save_draft", "dispatch"]]) {
    const card = surface("choice", { id: "root", component: "Column", children: ["note", "save", "other"] },
      { id: "note", component: "TextField" }, { id: "save", component: "Button", action: event(save) },
      { id: "other", component: "Button", action: event(other) });
    assert.deepEqual(project([msg(card)]).map(r => r.kind), ["form"]);
    card.acted = { [`choice:save:${save}:0`]: {} };
    assert.deepEqual(project([msg(card)]), []);
  }
});

test("mixed utilities never create a decision, even while working or with an orphaned action", () => {
  const more = { functionCall: { "@call": "openUrl", args: { url: "https://example.org" } } };
  const title = { id: "root", component: "ActionRow", title: "Report", actions: [
    { id: "more", label: "Open report", action: more },
    { id: "ack", label: { "@path": "/ack" }, action: event("confirm") },
    { id: "close", label: "Hide this update", action: event("dismiss") },
  ] };
  const notice = { ...surface("status", title, vote), dataModel: { ack: "Got it!" } };
  const passive = [notice,
    surface("edit", { id: "root", component: "Column", children: ["note", "ok"] },
      { id: "note", component: "TextField" }, { id: "ok", component: "Button", action: event("ack"), labelTemplate: "OK" }),
    surface("local", { ...title, actions: [{ label: "Open", action: more }, { label: "Details", action: event("noop") }] }),
    surface("dismiss", { ...vote, id: "root", approveAction: undefined, rejectAction: event("dismiss") }),
  ];
  assert.deepEqual(project([msg(...passive)]), []);
  assert.deepEqual(project([], [{ chatId: "c", status: "Working", a2uiSurfaces: passive }]), []);
  notice.dataModel.ack = "Choose this option";
  assert.deepEqual(project([msg(notice)]).map(r => r.kind), ["action"]);
});

test("only renderable controls count when a new catalog falls back to a summary", () => {
  const more = { id: "more", component: "Button", labelTemplate: "Open", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.org" } } } };
  const card = { ...surface("fallback", { id: "root", component: "Column", children: ["more", "ask"] }, more,
    { ...question, id: "ask" }), catalogId: "https://example.org/newer.json" };
  assert.deepEqual(project([msg(card)]), []);
  card.components[2] = { ...vote, id: "ask" };
  assert.deepEqual(project([msg(card)]).map(row => row.kind), ["approval"]);
});

test("optional actions do not claim an answer, and a change request settles a purchase decision", () => {
  const receipt = surface("receipt", { id: "root", component: "Column", children: ["updates", "track", "ack"] },
    { id: "updates", component: "CheckBox" }, { id: "track", component: "Button", action: event("track_purchase") },
    { id: "ack", component: "Button", labelTemplate: "Got it", action: event("acknowledge_purchase") });
  const order = surface("order", { id: "root", component: "Column", children: ["note", "yes", "edit", "no", "more"] },
    { id: "note", component: "TextField" }, { id: "yes", component: "Button", labelTemplate: "OK", action: event("approve_purchase") },
    { id: "edit", component: "Button", action: event("make_purchase_changes") }, { id: "no", component: "Button", action: event("deny_purchase") },
    { id: "more", component: "Button", action: event("open_order") });
  assert.deepEqual(project([msg(receipt)]), []);
  order.acted = { "order:more:open_order:0": {} };
  assert.deepEqual(project([msg(order)]).map(row => row.kind), ["approval"]);
  order.acted["order:edit:make_purchase_changes:0"] = {};
  assert.deepEqual(project([msg(order, receipt)]), []);
});

test("a link and dismissal cannot keep a submitted form open or retire an unrelated approval", () => {
  const form = surface("mixed", { id: "root", component: "Column", children: ["field", "send", "help", "close", "vote"] },
    { id: "field", component: "TextField" }, { id: "send", component: "Button", action: event("submit") },
    { id: "help", component: "Button", action: { functionCall: { "@call": "openSpace" } } },
    { id: "close", component: "Button", action: event("dismiss") }, vote);
  const pending = () => project([msg(form)]).map(r => r.kind).sort();
  assert.deepEqual(pending(), ["approval", "form"]);
  form.acted = { "mixed:send:submit:0": {} };
  assert.deepEqual(pending(), ["approval"]);
  form.acted["mixed:vote:approve:approve:0"] = {};
  assert.deepEqual(pending(), []);
});

test("confirmation, custom answers and genuine choices win over an OK caption", () => {
  const ok = { id: "ok", label: "OK" };
  const prompt = { id: "q", prompt: "Which name?", options: [ok] };
  const row = { id: "root", component: "ActionRow", actions: [{ ...ok, confirm: { prompt: "Proceed?" }, action: event("publish") }] };
  const cards = [surface("confirm", row), surface("custom", { ...question, questions: [{ ...prompt, allowCustom: true }] }),
    surface("choice", { ...question, questions: [{ ...prompt, options: [ok, { label: "Change it" }] }] }),
    surface("approval", { ...vote, id: "root", approveLabel: "OK" })];
  assert.deepEqual(project([msg(...cards)]).map(r => r.kind), ["action", "question", "question", "approval"]);
});

function liveCard(surfaceId, components, dataModel = {}) {
  const createSurface = { surfaceId, catalogId: A2UI_BOTKINS_CATALOG_ID, components, dataModel };
  const { surfaces } = applyA2uiMessages([], [{ version: "1.0", createSurface }], { now: 10, allowMembers: true });
  const messages = [msg(surfaces.get(surfaceId))];
  const ws = { chat: () => ({ id: "c", messages }), state: { runs: [] }, submit() {}, save() {} };
  return {
    rows: () => project(messages),
    answer(sourceComponentId, name, index = 0) {
      const actionId = `${surfaceId}:${sourceComponentId}:${name}:${index}`;
      handleChatA2uiAction(ws, "c", { surfaceId, sourceComponentId, name, actionId });
    },
  };
}

test("a deck exposes only outstanding step decisions, then its explicit completion action", () => {
  const single = liveCard("single", [deck, vote]);
  assert.deepEqual(single.rows().map(r => r.kind), ["approval"]);
  single.answer("vote:approve", "approve");
  assert.deepEqual(single.rows(), []);

  const final = { ...deck, completeAction: event("finish") };
  assert.deepEqual(liveCard("pending", [final, vote]).rows().map(r => r.kind), ["approval"]);
  const ready = liveCard("ready", [final, vote], { finished: [step.id] });
  assert.deepEqual(ready.rows().map(r => r.kind), ["form"]);
  ready.answer("root:complete", "finish");
  assert.deepEqual(ready.rows(), []);
});

test("deck statuses respect step bindings, skipped steps and both completedPath representations", () => {
  for (const finished of [[step.id], { decision: true }, { decision: "skipped" }]) {
    assert.deepEqual(liveCard("complete", [deck, vote], { finished }).rows(), []);
  }
  const bound = { ...step, status: { "@path": "/state" } };
  const other = { ...vote, id: "other" };
  const steps = [bound, { ...step, id: "skip", child: other.id, status: "skipped" }];
  const controls = [{ ...deck, steps }, vote, other];
  assert.equal(liveCard("reopened", controls, { state: "pending", finished: [step.id] }).rows().length, 1);
  assert.deepEqual(liveCard("resolved", controls, { state: "confirmed" }).rows(), []);
  assert.deepEqual(liveCard("passive", [deck, { ...vote, approveAction: undefined }]).rows(), []);
});

test("repeated cards retire only the answered index and keep stable, opaque summary references", () => {
  const items = [{ value: "private content" }, { value: "private content" }];
  const card = liveCard("repeat", [list, vote], { items });
  const before = card.rows();
  assert.equal(before.length, 2);
  assert.notEqual(before[0].key, before[1].key);
  assert.ok(before.every(row => row.members === "chat" && row.at === 0));
  assert.doesNotMatch(JSON.stringify(before), /private content|repeat|vote|items|scopePath|itemIndex/);
  card.answer("vote:approve", "approve", 1);
  assert.deepEqual(card.rows(), [before[0]]);
  card.answer("vote:approve", "approve", 0);
  assert.deepEqual(card.rows(), []);
  assert.deepEqual(liveCard("empty", [list, vote], { items: [] }).rows(), []);
  assert.equal(liveCard("limit", [list, vote], { items: Array(51).fill(1) }).rows().length, 50);
});

test("relative child paths and bound decisions use the rendered row's scope", () => {
  const controls = [
    { ...list, children: { componentId: "nested", path: "/groups" } },
    { ...list, id: "nested", children: { componentId: "entry", path: "items" } },
    { id: "entry", component: "Column", children: ["choice"] },
    { id: "choice", component: "ActionRow", title: "Choose", status: { "@path": "state" }, actions: [{ id: "ok", label: "Use this plan", action: event("accept") }] },
  ];
  const card = liveCard("nested", controls, { groups: [{ items: [{ state: "dismissed" }, { state: "pending" }] }, { items: [] }] });
  assert.deepEqual(card.rows().map(r => r.kind), ["action"]);
  card.answer("choice:ok", "accept", 1);
  assert.deepEqual(card.rows(), []);
});

test("only reachable, pending, actionable components count; workflow resume belongs to the run", () => {
  const yes = { id: "root", component: "ApprovalCard", approveAction: event("yes") };
  const form = surface("survey", { id: "root", component: "Column", children: ["name", "send"] },
    { id: "name", component: "TextField" }, { id: "send", component: "Button", action: event("submit") });
  const questions = surface("choices", { ...question, status: { "@path": "/status" } });
  const approval = surface("decision", yes);
  const action = surface("action", { id: "root", component: "ActionRow", actions: [{ id: "ok", action: event("confirm") }] });
  const messages = [msg(form, questions, approval, action, surface("passive", { ...yes, approveAction: null }),
    surface("old", { ...yes, status: "approved" }), surface("empty", { ...question, questions: [] }),
    surface("link", { id: "root", component: "Button", action: { functionCall: { "@call": "openUrl" } } }),
    surface("orphan", { id: "root", component: "Text" }, { ...yes, id: "old" }),
    { ...surface("resume", yes), workflow: { runId: "wf", onAction: "resume" } },
    { ...surface("deleted", question), deleted: true })];
  const rows = project(messages);
  assert.deepEqual(rows.map(row => row.kind).sort(), ["action", "approval", "form", "question"]);
  assert.doesNotMatch(JSON.stringify(rows), /private content|survey|choices|prompt|dataModel/);
  form.acted = { "survey:send:submit:0": { route: "bot", actionName: "submit" } };
  questions.dataModel.status = "submitted";
  approval.state = "dismissed";
  action.acted = { "action:root:ok:confirm:0": { route: "bot", actionName: "confirm" } };
  assert.deepEqual(project(messages), []);
});

test("a real action receipt clears just its component in the next snapshot, including a stale run copy", () => {
  const item = surface("pair", { id: "root", component: "Column", children: ["first", "second"] },
    { ...question, id: "first" }, { ...question, id: "second" });
  const messages = [msg(item)];
  const runs = [{ id: "run", chatId: "c", a2uiSurfaces: [item] }];
  const ws = { chat: () => ({ id: "c", messages }), state: { runs }, submit: () => {}, save: () => {} };
  const before = project(messages, runs);
  assert.equal(before.length, 2);
  handleChatA2uiAction(ws, "c", { surfaceId: "pair", sourceComponentId: "first", name: "question_card.submit", actionId: "pair:first:question_card.submit:0" });
  assert.deepEqual(project(messages, runs), [before[1]]);
  messages[0].a2uiSurfaces[0].deleted = true;
  assert.deepEqual(project(messages, runs), []);
});

test("a new personal turn retires old conversational prompts without answering them or reviving run copies", () => {
  const old = surface("old", question);
  const form = surface("form", { id: "root", component: "Column", children: ["field", "send"] },
    { id: "field", component: "TextField" }, { id: "send", component: "Button", action: event("save") });
  const choices = surface("options", { id: "root", component: "ActionRow", actions: [{ action: event("choose") }] });
  const messages = [{ ...msg(old, form, choices), runId: "r" }];
  const runs = [{ id: "r", chatId: "c", status: "Completed", a2uiSurfaces: [old, surface("run-only", question)] }];
  const before = project(messages, runs);
  assert.equal(before.length, 4);
  assert.ok(before.every(item => item.optional === true));
  messages.push({ role: "user", text: "I took care of that.", time: 20 }, msg(surface("new", question)));
  assert.deepEqual(project(messages, runs).map(r => [r.kind, r.at]), [["question", 2]]);
  assert.equal(old.state, undefined);
  old.updatedAt = 21;
  assert.deepEqual(project(messages, runs).map(r => r.at), [2, 0]);
  messages.splice(1);
  assert.deepEqual(project(messages, runs), before);
});

test("automation, another member, steers and interaction receipts are not new personal turns", () => {
  const messages = [msg(surface("pick", question))];
  const click = '[A2UI action "pick" from surface "other"]\n```json\n{"version":"1.0","action":{"name":"pick"}}\n```';
  for (const extra of [{ automatic: true }, { runId: "auto" }, { from: "bot" }, { author: { memberId: "colleague" } },
    { receipt: true }, { taskUpdate: true }, { steeredRunId: "live" }, { text: click }]) {
    messages.push({ role: "user", text: "Follow up", ...extra }, msg());
    assert.equal(project(messages, [{ id: "auto", scheduleId: 0 }]).length, 1);
  }
});

test("a later message keeps explicit decisions, shared cards, workflow actions and live prompts", () => {
  const dispatch = { id: "root", component: "ActionRow", actions: [{ action: event("dispatch") }] };
  const messages = [msg(surface("review", { ...vote, id: "root" }),
    { ...surface("dispatch", dispatch), dispatch: { prompt: "Start" } },
    { ...surface("team", question), allowMembers: true }, { ...surface("flow", question), workflow: { onAction: "trigger" } }),
    { ...msg(surface("working", question)), runId: "r" }, { role: "user", text: "Next" }];
  const runs = [{ id: "r", chatId: "c", status: "Working" }];
  assert.deepEqual(project(messages, runs).map(r => r.kind).sort(), ["action", "approval", "question", "question", "question"]);
  assert.ok(project(messages, runs).every(item => !item.optional));
  runs[0].status = "Completed";
  assert.equal(project(messages, runs).length, 4);
});

test("an explicit dispatch and the current expired connection survive pagination, then clear in place", () => {
  const actionCard = { id: "dispatch", state: "open", needsYou: true, dispatch: { prompt: "private content" } };
  const messages = [{ ...msg(), actionCard, runId: "run" }, { ...msg(), actionCard: { ...actionCard, id: "info", needsYou: false } },
    { ...msg(), actionCard: { ...actionCard, id: "dismiss-only", dispatch: undefined } }, ...Array.from({ length: 90 }, () => msg())];
  const card = { id: "expired", toolkit: "app", status: "expired", updatedAt: 8 };
  const runs = [{ id: "run", chatId: "c", connects: [card, { ...card, id: "waiting", toolkit: "other", status: "waiting" }] },
    { id: "gone", chatId: "c", forkId: "old", connects: [{ ...card, toolkit: "past", id: "past" }] }];
  assert.deepEqual(project(messages, runs).map(r => [r.kind, r.at]).sort(), [["action", 0], ["connection", 0]]);
  actionCard.state = "dispatched";
  card.status = "connected";
  assert.deepEqual(project(messages, runs), []);
  runs.push({ id: "stale", chatId: "c", connects: [{ ...card, status: "expired", updatedAt: 1 }] });
  assert.deepEqual(project(messages, runs), []);
  // Not now clears the app's row, an earlier expired card included. A card its bot took back only clears its own.
  card.status = "expired";
  assert.equal(project(messages, runs).length, 1);
  card.status = "dismissed";
  assert.deepEqual(project(messages, runs), []);
  card.status = "withdrawn";
  runs.pop();
  assert.deepEqual(project(messages, runs), []);
});
