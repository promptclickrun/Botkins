// Task pipelines ("task-pipelines-v1", desktop/pipelines.mjs and link/task-pipelines.mjs): stages and gates for tasks
// bound to a project's or an Epic's pipeline, the built-in Software pipeline end to end in a real git repository (Spec,
// a person's approval, Build in a worktree thread, Review with two reviewers and a send-back, Verify, Ship by Bring
// in), workflow task outputs, stage history kept across a restart, and tasks with no pipeline left exactly as before.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import {
  SOFTWARE_AUTONOMOUS_PIPELINE,
  SOFTWARE_AUTONOMOUS_PIPELINE_ID,
  SOFTWARE_PIPELINE,
  SOFTWARE_PIPELINE_ID,
  findPipeline,
  gateLabel,
  normalizeStages,
  pipelineIdOf,
  pipelineLanes,
  sendBackStage,
  stageOf,
  stageProgress,
  verdictOf,
} from "../desktop/link/task-pipelines.mjs";
import { taskNeedsSpecificPerson } from "../desktop/link/task-roles.mjs";
import { pipelineArgs } from "../desktop/link/methods.mjs";
import { authorize, defaultTeam } from "../desktop/link/team.mjs";
import { validateWorkflow } from "../desktop/workflow-fields.mjs";

const models = [{ id: "auto", name: "Auto" }];
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws, rounds = 40) {
  for (let i = 0; i < rounds; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}
/** Waits (real time: git runs in the background) until `check()` holds, settling turns between looks. */
async function waitFor(ws, check, what, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    ws.tasks.tick();
    await settle(ws, 3);
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("Timed out waiting: " + what);
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd } }).trim();

/** A workspace with a fake model client. `reply(prompt, chatId)` answers (default "Done."). `onSend` runs before the answer. */
function setup(t, { reply = () => null, onSend } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pipelines-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [] };
  let ws;
  const make = (id) => {
    const handlers = new Set();
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt }) {
        const chatId = ws.state.chats.find((c) => id.includes(c.id))?.id ?? id;
        log.sent.push({ session: id, chatId, prompt });
        await onSend?.(prompt, chatId);
        const messageId = id + ":" + log.sent.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: reply(prompt, chatId) ?? "Done." } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  const client = async () => ({
    createSession: async (config) => make(config.sessionId),
    resumeSession: async (sid) => make(sid),
    deleteSession: async () => {},
    listModels: async () => models,
  });
  ws = new Workspace(join(dir, "data"), client, () => {});
  return { ws, log, dir };
}

/** A git repository on main with one commit. */
function repo(dir) {
  const path = join(dir, "repo");
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "config", "user.name", "Test");
  git(path, "config", "user.email", "test@example.com");
  git(path, "config", "commit.gpgsign", "false");
  writeFileSync(join(path, "README.md"), "hello\n");
  git(path, "add", "-A");
  git(path, "commit", "-q", "-m", "first");
  return path;
}

const bots = (ws) => ws.state.bots.map((b) => b.id);

// ── Shared rules ────────────────────────────────────────────────────────────────────────────

test("the Software pipeline and the shared stage rules", () => {
  assert.deepEqual(SOFTWARE_PIPELINE.stages.map((s) => s.name), ["Spec", "Build", "Review", "Verify", "Ship"]);
  assert.deepEqual(SOFTWARE_PIPELINE.stages.map((s) => s.mappedStatus), ["working", "working", "review", "review", "review"]);
  assert.deepEqual(SOFTWARE_PIPELINE.stages.map((s) => s.exitGate.kind), ["person_approval", "auto", "reviewers_all", "checks_pass", "merged"]);
  assert.equal(SOFTWARE_PIPELINE.stages[1].entryAction.where, "worktree");
  assert.equal(findPipeline([], SOFTWARE_PIPELINE_ID), SOFTWARE_PIPELINE);
  assert.equal(sendBackStage(SOFTWARE_PIPELINE, "review").id, "build");
  assert.equal(sendBackStage(SOFTWARE_PIPELINE, "spec"), null);
  assert.equal(verdictOf("All good.\nVerdict: pass"), "pass");
  assert.equal(verdictOf("verdict: FAILED - tests"), "fail");
  assert.equal(verdictOf("no verdict here"), null);
  assert.equal(gateLabel({ kind: "reviewers_all" }), "All reviewers approve");
  // Stages are checked: names, unique ids, send-backs only to earlier stages.
  assert.throws(() => normalizeStages([], { strict: true }), /at least one stage/);
  assert.throws(() => normalizeStages([{ name: "A", mappedStatus: "working", exitGate: { kind: "auto", sendBackTo: "b" } }, { name: "B", mappedStatus: "review" }], { strict: true }), /earlier stage/);
  const stages = normalizeStages([{ name: "Plan", mappedStatus: "working" }, { name: "Plan", mappedStatus: "review", exitGate: "person_approval" }]);
  assert.deepEqual(stages.map((s) => s.id), ["plan", "plan-2"]);
  assert.equal(stages[1].exitGate.kind, "person_approval");
  assert.throws(() => normalizeStages([{ name: "X", mappedStatus: "nowhere" }], { strict: true }), /lane/);
  // Which pipeline a task follows: its own, its Epic's, else its project's.
  const tasks = [{ id: "e", kind: "epic", pipelineId: "p-epic" }, { id: "t", parentId: "e", projectId: "pr" }, { id: "u", projectId: "pr" }, { id: "v" }];
  const projects = [{ id: "pr", defaultPipelineId: "p-proj" }];
  assert.equal(pipelineIdOf(tasks[1], { tasks, projects }), "p-epic");
  assert.equal(pipelineIdOf(tasks[2], { tasks, projects }), "p-proj");
  assert.equal(pipelineIdOf(tasks[3], { tasks, projects }), null);
  assert.equal(pipelineIdOf({ id: "w", pipelineId: "own", projectId: "pr" }, { tasks, projects }), "own");
  // Board lanes from the pipeline's stages, Done last.
  const lanes = pipelineLanes(SOFTWARE_PIPELINE, [
    { id: "a", status: "ready", stageId: "build" },
    { id: "b", status: "review", stageId: "review" },
    { id: "c", status: "done", stageId: "ship" },
    { id: "d", kind: "epic", status: "ready" },
  ]);
  assert.deepEqual(lanes.map((l) => l.name), ["Spec", "Build", "Review", "Verify", "Ship", "Done"]);
  assert.deepEqual(lanes.map((l) => l.tasks.map((x) => x.id)), [[], ["a"], ["b"], [], [], ["c"]]);
  assert.equal(pipelineLanes(null, []), null, "no pipeline: the six lanes stay");
  // A task's stage without stageId falls back to its lane.
  assert.equal(stageOf({ id: "x", status: "review" }, SOFTWARE_PIPELINE).id, "review");
  const strip = stageProgress({ id: "x", status: "review", stageId: "review", gate: { stageId: "review" }, stageHistory: [{ stageId: "spec", name: "Spec", enteredAt: 1, exitedAt: 2, outcome: "passed" }, { stageId: "review", name: "Review", enteredAt: 5 }] }, SOFTWARE_PIPELINE, 10);
  assert.deepEqual(strip.map((s) => s.state), ["done", "done", "waiting", "upcoming", "upcoming"]);
  assert.equal(strip[2].forMs, 5);
});

test("validateWorkflow accepts a pipeline with no steps and checks task outputs", () => {
  assert.equal(validateWorkflow({ mode: "pipeline", stages: SOFTWARE_PIPELINE.stages, nodes: [], edges: [] }).valid, true);
  assert.equal(validateWorkflow({ mode: "pipeline", stages: [], nodes: [], edges: [] }).valid, false);
  const wf = (config) => ({ nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: {} }, { id: "o", kind: "output", config: { destination: "task", ...config } }], edges: [{ from: "t", to: "o" }] });
  assert.equal(validateWorkflow(wf({ action: "create", title: "Fix {{trigger.title}}" })).valid, true);
  assert.match(validateWorkflow(wf({ action: "create" })).errors.join(" "), /needs a title/);
  assert.match(validateWorkflow(wf({ action: "move", taskId: "{{id}}" })).errors.join(" "), /lane or a stage/);
  assert.match(validateWorkflow(wf({ action: "note", taskId: "x" })).errors.join(" "), /note's text/);
  assert.match(validateWorkflow(wf({ action: "explode" })).errors.join(" "), /Unknown task action/);
});

test("the link cuts pipeline calls to their shape, and members act only on their own gates", () => {
  assert.deepEqual(pipelineArgs("taskStageGate", ["t1", "approve", "ok", "extra"]), ["t1", "approve", "ok"]);
  assert.throws(() => pipelineArgs("taskStageGate", ["t1", "merge"]), /approve, send_back or ship/);
  assert.deepEqual(pipelineArgs("setProjectPipeline", ["p1", ""]), ["p1", null]);
  assert.deepEqual(pipelineArgs("taskPipelines", [undefined]), [null]);
  assert.throws(() => pipelineArgs("saveTaskPipeline", [{ name: "x", stages: [] }]), /1 to 12 stages/);
  assert.deepEqual(pipelineArgs("saveTaskPipeline", [{ name: "Mine", stages: [{ name: "A" }], evil: 1 }]), [{ name: "Mine", stages: [{ name: "A" }] }]);
  assert.equal(pipelineArgs("listChats", []), null);
  const team = defaultTeam();
  team.members.push({ id: "m_1", name: "Ada", groupId: "g_everyone", joinedAt: 1 });
  const principal = { kind: "member", memberId: "m_1", name: "Ada", groupId: "g_everyone" };
  const gated = { id: "t", status: "review", gate: { kind: "person_approval", waitingOn: [{ kind: "person", id: "m_1" }] } };
  const other = { id: "u", status: "review", gate: { kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }] } };
  const lookups = { task: (id) => [gated, other].find((x) => x.id === id) };
  assert.equal(authorize(principal, team, "taskStageGate", ["t", "approve"], lookups), "");
  assert.notEqual(authorize(principal, team, "taskStageGate", ["u", "approve"], lookups), "");
  assert.notEqual(authorize(principal, team, "saveTaskPipeline", [{}], lookups), "", "making pipelines is the owner's");
  assert.equal(taskNeedsSpecificPerson(gated, "m_1"), true, "a gate that waits on a member is in their Inbox");
  assert.equal(taskNeedsSpecificPerson(gated, "owner"), false);
});

// ── Backward compatibility ──────────────────────────────────────────────────────────────────

test("a task with no pipeline keeps the six lanes exactly as before", async (t) => {
  const { ws } = setup(t);
  const [botId] = bots(ws);
  const projectId = ws.projects.create({ name: "Plain" });
  const id = ws.tasks.save({ title: "Write notes", botId, status: "ready", review: "person", projectId });
  const task = ws.tasks.get(id);
  assert.equal(task.pipelineId, undefined);
  assert.equal(task.stageId, undefined);
  ws.tasks.tick();
  await settle(ws);
  assert.equal(task.status, "review", "it finishes to Review for the person, as before");
  assert.equal(task.stageHistory, undefined);
  ws.tasks.move(id, "done");
  assert.equal(task.status, "done");
});

