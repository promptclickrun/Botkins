import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { inboxDecisions, inboxRows } from "../src/inboxQueue.ts";
import { decisionRef } from "../src/shared/inboxDecisions.ts";
import { withInboxActions } from "../desktop/inbox-actions.mjs";

/** What waits on the viewer, less what they put aside (decisionRef names one round of a decision). */
const inboxNeeds = (state, now = Date.now(), hidden) => [...inboxDecisions(state, now).values()].filter(row => row.group === "needs" && !hidden?.has(decisionRef(row)));
const inboxCount = (...args) => inboxNeeds(...args).length;

const now = new Date(2026, 2, 8, 16).getTime();
mock.timers.enable({ apis: ["Date"], now });
const chat = { id: "chat", botId: "bot", title: "Trip", projectId: "p", messages: [] };
const question = { id: "one", chatId: chat.id, botId: "bot", kind: "question", title: "Which train?", time: now, freeform: true };
const review = { id: "task", title: "Tickets", status: "review", review: "person", botId: "bot", runId: "result", priority: "normal", updatedAt: now - 1 };
const run = { id: "live", title: "Plan", chatId: chat.id, status: "Working", time: now - 10 };
const state = {
  bots: [{ id: "bot", name: "Scout" }], chats: [chat], projects: [{ id: "p", name: "Coast" }],
  requests: [question], tasks: [review], runs: [run], streams: {}, intents: {},
};

test("a live notice contributes no Inbox action or badge, before or after a real decision", () => {
  const notice = { surfaceId: "notice", createdAt: now, dataModel: {}, components: [
    { id: "root", component: "ActionRow", title: "Ready", actions: [
      { id: "ack", label: "Got it", action: { event: { name: "ack" } } },
      { id: "open", label: "Open follow-up", action: { functionCall: { "@call": "openUrl" } } },
    ] },
  ] };
  const approval = { ...notice, surfaceId: "decision", components: [
    { id: "root", component: "ApprovalCard", title: "Publish?", approveAction: { event: { name: "publish" } } },
  ] };
  function check(cards, expected) {
    const runs = [{ ...run, a2uiSurfaces: cards }];
    const snapshot = { ...state, requests: [], tasks: [], runs, chats: withInboxActions([chat], runs) };
    assert.equal(inboxCount(snapshot), expected.length);
    assert.deepEqual(inboxRows(snapshot, now).filter(row => row.action).map(row => row.action.kind), expected);
  }
  check([notice], []);
  check([notice, approval], ["approval"]);
  check([notice, { ...approval, acted: { "decision:root:approve:publish:0": {} } }], []);
});

test("shared review conversations never link an unrelated child task", () => {
  const first = { ...review, id: "first", reviewChatId: chat.id, status: "done" };
  const second = { ...first, id: "second" };
  const epic = { ...first, id: "parent", kind: "epic", orchestrationChatId: chat.id };
  for (const tasks of [[first, second], [second, first]]) {
    assert.equal(inboxRows({ ...state, tasks }, now)[0].task, undefined);
    const rows = inboxRows({ ...state, requests: [], tasks: [epic, ...tasks] }, now);
    assert.equal(rows[0].task?.id, epic.id);
  }
});

test("one row per decision, not per chat or copy of the waiting run", () => {
  const approval = { ...question, id: "two", kind: "permission", time: now - 2 };
  const snapshot = { ...state, requests: [approval, question, question], tasks: [review, review] };
  const rows = inboxRows(snapshot, now);
  assert.deepEqual(rows.map(r => [r.group, r.request?.id ?? r.task.id]), [["needs", "one"], ["needs", "task"], ["needs", "two"]]);
  assert.equal(inboxCount(snapshot), rows.length);
  assert.equal(rows[0].project.name, "Coast");
});

const person = { kind: "person", id: "m_me" };
const member = (agents, today) => ({ me: { memberId: person.id, role: { perms: { agents, today } } } });

