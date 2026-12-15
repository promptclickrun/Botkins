// Phase 3: Task Actor roles (assignee/orchestrator/reviewers, bots + people), 1-to-1 migration,
// project to-do fold, multi-reviewer rules, team ACL, CLI commands, and shared List/Epics/Inbox view logic.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { Tasks, TASK_ROLES_CAPABILITY } from "../desktop/tasks.mjs";
import { authorize, defaultTeam, filterParts } from "../desktop/link/team.mjs";
import {
  actorKey,
  evaluateReviewState,
  memberCanAccessTask,
  taskAssignee,
  taskNeedsSpecificPerson,
  taskOrchestrator,
  taskReviewers,
} from "../desktop/link/task-roles.mjs";
import {
  buildEpicRollups,
  buildTaskInbox,
  effectiveAssignee,
  effectiveOrchestrator,
  effectiveReviewers,
  extractPrUrl,
  matchesQuickFilter,
  taskShortKey,
} from "../src/shared/taskViews.ts";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { externalActors } from "../src/shared/externalActors.ts";
import { emptyExternalPolicy } from "../src/shared/externalAgents.ts";
import { projectsApi } from "../desktop/terminal/control-projects.mjs";
import { ownerActor } from "../desktop/external-agents/principals.mjs";

test("terminal task selectors preserve the external actor and keep it out of the human Inbox", async t => {
  const { ws, tasks } = setup(t);
  t.after(() => ws.close());
  const principals = ws.inbox.principals;
  const { code } = principals.createInvitation({}, ownerActor());
  const { principalId: id } = principals.enroll(code, { name: "Gus" });
  const api = projectsApi({ workspace: ws, handlers: { saveTask: value => tasks.save(value) }, bot: id => ws.bot(id) });
  const ref = "external:" + id;
  const task = await api["tasks.add"]([{ title: "Draft", assignee: ref, status: "later" }]);
  assert.deepEqual(task.assignee, { kind: "external", id, name: "Gus" });
  assert.equal(api["tasks.list"]([{ assignee: ref }])[0].id, task.id);
  assert.deepEqual(api["tasks.inbox"]([{}]), []);
  await assert.rejects(api["tasks.add"]([{ title: "Invalid", orchestrator: ref }]), /orchestrate/);
});

test("external task choices require a two-way bot and access to this task and project", () => {
  const policy = emptyExternalPolicy();
  const all = { mode: "all", ids: [] };
  policy.bots.view = policy.bots.send = policy.bots.receive = all;
  policy.resources.tasks = { mode: "selected", ids: ["task"], actions: ["read", "write"] };
  const agent = { id: "g", profile: { name: "Gus" }, status: "active", effective: policy, activeCredentials: 1 };
  const choices = () => externalActors([agent], [{ id: "pip" }], "tasks", "task", "project");
  assert.deepEqual(choices(), []);
  policy.resources.projects = { ...all, actions: ["read"] };
  assert.deepEqual(choices(), [{ id: "g", name: "Gus" }]);
  assert.deepEqual(externalActors([agent], [{ id: "pip" }], "tasks"), []);
  assert.deepEqual(externalActors([agent], [{ id: "pip" }], "workflows", "flow"), []);
  policy.resources.workflows = { ...all, actions: ["read", "run"] };
  assert.deepEqual(externalActors([agent], [{ id: "pip" }], "workflows", "flow"), choices());
  policy.deny.bots.pip = ["send"];
  assert.deepEqual(choices(), []);
});