// ── The Software pipeline end to end ───────────────────────────────────────────────────────

test("Software pipeline: Spec, approval, Build in a worktree, Review with send-back, Verify, Ship", async (t) => {
  let verdicts = ["Verdict: pass"];
  const { ws, log, dir } = setup(t, {
    reply: (prompt) => {
      if (prompt.includes("Stage 1 of 5: Spec")) return "- [ ] The greeting says hi";
      if (prompt.includes("Stage 4 of 5: Verify")) return "Ran the tests.\n" + verdicts.shift();
      if (prompt.includes("Stage 2 of 5: Build")) return "Built it.";
      return null;
    },
    onSend: async (prompt, chatId) => {
      // The builder writes and commits in its worktree.
      if (!prompt.includes("Stage 2 of 5: Build")) return;
      const chat = ws.state.chats.find((c) => c.id === chatId);
      if (!chat?.job?.path) return;
      writeFileSync(join(chat.job.path, "hello.txt"), "hi " + Date.now() + "\n");
      git(chat.job.path, "add", "-A");
      git(chat.job.path, "commit", "-q", "-m", "build");
    },
  });
  const [builder, reviewerA, reviewerB] = bots(ws);
  assert.ok(reviewerB, "the starter has three bots");
  const folder = repo(dir);
  const projectId = ws.projects.create({ name: "App", folder });
  // Bind the Software pipeline to the project; a new task joins it at Spec.
  assert.equal(ws.pipelines.setProject(projectId, SOFTWARE_PIPELINE_ID), SOFTWARE_PIPELINE_ID);
  const id = ws.tasks.save({
    title: "Say hi",
    body: "Add a greeting.",
    assignee: { kind: "bot", id: builder },
    orchestrator: { kind: "bot", id: builder },
    reviewers: [{ kind: "bot", id: reviewerA }, { kind: "person", id: "owner" }],
    status: "ready",
    projectId,
  });
  const task = ws.tasks.get(id);
  assert.equal(task.pipelineId, SOFTWARE_PIPELINE_ID);
  assert.equal(task.stageId, "spec");
  assert.equal(task.status, "ready");

  // Spec: the orchestrator writes criteria; the gate waits for a person.
  ws.tasks.tick();
  await settle(ws);
  assert.equal(task.stageId, "spec");
  assert.equal(task.status, "review");
  assert.equal(task.gate.kind, "person_approval");
  assert.deepEqual(task.gate.waitingOn, [{ kind: "person", id: "owner" }]);
  assert.match(task.stageResults.spec, /greeting says hi/);
  assert.equal(taskNeedsSpecificPerson(task, "owner"), true, "the gate is in the owner's Inbox");
  const card = ws.state.chats.find((c) => c.projectChat)?.messages.findLast((m) => m.projectCard?.taskId === id);
  assert.ok(!card || card.projectCard.stage === "Spec", "a project card names the stage when the project chat exists");

  // The person approves: Build starts in a git worktree thread linked to the task.
  await ws.pipelines.decide(id, "approve", { actor: { kind: "person", id: "owner" } });
  assert.equal(task.stageId, "build");
  assert.equal(task.status, "ready");
  await waitFor(ws, () => task.stageId === "review", "Build to finish");
  assert.ok(task.threadChatId, "the task has a worktree thread");
  const thread = ws.chat(task.threadChatId);
  assert.equal(thread.job.where, "worktree");
  assert.equal(thread.job.taskId, id);
  assert.equal(task.branch, thread.job.branch);
  assert.match(task.branch, /say-hi/, "the branch is named after the task");
  assert.ok(existsSync(join(thread.job.path, "hello.txt")), "the build committed in the worktree");
  assert.ok(log.sent.some((s) => s.prompt.includes("The greeting says hi") && s.prompt.includes("Stage 2 of 5: Build")), "Build reads the Spec's criteria");

  // Review: two reviewers (a bot and the owner), all must approve.
  assert.equal(task.stageId, "review");
  assert.equal(task.status, "review");
  assert.equal(task.gate.kind, "reviewers_all");
  assert.equal(task.gate.waitingOn.length, 2);
  // The bot reviewer approves through task_update (status done).
  await ws.pipelines.decide(id, "approve", { actor: { kind: "bot", id: reviewerA } });
  assert.equal(task.stageId, "review", "one of two approvals keeps it in Review");
  // The owner sends it back to Build with a note.
  await ws.pipelines.decide(id, "send_back", { actor: { kind: "person", id: "owner" }, note: "Say hello instead." });
  assert.equal(task.stageId, "build");
  assert.equal(task.pendingNote.text, "Say hello instead.");
  const reviewEntry = task.stageHistory.findLast((h) => h.stageId === "review");
  assert.equal(reviewEntry.outcome, "sent_back");
  // Build runs again in the same worktree thread, with the feedback.
  const threadBefore = task.threadChatId;
  await waitFor(ws, () => task.stageId === "review", "the second Build");
  assert.equal(task.threadChatId, threadBefore, "the same worktree thread continues");
  assert.ok(log.sent.some((s) => s.chatId === threadBefore && s.prompt.includes("Say hello instead.")), "the builder sees the note");
  // Both approve this time.
  await ws.pipelines.decide(id, "approve", { actor: { kind: "bot", id: reviewerA } });
  await ws.pipelines.decide(id, "approve", { actor: { kind: "person", id: "owner" } });

  // Verify: the verifier (the assignee here) works in the same worktree; a pass moves on.
  assert.equal(task.stageId, "verify");
  await waitFor(ws, () => task.stageId === "ship" && task.status === "review", "Verify to pass");

  // Ship: Bring in waits for a person (it can't be undone); bringing in passes the gate and finishes the task.
  assert.equal(task.status, "review");
  assert.equal(task.gate.reason, "bring_in");
  await ws.pipelines.decide(id, "approve", { actor: { kind: "person", id: "owner" } });
  assert.equal(task.status, "done");
  assert.ok(task.mergedSha, "the merge commit is kept");
  assert.equal(task.mergeCommit, task.mergedSha, "mergeCommit stays aligned with mergedSha");
  assert.equal(git(folder, "show", "HEAD:hello.txt").startsWith("hi"), true, "the work is on main");
  assert.deepEqual(
    task.stageHistory.map((h) => [h.stageId, h.outcome]),
    [["spec", "passed"], ["build", "passed"], ["review", "sent_back"], ["build", "passed"], ["review", "passed"], ["verify", "passed"], ["ship", "passed"]],
  );
  assert.ok(task.stageHistory.every((h) => h.enteredAt && h.exitedAt && h.byName));

  // The stage history and the binding survive a restart (desktop/workspace-file.mjs keeps the project field).
  ws.close();
  const again = new Workspace(join(dir, "data"), async () => ({ listModels: async () => models }), () => {});
  t.after(() => again.close());
  assert.equal(again.state.projects.find((p) => p.id === projectId).defaultPipelineId, SOFTWARE_PIPELINE_ID);
  const reread = again.state.tasks.find((x) => x.id === id);
  assert.equal(reread.stageHistory.length, 7);
  assert.equal(reread.pipelineId, SOFTWARE_PIPELINE_ID);
  assert.equal(reread.branch, task.branch);
});

test("a failed verify sends the task back to Build with the verifier's reply", async (t) => {
  const { ws } = setup(t, { reply: (prompt) => (prompt.includes("Verify") && prompt.includes("Stage 2 of 3") ? "Tests broke.\nVerdict: fail" : null) });
  const [builder] = bots(ws);
  const pipeline = ws.pipelines.save({
    name: "Small",
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee" }, exitGate: { kind: "auto" } },
      { name: "Verify", mappedStatus: "review", entryAction: { kind: "run", actor: "verifier", prompt: "Verify." }, exitGate: { kind: "checks_pass" } },
      { name: "Approve", mappedStatus: "review", exitGate: { kind: "person_approval" } },
    ],
  });
  assert.equal(pipeline.mode, "pipeline");
  const id = ws.tasks.save({ title: "Tidy", botId: builder, status: "ready", pipelineId: pipeline.id });
  const task = ws.tasks.get(id);
  ws.tasks.tick();
  for (let i = 0; i < 40 && !(task.stageId === "build" && task.stageHistory.length > 2); i++) {
    await settle(ws, 5);
    ws.tasks.tick();
  }
  const verify = task.stageHistory.find((h) => h.stageId === "verify");
  assert.equal(verify.outcome, "sent_back");
  assert.match(verify.note, /Tests broke/);
  assert.equal(task.stageId, "build");
});

// ── Binding, moves and bot tools ────────────────────────────────────────────────────────────

test("an Epic's pipeline wins over the project's, and moves keep the stage history", async (t) => {
  const { ws } = setup(t);
  const [botId] = bots(ws);
  const projectId = ws.projects.create({ name: "Mixed" });
  const mine = ws.pipelines.save({ name: "Two step", projectId, stages: [{ name: "Do", mappedStatus: "working", entryAction: { kind: "run" } }, { name: "Check", mappedStatus: "review", exitGate: { kind: "person_approval" } }] });
  ws.pipelines.setProject(projectId, mine.id);
  const epicId = ws.tasks.save({ title: "Epic", kind: "epic", projectId, pipelineId: SOFTWARE_PIPELINE_ID });
  const child = ws.tasks.get(ws.tasks.save({ title: "Child", botId, parentId: epicId, projectId }));
  const loose = ws.tasks.get(ws.tasks.save({ title: "Loose", botId, projectId }));
  assert.equal(child.pipelineId, SOFTWARE_PIPELINE_ID);
  assert.equal(loose.pipelineId, mine.id);
  assert.equal(loose.status, "later", "a task in Later waits in its first stage");
  // A drag to a stage runs its entry action.
  ws.pipelines.moveTo(loose.id, "check", { note: "Skip ahead" });
  assert.equal(loose.stageId, "check");
  assert.equal(loose.status, "later", "Later stays parked");
  ws.tasks.move(loose.id, "ready");
  assert.equal(loose.status, "review");
  assert.equal(loose.gate.kind, "person_approval");
  // A lane move to Done from a gate is an approval.
  await ws.tasks.move(loose.id, "done");
  assert.equal(loose.status, "done");
  assert.deepEqual(loose.stageHistory.map((h) => h.outcome), ["moved", "passed"]);
  // Leaving the pipeline keeps the history and goes back to plain lanes.
  ws.pipelines.setTask(child.id, null);
  assert.equal(child.pipelineId, undefined);
  assert.equal(child.stageHistory.at(-1).outcome, "moved");
  // A project pipeline that is removed leaves its tasks on the plain lanes.
  const again = ws.tasks.get(ws.tasks.save({ title: "Again", botId, projectId }));
  ws.pipelines.remove(mine.id);
  assert.equal(again.pipelineId, undefined);
  assert.equal(ws.state.projects.find((p) => p.id === projectId).defaultPipelineId, undefined);
  assert.throws(() => ws.pipelines.remove(SOFTWARE_PIPELINE_ID), /built-in/);
});