test("dismiss by decision round, not chat, position or task association; leave pending work untouched", () => {
  const permission = { ...question, id: "grant", kind: "permission" };
  const approval = { key: "vote", kind: "approval", at: 1, time: now, revision: now };
  const workflow = { id: "wf", workflowId: "flow", status: "waiting_approval", pendingApproval: { nodeId: "step", requestedAt: now } };
  const snapshot = { ...state, requests: [permission, question], tasks: [{ ...review, chatId: chat.id }],
    chats: [{ ...chat, inboxActions: [approval] }], workflowRuns: [workflow] };
  const before = structuredClone(snapshot);
  const rows = inboxRows(snapshot, now);
  assert.equal(rows.length, 5);
  const hidden = new Set(rows.filter(row => row.request !== question).map(decisionRef));
  assert.deepEqual(inboxNeeds(snapshot, now, hidden).map(row => row.request.id), [question.id]);
  assert.equal(inboxCount(snapshot, now, hidden), 1);
  assert.equal(inboxCount(snapshot, now), 5);
  assert.deepEqual(snapshot, before);
  assert.equal(inboxCount({ ...snapshot, chats: [{ ...chat, inboxActions: [{ ...approval, at: 6 }] }] }, now, hidden), 1);
  assert.equal(inboxCount({ ...snapshot, requests: [{ ...permission, time: now + 1 }, question],
    tasks: [{ ...review, runId: "new" }], chats: [{ ...chat, inboxActions: [{ ...approval, revision: now + 1 }] }],
    workflowRuns: [{ ...workflow, pendingApproval: { nodeId: "step", requestedAt: now + 1 } }] }, now, hidden), 5);
});

test("dismissals follow a viewer and computer into Unified, not other viewers or computers", () => {
  const snapshot = { ...state, tasks: [], remote: { using: { id: "away", state: "online" } } };
  const hidden = new Set(inboxNeeds(snapshot, now).map(decisionRef));
  assert.equal(inboxCount({ ...snapshot, team: member(["chat", "view"], []) }, now, hidden), 1);
  assert.equal(inboxCount({ ...snapshot, remote: { using: { id: "different", state: "online" } } }, now, hidden), 1);
  const remote = { unified: true, localServerId: "this", unifiedHosts: [snapshot.remote.using] };
  const requests = [question, { ...question, id: "rh~away~one", hostId: "away" }];
  assert.deepEqual(inboxNeeds({ ...snapshot, requests, remote }, now, hidden).map(row => row.request.id), [question.id]);
});

test("a new question in a request group comes back, a draft edit does not", () => {
  const group = { groupId: "g", revision: 1, items: [{ id: "first" }] };
  const grouped = (patch = {}) => ({ ...state, tasks: [], requests: [{ ...question, group: { ...group, ...patch } }] });
  const hidden = new Set(inboxNeeds(grouped(), now).map(decisionRef));
  assert.equal(inboxCount(grouped({ revision: 2, draft: { selected: 1 } }), now, hidden), 0);
  assert.equal(inboxCount(grouped({ items: [...group.items, { id: "next" }] }), now, hidden), 1);
});

test("only opt-in personal cards leave the decision count, never live requests or legacy cards", () => {
  const card = { key: "draft", kind: "question", time: now, optional: true, revision: 2 };
  const legacy = { key: "legacy", kind: "form", time: now - 2, members: "chat" };
  const snapshot = { ...state, chats: [{ ...chat, inboxActions: [card, legacy, card] }] };
  assert.equal(inboxCount(snapshot), 3);
  assert.deepEqual(inboxRows(snapshot, now).map(r => [r.group, r.action?.key ?? r.request?.id ?? r.task.id]), [
    ["needs", question.id], ["needs", review.id], ["needs", legacy.key], ["optional", card.key],
  ]);
  assert.deepEqual(inboxRows({ ...snapshot, team: member(["view"], []) }, now), []);
  assert.deepEqual(inboxRows({ ...snapshot, team: member(["view", "chat"], []) }, now).map(r => r.action?.key ?? r.request.id), [question.id, legacy.key]);
});

test("chat input, work, owner approvals and project links have separate rights", () => {
  const snapshot = {
    ...state, requests: [question, { ...question, kind: "permission", id: "permission" }, { ...question, kind: "secure", id: "secret" }],
    tasks: [{ ...review, chatId: chat.id, reviewers: [person] }, { ...review, id: "other", status: "blocked" }],
  };
  const asking = { ...snapshot, team: member(["view", "chat"], []) };
  assert.equal(inboxCount(asking), 1);
  assert.deepEqual(inboxRows(asking, now).map(r => [r.request.id, r.task, r.project]), [["one", undefined, undefined]]);
  for (const right of ["view", "use"]) {
    const work = { ...snapshot, team: member([], [right]) };
    assert.equal(inboxCount(work), 1);
    assert.deepEqual(inboxRows(work, now).map(r => [r.task.id, r.chat, r.project]), [["task", undefined, undefined]]);
  }
  assert.equal(inboxCount({ ...snapshot, remote: { using: { member: true } } }), 0, "unresolved member role");
  assert.equal(inboxCount({ ...snapshot, team: member(["view"], []) }), 0);
});