function setup(t, { team = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-task-roles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Set();
  const session = {
    on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
    emit: (event) => handlers.forEach((handler) => handler(event)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      const messageId = "msg:" + prompt.length;
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "Done." } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  const ws = new Workspace(
    dir,
    async () => ({ createSession: async () => session, resumeSession: async () => session }),
    () => {},
    { team: () => team },
  );
  return { ws, tasks: ws.tasks, pip: ws.state.bots[0].id, scout: ws.state.bots[1].id };
}

test("task-roles-v1 capability is advertised on Link when reviewTask and taskNotes exist", () => {
  assert.ok(linkCapabilities().includes(TASK_ROLES_CAPABILITY));
  const withoutReview = linkCapabilities(new Set(["saveTask", "moveTask"]));
  assert.equal(withoutReview.includes(TASK_ROLES_CAPABILITY), false);
});

test("1-to-1 migration populates Actor roles from legacy botId/orchestratorBotId/reviewerBotId", (t) => {
  const { ws, pip, scout } = setup(t);
  ws.state.tasks.push({
    id: "legacy-1",
    title: "Legacy task",
    body: "",
    botId: pip,
    orchestratorBotId: scout,
    review: "bot",
    priority: "normal",
    status: "later",
    createdBy: "person",
    createdAt: 1,
    updatedAt: 1,
  });
  ws.state.tasks.push({
    id: "legacy-2",
    title: "Legacy person review",
    body: "",
    botId: pip,
    review: "person",
    priority: "high",
    status: "review",
    createdBy: "person",
    createdAt: 2,
    updatedAt: 2,
  });
  const migrated = new Tasks(ws);
  const t1 = migrated.get("legacy-1");
  const t2 = migrated.get("legacy-2");
  assert.deepEqual(t1.assignee, { kind: "bot", id: pip });
  assert.deepEqual(t1.orchestrator, { kind: "bot", id: scout });
  assert.deepEqual(t1.reviewers, [{ kind: "bot", id: scout }]);
  assert.equal(t1.botId, pip, "legacy botId preserved");
  assert.equal(t1.orchestratorBotId, scout, "legacy orchestratorBotId preserved");
  assert.deepEqual(t2.assignee, { kind: "bot", id: pip });
  assert.deepEqual(t2.reviewers, [{ kind: "person", id: "owner" }]);
});

test("human assignee tasks stay off bot dispatcher and show up in that person's Inbox", (t) => {
  const team = defaultTeam();
  team.members.push({ id: "m_alice", name: "Alice", groupId: "g_everyone", joinedAt: 1 });
  const { tasks } = setup(t, { team });
  const id = tasks.save({
    title: "Sign vendor contract",
    assignee: { kind: "person", id: "m_alice" },
    reviewers: [{ kind: "person", id: "owner" }],
    status: "ready",
    priority: "high",
  });
  const task = tasks.get(id);
  assert.equal(task.botId, null);
  assert.deepEqual(taskAssignee(task), { kind: "person", id: "m_alice" });
  tasks.tick();
  assert.equal(task.status, "ready", "person-assigned tasks are never dispatched to a bot");
  assert.equal(taskNeedsSpecificPerson(task, "m_alice"), true);
  assert.equal(taskNeedsSpecificPerson(task, "owner"), false);
  const inboxAlice = buildTaskInbox(tasks.all, "m_alice");
  assert.equal(inboxAlice.length, 1);
  assert.equal(inboxAlice[0].reason, "assigned");
});

test("multi-reviewer reviewDecisions enforces reviewRule all vs any and request-changes sends back", (t) => {
  const team = defaultTeam();
  team.members.push({ id: "m_alice", name: "Alice", groupId: "g_everyone", joinedAt: 1 });
  const { tasks, pip, scout } = setup(t, { team });

  // Rule: "all" (2 reviewers: owner + m_alice)
  const idAll = tasks.save({
    title: "Ship schema migration",
    assignee: { kind: "bot", id: pip },
    orchestrator: { kind: "bot", id: scout },
    reviewers: [{ kind: "person", id: "owner" }, { kind: "person", id: "m_alice" }],
    reviewRule: "all",
    status: "ready",
  });
  tasks.move(idAll, "review");
  tasks.review(idAll, "approved", { actor: { kind: "person", id: "m_alice" }, note: "Looks solid" });
  const mid = tasks.get(idAll);
  assert.equal(mid.status, "review", "stays in review until all approve");
  assert.equal(mid.reviewDecisions["person:m_alice"].decision, "approved");
  assert.equal(evaluateReviewState(mid).pending.length, 1);

  tasks.review(idAll, "approved", { actor: { kind: "person", id: "owner" } });
  assert.equal(tasks.get(idAll).status, "done", "moves to done once all reviewers approve");

  // Rule: "any" (first approval completes immediately)
  const idAny = tasks.save({
    title: "Copy tweak",
    assignee: { kind: "bot", id: pip },
    reviewers: [{ kind: "person", id: "owner" }, { kind: "person", id: "m_alice" }],
    reviewRule: "any",
    status: "ready",
  });
  tasks.move(idAny, "review");
  tasks.review(idAny, "approved", { actor: { kind: "person", id: "m_alice" } });
  assert.equal(tasks.get(idAny).status, "done", "any rule completes on first approval");

  // Request changes sends back to ready with note
  const idReject = tasks.save({
    title: "Add billing webhook",
    assignee: { kind: "bot", id: pip },
    reviewers: [{ kind: "person", id: "m_alice" }],
    status: "ready",
  });
  tasks.move(idReject, "review");
  tasks.review(idReject, "changes_requested", { actor: { kind: "person", id: "m_alice" }, note: "Verify signature" });
  assert.equal(tasks.get(idReject).status, "ready");
  assert.equal(tasks.get(idReject).pendingNote?.text, "Verify signature");
});

test("project to-dos fold one-time into unassigned project tasks and stay synced both ways", (t) => {
  const { ws, tasks } = setup(t);
  const projId = ws.projects.create({ name: "Website" });
  const openTodo = ws.projects.addTodo(projId, "Publish changelog");
  const doneTodo = ws.projects.addTodo(projId, "Buy domain");
  ws.projects.updateTodo(projId, doneTodo.id, { done: true });

  // Tasks exist immediately via syncTodoTask, and re-running migrateProjectTodos is idempotent.
  assert.equal(tasks.migrateProjectTodos(), 0, "idempotent migration creates no duplicates");
  const foldedOpen = tasks.all.find((x) => x.todoId === openTodo.id);
  const foldedDone = tasks.all.find((x) => x.todoId === doneTodo.id);
  assert.ok(foldedOpen);
  assert.ok(foldedDone);
  assert.equal(foldedOpen.status, "later");
  assert.equal(foldedOpen.botId, null);
  assert.equal(foldedOpen.assignee, undefined);
  assert.equal(foldedDone.status, "done");

  // Moving folded task to done updates legacy project.todos too.
  tasks.move(foldedOpen.id, "done");
  assert.equal(ws.projects.todo(projId, openTodo.id).done, true);

  // Deleting project to-do removes the folded task cleanly.
  ws.projects.deleteTodo(projId, openTodo.id);
  assert.equal(tasks.all.some((x) => x.todoId === openTodo.id), false);
});

test("bot tools accept and return Actor roles (assignee, orchestrator, reviewers, review_rule, target_date)", async (t) => {
  const team = defaultTeam();
  team.members.push({ id: "m_alice", name: "Alice", groupId: "g_everyone", joinedAt: 1 });
  const { ws, tasks, pip, scout } = setup(t, { team });
  const chatId = ws.createChat(pip);
  const active = { stopped: false };
  ws.active.set(chatId, active);
  const tools = Object.fromEntries(tasks.tools(ws.bot(pip), ws.chat(chatId), { id: "r" }, active).map((x) => [x.name, x]));

  const epic = JSON.parse(
    await tools.task_create.handler({
      title: "Q4 Launch",
      kind: "epic",
      orchestrator: "self",
      target_date: "2026-12-20",
    }),
  );
  assert.equal(epic.kind, "epic");
  assert.equal(epic.targetDate, "2026-12-20");

  const created = JSON.parse(
    await tools.task_create.handler({
      title: "Draft press kit",
      parent: epic.id,
      assignee: { kind: "person", id: "m_alice" },
      orchestrator: { kind: "bot", id: scout },
      reviewers: [{ kind: "person", id: "owner" }, { kind: "bot", id: pip }],
      review_rule: "any",
      status: "ready",
    }),
  );
  assert.deepEqual(created.assignee, { kind: "person", id: "m_alice", name: "Alice" });
  assert.equal(created.reviewRule, "any");
  assert.equal(created.reviewers.length, 2);

  // task_update supports changing reviewers and assignee
  const updated = JSON.parse(
    await tools.task_update.handler({
      id: created.id,
      reviewers: ["owner"],
      review_rule: "all",
    }),
  );
  assert.equal(updated.reviewers.length, 1);
  assert.equal(updated.reviewRule, "all");
  assert.equal(updated.reviewers[0].id, "owner");
});

test("team ACL lets members view and act only on tasks assigned to them or where they are reviewer/orchestrator", () => {
  const team = defaultTeam();
  team.members.push({ id: "m_alice", name: "Alice", groupId: "g_everyone", joinedAt: 1 });
  team.members.push({ id: "m_bob", name: "Bob", groupId: "g_everyone", joinedAt: 1 });

  const taskAliceReview = {
    id: "t-alice-rev",
    title: "Review PR",
    body: "",
    botId: "pip",
    assignee: { kind: "bot", id: "pip" },
    reviewers: [{ kind: "person", id: "m_alice" }],
    priority: "normal",
    status: "review",
    createdBy: "person",
    createdAt: 1,
    updatedAt: 1,
  };
  const taskOwnerOnly = {
    id: "t-owner",
    title: "Owner secret task",
    body: "",
    botId: "pip",
    assignee: { kind: "bot", id: "pip" },
    reviewers: [{ kind: "person", id: "owner" }],
    priority: "normal",
    status: "review",
    createdBy: "person",
    createdAt: 2,
    updatedAt: 2,
  };

  assert.equal(memberCanAccessTask(taskAliceReview, "m_alice"), true);
  assert.equal(memberCanAccessTask(taskAliceReview, "m_bob"), false);

  const alicePrincipal = { kind: "member", memberId: "m_alice", name: "Alice", groupId: "g_everyone" };
  const lookups = { task: (id) => (id === taskAliceReview.id ? taskAliceReview : id === taskOwnerOnly.id ? taskOwnerOnly : null) };

  // Alice can review/move/read notes on her task, but not owner-only task or save/deleteTask.
  assert.equal(authorize(alicePrincipal, team, "reviewTask", [taskAliceReview.id, "approved"], lookups), "");
  assert.equal(authorize(alicePrincipal, team, "moveTask", [taskAliceReview.id, "done"], lookups), "");
  assert.equal(authorize(alicePrincipal, team, "taskNotes", [taskAliceReview.id], lookups), "");
  assert.notEqual(authorize(alicePrincipal, team, "reviewTask", [taskOwnerOnly.id, "approved"], lookups), "");
  assert.notEqual(authorize(alicePrincipal, team, "saveTask", [{ title: "Nope" }], lookups), "");
  assert.notEqual(authorize(alicePrincipal, team, "deleteTask", [taskAliceReview.id], lookups), "");

  // filterParts delivers only Alice's tasks to Alice, never Owner's private tasks.
  const filtered = filterParts({ tasks: [taskAliceReview, taskOwnerOnly], bots: [], chats: [] }, alicePrincipal, team);
  assert.deepEqual(filtered.tasks.map((x) => x.id), [taskAliceReview.id]);
});

test("shared taskViews helpers compute keys, PR links, epic roll-ups, inbox, and quick filters", () => {
  const epic = {
    id: "abcd1234-epic",
    kind: "epic",
    title: "Redesign",
    body: "",
    botId: null,
    orchestrator: { kind: "bot", id: "alfie" },
    targetDate: "2026-12-31",
    priority: "high",
    status: "later",
    createdBy: "person",
    createdAt: 1,
    updatedAt: 10,
  };
  const child1 = {
    id: "1111aaaa-task",
    title: "Build drawer",
    body: "See https://github.com/promptclickrun/Botkins/pull/701",
    botId: "glory",
    assignee: { kind: "bot", id: "glory" },
    reviewers: [{ kind: "person", id: "owner" }],
    parentId: epic.id,
    priority: "urgent",
    status: "review",
    createdBy: "person",
    createdAt: 2,
    updatedAt: 20,
  };
  const child2 = {
    id: "2222bbbb-task",
    title: "Fix blocker",
    body: "",
    botId: null,
    parentId: epic.id,
    priority: "normal",
    status: "blocked",
    problem: "Missing key",
    createdBy: "person",
    createdAt: 3,
    updatedAt: 30,
  };
  assert.equal(taskShortKey(epic), "E-ABCD");
  assert.equal(taskShortKey(child1), "T-1111");
  assert.equal(extractPrUrl(child1), "https://github.com/promptclickrun/Botkins/pull/701");
  assert.deepEqual(effectiveAssignee(child1), { kind: "bot", id: "glory" });
  assert.deepEqual(effectiveOrchestrator(epic), { kind: "bot", id: "alfie" });
  assert.equal(effectiveReviewers(child1, epic).length, 1);

  const rollups = buildEpicRollups([epic, child1, child2], [epic]);
  assert.equal(rollups.length, 1);
  assert.equal(rollups[0].counts.total, 2);
  assert.equal(rollups[0].counts.review, 1);
  assert.equal(rollups[0].counts.blocked, 1);
  assert.equal(rollups[0].blockers.length, 1);

  const inbox = buildTaskInbox([child1, child2], "owner", [{ id: "req1", title: "Approve deploy", chatId: "c1", botId: "alfie", at: 50 }]);
  assert.deepEqual(inbox.map((i) => i.reason), ["request", "review", "blocked"]);
  assert.equal(matchesQuickFilter(child1, "mine", "owner"), true);
  assert.equal(matchesQuickFilter(child2, "unassigned", "owner"), true);
  assert.equal(matchesQuickFilter(child1, "high", "owner"), true);
  assert.equal(actorKey({ kind: "person", id: "owner" }), "person:owner");
});

test("multi-bot reviewer handoff notifies the next pending bot reviewer and clears stale queued reviews", async (t) => {
  const { ws, tasks, pip, scout } = setup(t);
  const third = ws.state.bots[2].id;
  const settle = () => Promise.all([...ws.locks.values()].map((p) => p.catch(() => {})));

  const notified = [];
  ws.events.on("task.creatorNotified", (ev) => notified.push({ taskId: ev.task.id, chatId: ev.chatId, mode: ev.mode }));

  const id = tasks.save({
    title: "Dual bot review",
    assignee: { kind: "bot", id: third },
    reviewers: [{ kind: "bot", id: pip }, { kind: "bot", id: scout }],
    reviewRule: "all",
    status: "ready",
  });
  tasks.tick();
  await settle();
  await settle();

  const afterFinish = tasks.get(id);
  assert.equal(afterFinish.status, "review");
  assert.equal(afterFinish.reviewerBotId, pip, "first bot reviewer starts");
  assert.equal(notified.length, 1);

  // Inject a stale queued review for pip to verify review() clears it before waking scout.
  const staleChatId = ws.createChat(pip, "Stale");
  ws.queues.set(staleChatId, [{ id: "q-stale", taskReviewId: id, text: "stale", attachments: [] }]);

  // First bot reviewer approves -> should clear stale queue, advance reviewerBotId to scout, and notify scout.
  tasks.review(id, "approved", { actor: { kind: "bot", id: pip }, note: "Pip LGTM" });
  await settle();
  const afterPip = tasks.get(id);
  assert.equal(afterPip.status, "review");
  assert.equal(afterPip.reviewerBotId, scout, "hands off to second bot reviewer");
  assert.equal(ws.queues.has(staleChatId), false, "stale queued review cleared");
  assert.equal(notified.length, 2, "second bot reviewer was woken up");
  assert.equal(ws.chat(notified[1].chatId).botId, scout);

  // Second bot reviewer approves -> moves to done.
  tasks.review(id, "approved", { actor: { kind: "bot", id: scout }, note: "Scout LGTM" });
  assert.equal(tasks.get(id).status, "done");

  // Mixed bot + person reviewers with reviewRule: "all"
  const mixedId = tasks.save({
    title: "Mixed review",
    assignee: { kind: "bot", id: third },
    reviewers: [{ kind: "person", id: "owner" }, { kind: "bot", id: scout }],
    reviewRule: "all",
    status: "ready",
  });
  tasks.move(mixedId, "review");
  const beforeMixedNotified = notified.length;
  tasks.review(mixedId, "approved", { actor: { kind: "person", id: "owner" } });
  await settle();
  assert.equal(tasks.get(mixedId).status, "review");
  assert.equal(tasks.get(mixedId).reviewerBotId, scout);
  assert.equal(notified.length, beforeMixedNotified + 1, "notifies pending bot reviewer after person approves");
  tasks.review(mixedId, "approved", { actor: { kind: "bot", id: scout } });
  assert.equal(tasks.get(mixedId).status, "done");
});

test("zero-reviewer (auto-accept) owner task with no orchestrator moves directly to Done on completion", async (t) => {
  const { ws, tasks, pip } = setup(t);
  const settle = () => Promise.all([...ws.locks.values()].map((p) => p.catch(() => {})));
  const notified = [];
  ws.events.on("task.creatorNotified", (ev) => notified.push(ev));

  // Created by person with no orchestrator, explicit reviewers: []
  const idEmpty = tasks.save({
    title: "Auto-accept empty reviewers",
    assignee: { kind: "bot", id: pip },
    reviewers: [],
    status: "ready",
  });
  tasks.tick();
  await settle();
  assert.equal(tasks.get(idEmpty).status, "done", "moves straight to done without orchestrator");
  assert.equal(notified.length, 0, "does not fail or notify when there is no bot orchestrator/creator");

  // Created by person with review: "auto" and no orchestrator
  const idAuto = tasks.save({
    title: "Auto-accept mode",
    botId: pip,
    review: "auto",
    status: "ready",
  });
  tasks.tick();
  await settle();
  assert.equal(tasks.get(idAuto).status, "done", "review: auto moves straight to done for owner tasks");

  // Deleting a folded project to-do task also removes the project to-do so it doesn't resurrect on restart.
  const projId = ws.projects.create({ name: "Cleanup" });
  const todo = ws.projects.addTodo(projId, "Remove me");
  const folded = tasks.all.find((x) => x.todoId === todo.id);
  assert.ok(folded);
  tasks.remove(folded.id);
  assert.equal(ws.projects.get(projId).todos.some((x) => x.id === todo.id), false);
  assert.equal(tasks.migrateProjectTodos(), 0);
});