test("bots attach a pipeline with task_create, and a person-assigned stage waits in their Inbox", async (t) => {
  const { ws } = setup(t);
  const [botId] = bots(ws);
  const bot = ws.state.bots[0];
  const chatId = ws.createChat(botId, "Plan");
  const chat = ws.chat(chatId);
  const run = { id: "r1", chatId };
  const turn = { run, chat };
  ws.active.set(chatId, turn);
  t.after(() => ws.active.delete(chatId));
  const tools = Object.fromEntries(ws.tasks.tools(bot, chat, run, turn).map((tool) => [tool.name, tool]));
  assert.ok(tools.task_create.parameters.properties.pipeline, "task_create takes a pipeline");
  const epic = JSON.parse(await tools.task_create.handler({ title: "Ship v2", kind: "epic", pipeline: "Software" }, {}));
  assert.equal(epic.pipeline, "Software");
  const made = JSON.parse(await tools.task_create.handler({ title: "Design", parent: epic.id, assignee: "owner", status: "ready" }, {}));
  assert.equal(made.pipeline, "Software");
  assert.equal(made.stage, "Spec");
  const task = ws.tasks.get(made.id);
  // The Spec's orchestrator is the epic's bot; with a person assignee and no orchestrator the person would get it.
  assert.equal(task.stageId, "spec");
  await assert.rejects(() => tools.task_create.handler({ title: "Bad", pipeline: "Nope" }, {}), /No pipeline/);
  // Move a task by stage name with task_update.
  const moved = JSON.parse(await tools.task_update.handler({ id: made.id, stage: "Review" }, {}));
  assert.equal(moved.stage, "Review");
});

// ── Workflow task outputs ───────────────────────────────────────────────────────────────────

test("workflow task outputs create, move, assign and note tasks, scoped to the workflow's project", async (t) => {
  const { ws } = setup(t);
  const [botA, botB] = bots(ws);
  const projectId = ws.projects.create({ name: "Ops" });
  const otherProject = ws.projects.create({ name: "Other" });
  const wf = ws.workflows.create({
    name: "Triage",
    projectId,
    nodes: [
      { id: "t", kind: "trigger", triggerKind: "manual", config: {} },
      { id: "c", kind: "output", config: { destination: "task", action: "create", title: "Look at {{topic}}", template: "From the workflow.", assignee: botA, status: "later" } },
      { id: "a", kind: "output", config: { destination: "task", action: "assign", taskId: "{{taskId}}", assignee: botB, reviewers: ["owner"] } },
      { id: "m", kind: "output", config: { destination: "task", action: "move", taskId: "{{taskId}}", status: "ready" } },
      { id: "n", kind: "output", config: { destination: "task", action: "note", taskId: "{{taskId}}", template: "Filed by triage.", noteKind: "finding" } },
    ],
    edges: [{ from: "t", to: "c" }, { from: "c", to: "a" }, { from: "a", to: "m" }, { from: "m", to: "n" }],
  });
  assert.equal(wf.projectId, projectId);
  const started = ws.workflows.runManual(wf.id, { inputs: { topic: "the logs" } });
  const done = await ws.workflows.waitForRun(started.id);
  const run = ws.workflows.getRun(started.id);
  assert.equal(run.status, "completed", JSON.stringify([run.error, ...Object.values(run.steps).map((s) => s.error).filter(Boolean)]));
  const made = ws.state.tasks.find((x) => x.title === "Look at the logs");
  assert.ok(made);
  assert.equal(made.projectId, projectId, "a scoped workflow makes its tasks in its project");
  assert.equal(made.createdBy, "workflow:" + wf.id);
  assert.equal(made.botId, botB);
  assert.deepEqual(made.reviewers, [{ kind: "person", id: "owner" }]);
  assert.ok(["ready", "working", "review"].includes(made.status));
  assert.equal(ws.notes.list.find((n) => n.taskId === made.id)?.text, "Filed by triage.");
  // A scoped workflow refuses to touch another project's task.
  const foreign = ws.tasks.save({ title: "Foreign", projectId: otherProject });
  const mover = ws.workflows.create({
    name: "Mover",
    projectId,
    nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: {} }, { id: "m", kind: "output", config: { destination: "task", action: "move", taskId: foreign, status: "done" } }],
    edges: [{ from: "t", to: "m" }],
  });
  const failed = await ws.workflows.waitForRun(ws.workflows.runManual(mover.id).id);
  assert.equal(failed.status, "failed");
  assert.equal(ws.tasks.get(foreign).status, "later");
  // A project-scoped task trigger hears only that project's tasks.
  const watcher = ws.workflows.create({
    name: "Watcher",
    projectId,
    nodes: [{ id: "t", kind: "trigger", triggerKind: "task", config: { event: "created" } }, { id: "o", kind: "output", config: { destination: "feed", template: "{{title}}" } }],
    edges: [{ from: "t", to: "o" }],
  });
  const before = ws.state.workflowRuns.filter((r) => r.workflowId === watcher.id).length;
  ws.tasks.save({ title: "Elsewhere", projectId: otherProject });
  ws.tasks.save({ title: "Here", projectId });
  await settle(ws);
  assert.equal(ws.state.workflowRuns.filter((r) => r.workflowId === watcher.id).length, before + 1);
});

test("a pipeline is a workflow in pipeline mode, listed with the built-in one", (t) => {
  const { ws } = setup(t);
  const projectId = ws.projects.create({ name: "Lib" });
  const saved = ws.pipelines.save({ name: "Docs", projectId, stages: [{ name: "Draft", mappedStatus: "working" }, { name: "Edit", mappedStatus: "review", exitGate: { kind: "person_approval" } }] });
  const wf = ws.state.workflows.find((w) => w.id === saved.id);
  assert.equal(wf.mode, "pipeline");
  assert.equal(wf.projectId, projectId);
  assert.deepEqual(ws.pipelines.list(projectId).map((p) => p.name), ["Software", "Software (Autonomous)", "Docs"]);
  assert.deepEqual(ws.pipelines.list(ws.projects.create({ name: "Other" })).map((p) => p.name), ["Software", "Software (Autonomous)"], "a project's own pipeline is listed only for it");
  const edited = ws.pipelines.save({ id: saved.id, name: "Docs 2", projectId, stages: [{ name: "Draft", mappedStatus: "working" }] });
  assert.equal(edited.name, "Docs 2");
  assert.equal(ws.state.workflows.find((w) => w.id === saved.id).stages.length, 1);
  const copy = ws.pipelines.save({ ...SOFTWARE_PIPELINE, name: "My Software" });
  assert.notEqual(copy.id, SOFTWARE_PIPELINE_ID, "saving the built-in one makes a copy");
  assert.throws(() => ws.pipelines.save({ name: "Bad", stages: [] }), /at least one stage/);
});

test("the window's shared pipeline rules (src/shared/taskPipelines.ts) match the computer's", async () => {
  const shared = await import("../src/shared/taskPipelines.ts");
  assert.deepEqual(shared.SOFTWARE_PIPELINE, JSON.parse(JSON.stringify(SOFTWARE_PIPELINE)));
  assert.deepEqual(shared.SOFTWARE_AUTONOMOUS_PIPELINE, JSON.parse(JSON.stringify(SOFTWARE_AUTONOMOUS_PIPELINE)));
  const task = { id: "t", status: "review", stageId: "verify", gate: { stageId: "verify", kind: "checks_pass", waitingOn: [{ kind: "person", id: "owner" }], since: 1, reason: "verdict" }, stageHistory: [{ stageId: "verify", name: "Verify", enteredAt: 1 }] };
  assert.deepEqual(shared.stageProgress(task, shared.SOFTWARE_PIPELINE, 9), stageProgress(task, SOFTWARE_PIPELINE, 9));
  const tasks = [{ id: "a", status: "ready", stageId: "build" }, { id: "b", status: "done" }];
  assert.deepEqual(shared.pipelineLanes(shared.SOFTWARE_PIPELINE, tasks), pipelineLanes(SOFTWARE_PIPELINE, tasks));
  assert.equal(shared.gateLabel({ kind: "merged" }), gateLabel({ kind: "merged" }));
  assert.deepEqual(shared.findPipeline([{ id: "w", name: "W", mode: "pipeline", stages: [] }], "w")?.id, "w");
  assert.equal(shared.gateActions(task)?.approve, "Checks passed");
});

test("Software (Autonomous) runs Spec, Build, Review (bot-only), Verify, and Ship without human approval", async (t) => {
  const { ws, dir } = setup(t, {
    reply: (prompt) => {
      if (prompt.includes("Stage 1 of 5: Spec")) return "- [ ] Ship autonomously";
      if (prompt.includes("Stage 2 of 5: Build")) return "Implemented.";
      if (prompt.includes("Stage 4 of 5: Verify")) return "All checks green.\nVerdict: pass";
      return null;
    },
    onSend: async (prompt, chatId) => {
      if (!prompt.includes("Stage 2 of 5: Build")) return;
      const chat = ws.state.chats.find((c) => c.id === chatId);
      if (!chat?.job?.path) return;
      writeFileSync(join(chat.job.path, "auto.txt"), "shipped without human gate\n");
      git(chat.job.path, "add", "-A");
      git(chat.job.path, "commit", "-q", "-m", "autonomous build");
    },
  });
  const [builder, reviewerBot] = bots(ws);
  const folder = repo(dir);
  const projectId = ws.projects.create({ name: "AutoApp", folder });
  assert.equal(ws.pipelines.setProject(projectId, SOFTWARE_AUTONOMOUS_PIPELINE_ID), SOFTWARE_AUTONOMOUS_PIPELINE_ID);
  assert.equal(findPipeline([], SOFTWARE_AUTONOMOUS_PIPELINE_ID), SOFTWARE_AUTONOMOUS_PIPELINE);

  const id = ws.tasks.save({
    title: "Autonomous ship",
    body: "Run end to end with no human gate.",
    assignee: { kind: "bot", id: builder },
    orchestrator: { kind: "bot", id: builder },
    reviewers: [{ kind: "bot", id: reviewerBot }],
    status: "ready",
    projectId,
  });
  const task = ws.tasks.get(id);
  assert.equal(task.pipelineId, SOFTWARE_AUTONOMOUS_PIPELINE_ID);
  assert.equal(task.stageId, "spec");

  // Spec passes automatically to Build, Build passes to Review without any person gate.
  await waitFor(ws, () => task.stageId === "review", "Spec and Build to reach Review autonomously");
  assert.equal(task.gate.kind, "reviewers_all");
  assert.deepEqual(task.gate.waitingOn, [{ kind: "bot", id: reviewerBot }]);
  assert.equal(taskNeedsSpecificPerson(task, "owner"), false);

  // Bot reviewer approves; Verify runs and passes; Ship brings the branch in automatically to Done.
  await ws.pipelines.decide(id, "approve", { actor: { kind: "bot", id: reviewerBot } });
  await waitFor(ws, () => task.status === "done", "Verify and autonomous Ship to finish");
  assert.ok(task.mergedSha, "autonomous Bring in records the merge commit");
  assert.equal(git(folder, "show", "HEAD:auto.txt"), "shipped without human gate");
  assert.deepEqual(
    task.stageHistory.map((h) => [h.stageId, h.outcome]),
    [["spec", "passed"], ["build", "passed"], ["review", "passed"], ["verify", "passed"], ["ship", "passed"]],
  );
  assert.throws(() => ws.pipelines.remove(SOFTWARE_AUTONOMOUS_PIPELINE_ID), /built-in/);
});