test("only this person's pending gates, reviews, blocked and active assigned tasks need them", () => {
  const gate = { kind: "person_approval", stageId: "spec", waitingOn: [person] };
  const tasks = [
    { ...review, id: "spec", review: "auto", gate },
    { ...review, id: "not-mine", reviewers: [person], gate: { ...gate, waitingOn: [{ kind: "person", id: "owner" }] } },
    { ...review, id: "already", reviewers: [person], gate: { ...gate, kind: "reviewers_all" }, reviewDecisions: { "person:m_me": { decision: "approved" } } },
    ...["blocked", "later", "working", "ready", "archived", "done"].map(status => ({ ...review, id: status, status, assignee: person })),
  ];
  const snapshot = { ...state, team: member(["view"], ["view"]), tasks, runs: [] };
  assert.deepEqual(inboxRows(snapshot, now).map(r => r.task.id).sort(), ["blocked", "ready", "spec", "working"]);
  assert.equal(inboxCount(snapshot), 4);
});

test("a bot review stays off the owner's list, but mixed reviews and explicit person gates remain actionable", () => {
  const bot = { kind: "bot", id: "creator" };
  const owner = { kind: "person", id: "owner" };
  const handled = { ...review, createdBy: bot.id, review: "creator", reviewerBotId: bot.id, reviewers: [bot] };
  const tasks = [handled, { ...handled, id: "both", reviewers: [owner, bot] },
    { ...handled, id: "approval", gate: { kind: "person_approval", waitingOn: [owner], since: now } },
    { ...handled, id: "bot-gate", reviewers: [owner, bot], gate: { kind: "reviewers_all", waitingOn: [bot], since: now } }];
  const snapshot = { ...state, tasks, requests: [] };
  const rows = inboxNeeds(snapshot, now);
  assert.deepEqual(rows.map(item => item.task.id), ["approval", "both"]);
  const hidden = new Set(rows.map(decisionRef));
  assert.equal(inboxCount(snapshot, now, hidden), 0);
  assert.equal(inboxCount({ ...snapshot, tasks: [{ ...handled, id: "approval", gate: { kind: "person_approval", waitingOn: [owner], since: now + 1 } }] }, now, hidden), 1);
});

test("a detached question doesn't hide a new turn; finish time sets the local day and order", () => {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const overnight = { ...run, id: "overnight", chatId: "night", time: midnight - 1000, finished: midnight, status: "Completed" };
  const chats = [chat.id, "night", "old", "failed", "legacy"].map(id => ({ ...chat, id, unread: true }));
  const snapshot = { ...state, chats, requests: [{ ...question, detached: true }], tasks: [], runs: [
    overnight, run, { ...overnight, id: "old", chatId: "old", finished: midnight - 1 }, { ...overnight, id: "failed", chatId: "failed", status: "Needs you", finished: now },
    { ...overnight, id: "legacy", chatId: "legacy", time: now - 5, finished: undefined }, { ...overnight, id: "missing", chatId: "gone" }, run,
  ] };
  assert.deepEqual(inboxRows(snapshot, now).map(r => [r.group, r.run?.id]), [
    ["working", "live"], ["finished", "failed"], ["finished", "legacy"], ["finished", "overnight"],
  ]);
  assert.equal(inboxCount(snapshot), 0);
  assert.equal(inboxRows(snapshot, new Date(now).setDate(9)).length, 1);
  assert.equal(inboxRows({ ...snapshot, team: member(["view"], []) }, now).length, 0);
});

