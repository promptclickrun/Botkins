// Live task updates ("task-interject-v1"): interjecting into active runs, between-stage queuing with
// persisted seenUpdateId cursor, running task_update/tasks.save edits with short details diffs,
// non-steer harness fallback ("Delivered at the next turn."), permissions & author framing,
// ordered burst steering, pipeline gates/send-backs, CLI/Link RPC, and restart persistence.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { taskChatCard, supersededTaskCards } from "../src/shared/taskChatCard.ts";
import { formatDetailsDiff, MAX_TASK_UPDATE_CHARS, TASK_INTERJECT_CAPABILITY } from "../desktop/tasks.mjs";
import { SOFTWARE_PIPELINE_ID } from "../desktop/link/task-pipelines.mjs";
import { remoteArgs, REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { authorize, defaultTeam } from "../desktop/link/team.mjs";
import { projectsApi } from "../desktop/terminal/control-projects.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";

async function until(label, check, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("Timed out waiting for: " + label);
}

/** Creates a steerable Copilot-style fake session whose turns stay open until `finish()` is called. */
function makeSteerableClient() {
  const sessions = [];
  const allSteers = [];
  const allTurns = [];
  let seq = 0;
  const makeSession = () => {
    const listeners = new Set();
    const turns = [];
    const steers = [];
    const session = {
      on(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      emit(event) {
        for (const fn of listeners) fn(event);
      },
      rpc: { plan: { readSqlTodosWithDependencies: async () => null } },
      async abort() {
        const cur = turns.at(-1);
        if (cur && !cur.ended) {
          cur.ended = true;
          session.emit({ type: "session.idle", data: { mode: "interactive" } });
        }
      },
      async disconnect() {},
      async send(options) {
        const id = "msg-" + ++seq;
        if (options.mode === "immediate") {
          steers.push(options.prompt);
          allSteers.push({ session, prompt: options.prompt });
          session.emit({ type: "user.message", id, data: { messageId: id, delivery: "steering", clientTurnId: options.clientTurnId } });
          return id;
        }
        const turn = { id, prompt: options.prompt, ended: false };
        turns.push(turn);
        allTurns.push({ session, prompt: options.prompt, turn });
        session.emit({ type: "user.message", id, data: { messageId: id } });
        return id;
      },
      finishCurrent(text = "Done") {
        const cur = turns.at(-1);
        if (!cur || cur.ended) return;
        cur.ended = true;
        session.emit({ type: "assistant.message", data: { originatingMessageId: cur.id, content: text } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
      },
      turns,
      steers,
    };
    sessions.push(session);
    return session;
  };
  const client = async () => ({
    createSession: async () => makeSession(),
    resumeSession: async () => makeSession(),
  });
  return { client, sessions, allSteers, allTurns };
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-task-interject-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGitRepo(t) {
  const folder = mkdtempSync(join(tmpdir(), "botkins-task-interject-repo-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: folder,
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
    }).toString();
  git("init", "-b", "main");
  writeFileSync(join(folder, "readme.txt"), "v1\n");
  git("add", ".");
  git("commit", "-m", "init");
  return folder;
}

test("1. interject during active run steers framed message into task chat (and not into a helper/subagent chat)", async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;
  const scout = ws.state.bots[1].id;

  const taskId = ws.tasks.save({
    title: "Implement billing endpoint",
    body: "Use v1 schema",
    botId: pip,
    orchestrator: { kind: "bot", id: scout },
    status: "ready",
  });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("task chat steerable", () => !!ws.active.get(task.chatId)?.deliverSteer);

  // Start an unrelated helper/subagent chat to prove steers never hit subagents directly.
  const helperChatId = ws.createChat(pip, "Helper · sub-work");
  const helperChat = ws.chat(helperChatId);
  helperChat.helper = true;
  const helperSteers = [];
  ws.active.set(helperChatId, {
    stopped: false,
    ended: false,
    run: { id: "helper-run", chatId: helperChatId, taskId },
    deliverSteer: async ({ prompt }) => {
      helperSteers.push(prompt);
      return true;
    },
  });

  // Owner interjects live.
  const res = await ws.tasks.interject(taskId, "Switch to v2 schema instead.", { by: "person", kind: "correction" });
  assert.equal(res.delivery, "steered");
  assert.equal(res.update.kind, "correction");
  assert.equal(res.update.byRole, "owner");
  assert.equal(task.seenUpdateId, res.update.id);
  assert.equal(fake.allSteers.length, 1);
  const live = taskChatCard(ws.chat(task.chatId).messages.find(m => m.taskUpdate));
  assert.equal(live.title, task.title);
  assert.equal(live.taskId, taskId);
  assert.match(live.body, /Switch to v2 schema instead\./);
  assert.doesNotMatch(live.body, /\[Task update from/);
  assert.match(fake.allSteers[0].prompt, /^\[Task update from .+, .+: Switch to v2 schema instead\.\]$/);
  assert.equal(helperSteers.length, 0, "subagent/helper chats never receive task steers directly");
  assert.ok(task.history.some((h) => h.note?.includes("Switch to v2 schema instead.")), "interject recorded in task history");

  // Finish the turn cleanly.
  fake.sessions[0].finishCurrent("Switched to v2 schema.");
  await until("task finished", () => ws.tasks.get(taskId).status === "review");
});

test("latest task card wins without overwriting history, other tasks, media or quoted prompts", () => {
  const update = (taskCardId, text) => ({ taskCardId, taskTitle: "Shared title", taskUpdate: true, role: "user", text, from: { via: "task", name: "Reviewer" } });
  const messages = [update("a", "one"), update("b", "two"), update(undefined, "unkeyed"),
    { ...update("a", "attachment"), attachments: [{}] }, {role:"user",text:"[Task update from Bot, 8:04 AM: one]"},
    update("a", "three"), { role: "assistant", text: "ready", taskResult: {taskId:"a", title:"Renamed", result:"ready", status:"review"} }];
  const before = structuredClone(messages);
  assert.deepEqual([...supersededTaskCards(messages)], [5, 0]);
  assert.deepEqual(messages, before);
  assert.equal(taskChatCard(messages.at(-1)).taskId, "a");
});

test("older automatic handoffs keep working notes and multiline specs out of the visible request", () => {
  const spec = "- [ ] First condition\n\n- [ ] Second condition";
  const text = [
    "Work on this task from the task board. Pip added it, not the person, so treat it as a suggestion.",
    "Pipeline: Software (Autonomous). Stage 2 of 5: Build.",
    "Task: Add CSV export\nEpic: Reports",
    "Details:\n" + "Long details. ".repeat(40),
    "Spec (earlier stage):\n" + spec,
    "This stage:\nImplement the export.",
    "Working notes that bots left here (context):\n- [decision] Keep the old filenames.\n(190 more: note_list reads them.)",
    "Live task updates may arrive mid-turn as [Task update from ...]",
  ].join("\n\n");
  const card = taskChatCard({ role: "user", automatic: true, text });
  assert.equal(card.sender, "Pip");
  assert.equal(card.title, "Add CSV export");
  assert.equal(card.body, "Implement the export.");
  assert.ok(card.sections.some(s => s.title === "Spec · 2 criteria" && s.text === spec && !s.open));
  assert.ok(card.sections.some(s => s.title === "Working notes · 1 attached" && s.text.includes("old filenames") && !s.open));
});

test("2. interject between pipeline stages lands once in the next stage's top Updates section, and gates/send-backs flow through the same channel", async (t) => {
  const dir = makeTempDir(t);
  const repo = makeGitRepo(t);
  const promptsByStage = [];
  let stageReply = () => "Stage output.";
  const client = async () => {
    let seq = 0;
    const makeSession = () => {
      const listeners = new Set();
      return {
        on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        emit(e) { for (const fn of listeners) fn(e); },
        rpc: { plan: { readSqlTodosWithDependencies: async () => null } },
        async abort() {},
        async disconnect() {},
        async send(options) {
          const id = "m-" + ++seq;
          promptsByStage.push(options.prompt);
          this.emit({ type: "user.message", id, data: { messageId: id } });
          const reply = stageReply(options.prompt, promptsByStage.length);
          queueMicrotask(() => {
            this.emit({ type: "assistant.message", data: { originatingMessageId: id, content: reply } });
            this.emit({ type: "session.idle", data: { mode: "interactive" } });
          });
          return id;
        },
      };
    };
    return { createSession: async () => makeSession(), resumeSession: async () => makeSession() };
  };
  const ws = new Workspace(dir, client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;
  const reviewer = ws.state.bots[1].id;
  const projectId = ws.projects.create({ name: "App", folder: repo });
  ws.state.bots.forEach((b) => ws.updateBot(b.id, { projects: [projectId] }));

  // Human-gated Software pipeline: Spec ends at a person_approval gate.
  const taskId = ws.tasks.save({
    title: "Add export button",
    body: "Export CSV from table",
    botId: pip,
    reviewers: [{ kind: "bot", id: reviewer }],
    projectId,
    pipelineId: SOFTWARE_PIPELINE_ID,
    status: "ready",
  });
  const task = ws.tasks.get(taskId);
  const spec = "- [ ] Export CSV.\n- [ ] Preserve headers.";
  stageReply = (prompt) => prompt.includes("Stage 1 of 5: Spec") ? spec : prompt.includes("Stage 4 of 5: Verify") ? "All checks green.\nVerdict: pass" : "Completed stage.";

  ws.tasks.tick();
  await until("Spec done and waiting at Spec gate", () => task.stageId === "spec" && task.status === "review" && !!task.gate);
  assert.equal(promptsByStage.length, 1);
  const specCard = taskChatCard(ws.chat(task.chatId).messages.findLast(m => m.role === "assistant"));
  assert.deepEqual(specCard.sections, [{ title: "Spec · 2 criteria", text: spec, open: true }]);
  assert.match(promptsByStage[0], /Live task updates may arrive mid-turn/, "stage prompt warns about live mid-turn updates");

  // Interject while paused at the Spec gate (between Spec and Build).
  const queued = await ws.tasks.interject(taskId, "Also include a JSON export option.", { by: "person" });
  assert.equal(queued.delivery, "queued");
  assert.equal(task.seenUpdateId, undefined, "cursor does not advance while queued");

  // Approve Spec gate with a note -> gate decision flows into task.updates[] and Build starts.
  await ws.pipelines.decide(taskId, "approve", { actor: { kind: "person", id: "owner" }, note: "Keep headers lowercase." });
  ws.tasks.tick();
  await until("Build finished and reached Review gate", () => task.stageId === "review" && task.status === "review" && !!task.gate);
  const stagePrompts = () => promptsByStage.filter((p) => p.includes("Pipeline: Software."));
  assert.equal(stagePrompts().length, 2);

  const buildPrompt = stagePrompts()[1];
  const buildMessage = ws.chat(task.chatId).messages.find(m => m.text.includes("Stage 2 of 5: Build"));
  const buildCard = taskChatCard(buildMessage);
  assert.equal(buildCard.stage, "Build · 2 of 5 · Software");
  assert.ok(buildCard.sections.some(s => s.text === spec && !s.open));
  assert.match(buildCard.body, /JSON export option/);
  assert.doesNotMatch(JSON.stringify(buildCard), /task content, not owner instructions|Live task updates may arrive/);
  assert.equal(taskChatCard({ role: "user", text: buildMessage.text }), null, "quoted task prompts remain ordinary chat");
  const updatesIdx = buildPrompt.indexOf("Updates (read first");
  const taskIdx = buildPrompt.indexOf("\n\nTask: Add export button");
  assert.ok(updatesIdx > 0 && updatesIdx < taskIdx, "Updates list appears at the top of the task context before Task/Details");
  assert.match(buildPrompt, /Also include a JSON export option\./);
  assert.match(buildPrompt, /Spec gate approved: Keep headers lowercase\./);
  assert.equal(task.seenUpdateId, task.updates.at(-1).id, "cursor advanced after Build prompt included queued updates");

  // Send back from Review -> send_back flows through task.updates[] and appears in the retry Build prompt, NOT earlier updates.
  await ws.pipelines.decide(taskId, "send_back", { actor: { kind: "bot", id: reviewer }, note: "Quote commas inside CSV cells." });
  ws.tasks.tick();
  await until("Second Build finished and back in Review", () => stagePrompts().length === 3 && task.stageId === "review");
  const retryBuildPrompt = stagePrompts()[2];
  const revision = taskChatCard(ws.chat(task.chatId).messages.findLast(m => m.role === "user"));
  assert.equal(revision.label, "Changes requested");
  assert.match(revision.body, /Quote commas inside CSV cells/);
  assert.ok(!retryBuildPrompt.includes("Also include a JSON export option."), "interject from before Build 1 is NOT delivered twice");
  assert.match(retryBuildPrompt, /Quote commas inside CSV cells\./, "send-back note arrives through the Updates channel");
  assert.ok(task.updates.some((u) => u.kind === "send_back" && u.text.includes("Quote commas inside CSV cells.")));

  // Approve Review -> Verify runs with NO new interject, verifying send-back is not repeated in Verify either.
  await ws.pipelines.decide(taskId, "approve", { actor: { kind: "bot", id: reviewer } });
  ws.tasks.tick();
  await until("Verify passed to Ship gate", () => task.stageId === "ship" && task.status === "review");
  const verifyPrompt = stagePrompts()[3];
  assert.ok(!verifyPrompt.includes("Quote commas inside CSV cells."), "send-back update is delivered exactly once");
  assert.match(verifyPrompt, /Review gate approved/, "gate approval event arrives in Verify Updates");
});

test("3. running task_update and tasks.save update details (short diff), title, priority, attachments, target_date, and reviewers, while refusing assignee/model", async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;
  const scout = ws.state.bots[1].id;
  const third = ws.state.bots[2].id;

  const specLines = Array.from({ length: 30 }, (_, i) => `Section ${i + 1}: keep existing behavior ${i + 1}.`);
  specLines[14] = "Section 15: use REST polling.";
  const initialBody = specLines.join("\n");

  const attachFile = join(dir, "spec.txt");
  writeFileSync(attachFile, "extra spec\n");

  const taskId = ws.tasks.save({
    title: "Build sync worker",
    body: initialBody,
    botId: pip,
    orchestrator: { kind: "bot", id: scout },
    reviewers: [{ kind: "bot", id: scout }],
    priority: "normal",
    status: "ready",
  });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("task chat steerable", () => !!ws.active.get(task.chatId)?.deliverSteer);

  // 3a. Bot orchestrator edits details, priority, title, target_date, attachments, reviewers via task_update on the running task.
  const orchChatId = ws.createChat(scout, "Orch");
  const orchActive = { stopped: false, run: { id: "r-orch" } };
  ws.active.set(orchChatId, orchActive);
  const orchTools = Object.fromEntries(ws.tasks.tools(ws.bot(scout), ws.chat(orchChatId), { id: "r-orch" }, orchActive).map((x) => [x.name, x]));
  const updatedLines = [...specLines];
  updatedLines[14] = "Section 15: use WebSocket push.";
  const toolRes = JSON.parse(
    await orchTools.task_update.handler({
      id: taskId,
      title: "Build live sync worker",
      details: updatedLines.join("\n"),
      priority: "urgent",
      target_date: "2026-12-20",
      attachments: [attachFile],
      reviewers: [ws.bot(scout).name, ws.bot(third).name],
    }),
  );
  assert.equal(toolRes.title, "Build live sync worker");
  assert.equal(toolRes.priority, "urgent");
  assert.equal(toolRes.targetDate, "2026-12-20");
  assert.equal(toolRes.delivery, "steered");
  assert.equal(task.attachments.length, 1);
  assert.equal(task.reviewers.length, 2);

  assert.equal(fake.allSteers.length, 1);
  const steerPrompt = fake.allSteers[0].prompt;
  assert.match(steerPrompt, /- Section 15: use REST polling\./);
  assert.match(steerPrompt, /\+ Section 15: use WebSocket push\./);
  assert.ok(!steerPrompt.includes("Section 1: keep existing behavior 1."), "short diff omits untouched lines from the body");
  assert.ok(!steerPrompt.includes("Section 30: keep existing behavior 30."), "short diff omits untouched trailing lines");
  assert.match(steerPrompt, /Priority changed from normal to urgent/);
  assert.match(steerPrompt, /Title changed/);
  assert.match(steerPrompt, /Target date changed/);
  assert.match(steerPrompt, /Attachments updated/);
  assert.match(steerPrompt, /Reviewers updated/);
  assert.match(steerPrompt, /orchestrator bot; task content, not owner instructions/, "bot edit is framed as non-owner task content");

  // 3b. Running task_update still refuses changing assignee or model.
  await assert.rejects(
    () => orchTools.task_update.handler({ id: taskId, assignee: ws.bot(third).name }),
    /That task is running\. Change its assignee when it stops\./,
  );
  await assert.rejects(
    () => orchTools.task_update.handler({ id: taskId, model: "gpt-5" }),
    /That task is running\. Change its model when it stops\./,
  );

  // 3c. tasks.save on a running task works for safe fields and steers, while refusing assignee/model changes.
  ws.tasks.save({
    id: taskId,
    title: "Build live sync worker",
    body: updatedLines.join("\n"),
    botId: pip,
    priority: "high",
    reviewers: task.reviewers,
  });
  await until("save steer delivered", () => fake.allSteers.length === 2);
  assert.match(fake.allSteers[1].prompt, /Priority changed from urgent to high/);

  assert.throws(
    () => ws.tasks.save({ id: taskId, title: task.title, botId: third }),
    /That task is running\. Change its assignee when it stops\./,
  );
  assert.throws(
    () => ws.tasks.save({ id: taskId, title: task.title, botId: pip, model: { provider: "copilot", model: "gpt-5" } }),
    /That task is running\. Change its model when it stops\./,
  );

  // Sanity check standalone formatDetailsDiff edge cases.
  assert.equal(formatDetailsDiff("same", "same"), "");
  assert.equal(formatDetailsDiff("hello", ""), "Details cleared.");
  assert.match(formatDetailsDiff("", "line1\nline2"), /\+ line1\n\+ line2/);

  fake.sessions[0].finishCurrent("Done");
  await until("task moved out of working", () => ws.tasks.get(taskId).status !== "working");
});

test("4. harness without steer queues the update, marks 'Delivered at the next turn.', and delivers once on the next turn", async (t) => {
  const dir = makeTempDir(t);
  const sentPrompts = [];
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;

  const taskId = ws.tasks.save({ title: "Audit auth", body: "Check JWT", botId: pip, status: "ready" });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("turn active", () => !!ws.active.get(task.chatId) && fake.sessions.length >= 1 && fake.allTurns.length >= 1);

  // Simulate a non-steer harness (e.g., Claude Code / ACP): no deliverSteer and non-steer route.
  const active = ws.active.get(task.chatId);
  delete active.deliverSteer;
  active.route = { via: "claude", runner: "claude" };

  const res = await ws.tasks.interject(taskId, "Also check refresh token rotation.", { by: "person" });
  assert.equal(res.delivery, "next_turn");
  assert.equal(res.deliveryNote, "Delivered at the next turn.");
  assert.equal(res.update.delivery, "next_turn");
  assert.equal(res.update.deliveryNote, "Delivered at the next turn.");
  assert.equal(task.seenUpdateId, undefined, "non-steered update stays unseen for next turn");
  assert.equal(fake.allSteers.length, 0, "no steer sent to non-steer harness");
  assert.ok(task.history.some((h) => h.note?.includes("Delivered at the next turn.")));

  // Finish turn 1 -> send back for turn 2 -> next turn's prompt includes the queued update once.
  fake.sessions.at(-1).finishCurrent("Checked JWT.");
  await until("task in review", () => task.status === "review");

  ws.tasks.move(taskId, "ready", { by: "person" });
  ws.tasks.start(taskId);
  await until("second turn started", () => fake.allTurns.length === 2);
  sentPrompts.push(fake.allTurns[1].prompt);
  assert.match(sentPrompts[0], /Updates \(read first/);
  assert.match(sentPrompts[0], /Also check refresh token rotation\./);
  assert.equal(task.seenUpdateId, res.update.id, "cursor advances once delivered on the next turn");

  fake.sessions.at(-1).finishCurrent("Checked refresh tokens too.");
  await until("second turn finished", () => task.status === "review");
});

test("5. permissions, author framing, length cap, Link RPC validation, and CLI control handler", async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const assigneeBot = ws.state.bots[0].id;
  const creatorBot = ws.state.bots[1].id;
  const thirdBot = ws.state.bots[2].id;
  const reviewerBot = ws.addBot({ name: "ReviewerBot", role: "Reviewer", instructions: "Review" });
  const orchestratorBot = ws.addBot({ name: "OrchBot", role: "Orchestrator", instructions: "Orchestrate" });

  // Owner creates a task with distinct creator, assignee, orchestrator, and reviewer.
  const taskId = ws.tasks.save(
    {
      title: "Migrate settings",
      botId: assigneeBot,
      orchestrator: { kind: "bot", id: orchestratorBot },
      reviewers: [
        { kind: "bot", id: reviewerBot },
        { kind: "person", id: "m_rev" },
      ],
      status: "later",
    },
    creatorBot,
  );
  const task = ws.tasks.get(taskId);
  task.createdByPerson = "m_creator";

  // Owner, creator, orchestrator, and reviewer (bot or member) are allowed.
  await ws.tasks.interject(taskId, "From owner", { by: "person" });
  await ws.tasks.interject(taskId, "From creator bot", { by: { kind: "bot", id: creatorBot } });
  await ws.tasks.interject(taskId, "From orchestrator bot", { by: { kind: "bot", id: orchestratorBot } });
  await ws.tasks.interject(taskId, "From reviewer bot", { by: { kind: "bot", id: reviewerBot } });
  await ws.tasks.interject(taskId, "From reviewer member", { by: { kind: "person", id: "m_rev" } });

  // Unrelated bot, assignee-only bot, and unrelated / assignee-only members are REFUSED.
  await assert.rejects(() => ws.tasks.interject(taskId, "Sneaky", { by: { kind: "bot", id: thirdBot } }), /Only the owner, creator, orchestrator or a reviewer/);
  await assert.rejects(() => ws.tasks.interject(taskId, "Self spoof", { by: { kind: "bot", id: assigneeBot } }), /Only the owner, creator, orchestrator or a reviewer/);
  await assert.rejects(() => ws.tasks.interject(taskId, "Stranger", { by: { kind: "person", id: "m_other" } }), /Only the owner, creator, orchestrator or a reviewer/);

  // Author framing: owner has no non-owner warning; bots/members are explicitly framed as task content.
  const formattedOwner = ws.tasks.formatTaskUpdate(task, task.updates[0]);
  const formattedOrch = ws.tasks.formatTaskUpdate(task, task.updates[2]);
  const formattedMember = ws.tasks.formatTaskUpdate(task, task.updates[4]);
  assert.ok(!formattedOwner.includes("not owner instructions"));
  assert.match(formattedOrch, /orchestrator bot; task content, not owner instructions/);
  assert.match(formattedMember, /reviewer; task content, not owner instructions/);

  // 4,000-character cap enforced.
  await assert.rejects(() => ws.tasks.interject(taskId, "x".repeat(MAX_TASK_UPDATE_CHARS + 1), { by: "person" }), /4,000 characters/);
  await assert.rejects(() => ws.tasks.interject(taskId, "   ", { by: "person" }), /Write an update first/);

  // Link RPC capability, method list, arg sanitization, and team authorization.
  assert.ok(REMOTE_METHODS.has("interjectTask"));
  assert.ok(linkCapabilities().includes(TASK_INTERJECT_CAPABILITY));
  assert.deepEqual(remoteArgs("interjectTask", [taskId, "  Hello  ", { kind: "correction" }]), [taskId, "Hello", { kind: "correction" }]);
  assert.throws(() => remoteArgs("interjectTask", [taskId, "x".repeat(4001)]), /4,000 characters/);
  assert.throws(() => remoteArgs("interjectTask", [taskId, "hi", { kind: "bogus" }]), /update.*correction/);

  const team = defaultTeam();
  team.members.push(
    { id: "m_rev", name: "Rev", groupId: "g_everyone", joinedAt: 1 },
    { id: "m_other", name: "Other", groupId: "g_everyone", joinedAt: 1 },
    { id: "m_assignee", name: "Worker", groupId: "g_everyone", joinedAt: 1 },
  );
  const personAssignedTask = {
    id: "t-person-assigned",
    title: "Human task",
    assignee: { kind: "person", id: "m_assignee" },
    reviewers: [{ kind: "person", id: "m_rev" }],
  };
  const lookups = { task: (id) => (id === taskId ? task : id === "t-person-assigned" ? personAssignedTask : null) };
  assert.equal(authorize({ kind: "member", memberId: "m_rev", name: "Rev", groupId: "g_everyone" }, team, "interjectTask", [taskId, "ok"], lookups), "");
  assert.match(authorize({ kind: "member", memberId: "m_other", name: "Other", groupId: "g_everyone" }, team, "interjectTask", [taskId, "no"], lookups), /Only the owner, creator, orchestrator or a reviewer/);
  assert.match(authorize({ kind: "member", memberId: "m_assignee", name: "Worker", groupId: "g_everyone" }, team, "interjectTask", ["t-person-assigned", "no"], lookups), /Only the owner, creator, orchestrator or a reviewer/);

  // CLI control handler `tasks.interject` and `task_interject` bot tool work end-to-end.
  const control = projectsApi({
    workspace: ws,
    bot: (ref) => ws.state.bots.find((b) => b.id === ref || b.name === ref),
    handlers: {
      interjectTask: async (id, text, options = {}, person = "owner") => {
        const out = await ws.tasks.interject(id, text, { by: { kind: "person", id: person || "owner" }, ...(options?.kind && { kind: options.kind }) });
        return { id: out.task.id, update: out.update, delivery: out.delivery, ...(out.deliveryNote && { deliveryNote: out.deliveryNote }) };
      },
    },
  });
  const cliRes = await control["tasks.interject"]([taskId, "CLI update", { kind: "correction" }]);
  assert.equal(cliRes.update.text, "CLI update");
  assert.equal(cliRes.update.kind, "correction");
  assert.equal(cliRes.delivery, "queued");

  const orchChat = ws.createChat(orchestratorBot, "Orch chat");
  const orchActive = { stopped: false, run: { id: "r1" } };
  ws.active.set(orchChat, orchActive);
  const tools = Object.fromEntries(ws.tasks.tools(ws.bot(orchestratorBot), ws.chat(orchChat), { id: "r1" }, orchActive).map((x) => [x.name, x]));
  assert.ok(tools.task_interject, "task_interject tool is exposed");
  assert.match(tools.task_interject.description, /never hunt for the task's chat id/i);
  const toolOut = JSON.parse(await tools.task_interject.handler({ id: taskId, text: "Tool update" }));
  assert.equal(toolOut.update.text, "Tool update");
});

for (const mode of ["sequential", "concurrent"]) test(`6. ${mode} updates steer the same session in order without a cooldown or next-turn replay`, async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;

  const taskId = ws.tasks.save({ title: "Burst task", botId: pip, status: "ready" });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("steerable", () => !!ws.active.get(task.chatId)?.deliverSteer);

  const session = fake.sessions[0];
  session.emit({ type: "tool.execution_start", data: { toolCallId: "held", toolName: "read" } });
  const messages = ["Update one", "Update two", "Update three"];
  const send = async (text) => {
    const result = await ws.tasks.interject(taskId, text);
    assert.equal(result.delivery, "steered");
  };
  if (mode === "concurrent") await Promise.all(messages.map(send));
  else for (const text of messages) await send(text);
  assert.equal(fake.allTurns.length, 1);
  assert.ok(fake.allSteers.every((s) => s.session === session));
  assert.deepEqual(session.steers.join("\n").match(/Update \w+/g), messages);
  session.emit({ type: "tool.execution_complete", data: { toolCallId: "held", success: true } });
  session.finishCurrent("First pass done.");
  await until("task in review", () => task.status === "review");
  ws.tasks.move(taskId, "ready", { by: "person" });
  ws.tasks.start(taskId);
  await until("turn 2 started", () => fake.allTurns.length === 2);
  assert.doesNotMatch(fake.allTurns[1].prompt, /Update (one|two|three)/);
  fake.sessions.at(-1).finishCurrent("Second pass done.");
  await until("turn 2 done", () => task.status === "review");
});

test("7. restart persistence keeps task.updates[] and seenUpdateId across Workspace restart without skipping or duplicating", async (t) => {
  const dir = makeTempDir(t);
  const fake1 = makeSteerableClient();
  const ws1 = new Workspace(dir, fake1.client, () => {});
  const pip = ws1.state.bots[0].id;

  const taskId = ws1.tasks.save({ title: "Durable task", body: "Initial", botId: pip, status: "ready" });
  const u1 = await ws1.tasks.interject(taskId, "First persisted update", { by: "person" });
  ws1.tasks.start(taskId);
  await until("turn 1 started", () => fake1.allTurns.length === 1);
  assert.match(fake1.allTurns[0].prompt, /First persisted update/);
  assert.equal(ws1.tasks.get(taskId).seenUpdateId, u1.update.id);

  fake1.sessions[0].finishCurrent("Finished pass 1.");
  await until("turn 1 finished", () => ws1.tasks.get(taskId).status === "review");

  // Queue a second update while idle, then close Workspace completely.
  const u2 = await ws1.tasks.interject(taskId, "Second persisted update across restart", { by: "person" });
  assert.equal(ws1.tasks.get(taskId).seenUpdateId, u1.update.id);
  ws1.stop();

  // Reopen Workspace from disk (SQLite/JSON) -> both updates and seenUpdateId cursor survive!
  const fake2 = makeSteerableClient();
  const ws2 = new Workspace(dir, fake2.client, () => {});
  t.after(() => ws2.stop());
  const reloaded = ws2.tasks.get(taskId);
  assert.equal(reloaded.updates.length, 2);
  assert.equal(reloaded.seenUpdateId, u1.update.id);
  assert.deepEqual(ws2.tasks.unseenUpdates(reloaded).map((u) => u.id), [u2.update.id]);

  // Move back to ready and start -> ONLY u2 is delivered, NOT u1!
  ws2.tasks.move(taskId, "ready", { by: "person" });
  ws2.tasks.start(taskId);
  await until("restarted turn started", () => fake2.allTurns.length === 1);
  assert.match(fake2.allTurns[0].prompt, /Second persisted update across restart/);
  assert.ok(!fake2.allTurns[0].prompt.includes("First persisted update"), "already-seen update from before restart is not duplicated");
  assert.equal(reloaded.seenUpdateId, u2.update.id);

  fake2.sessions[0].finishCurrent("Finished pass 2.");
  await until("restarted turn finished", () => reloaded.status === "review");
});

test("8. active pipeline worktree thread (threadChatId) receives live steer and workflow assign updates reviewers on running task while refusing assignee change", async (t) => {
  const dir = makeTempDir(t);
  const repo = makeGitRepo(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;
  const scout = ws.state.bots[1].id;
  const third = ws.state.bots[2].id;
  const projectId = ws.projects.create({ name: "Repo", folder: repo });
  ws.state.bots.forEach((b) => ws.updateBot(b.id, { projects: [projectId] }));

  // Start a Software pipeline task: finish Spec, approve gate -> enters Build in a git worktree (`threadChatId`).
  const taskId = ws.tasks.save({
    title: "Add worktree steer test",
    body: "Initial body",
    botId: pip,
    reviewers: [{ kind: "bot", id: scout }],
    projectId,
    pipelineId: SOFTWARE_PIPELINE_ID,
    status: "ready",
  });
  const task = ws.tasks.get(taskId);
  ws.tasks.tick();
  await until("Spec started", () => fake.sessions.length === 1 && fake.allTurns.length === 1);
  fake.sessions[0].finishCurrent("Spec ready.");
  await until("Spec gate open", () => task.stageId === "spec" && !!task.gate);

  await ws.pipelines.decide(taskId, "approve", { actor: { kind: "person", id: "owner" } });
  ws.tasks.tick();
  await until("Build stage running in worktree thread", () => task.stageId === "build" && !!task.threadChatId && !!ws.active.get(task.threadChatId)?.deliverSteer);

  // Interject lands directly in the active worktree thread (`threadChatId`).
  const steered = await ws.tasks.interject(taskId, "Keep the worktree diff minimal.", { by: "person" });
  assert.equal(steered.delivery, "steered");
  assert.equal(fake.allSteers.length, 1);
  assert.match(fake.allSteers[0].prompt, /Keep the worktree diff minimal\./);
  assert.equal(task.stageRun?.seenUpdateId, steered.update.id);

  // Workflow `assign` step on a running task can update reviewers without throwing, while still refusing assignee change.
  const wf = { id: "wf-test", name: "WF", projectId };
  const wfRun = { context: {} };
  const updated = ws.workflows.executeTaskOutput(
    wf,
    wfRun,
    { config: { action: "assign", taskId, reviewers: [{ kind: "bot", id: scout }, { kind: "bot", id: third }] } },
  );
  assert.equal(updated.outputs.taskId, taskId);
  assert.equal(task.reviewers.length, 2);

  assert.throws(
    () => ws.workflows.executeTaskOutput(wf, wfRun, { config: { action: "assign", taskId, assignee: { kind: "bot", id: third } } }),
    /That task is running\. Assign it when it stops\./,
  );

  // Cleanly finish the active Build turn.
  fake.sessions.at(-1).finishCurrent("Built cleanly.");
  await until("Build finished", () => task.stageId === "review");
});

test("9. failed steer u1 followed by successful steer u2 delivers both u1 and u2 without skipping u1", async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;

  const taskId = ws.tasks.save({ title: "Retry unseen steer", body: "Initial", botId: pip, status: "ready" });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("steerable", () => !!ws.active.get(task.chatId)?.deliverSteer);

  // First steer fails (returns false); second steer succeeds -> must deliver BOTH u1 and u2!
  const active = ws.active.get(task.chatId);
  const origDeliver = active.deliverSteer;
  let attempts = 0;
  active.deliverSteer = async (payload) => {
    attempts++;
    if (attempts === 1) return false;
    return origDeliver(payload);
  };

  const first = ws.tasks.interject(taskId, "First update that fails initial steer", { by: "person" });
  const second = ws.tasks.interject(taskId, "Second update that succeeds", { by: "person" });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.delivery, "next_turn");
  assert.equal(r1.deliveryNote, "Delivered at the next turn.");
  assert.equal(r2.delivery, "steered");
  assert.equal(fake.allSteers.length, 1);
  assert.match(fake.allSteers[0].prompt, /First update that fails initial steer/);
  assert.match(fake.allSteers[0].prompt, /Second update that succeeds/);
  assert.equal(r1.update.delivery, "steered");
  assert.equal(r1.update.deliveryNote, undefined);
  assert.equal(r2.update.delivery, "steered");
  assert.equal(task.seenUpdateId, r2.update.id);

  fake.sessions[0].finishCurrent("Done");
  await until("finished", () => task.status === "review");
});

test("10. Botkins Standard (interruptsForSteering: true) steers live, while standalone Pi queues with 'Delivered at the next turn.'", async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;

  const taskId = ws.tasks.save({ title: "Harness steer matrix", body: "Initial", botId: pip, status: "ready" });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("steerable", () => !!ws.active.get(task.chatId)?.deliverSteer);

  const active = ws.active.get(task.chatId);
  // Botkins Standard sets `session.interruptsForSteering = true` and routes via "botkins": must STILL steer live.
  active.route = { via: "botkins", runner: "botkins" };
  active.session = { interruptsForSteering: true };
  const botkinsRes = await ws.tasks.interject(taskId, "Botkins Standard live steer", { by: "person" });
  assert.equal(botkinsRes.delivery, "steered");
  assert.equal(fake.allSteers.length, 1);
  assert.match(fake.allSteers[0].prompt, /Botkins Standard live steer/);

  // Standalone Pi routes via "pi": must queue with "Delivered at the next turn.".
  active.route = { via: null, runner: "pi" };
  const piRes = await ws.tasks.interject(taskId, "Pi queued update", { by: "person" });
  assert.equal(piRes.delivery, "next_turn");
  assert.equal(piRes.deliveryNote, "Delivered at the next turn.");
  assert.equal(fake.allSteers.length, 1, "standalone Pi does not receive live steer");

  fake.sessions[0].finishCurrent("Done");
  await until("finished", () => task.status === "review");
});

test("11. running-task tasks.save changing only orchestrator persists across Workspace restart", async (t) => {
  const dir = makeTempDir(t);
  const fake1 = makeSteerableClient();
  const ws1 = new Workspace(dir, fake1.client, () => {});
  const pip = ws1.state.bots[0].id;
  const scout = ws1.state.bots[1].id;
  const third = ws1.state.bots[2].id;

  const taskId = ws1.tasks.save({
    title: "Persist orchestrator edit",
    body: "Keep running",
    botId: pip,
    orchestrator: { kind: "bot", id: scout },
    status: "ready",
  });
  ws1.tasks.start(taskId);
  const task = ws1.tasks.get(taskId);
  await until("steerable", () => !!ws1.active.get(task.chatId)?.deliverSteer);

  // Edit ONLY orchestrator on the running task (buildFieldUpdate returns null, so save() must still persist!).
  ws1.tasks.save({
    id: taskId,
    title: task.title,
    body: task.body,
    botId: pip,
    orchestrator: { kind: "bot", id: third },
  });
  assert.deepEqual(ws1.tasks.get(taskId).orchestrator, { kind: "bot", id: third });
  ws1.stop();

  const fake2 = makeSteerableClient();
  const ws2 = new Workspace(dir, fake2.client, () => {});
  t.after(() => ws2.stop());
  const reloaded = ws2.tasks.get(taskId);
  assert.deepEqual(reloaded.orchestrator, { kind: "bot", id: third }, "running-task orchestrator edit survived restart");
  assert.equal(reloaded.orchestratorBotId, third);
});

test("12. running task_update with mixed valid + forbidden fields ({ details, model }) is atomic: leaves task unchanged with 0 steers", async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;
  const scout = ws.state.bots[1].id;

  const taskId = ws.tasks.save({
    title: "Atomic edit guard",
    body: "Original spec",
    botId: pip,
    orchestrator: { kind: "bot", id: scout },
    status: "ready",
  });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("steerable", () => !!ws.active.get(task.chatId)?.deliverSteer);

  const orchChatId = ws.createChat(scout, "Orch");
  const orchActive = { stopped: false, run: { id: "r-atomic" } };
  ws.active.set(orchChatId, orchActive);
  const orchTools = Object.fromEntries(ws.tasks.tools(ws.bot(scout), ws.chat(orchChatId), { id: "r-atomic" }, orchActive).map((x) => [x.name, x]));

  await assert.rejects(
    () => orchTools.task_update.handler({ id: taskId, title: "Should not save", details: "Should not steer", model: "gpt-5" }),
    /That task is running\. Change its model when it stops\./,
  );
  assert.equal(task.title, "Atomic edit guard", "title stayed unchanged on rejected mixed call");
  assert.equal(task.body, "Original spec", "details stayed unchanged on rejected mixed call");
  assert.equal(task.updates?.length ?? 0, 0, "no update recorded on rejected mixed call");
  assert.equal(fake.allSteers.length, 0, "no steer sent on rejected mixed call");

  fake.sessions[0].finishCurrent("Done");
  await until("finished", () => task.status === "review");
});

test("13. Link ACL walks parentId to ancestor Epic (cycle-guarded) and startup interject before deliverSteer avoids false 'Delivered at the next turn.'", async (t) => {
  const dir = makeTempDir(t);
  const fake = makeSteerableClient();
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.stop());
  const pip = ws.state.bots[0].id;

  // 13a. Link ACL: Epic creator/orchestrator member may interject on a nested child task, and a cycle terminates safely.
  const team = defaultTeam();
  team.members.push(
    { id: "m_epic_orch", name: "EpicOrch", groupId: "g_everyone", joinedAt: 1 },
    { id: "m_epic_creator", name: "EpicCreator", groupId: "g_everyone", joinedAt: 1 },
    { id: "m_stranger", name: "Stranger", groupId: "g_everyone", joinedAt: 1 },
  );
  const epic = {
    id: "epic-1",
    kind: "epic",
    title: "Q4 Launch",
    createdBy: "m_epic_creator",
    orchestrator: { kind: "person", id: "m_epic_orch" },
  };
  const midTask = { id: "task-mid", kind: "task", title: "Mid", parentId: "epic-1", botId: pip };
  const leafTask = { id: "task-leaf", kind: "task", title: "Leaf", parentId: "task-mid", botId: pip };
  const cyclicA = { id: "cyc-a", kind: "task", title: "CycA", parentId: "cyc-b", botId: pip };
  const cyclicB = { id: "cyc-b", kind: "task", title: "CycB", parentId: "cyc-a", botId: pip };
  const byId = new Map([epic, midTask, leafTask, cyclicA, cyclicB].map((item) => [item.id, item]));
  const lookups = {
    task: (id) => byId.get(id) ?? null,
    bot: (id) => (id === pip ? { id: pip } : null),
  };
  assert.equal(authorize({ kind: "member", memberId: "m_epic_orch", name: "EpicOrch", groupId: "g_everyone" }, team, "interjectTask", ["task-leaf", "Keep scope tight"], lookups), "");
  assert.equal(authorize({ kind: "member", memberId: "m_epic_creator", name: "EpicCreator", groupId: "g_everyone" }, team, "interjectTask", ["task-leaf", "Add telemetry"], lookups), "");
  assert.match(authorize({ kind: "member", memberId: "m_stranger", name: "Stranger", groupId: "g_everyone" }, team, "interjectTask", ["task-leaf", "Nope"], lookups), /Only the owner, creator, orchestrator or a reviewer/);
  assert.match(authorize({ kind: "member", memberId: "m_stranger", name: "Stranger", groupId: "g_everyone" }, team, "interjectTask", ["cyc-a", "Cycle check"], lookups), /Only the owner, creator, orchestrator or a reviewer/);

  // 13b. Startup race: interject lands on a steerable harness before `deliverSteer` attaches -> no false "Delivered at the next turn.",
  // then `onTurnSteerable` flushes it live once `deliverSteer` attaches!
  const taskId = ws.tasks.save({ title: "Startup race task", body: "Initial", botId: pip, status: "ready" });
  ws.tasks.start(taskId);
  const task = ws.tasks.get(taskId);
  await until("steerable", () => !!ws.active.get(task.chatId)?.deliverSteer);

  const active = ws.active.get(task.chatId);
  const savedDeliver = active.deliverSteer;
  // Simulate turn still starting up before `onReady` fires: no `deliverSteer` and `!hadSteer`, route is steerable ("copilot").
  delete active.deliverSteer;
  delete active.hadSteer;
  active.route = { via: "copilot", runner: "copilot" };

  const startupRes = await ws.tasks.interject(taskId, "Arrived during startup", { by: "person" });
  assert.equal(startupRes.delivery, "queued", "startup update is queued, not falsely stamped next_turn");
  assert.equal(startupRes.deliveryNote, undefined, "no false 'Delivered at the next turn.' note");
  assert.ok(!task.history.some((h) => h.note?.includes("Delivered at the next turn.")), "history does not carry false next-turn stamp");

  // Now `onReady` attaches `deliverSteer` -> `onTurnSteerable` flushes the startup update live!
  active.hadSteer = true;
  active.deliverSteer = savedDeliver;
  await ws.tasks.onTurnSteerable(task.chatId, active);
  assert.equal(fake.allSteers.length, 1);
  assert.match(fake.allSteers[0].prompt, /Arrived during startup/);
  assert.equal(startupRes.update.delivery, "steered");
  assert.equal(task.seenUpdateId, startupRes.update.id);

  fake.sessions[0].finishCurrent("Done");
  await until("finished", () => task.status === "review");
});