test("autonomous Ship blocks cleanly when bring-in hits a merge conflict", async (t) => {
  const { ws, dir } = setup(t, {
    reply: (prompt) => {
      if (prompt.includes("Stage 1 of 2: Build")) return "Built.";
      return null;
    },
    onSend: async (prompt, chatId) => {
      if (!prompt.includes("Stage 1 of 2: Build")) return;
      const chat = ws.state.chats.find((c) => c.id === chatId);
      if (!chat?.job?.path) return;
      writeFileSync(join(chat.job.path, "README.md"), "branch version\n");
      git(chat.job.path, "add", "-A");
      git(chat.job.path, "commit", "-q", "-m", "branch edit");
      // Make a conflicting commit on main while the worktree runs.
      writeFileSync(join(dir, "repo", "README.md"), "main version\n");
      git(join(dir, "repo"), "add", "-A");
      git(join(dir, "repo"), "commit", "-q", "-m", "main edit");
    },
  });
  const [builder] = bots(ws);
  const folder = repo(dir);
  const projectId = ws.projects.create({ name: "ConflictApp", folder });
  const pipe = ws.pipelines.save({
    name: "Auto Ship",
    projectId,
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree" }, exitGate: { kind: "auto" } },
      { name: "Ship", mappedStatus: "working", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "auto" } },
    ],
  });
  const id = ws.tasks.save({ title: "Conflicting change", assignee: { kind: "bot", id: builder }, status: "ready", projectId, pipelineId: pipe.id });
  const task = ws.tasks.get(id);
  await waitFor(ws, () => task.status === "blocked", "conflicting autonomous ship to block");
  assert.equal(task.stageId, "ship");
  assert.match(task.problem, /clashes with your checkout/i);
});

/** A Build → autonomous Ship pipeline whose Build commits a new file in the task's worktree (feature.txt first). */
function shipSetup(t, { gh } = {}) {
  let n = 0;
  const ctx = setup(t, {
    reply: (prompt) => (prompt.includes("Stage 1 of 2: Build") ? "Added the feature and checked it." : null),
    onSend: async (prompt, chatId) => {
      if (!prompt.includes("Stage 1 of 2: Build")) return;
      const chat = ctx.ws.state.chats.find((c) => c.id === chatId);
      if (!chat?.job?.path) return;
      writeFileSync(join(chat.job.path, n++ ? "feature-" + n + ".txt" : "feature.txt"), "new\n");
      git(chat.job.path, "add", "-A");
      git(chat.job.path, "commit", "-q", "-m", "build");
    },
  });
  const { ws, dir } = ctx;
  const folder = repo(dir);
  const projectId = ws.projects.create({ name: "ShipApp", folder });
  const pipe = ws.pipelines.save({
    name: "Auto Ship",
    projectId,
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree" }, exitGate: { kind: "auto" } },
      { name: "Ship", mappedStatus: "working", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "auto" } },
    ],
  });
  const calls = [];
  ws.jobs.checkPollMs = 5;
  ws.jobs.gh = async (args, opts) => {
    calls.push(args);
    return gh(args, opts, calls);
  };
  const add = (title, extra = {}) => ws.tasks.get(ws.tasks.save({ title, assignee: { kind: "bot", id: bots(ws)[0] }, status: "ready", projectId, pipelineId: pipe.id, ...extra }));
  return { ...ctx, folder, projectId, pipe, calls, add };
}
/** Points origin at github.com for reading, and pushes go to a local bare repository. */
function fakeGithubRemote(dir, folder) {
  const bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", bare);
  git(folder, "remote", "add", "origin", "https://github.com/acme/app.git");
  git(folder, "config", "remote.origin.pushurl", bare);
  return bare;
}

const repoJson = (method = "SQUASH") =>
  JSON.stringify({
    defaultBranchRef: { name: "main" },
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: true,
    viewerDefaultMergeMethod: method,
  });