test("a card and its own unread turn appear once, but the chat's next reply is independent", () => {
  const action = { key: "vote", kind: "approval", at: 0, time: now - 5 };
  const done = { ...run, status: "Completed", finished: now };
  const thread = { ...chat, unread: true, inboxActions: [action], messages: [{ role: "assistant", time: now - 1, runId: done.id }] };
  const snapshot = { ...state, chats: [thread], requests: [], tasks: [], runs: [done] };
  const groups = patch => inboxRows({ ...snapshot, ...patch }, now).map(r => r.group);
  assert.deepEqual(groups({}), ["needs"]);
  assert.deepEqual(groups({ chats: [{ ...thread, messages: [] }] }), ["needs"]);
  assert.deepEqual(groups({ chats: [{ ...thread, loaded: { from: 7, total: 8 }, inboxActions: [{ ...action, at: 7, time: now - 20 }] }] }), ["needs"]);
  assert.deepEqual(groups({ chats: [{ ...thread, inboxActions: [{ ...action, kind: "form", optional: true }] }] }), ["optional"]);
  assert.deepEqual(groups({ runs: [{ ...done, id: "next", time: now - 1 }] }), ["needs", "finished"]);
  assert.deepEqual(groups({ runs: [{ ...run, id: "next", time: now - 1 }] }), ["needs", "working"]);
  assert.equal(thread.unread, true);
});

test("only the newest turn of an unread, idle thread is an update", () => {
  const done = { ...run, status: "Completed", finished: now };
  const history = Array.from({ length: 1200 }, (_, i) => ({ ...done, id: `old-${i}`, finished: now - i - 1 }));
  const snapshot = { ...state, requests: [], tasks: [], chats: [{ ...chat, unread: true }], runs: [...history, done] };
  assert.deepEqual(inboxRows(snapshot, now).map(row => row.run.id), [done.id]);
  for (const flags of [{ unread: false }, { archived: true }, { hostDispatch: true }, { schedules: [{ routine: true }] }]) {
    assert.deepEqual(inboxRows({ ...snapshot, chats: [{ ...chat, unread: true, ...flags }] }, now), []);
  }
  for (const newer of [{ status: "Stopped" }, { noOutput: true }, { status: "Working" }]) {
    const runs = [{ ...done, ...newer, id: "next", finished: now + 1 }, ...history];
    assert.equal(inboxRows({ ...snapshot, runs }, now).some(row => row.group === "finished"), false);
  }
});

test("a review supersedes the task history and the finished task appears once", () => {
  const task = { ...review, threadChatId: chat.id };
  const done = { ...run, id: task.runId, status: "Completed", finished: now };
  const snapshot = { ...state, chats: [{ ...chat, unread: true }], requests: [], tasks: [task], runs: [done, { ...done, id: "earlier", finished: now - 100 }] };
  const rows = inboxRows(snapshot, now);
  assert.deepEqual(rows.map(r => [r.group, r.task?.id, r.chat?.id]), [["needs", task.id, chat.id]]);
  assert.deepEqual(inboxRows({ ...snapshot, tasks: [{ ...task, status: "done" }] }, now).map(r => r.run.id), [done.id]);
});

test("owner can answer host-only requests without a phantom thread; a joined member host cannot borrow owner rights", () => {
  const host = { ...question, nodeJob: true, chatId: "", kind: "permission" };
  const snapshot = { ...state, requests: [host, { ...host, hostId: "team", id: "other" }], tasks: [{ ...review, hostId: "team" }],
    remote: { unified: true, unifiedHosts: [{ id: "team", member: true }] }, runs: [] };
  assert.equal(inboxCount(snapshot), 1);
  const [row] = inboxRows(snapshot, now);
  assert.equal(row.request.id, host.id);
  assert.equal(row.chat, undefined);
});

test("shared project reviews and workflow approvals appear once and disappear with their grants", () => {
  const task = { ...review, sharedReview: true, projectId: "p" };
  const approval = { id: "wf", workflowId: "flow", status: "waiting_approval", pendingApproval: { nodeId: "confirm", label: "Publish", requestedAt: now } };
  const perms = { projects: ["view"], tasks: ["view", "review"], workflows: ["view", "approve"] };
  const shared = { ...state, team: { me: { memberId: "m_ana", role: { perms } } }, tasks: [task], workflowRuns: [approval, approval] };
  assert.equal(inboxCount(shared), 2);
  assert.deepEqual(inboxRows(shared, now).map(r => r.workflow?.id ?? r.task.id), ["wf", "task"]);
  assert.equal(inboxCount({ ...shared, workflowRuns: [{ ...approval, pendingApproval: { label: "Missing step" } }] }), 1);
  perms.tasks = ["view"];
  perms.workflows = ["view"];
  assert.equal(inboxCount(shared), 0);
});