test("autonomous Ship with a GitHub remote opens a PR, waits for required checks, and merges with the repo's normal merge method", async (t) => {
  let failCreate = true;
  let checkPolls = 0;
  let merged = false;
  const { ws, dir, folder, calls, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") {
        if (args.includes("merged")) return { code: 0, stdout: "[]", stderr: "" };
        return { code: 0, stdout: "\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "create") {
        if (failCreate) return { code: 1, stdout: "", stderr: "GraphQL: something went wrong" };
        return { code: 0, stdout: "https://github.com/acme/app/pull/7\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        checkPolls++;
        if (checkPolls === 1) {
          return { code: 8, stdout: JSON.stringify([{ name: "Tests", state: "IN_PROGRESS", bucket: "pending" }]), stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify([{ name: "Tests", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        merged = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stdout: JSON.stringify({
            state: merged ? "MERGED" : "OPEN",
            url: "https://github.com/acme/app/pull/7",
            mergeCommit: merged ? { oid: "abc1234deadbeef" } : null,
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected: " + args.join(" ") };
    },
  });
  const bare = fakeGithubRemote(dir, folder);
  const head = git(folder, "rev-parse", "HEAD");
  const task = add("Add the feature");

  // When PR creation fails, the task stays in Ship, blocked, with no link and nothing merged.
  await waitFor(ws, () => task.status === "blocked", "a failed PR to block Ship");
  assert.equal(task.stageId, "ship");
  assert.equal(task.prUrl, undefined);
  assert.match(task.problem, /pull request couldn't be opened/);
  const branch = task.branch;
  assert.ok(branch);
  assert.equal(git(bare, "rev-parse", "refs/heads/" + branch), git(folder, "rev-parse", branch), "the branch was pushed");
  assert.equal(git(folder, "rev-parse", "HEAD"), head, "the checkout is never written to");

  // Try again: opens the PR, polls pending -> green checks, merges with --squash, and records mergeCommit.
  failCreate = false;
  ws.tasks.move(task.id, "ready");
  await waitFor(ws, () => task.status === "done", "Ship to wait for checks and merge PR");
  assert.equal(task.prUrl, "https://github.com/acme/app/pull/7");
  assert.equal(task.mergeCommit, "abc1234deadbeef");
  assert.equal(task.mergedSha, "abc1234deadbeef", "mergedSha stays aligned with mergeCommit");
  assert.equal(checkPolls, 2, "waited across pending check before merging");
  assert.equal(git(folder, "rev-parse", "HEAD"), head, "the checkout is never written to");
  assert.equal(git(folder, "branch", "--show-current"), "main");
  const create = calls.filter((a) => a[0] === "pr" && a[1] === "create").at(-1);
  const flag = (name) => create[create.indexOf(name) + 1];
  assert.equal(flag("--repo"), "acme/app");
  assert.equal(flag("--head"), branch);
  assert.equal(flag("--base"), "main");
  assert.equal(flag("--assignee"), "acme");
  assert.equal(flag("--title"), "Add the feature");
  assert.match(flag("--body"), /Added the feature and checked it\./);
  const mergeCall = calls.find((a) => a[0] === "pr" && a[1] === "merge");
  assert.ok(mergeCall, "gh pr merge ran");
  assert.ok(mergeCall.includes("--squash"), "used repo's normal merge method");
  assert.ok(!mergeCall.includes("--admin"), "never bypassed branch rules");
  assert.deepEqual(task.stageHistory.map((h) => [h.stageId, h.outcome]).at(-1), ["ship", "passed"]);
  assert.match(task.history.at(-1).note, /pull\/7/);
  assert.equal(ws.chat(task.threadChatId).job.state, "brought-in");
  assert.equal(ws.chat(task.threadChatId).job.mergedSha, "abc1234deadbeef");
});

test("autonomous Ship reuses an open PR, falls back to no assignee on org repos, and merges when no checks are required", async (t) => {
  let prOpened = false;
  let merged = false;
  const { ws, dir, folder, calls, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("MERGE"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") {
        if (args.includes("merged")) return { code: 0, stdout: "[]", stderr: "" };
        return { code: 0, stdout: prOpened ? "https://github.com/acme/app/pull/9\n" : "\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "create") {
        if (args.includes("--assignee")) return { code: 1, stdout: "", stderr: "could not assign user" };
        prOpened = true;
        return { code: 0, stdout: "https://github.com/acme/app/pull/9\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return { code: 1, stdout: "", stderr: "no required checks reported on the branch\n" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        merged = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stdout: JSON.stringify({ state: merged ? "MERGED" : "OPEN", url: "https://github.com/acme/app/pull/9", mergeCommit: merged ? { oid: "999aaa" } : null }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });
  fakeGithubRemote(dir, folder);
  const task = add("Org change");
  await waitFor(ws, () => task.status === "done", "Ship to open without assignee and merge with no required checks");
  assert.equal(task.prUrl, "https://github.com/acme/app/pull/9");
  assert.equal(task.mergeCommit, "999aaa");
  const creates = calls.filter((a) => a[0] === "pr" && a[1] === "create");
  assert.equal(creates.length, 2);
  assert.ok(!creates[1].includes("--assignee"));
  assert.ok(calls.some((a) => a[0] === "pr" && a[1] === "merge" && a.includes("--merge")));

  // A branch that already has an open PR reuses it without calling gh pr create.
  merged = false;
  prOpened = true;
  const second = add("Reuse existing PR");
  await waitFor(ws, () => second.status === "done", "Ship to reuse existing open PR");
  assert.equal(second.prUrl, "https://github.com/acme/app/pull/9");
  assert.equal(calls.filter((a) => a[0] === "pr" && a[1] === "create").length, 2, "no duplicate PR created");
});

test("autonomous Ship sends back to Build when a required check fails and merges once fixed", async (t) => {
  let checkRun = 0;
  let merged = false;
  const { ws, dir, folder, log, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") {
        if (args.includes("merged")) return { code: 0, stdout: "[]", stderr: "" };
        return { code: 0, stdout: checkRun > 0 ? "https://github.com/acme/app/pull/12\n" : "\n", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/12\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") {
        checkRun++;
        if (checkRun === 1) {
          return {
            code: 1,
            stdout: JSON.stringify([{ name: "Desktop tests", state: "FAILURE", bucket: "fail", description: "2 assertions failed", link: "https://github.com/acme/app/actions/runs/1" }]),
            stderr: "",
          };
        }
        return { code: 0, stdout: JSON.stringify([{ name: "Desktop tests", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        merged = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: JSON.stringify({ state: merged ? "MERGED" : "OPEN", url: "https://github.com/acme/app/pull/12", mergeCommit: merged ? { oid: "fixed123" } : null }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });
  fakeGithubRemote(dir, folder);
  const task = add("Fix failing check");
  await waitFor(ws, () => task.status === "done", "Ship to send back on failing check and merge after fix");
  assert.equal(task.mergeCommit, "fixed123");
  assert.equal(checkRun, 2);
  assert.deepEqual(
    task.stageHistory.map((h) => [h.stageId, h.outcome]),
    [["build", "passed"], ["ship", "sent_back"], ["build", "passed"], ["ship", "passed"]],
  );
  assert.ok(log.sent.some((s) => s.prompt.includes("Desktop tests") && s.prompt.includes("2 assertions failed")), "Build received the failing check output");
});

test("autonomous Ship moves to blocked with the reason when branch rules refuse the merge (default off)", async (t) => {
  const { ws, dir, folder, calls, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/15\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
      if (args[0] === "pr" && args[1] === "merge") {
        return { code: 1, stdout: "", stderr: "GraphQL: Base branch policy prohibits the merge (required approving review missing)" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: JSON.stringify({ state: "OPEN", url: "https://github.com/acme/app/pull/15", mergeCommit: null }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });
  fakeGithubRemote(dir, folder);
  const task = add("Protected branch change");
  await waitFor(ws, () => task.status === "blocked", "merge refusal to block the task");
  assert.equal(task.stageId, "ship");
  assert.equal(task.prUrl, "https://github.com/acme/app/pull/15");
  assert.equal(task.mergeCommit, undefined, "not marked merged when merge was refused");
  assert.match(task.problem, /Base branch policy prohibits the merge/);
  assert.equal(calls.some((a) => a[0] === "api"), false, "ruleset bypass is off by default");
});

test("opt-in project.shipBypassRules retries once via gh api after required checks pass, and blocks with both errors if retry fails", async (t) => {
  let retryFails = false;
  const { ws, dir, folder, projectId, calls, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/18\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
      if (args[0] === "pr" && args[1] === "merge") {
        return { code: 1, stdout: "", stderr: "GraphQL: Base branch policy prohibits the merge (At least 1 approving review is required)" };
      }
      if (args[0] === "api") {
        if (retryFails) return { code: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)" };
        return { code: 0, stdout: JSON.stringify({ sha: "bypass18sha", merged: true, message: "Pull Request successfully merged" }), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: JSON.stringify({ state: "OPEN", url: "https://github.com/acme/app/pull/18", mergeCommit: null }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected: " + args.join(" ") };
    },
  });
  fakeGithubRemote(dir, folder);
  ws.projects.update(projectId, { shipBypassRules: true });
  assert.equal(ws.projects.get(projectId).shipBypassRules, true);

  // Path 1: ruleset bypass retry succeeds after required checks passed.
  const okTask = add("Bypass merge succeeds");
  await waitFor(ws, () => okTask.status === "done", "ruleset bypass retry to merge PR");
  assert.equal(okTask.mergeCommit, "bypass18sha");
  assert.equal(okTask.mergedSha, "bypass18sha");
  const apiCall = calls.find((a) => a[0] === "api");
  assert.deepEqual(apiCall, ["api", "-X", "PUT", "repos/acme/app/pulls/18/merge", "-f", "merge_method=squash"]);

  // Path 2: bypass retry also fails -> blocks with BOTH errors.
  retryFails = true;
  const failTask = add("Bypass merge refused");
  await waitFor(ws, () => failTask.status === "blocked", "failed bypass retry to block task");
  assert.equal(failTask.mergeCommit, undefined);
  assert.match(failTask.problem, /Base branch policy prohibits the merge/);
  assert.match(failTask.problem, /Resource not accessible by integration/);
});

test("Ship skips already-merged GitHub PR branches when headRefOid matches, and never skips when a different head used the same branch name", async (t) => {
  let prHeadOid = null;
  let mergedNew = false;
  const { ws, dir, folder, calls, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list" && args.includes("merged")) {
        const branch = args[args.indexOf("--head") + 1];
        const head = prHeadOid ?? git(folder, "rev-parse", branch);
        return {
          code: 0,
          stdout: JSON.stringify([{ url: "https://github.com/acme/app/pull/21", mergeCommit: { oid: "merged21sha" }, headRefOid: head, mergedAt: "2026-12-10T20:00:00Z" }]),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: "\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/22\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
      if (args[0] === "pr" && args[1] === "merge") {
        mergedNew = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          code: 0,
          stdout: JSON.stringify({
            state: mergedNew ? "MERGED" : "OPEN",
            url: "https://github.com/acme/app/pull/22",
            headRefOid: "0000000000000000000000000000000000000000",
            mergeCommit: mergedNew ? { oid: "new22sha" } : null,
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected: " + args.join(" ") };
    },
  });
  fakeGithubRemote(dir, folder);
  // Diverge the local checkout with a conflicting feature.txt so a local merge would clash.
  writeFileSync(join(folder, "feature.txt"), "diverged local main\n");
  git(folder, "add", "feature.txt");
  git(folder, "commit", "-q", "-m", "local main moved on");
  const headBefore = git(folder, "rev-parse", "HEAD");

  // Matching headRefOid -> passes as Merged without opening/merging a PR or touching local checkout.
  const task = add("Already merged PR");
  await waitFor(ws, () => task.status === "done", "already-merged PR to pass Ship");
  assert.equal(task.prUrl, "https://github.com/acme/app/pull/21");
  assert.equal(task.mergeCommit, "merged21sha");
  assert.equal(task.mergedSha, "merged21sha");
  assert.equal(git(folder, "rev-parse", "HEAD"), headBefore, "local checkout was never merged into");
  assert.equal(task.problem, undefined, "no checkout clash reported");
  assert.match(task.stageHistory.at(-1).note, /^Merged/);
  assert.equal(calls.some((a) => a[0] === "pr" && (a[1] === "create" || a[1] === "merge")), false, "did not open or re-merge a PR");

  // Same branch name, DIFFERENT headRefOid (old merged PR) -> branchMerged returns false, Ship opens & merges new PR.
  prHeadOid = headBefore; // an unrelated commit (not equal to new branch head, and new head is not its ancestor)
  const fresh = add("Fresh work same branch");
  await waitFor(ws, () => fresh.status === "done", "new branch with same name as old merged PR to open and merge its own PR");
  assert.equal(fresh.prUrl, "https://github.com/acme/app/pull/22", "opened a fresh PR instead of matching the old merged PR");
  assert.equal(fresh.mergeCommit, "new22sha");
  assert.ok(calls.some((a) => a[0] === "pr" && a[1] === "create"), "created PR for new work");

  // Direct unit check: branchMerged returns merged:false when knownUrl points to a merged PR with an older headRefOid
  // (branch has additional commits after the merged PR's head).
  const chatId = fresh.threadChatId;
  const chat = ws.chat(chatId);
  chat.job.state = "open";
  const oldHead = git(folder, "rev-parse", fresh.branch + "~1");
  ws.jobs.gh = async (args) => {
    if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "pr" && args[1] === "list" && args.includes("merged")) {
      return { code: 0, stdout: JSON.stringify([{ url: "https://github.com/acme/app/pull/21", mergeCommit: { oid: "oldsha" }, headRefOid: oldHead, mergedAt: "2026-12-10T20:00:00Z" }]), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", url: "https://github.com/acme/app/pull/21", mergeCommit: { oid: "oldsha" }, headRefOid: oldHead }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  const check = await ws.jobs.branchMerged(chatId, { prUrl: "https://github.com/acme/app/pull/21" });
  assert.equal(check.merged, false, "commits after a merged PR's headRefOid are not treated as merged");
});

test("Ship blocks after checkMaxWaitMs when required checks stay pending forever", async (t) => {
  const { ws, dir, folder, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/25\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") {
        return {
          code: 8,
          stdout: JSON.stringify([
            { name: "Build", state: "SUCCESS", bucket: "pass" },
            { name: "Expected CI", state: "EXPECTED", bucket: "pending" },
            { name: "Lint", state: "IN_PROGRESS", bucket: "pending" },
          ]),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });
  fakeGithubRemote(dir, folder);
  ws.jobs.checkPollMs = 5;
  ws.jobs.checkMaxWaitMs = 25;
  const task = add("Stuck check task");
  await waitFor(ws, () => task.status === "blocked", "pending check timeout to block task");
  assert.equal(task.stageId, "ship");
  assert.match(task.problem, /^Required checks still pending after 25ms: Expected CI, Lint$/);

  // With the default 2h window and a persisted shipChecksStartedAt older than 2h, message formats as "after 2h: ...".
  ws.jobs.checkMaxWaitMs = 2 * 60 * 60_000;
  ws.tasks.move(task.id, "ready");
  task.shipChecksStartedAt = Date.now() - 2 * 60 * 60_000 - 1000;
  await waitFor(ws, () => task.status === "blocked", "2h persisted pending timeout to block task");
  assert.equal(task.problem, "Required checks still pending after 2h: Expected CI, Lint");
});

test("startup resumes working auto Ship and person-approved Ship tasks across a service restart", async (t) => {
  let allowMerge = false;
  let mergedAuto = false;
  let mergedApproved = false;
  const { ws, dir, folder, projectId, add } = shipSetup(t, {
    gh: (args) => {
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/40\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") {
        return { code: 8, stdout: JSON.stringify([{ name: "Tests", state: "IN_PROGRESS", bucket: "pending" }]), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });
  fakeGithubRemote(dir, folder);
  ws.projects.update(projectId, { shipBypassRules: true });
  ws.jobs.checkPollMs = 60_000;

  // 1) Auto Ship task parked waiting on pending checks.
  const autoTask = add("Resume auto ship");
  await waitFor(ws, () => autoTask.stageId === "ship" && autoTask.status === "working" && autoTask.prUrl === "https://github.com/acme/app/pull/40", "auto Ship to open PR and wait on checks");

  // 2) Human-gated Ship task approved by owner while checks are pending.
  const gatedPipe = ws.pipelines.save({
    name: "Gated Resume",
    projectId,
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree" }, exitGate: { kind: "auto" } },
      { name: "Ship", mappedStatus: "review", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "merged", sendBackTo: "build" } },
    ],
  });
  const gatedId = ws.tasks.save({ title: "Resume approved ship", assignee: { kind: "bot", id: bots(ws)[0] }, status: "ready", projectId, pipelineId: gatedPipe.id });
  const gatedTask = ws.tasks.get(gatedId);
  await waitFor(ws, () => gatedTask.stageId === "ship" && gatedTask.status === "review", "gated Ship to reach gate");
  // Mock PR #41 for gatedTask when owner approves.
  ws.jobs.gh = async (args) => {
    if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
    if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
    if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/41\n", stderr: "" };
    if (args[0] === "pr" && args[1] === "checks") return { code: 8, stdout: JSON.stringify([{ name: "Tests", state: "IN_PROGRESS", bucket: "pending" }]), stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  await ws.pipelines.decide(gatedId, "approve", { actor: { kind: "person", id: "owner" } });
  assert.equal(gatedTask.status, "working");
  assert.equal(gatedTask.prUrl, "https://github.com/acme/app/pull/41");

  // Simulate a service restart: close workspace and create a fresh Workspace from disk.
  ws.close();
  allowMerge = true;
  const restarted = new Workspace(join(dir, "data"), async () => ({ listModels: async () => models }), () => {});
  t.after(() => restarted.close());
  // Both Ship tasks must survive startup in "working" (not marked "Botkins closed before this task finished.") and project.shipBypassRules persists.
  assert.equal(restarted.projects.get(projectId).shipBypassRules, true, "shipBypassRules persisted across restart");
  const rAuto = restarted.tasks.get(autoTask.id);
  const rGated = restarted.tasks.get(gatedId);
  assert.equal(rAuto.status, "working");
  assert.equal(rGated.status, "working");

  restarted.jobs.checkPollMs = 5;
  restarted.jobs.gh = async (args) => {
    if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
    if (args[0] === "pr" && args[1] === "list") {
      if (args.includes("merged")) return { code: 0, stdout: "[]", stderr: "" };
      const head = args[args.indexOf("--head") + 1];
      return { code: 0, stdout: head === rAuto.branch ? "https://github.com/acme/app/pull/40\n" : "https://github.com/acme/app/pull/41\n", stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return allowMerge
        ? { code: 0, stdout: JSON.stringify([{ name: "Tests", state: "SUCCESS", bucket: "pass" }]), stderr: "" }
        : { code: 8, stdout: JSON.stringify([{ name: "Tests", state: "IN_PROGRESS", bucket: "pending" }]), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "merge") {
      if (args.includes("https://github.com/acme/app/pull/40")) mergedAuto = true;
      if (args.includes("https://github.com/acme/app/pull/41")) mergedApproved = true;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      const is40 = args.includes("https://github.com/acme/app/pull/40");
      const done = is40 ? mergedAuto : mergedApproved;
      return {
        code: 0,
        stdout: JSON.stringify({
          state: done ? "MERGED" : "OPEN",
          url: is40 ? "https://github.com/acme/app/pull/40" : "https://github.com/acme/app/pull/41",
          headRefOid: "0000000000000000000000000000000000000000",
          mergeCommit: done ? { oid: is40 ? "resumed40sha" : "resumed41sha" } : null,
        }),
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: "unexpected: " + args.join(" ") };
  };

  await waitFor(restarted, () => rAuto.status === "done" && rGated.status === "done", "both Ship tasks to resume and merge after restart");
  assert.equal(rAuto.mergeCommit, "resumed40sha");
  assert.equal(rGated.mergeCommit, "resumed41sha");
});

test("Ship passes when the branch head is already an ancestor of origin/<default>, skipping local merge and clashes", async (t) => {
  const ctx = setup(t, {
    reply: (prompt) => (prompt.includes("Build") ? "Committed feature." : null),
    onSend: async (prompt, chatId) => {
      if (!prompt.includes("Build")) return;
      const chat = ctx.ws.state.chats.find((c) => c.id === chatId);
      if (!chat?.job?.path) return;
      writeFileSync(join(chat.job.path, "feature.txt"), "from branch\n");
      git(chat.job.path, "add", "feature.txt");
      git(chat.job.path, "commit", "-q", "-m", "branch work");
      // Simulate the branch already being fast-forwarded onto origin/main while local main diverged with a conflict.
      const branchHead = git(chat.job.path, "rev-parse", "HEAD");
      git(folder, "update-ref", "refs/remotes/origin/main", branchHead);
      writeFileSync(join(folder, "feature.txt"), "local conflicting edit\n");
      git(folder, "add", "feature.txt");
      git(folder, "commit", "-q", "-m", "local conflict");
    },
  });
  const { ws, dir } = ctx;
  const folder = repo(dir);
  const bare = join(dir, "bare.git");
  git(dir, "init", "-q", "--bare", bare);
  git(folder, "remote", "add", "origin", bare);
  git(folder, "push", "-q", "origin", "main");
  const projectId = ws.projects.create({ name: "AncestorApp", folder });
  // Test human-gated Ship too: it should pass directly without pausing at the Bring in gate.
  const pipe = ws.pipelines.save({
    name: "Gated Ship",
    projectId,
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree" }, exitGate: { kind: "auto" } },
      { name: "Ship", mappedStatus: "review", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "merged", sendBackTo: "build" } },
    ],
  });
  const id = ws.tasks.save({ title: "Ancestor branch", assignee: { kind: "bot", id: bots(ws)[0] }, status: "ready", projectId, pipelineId: pipe.id });
  const task = ws.tasks.get(id);
  await waitFor(ws, () => task.status === "done", "already-ancestor branch to skip Ship gate and finish");
  assert.equal(task.gate, undefined, "never paused at a Ship gate");
  assert.equal(task.problem, undefined, "no checkout clash reported");
  assert.ok(task.mergeCommit, "mergeCommit recorded");
  assert.match(task.stageHistory.at(-1).note, /^Merged/);
  assert.equal(git(folder, "show", "HEAD:feature.txt"), "local conflicting edit", "local checkout was never merged into");
});

test("human-gated Software pipeline keeps its Ship gate and uses the PR flow on GitHub repos instead of local merge", async (t) => {
  let merged = false;
  const calls = [];
  const ctx = setup(t, {
    reply: (prompt) => (prompt.includes("Build") ? "Built." : null),
    onSend: async (prompt, chatId) => {
      if (!prompt.includes("Build")) return;
      const chat = ctx.ws.state.chats.find((c) => c.id === chatId);
      if (!chat?.job?.path) return;
      writeFileSync(join(chat.job.path, "gh-gated.txt"), "gated\n");
      git(chat.job.path, "add", "-A");
      git(chat.job.path, "commit", "-q", "-m", "gated work");
    },
  });
  const { ws, dir } = ctx;
  const folder = repo(dir);
  fakeGithubRemote(dir, folder);
  const headBefore = git(folder, "rev-parse", "HEAD");
  ws.jobs.checkPollMs = 5;
  ws.jobs.gh = async (args) => {
    calls.push(args);
    if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
    if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
    if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/30\n", stderr: "" };
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
    if (args[0] === "pr" && args[1] === "merge") {
      merged = true;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: merged ? "MERGED" : "OPEN", url: "https://github.com/acme/app/pull/30", mergeCommit: merged ? { oid: "gated30sha" } : null }), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  const projectId = ws.projects.create({ name: "GatedGitHub", folder });
  const pipe = ws.pipelines.save({
    name: "Gated GH",
    projectId,
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree" }, exitGate: { kind: "auto" } },
      { name: "Ship", mappedStatus: "review", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "merged", sendBackTo: "build" } },
    ],
  });
  const id = ws.tasks.save({ title: "Human gated GH ship", assignee: { kind: "bot", id: bots(ws)[0] }, status: "ready", projectId, pipelineId: pipe.id });
  const task = ws.tasks.get(id);
  await waitFor(ws, () => task.stageId === "ship" && task.status === "review", "human-gated Ship to pause at gate");
  assert.equal(task.gate.reason, "bring_in");
  assert.equal(calls.some((a) => a[0] === "pr" && a[1] === "merge"), false, "never merges before human approves");

  await ws.pipelines.decide(id, "approve", { actor: { kind: "person", id: "owner" } });
  assert.equal(task.status, "done");
  assert.equal(task.prUrl, "https://github.com/acme/app/pull/30");
  assert.equal(task.mergeCommit, "gated30sha");
  assert.equal(git(folder, "rev-parse", "HEAD"), headBefore, "GitHub bring_in used PR flow instead of local merge");
  assert.ok(calls.some((a) => a[0] === "pr" && a[1] === "merge" && a.includes("--squash")));
});

test("autonomous Ship brings the branch in locally when there is no GitHub remote or the GitHub CLI isn't signed in", async (t) => {
  const { ws, folder, calls, add } = shipSetup(t, { gh: () => ({ code: 1, stdout: "", stderr: "not logged in" }) });
  // No remote: gh is never asked.
  const local = add("Local only");
  await waitFor(ws, () => local.status === "done", "local Bring in");
  assert.ok(local.mergedSha);
  assert.equal(local.prUrl, undefined);
  assert.equal(git(folder, "show", "HEAD:feature.txt"), "new");
  assert.equal(calls.length, 0);
  // A GitHub remote without gh signed in: Bring in too, and nothing is pushed or opened.
  git(folder, "remote", "add", "origin", "git@github.com:acme/app.git");
  git(folder, "config", "remote.origin.pushurl", "/nonexistent/remote.git");
  const signedOut = add("Signed out");
  await waitFor(ws, () => signedOut.status === "done", "local Bring in without gh");
  assert.ok(signedOut.mergedSha);
  assert.equal(signedOut.prUrl, undefined);
  assert.deepEqual(calls.map((a) => a[0]), ["auth"], "only the sign-in was checked");
  assert.equal(ws.chat(signedOut.threadChatId).job.pushedAt, undefined);
});

test("githubRepoOf and pullRequestUrlOf read GitHub remotes and PR links", async () => {
  const { githubRepoOf, pullRequestUrlOf } = await import("../desktop/jobs.mjs");
  assert.equal(githubRepoOf("https://github.com/promptclickrun/Botkins.git"), "promptclickrun/Botkins");
  assert.equal(githubRepoOf("https://x-access-token:abc@github.com/acme/app"), "acme/app");
  assert.equal(githubRepoOf("git@github.com:acme/app.git"), "acme/app");
  assert.equal(githubRepoOf("ssh://git@github.com/acme/app.git"), "acme/app");
  for (const url of ["https://gitlab.com/acme/app.git", "https://github.com.evil.com/acme/app", "/srv/repo.git", "", null, "https://github.com/acme/../x"]) assert.equal(githubRepoOf(url), null, String(url));
  assert.equal(pullRequestUrlOf("Opened https://github.com/acme/app/pull/42 for review."), "https://github.com/acme/app/pull/42");
  assert.equal(pullRequestUrlOf("Opened PR #42."), null);
});

test("Ship stage in PR mode dispatches to assignee and respects auto vs merged exitGate", async (t) => {
  const { ws, dir, log } = setup(t, {
    reply: (prompt) => (prompt.includes("Ship") ? "Opened PR #42." : "Built."),
  });
  const [builder] = bots(ws);
  const folder = repo(dir);
  const projectId = ws.projects.create({ name: "PRApp", folder });

  // Autonomous PR ship: gate is auto, so task finishes Done without waiting for a person.
  const autoPr = ws.pipelines.save({
    name: "Auto PR",
    projectId,
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree" }, exitGate: { kind: "auto" } },
      { name: "Ship", mappedStatus: "working", entryAction: { kind: "ship", mode: "pr", prompt: "Open a PR." }, exitGate: { kind: "auto" } },
    ],
  });
  const autoId = ws.tasks.save({ title: "Auto PR task", assignee: { kind: "bot", id: builder }, status: "ready", projectId, pipelineId: autoPr.id });
  const autoTask = ws.tasks.get(autoId);
  await waitFor(ws, () => autoTask.status === "done", "auto PR ship to finish");
  assert.match(autoTask.stageResults.ship, /Opened PR #42/);
  assert.ok(log.sent.some((s) => s.prompt.includes("Open a PR.") && s.prompt.includes("moves to its next stage by itself")));

  // Gated PR ship: gate is merged, so task waits for a person after the PR turn finishes.
  const gatedPr = ws.pipelines.save({
    name: "Gated PR",
    projectId,
    stages: [
      { name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree" }, exitGate: { kind: "auto" } },
      { name: "Ship", mappedStatus: "review", entryAction: { kind: "ship", mode: "pr", prompt: "Open a PR." }, exitGate: { kind: "merged" } },
    ],
  });
  const gatedId = ws.tasks.save({ title: "Gated PR task", assignee: { kind: "bot", id: builder }, status: "ready", projectId, pipelineId: gatedPr.id });
  const gatedTask = ws.tasks.get(gatedId);
  await waitFor(ws, () => gatedTask.stageId === "ship" && gatedTask.status === "review", "gated PR ship to pause for merged confirmation");
  assert.equal(gatedTask.gate.reason, "merged");
  await ws.pipelines.decide(gatedId, "approve", { actor: { kind: "person", id: "owner" } });
  assert.equal(gatedTask.status, "done");
});

test("a private project turn handles current owner assignments and votes without taking other reviewers' places", async t => {
  const { ws } = setup(t);
  const [agent, worker, reviewer] = bots(ws);
  const projectId = ws.projects.create({ name: "Inbox" });
  const other = ws.projects.create({ name: "Elsewhere" });
  const owner = { kind: "person", id: "owner" };
  const chat = ws.chat(ws.createChat(agent));
  chat.projectId = projectId;
  chat.messages.push({ role: "user", text: "Handle my project Inbox" });
  const active = { stopped: false };
  ws.active.set(chat.id, active);
  const tools = (extra = {}) => ws.sessionTools(ws.bot(agent), chat, { id: "r", ...extra }, active);
  for (const extra of [{ scheduleId: 2 }, { taskReviewId: "t" }, { workflowRunId: "w" }]) {
    assert.ok(!tools(extra).some(x => ["task_inbox", "workflow_inbox"].includes(x.name)));
  }
  const inbox = tools().find(x => x.name === "task_inbox").handler;
  const mine = ws.tasks.save({ title: "Assigned", projectId, assignee: owner, status: "ready" });
  const old = ws.tasks.get(ws.tasks.save({ title: "Old", projectId, assignee: owner, status: "ready" }));
  old.updatedAt = Date.now() - 2 * 86400000;
  old.history = [];
  ws.tasks.save({ title: "Other", projectId: other, assignee: owner, status: "ready" });
  const id = ws.tasks.save({ title: "Review", projectId, botId: worker, reviewers: [owner, { kind: "bot", id: reviewer }] });
  ws.tasks.move(id, "review");
  const items = await inbox({ action: "list" });
  assert.deepEqual(items.map(i => i.id), [id, mine]);
  await inbox({ key: items[0].key, action: "approve" });
  const voted = ws.tasks.get(id);
  assert.equal(voted.status, "review");
  assert.equal(voted.reviewDecisions["person:owner"].byName, ws.bot(agent).name);
  assert.equal(voted.reviewerBotId, reviewer);
  await assert.rejects(inbox({ key: items[0].key, action: "approve" }), /not pending/);
  await inbox({ key: items[1].key, action: "complete" });
  assert.equal(ws.tasks.get(mine).status, "done");
  const gated = ws.tasks.get(ws.tasks.save({ title: "Spec", projectId, pipelineId: SOFTWARE_PIPELINE_ID, botId: worker }));
  const spec = ws.pipelines.stageOfTask(gated);
  ws.pipelines.openGate(gated, spec, { reason: "setup", waitingOn: [owner] });
  assert.deepEqual(await inbox({ action: "list" }), []);
  ws.pipelines.gateAfter(gated, spec);
  const [approval] = await inbox({ action: "list" });
  assert.equal((await inbox({ action: "approve", key: approval.key })).stage, "build");
  assert.equal(gated.stageHistory[0].by, agent);
  ws.state.settings.access = { allBots: false };
  ws.bot(agent).access = { all: false, projects: [] };
  await assert.rejects(inbox({ action: "list" }), /private project/);
  ws.state.settings.access.allBots = true;
  chat.projectId = other;
  await assert.rejects(inbox({ action: "list" }), /private project/);
  ws.active.delete(chat.id);
});

test("project workflow decisions apply only to the listed waiting step", async t => {
  const { ws } = setup(t);
  const [agent] = bots(ws);
  const projectId = ws.projects.create({ name: "Decisions" });
  const chat = ws.chat(ws.createChat(agent));
  chat.projectId = projectId;
  chat.messages.push({ role: "user", text: "Handle approvals" });
  const active = { stopped: false };
  ws.active.set(chat.id, active);
  const inbox = ws.sessionTools(ws.bot(agent), chat, { id: "r" }, active).find(x => x.name === "workflow_inbox").handler;
  const wf = ws.workflows.create({ name: "Draft", projectId, nodes: [
    { id: "start", kind: "trigger", triggerKind: "manual", label: "Start", config: {} },
    { id: "check", kind: "approval", label: "Check", config: { message: "Continue?" } },
    { id: "again", kind: "approval", label: "Again", config: { message: "Finish?" } },
  ], edges: [{ from: "start", to: "check" }, { from: "check", to: "again", branch: "approved" }] });
  const run = ws.workflows.runManual(wf.id);
  await settle(ws);
  const [item] = await inbox({ action: "list" });
  await inbox({ action: "approve", key: item.key });
  await settle(ws);
  assert.equal(ws.workflows.getRun(run.id).steps.check.decidedByBotId, agent);
  await assert.rejects(inbox({ action: "approve", key: item.key }), /not pending/);
  const [next] = await inbox({ action: "list" });
  assert.equal(next.nodeId, "again");
  assert.equal((await inbox({ action: "reject", key: next.key })).status, "cancelled");
  ws.active.delete(chat.id);
});

test("autonomous Verify sends an unclear verdict to the coordinator, respecting explicit reviewers", async t => {
  const { ws } = setup(t);
  const [worker, lead, other] = bots(ws);
  const projectId = ws.projects.create({ name: "Review" });
  ws.projects.get(projectId).coordinator = { botId: lead };
  ws.pipelines.setProject(projectId, SOFTWARE_AUTONOMOUS_PIPELINE_ID);
  const task = ws.tasks.get(ws.tasks.save({ title: "Verify", botId: worker, projectId }));
  const verify = SOFTWARE_AUTONOMOUS_PIPELINE.stages.find(s => s.id === "verify");
  ws.pipelines.enter(task, verify, { quiet: true });
  ws.pipelines.gateAfter(task, verify, { reply: "Not sure." });
  assert.equal(task.reviewerBotId, lead);
  assert.equal(taskNeedsSpecificPerson(task), false);
  const owner = { kind: "person", id: "owner" };
  const second = { kind: "bot", id: other };
  ws.tasks.save({ id: task.id, title: task.title, reviewers: [owner, second] });
  assert.equal(taskNeedsSpecificPerson(task), true);
  await ws.pipelines.decide(task.id, "approve");
  assert.deepEqual(task.gate.waitingOn, [second]);
  assert.equal(taskNeedsSpecificPerson(task), false);
  assert.equal(task.reviewerBotId, other);
});

test("buildTaskInbox surfaces person pipeline gates even when task.reviewers are bot-only", async () => {
  const { buildTaskInbox } = await import("../src/shared/taskViews.ts");
  const specTask = {
    id: "t-spec",
    title: "Write spec",
    botId: "glory",
    priority: "high",
    status: "review",
    createdBy: "person",
    reviewers: [{ kind: "bot", id: "bigbob" }],
    stageId: "spec",
    gate: { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }], since: 10, reason: "person_approval" },
    updatedAt: 20,
  };
  const shipTask = {
    id: "t-ship",
    title: "Ship feature",
    botId: "glory",
    priority: "normal",
    status: "review",
    createdBy: "person",
    reviewers: [{ kind: "bot", id: "bigbob" }],
    stageId: "ship",
    gate: { stageId: "ship", kind: "merged", waitingOn: [{ kind: "person", id: "owner" }], since: 10, reason: "bring_in" },
    updatedAt: 15,
  };
  const botOnlyGate = {
    id: "t-bot",
    title: "Bot review",
    botId: "glory",
    priority: "normal",
    status: "review",
    createdBy: "person",
    reviewers: [{ kind: "bot", id: "bigbob" }],
    stageId: "review",
    gate: { stageId: "review", kind: "reviewers_all", waitingOn: [{ kind: "bot", id: "bigbob" }], since: 10, reason: "review" },
    updatedAt: 10,
  };
  const stale = { ...botOnlyGate, reviewers: [{ kind: "person", id: "owner" }] };
  assert.equal(taskNeedsSpecificPerson(stale), false);
  const inbox = buildTaskInbox([specTask, shipTask, stale], "owner", []);
  assert.deepEqual(inbox.map((i) => i.task.id), ["t-spec", "t-ship"]);
  assert.equal(inbox[0].summary, "Waiting for your approval");
  assert.equal(inbox[1].summary, "Ready to bring in");
  assert.deepEqual(buildTaskInbox([specTask, shipTask], "m_other", []), []);
});

test("task.shipBypassRules inherits from project, overrides true/false, edits on running/blocked tasks, and stays off bot tools", async (t) => {
  // 1) Task override `true` wins when project.shipBypassRules is off; `false` wins when project.shipBypassRules is on.
  const calls = [];
  let prCounter = 40;
  const { ws, dir, folder, projectId, add } = shipSetup(t, {
    gh: (args) => {
      calls.push(args);
      if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
      if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/" + (++prCounter) + "\n", stderr: "" };
      if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
      if (args[0] === "pr" && args[1] === "merge") {
        return { code: 1, stdout: "", stderr: "GraphQL: Base branch policy prohibits the merge (At least 1 approving review is required)" };
      }
      if (args[0] === "api" && args.includes("PUT")) {
        return { code: 0, stdout: JSON.stringify({ sha: "override-sha", merged: true }), stderr: "" };
      }
      if (args[0] === "api" && args.includes("DELETE")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: JSON.stringify({ state: "OPEN", url: args[2], mergeCommit: null }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });
  fakeGithubRemote(dir, folder);
  const proj = ws.projects.get(projectId);
  assert.equal(Boolean(proj.shipBypassRules), false);
  const [builder] = bots(ws);

  // Validation: rejects invalid values, clears with null, strips on epics.
  assert.throws(() => ws.tasks.save({ title: "Bad", shipBypassRules: "on" }), /Use true, false, or null/);
  const epicId = ws.tasks.save({ kind: "epic", title: "Epic", projectId, shipBypassRules: true });
  assert.equal(ws.tasks.get(epicId).shipBypassRules, undefined, "epics never keep shipBypassRules");

  // Bot tools must not expose shipBypassRules.
  const tools = ws.tasks.tools(builder);
  const createTool = tools.find((tool) => tool.name === "task_create");
  const updateTool = tools.find((tool) => tool.name === "task_update");
  assert.equal(createTool.parameters.properties.shipBypassRules, undefined);
  assert.equal(updateTool.parameters.properties.shipBypassRules, undefined);

  // Override true when project is false -> bypass succeeds.
  const overrideOn = add("Override on", { shipBypassRules: true });
  await waitFor(ws, () => overrideOn.status === "done", "task.shipBypassRules=true to bypass even when project is off");
  assert.equal(overrideOn.mergeCommit, "override-sha");

  // Override false when project is true -> refuses without calling REST PUT or --admin.
  ws.projects.update(projectId, { shipBypassRules: true });
  calls.length = 0;
  const overrideOff = add("Override off", { shipBypassRules: false });
  const overrideOffId = overrideOff.id;
  await waitFor(ws, () => overrideOff.status === "blocked", "task.shipBypassRules=false to block even when project is on");
  assert.equal(calls.some((a) => a[0] === "api" && a.includes("PUT")), false, "never bypassed when task requires rules");
  assert.equal(calls.some((a) => a.includes("--admin")), false, "never used --admin when task requires rules");

  // Editing shipBypassRules on a blocked task and clearing with null works cleanly.
  ws.tasks.save({ id: overrideOffId, title: overrideOff.title, body: overrideOff.body, priority: overrideOff.priority, botId: overrideOff.botId, shipBypassRules: null });
  assert.equal(ws.tasks.get(overrideOffId).shipBypassRules, undefined, "null clears back to inherit");

  // Editing shipBypassRules on a running task works without stopping it.
  const runningId = ws.tasks.save({ title: "Running task", assignee: { kind: "bot", id: builder }, status: "later", projectId });
  const runningTask = ws.tasks.get(runningId);
  runningTask.status = "working";
  delete runningTask.stoppedAt;
  ws.tasks.save({ id: runningId, title: runningTask.title, body: runningTask.body, priority: runningTask.priority, botId: runningTask.botId, shipBypassRules: true });
  assert.equal(ws.tasks.get(runningId).shipBypassRules, true, "running task accepts shipBypassRules update");
  assert.equal(ws.tasks.get(runningId).status, "working");
  runningTask.status = "done";
});

test("hardened mergePullRequestHeld: branch cleanup respects deleteBranchOnMerge, falls back once to --admin, and skips merge conflicts", async (t) => {
  // Path A: REST bypass deletes remote head branch when deleteBranchOnMerge is false, and skips DELETE when true.
  for (const deleteBranchOnMerge of [false, true]) {
    const calls = [];
    const { ws, dir, folder, projectId, add } = shipSetup(t, {
      gh: (args) => {
        calls.push(args);
        if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "repo") {
          return {
            code: 0,
            stdout: JSON.stringify({
              defaultBranchRef: { name: "main" },
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: "SQUASH",
              deleteBranchOnMerge,
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/51\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
        if (args[0] === "pr" && args[1] === "merge") {
          return { code: 1, stdout: "", stderr: "GraphQL: Base branch policy prohibits the merge (approving review required)" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return { code: 0, stdout: JSON.stringify({ state: "OPEN", url: "https://github.com/acme/app/pull/51", headRefName: "botkins/cleanup-branch", mergeCommit: null }), stderr: "" };
        }
        if (args[0] === "api" && args.includes("PUT")) {
          return { code: 0, stdout: JSON.stringify({ sha: "rest51sha", merged: true }), stderr: "" };
        }
        if (args[0] === "api" && args.includes("DELETE")) {
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    });
    fakeGithubRemote(dir, folder);
    ws.projects.update(projectId, { shipBypassRules: true });
    const task = add("Cleanup " + deleteBranchOnMerge);
    await waitFor(ws, () => task.status === "done", "REST bypass merge to complete");
    const deleteCall = calls.find((a) => a[0] === "api" && a.includes("DELETE"));
    if (deleteBranchOnMerge) {
      assert.equal(deleteCall, undefined, "skips remote branch DELETE when deleteBranchOnMerge is true");
    } else {
      assert.deepEqual(deleteCall, ["api", "-X", "DELETE", "repos/acme/app/git/refs/heads/botkins/cleanup-branch"]);
    }
  }

  // Path B: Classic branch protection repo where REST PUT fails -> falls back once to `gh pr merge --admin` -> merges & deletes remote branch.
  {
    const calls = [];
    let adminMerged = false;
    const { ws, dir, folder, projectId, add } = shipSetup(t, {
      gh: (args) => {
        calls.push(args);
        if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
        if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/52\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
        if (args[0] === "pr" && args[1] === "merge") {
          if (args.includes("--admin")) {
            adminMerged = true;
            return { code: 0, stdout: "", stderr: "" };
          }
          return { code: 1, stdout: "", stderr: "GraphQL: Base branch policy prohibits the merge (protected branch)" };
        }
        if (args[0] === "api" && args.includes("PUT")) {
          return { code: 1, stdout: "", stderr: "gh: Required status check or classic branch protection blocked REST (HTTP 405)" };
        }
        if (args[0] === "api" && args.includes("DELETE")) {
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            code: 0,
            stdout: JSON.stringify({
              state: adminMerged ? "MERGED" : "OPEN",
              url: "https://github.com/acme/app/pull/52",
              headRefName: "botkins/classic-branch",
              mergeCommit: adminMerged ? { oid: "admin52sha" } : null,
            }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    });
    fakeGithubRemote(dir, folder);
    ws.projects.update(projectId, { shipBypassRules: true });
    const task = add("Classic fallback");
    await waitFor(ws, () => task.status === "done", "classic --admin fallback to merge");
    assert.equal(task.mergeCommit, "admin52sha");
    const adminCalls = calls.filter((a) => a[0] === "pr" && a[1] === "merge" && a.includes("--admin"));
    assert.equal(adminCalls.length, 1);
    assert.deepEqual(adminCalls[0], ["pr", "merge", "https://github.com/acme/app/pull/52", "--repo", "acme/app", "--squash", "--admin"]);
    assert.ok(calls.some((a) => a[0] === "api" && a.includes("DELETE") && a.includes("repos/acme/app/git/refs/heads/botkins/classic-branch")));
  }

  // Path C: Both REST and --admin fail -> blocks with combined error details.
  {
    const { ws, dir, folder, projectId, add } = shipSetup(t, {
      gh: (args) => {
        if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
        if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/53\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
        if (args[0] === "pr" && args[1] === "merge") {
          if (args.includes("--admin")) return { code: 1, stdout: "", stderr: "GraphQL: You are not an administrator" };
          return { code: 1, stdout: "", stderr: "GraphQL: Base branch policy prohibits the merge" };
        }
        if (args[0] === "api" && args.includes("PUT")) return { code: 1, stdout: "", stderr: "gh: HTTP 403 bypass denied" };
        if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: JSON.stringify({ state: "OPEN", url: "https://github.com/acme/app/pull/53", mergeCommit: null }), stderr: "" };
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    });
    fakeGithubRemote(dir, folder);
    ws.projects.update(projectId, { shipBypassRules: true });
    const task = add("Both fail");
    await waitFor(ws, () => task.status === "blocked", "block when both REST and admin fail");
    assert.match(task.problem, /Base branch policy prohibits the merge/);
    assert.match(task.problem, /HTTP 403 bypass denied/);
    assert.match(task.problem, /You are not an administrator/);
  }

  // Path D: Merge conflicts never trigger bypass even when bypassRules is true.
  {
    const calls = [];
    const { ws, dir, folder, projectId, add } = shipSetup(t, {
      gh: (args) => {
        calls.push(args);
        if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "repo") return { code: 0, stdout: repoJson("SQUASH"), stderr: "" };
        if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: args.includes("merged") ? "[]" : "\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/acme/app/pull/54\n", stderr: "" };
        if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "CI", state: "SUCCESS", bucket: "pass" }]), stderr: "" };
        if (args[0] === "pr" && args[1] === "merge") return { code: 1, stdout: "", stderr: "Pull request is not mergeable: merge conflict in README.md" };
        if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: JSON.stringify({ state: "OPEN", url: "https://github.com/acme/app/pull/54", mergeCommit: null }), stderr: "" };
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    });
    fakeGithubRemote(dir, folder);
    ws.projects.update(projectId, { shipBypassRules: true });
    const task = add("Conflict guard");
    await waitFor(ws, () => task.status === "blocked", "merge conflict blocks without bypass");
    assert.equal(calls.some((a) => a[0] === "api"), false, "no REST merge attempt on merge conflict");
    assert.equal(calls.some((a) => a.includes("--admin")), false, "no --admin attempt on merge conflict");
  }
});

test("link setProjectShipBypassRules and saveTask.shipBypassRules validation, owner ACL, and shared refusal detector", async () => {
  const { remoteArgs, REMOTE_METHODS } = await import("../desktop/link/methods.mjs");
  const { TEAM_METHODS } = await import("../desktop/link/team.mjs");
  const shared = await import("../src/shared/taskPipelines.ts");

  assert.ok(REMOTE_METHODS.has("setProjectShipBypassRules"));
  assert.equal(TEAM_METHODS.setProjectShipBypassRules, "owner");
  assert.deepEqual(remoteArgs("setProjectShipBypassRules", ["proj_1", true]), ["proj_1", true]);
  assert.deepEqual(remoteArgs("setProjectShipBypassRules", ["proj_1", false]), ["proj_1", false]);
  assert.throws(() => remoteArgs("setProjectShipBypassRules", ["proj_1", "on"]), /Use true or false/);
  assert.throws(() => remoteArgs("setProjectShipBypassRules", ["", true]), /Unknown project/);

  assert.deepEqual(remoteArgs("saveTask", [{ id: "t1", title: "T", shipBypassRules: true }]), [{ id: "t1", title: "T", shipBypassRules: true }]);
  assert.deepEqual(remoteArgs("saveTask", [{ id: "t1", title: "T", shipBypassRules: false }]), [{ id: "t1", title: "T", shipBypassRules: false }]);
  assert.deepEqual(remoteArgs("saveTask", [{ id: "t1", title: "T", shipBypassRules: null }]), [{ id: "t1", title: "T", shipBypassRules: null }]);
  assert.throws(() => remoteArgs("saveTask", [{ id: "t1", title: "T", shipBypassRules: "yes" }]), /Use true, false, or null/);

  assert.equal(shared.isBranchRuleRefusal("GraphQL: Base branch policy prohibits the merge (approving review required)"), true);
  assert.equal(shared.isBranchRuleRefusal("Pull request cannot be cleanly merged due to merge conflict"), false);
  assert.equal(shared.effectiveShipBypassRules({ shipBypassRules: undefined }, { shipBypassRules: true }), true);
  assert.equal(shared.effectiveShipBypassRules({ shipBypassRules: false }, { shipBypassRules: true }), false);
  assert.equal(shared.effectiveShipBypassRules({ shipBypassRules: true }, { shipBypassRules: false }), true);
  assert.equal(
    shared.canOfferEnableBypassAndRetry(
      { status: "blocked", problem: "Base branch policy prohibits the merge" },
      { shipBypassRules: false },
    ),
    true,
  );
  assert.equal(
    shared.canOfferEnableBypassAndRetry(
      { status: "blocked", problem: "Base branch policy prohibits the merge", shipBypassRules: true },
      { shipBypassRules: false },
    ),
    false,
    "never offered when effective bypass is already on",
  );
  assert.equal(
    shared.canOfferEnableBypassAndRetry(
      { status: "blocked", problem: "merge conflict in src/app.ts" },
      { shipBypassRules: false },
    ),
    false,
    "never offered for merge conflicts",
  );
});
