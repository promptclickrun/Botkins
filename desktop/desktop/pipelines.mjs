// Task pipelines ("task-pipelines-v1"): a workflow in pipeline mode (`wf.mode === "pipeline"`, `wf.stages`) moves the
// tasks bound to it through its stages, each with an entry action and an exit gate. The stage rules shared with the
// window and the phone are in link/task-pipelines.mjs; this is the engine on the computer.
//
// Binding. A project's `defaultPipelineId` or an Epic's `pipelineId` puts every task made under it into that pipeline
// (`task.pipelineId`, set when the task is made, so a later change of the binding never moves work under way). A task
// with no pipeline keeps the six lanes exactly as before.
//
// A task in a pipeline keeps a true `status`, so the dispatcher (desktop/tasks.mjs `tick`), the phone and the command
// line keep working: `ready` while it waits for the stage's bot, `working` while that bot runs, `review` while a gate
// waits on people or reviewers, `blocked` when a run failed, `done` after the last stage. `task.stageId` is the stage,
// `task.stageHistory[]` every stage it entered (enteredAt, exitedAt, by, outcome, note), and `task.gate` what an open
// gate waits on.
//
// Entry actions:
//   run     a bot works on the task: the assignee, the orchestrator, or the verifier (the stage's bot, the task's
//           `verifier`, else the assignee). `where: "worktree"` runs it in the task's own git worktree thread, made once
//           per task with the Coordinator's thread start (desktop/coordinator.mjs, desktop/jobs.mjs) so the worktree setup
//           still needs the person's yes; a later stage of another bot works in that same worktree (`chat.worktreeFrom`).
//           The thread is `task.threadChatId` and its branch `task.branch`, so Bring in, the diff and the cards tie up.
//   review  the task's reviewers review (bots get a review turn as before, people see it in their Inbox).
//   ship    Bring in the worktree's branch (waits for a person when its gate is `merged` or `person_approval`), or a
//           bot opens a pull request (waits for a person when gated). When the gate is `auto` and the repository's
//           origin is on GitHub with the GitHub CLI signed in, Ship pushes the branch and opens a pull request itself
//           (`task.prUrl`); the task is Done only once that link exists. With no GitHub remote it brings the branch in
//           locally as before.
// Exit gates: auto, person_approval, reviewers_all, reviewers_any, checks_pass (the verifier's "Verdict: pass"), merged.
import { canUseProject } from "./access.mjs";
import { pullRequestUrlOf } from "./jobs.mjs";
import { defaultPersonId, evaluateReviewState, normalizeActor, sameActor, taskAssignee, taskOrchestrator, taskReviewers } from "./link/task-roles.mjs";
import {
  BUILTIN_PIPELINES,
  MAX_STAGE_HISTORY,
  PIPELINE_CALLS,
  TASK_PIPELINES_CAPABILITY,
  findPipeline,
  isPipeline,
  nextStage,
  normalizeStages,
  pipelineIdOf,
  pipelinesFor,
  sendBackStage,
  stageIndex,
  verdictOf,
} from "./link/task-pipelines.mjs";

export { PIPELINE_CALLS, TASK_PIPELINES_CAPABILITY };
const RESULT_KEPT = 4000;
const NOTE_MAX = 4000;
const clip = (value, max) => (typeof value === "string" && value.length > max ? value.slice(0, max - 1) + "…" : value ?? "");

export class Pipelines {
  constructor(ws) {
    this.ws = ws;
    // A Bring in done from the Repo card or the thread passes a Ship gate that waits on it.
    ws.events?.on("job.broughtIn", ({ chat }) => this.broughtIn(chat));
    /** Tasks whose stage is starting (a worktree being made): the dispatcher doesn't start them twice. */
    this.starting = new Set();
  }

  // ── Pipelines ──────────────────────────────────────────────────────────────────────────────

  /** Every pipeline: the built-in ones and the computer's workflows in pipeline mode (optionally those a project can bind). */
  list(projectId = null) {
    return pipelinesFor(this.ws.state.workflows ?? [], projectId).map((p) => this.view(p));
  }
  view(p) {
    return { id: p.id, name: p.name, ...(p.description && { description: p.description }), ...(p.builtin && { builtin: true }), mode: "pipeline", ...(p.projectId && { projectId: p.projectId }), stages: p.stages, ...(p.updatedAt && { updatedAt: p.updatedAt }) };
  }
  get(id) {
    const found = findPipeline(this.ws.state.workflows ?? [], id);
    if (!found) throw new Error("This pipeline no longer exists.");
    return found;
  }
  find(id) {
    return id ? findPipeline(this.ws.state.workflows ?? [], id) : null;
  }
  /**
   * Saves a pipeline: a new workflow in pipeline mode, or a change to one. `{ id?, name, description?, projectId?, stages }`.
   * A built-in pipeline is saved as a copy of its own.
   */
  save(data, { by = "owner" } = {}) {
    if (!data || typeof data !== "object") throw new Error("Give the pipeline a name and its stages.");
    const stages = normalizeStages(data.stages, { strict: true });
    const projectId = data.projectId ? this.ws.projects.get(data.projectId).id : null;
    const builtin = BUILTIN_PIPELINES.some((p) => p.id === data.id);
    const fields = { name: data.name, description: data.description ?? "", mode: "pipeline", projectId, stages };
    if (data.id && !builtin) {
      const wf = this.ws.workflows.get(data.id);
      if (!isPipeline(wf)) throw new Error("That workflow is not a task pipeline.");
      return this.view(this.ws.workflows.update(wf.id, fields, { by }));
    }
    return this.view(this.ws.workflows.create({ ...fields, nodes: [], edges: [] }, { by }));
  }
  /** Removes a pipeline. Projects and Epics bound to it fall back to none; tasks in it keep their stage history and leave it. */
  remove(id) {
    if (BUILTIN_PIPELINES.some((p) => p.id === id)) throw new Error("A built-in pipeline can't be removed.");
    const wf = this.ws.workflows.get(id);
    if (!isPipeline(wf)) throw new Error("That workflow is not a task pipeline.");
    for (const project of this.ws.state.projects ?? []) if (project.defaultPipelineId === id) delete project.defaultPipelineId;
    for (const task of this.ws.state.tasks ?? []) {
      if (task.pipelineId !== id) continue;
      if (task.kind === "epic") delete task.pipelineId;
      else this.leave(task, "The pipeline was removed.");
    }
    this.ws.workflows.remove(id);
    this.ws.save();
  }

  // ── Binding ────────────────────────────────────────────────────────────────────────────────

  /** Sets (or clears, with null) a project's default pipeline. New tasks in the project move through it. */
  setProject(projectId, pipelineId) {
    const project = this.ws.projects.get(projectId);
    if (pipelineId) {
      const p = this.get(pipelineId);
      if (p.projectId && p.projectId !== project.id) throw new Error("That pipeline belongs to another project.");
      project.defaultPipelineId = p.id;
    } else delete project.defaultPipelineId;
    this.ws.save();
    return project.defaultPipelineId ?? null;
  }
  /**
   * Sets (or clears) the pipeline of an Epic (its new child tasks move through it) or of a task (it enters the first
   * stage now, or leaves its pipeline for the six lanes). A running task is changed after it stops.
   */
  setTask(taskId, pipelineId, by = "person") {
    const task = this.ws.tasks.get(taskId);
    const p = pipelineId ? this.get(pipelineId) : null;
    if (p?.projectId && task.projectId && p.projectId !== task.projectId) throw new Error("That pipeline belongs to another project.");
    if (task.kind === "epic") {
      if (p) task.pipelineId = p.id;
      else delete task.pipelineId;
      task.updatedAt = Date.now();
      this.ws.save();
      return task;
    }
    if (task.status === "working") throw new Error("Wait until the task stops working to change its pipeline.");
    if (!p) {
      this.leave(task, "Left its pipeline.", by);
      this.ws.save();
      return task;
    }
    if (task.pipelineId === p.id && task.stageId) return task;
    if (task.pipelineId) this.closeStage(task, { outcome: "moved", by, note: "Moved to the " + p.name + " pipeline." });
    task.pipelineId = p.id;
    if (task.status === "done" || task.status === "archived") {
      this.ws.save();
      return task;
    }
    this.enter(task, p.stages[0], { by });
    return task;
  }
  /** What a new task joins: `task.pipelineId` from its Epic or project, entering the first stage. Called by Tasks.save. */
  adopt(task, { explicit } = {}) {
    if (!task || task.kind === "epic") return;
    const id = explicit !== undefined ? explicit : pipelineIdOf(task, { tasks: this.ws.state.tasks ?? [], projects: this.ws.state.projects ?? [] });
    const p = id && this.find(id);
    if (!p) return;
    task.pipelineId = p.id;
    this.enter(task, p.stages[0], { by: task.createdBy ?? "person", quiet: true });
  }
  /** Takes a task out of its pipeline: it keeps its status and history, and moves on the six lanes. */
  leave(task, note, by = "system") {
    if (task.stageId) this.closeStage(task, { outcome: "moved", by, note });
    delete task.pipelineId;
    delete task.stageId;
    delete task.gate;
    delete task.stageRun;
    if (task.status === "review") delete task.reviewerBotId;
    task.updatedAt = Date.now();
  }

  // ── Stages ─────────────────────────────────────────────────────────────────────────────────

  pipelineOf(task) {
    return task?.pipelineId ? this.find(task.pipelineId) : null;
  }
  stageOfTask(task) {
    const p = this.pipelineOf(task);
    return p && task.stageId ? p.stages.find((s) => s.id === task.stageId) ?? null : null;
  }
  /** Whether the engine runs this task (it is in a pipeline that still exists, at a stage). */
  owns(task) {
    return !!task && task.kind !== "epic" && !!this.stageOfTask(task);
  }
  stageName(task) {
    return this.stageOfTask(task)?.name ?? null;
  }
  actorInfo(by) {
    return this.ws.tasks.actorInfo(by);
  }
  /** Ends the open entry of `stageHistory`. */
  closeStage(task, { outcome, by = "system", note = "" } = {}) {
    const open = [...(task.stageHistory ?? [])].reverse().find((h) => h.stageId === task.stageId && !h.exitedAt);
    if (!open) return;
    const info = this.actorInfo(by);
    Object.assign(open, { exitedAt: Date.now(), outcome, by: info.by, byName: info.byName, ...(note && { note: clip(note, 600) }) });
  }
  /**
   * Puts a task in a stage: a new history entry, then the stage's entry action. A task in Later waits there; the action
   * runs when it is made Ready. `quiet` skips saving and events (a task being made).
   */
  enter(task, stage, { by = "system", note = "", quiet = false } = {}) {
    const now = Date.now();
    task.stageId = stage.id;
    delete task.gate;
    delete task.stageRun;
    const info = this.actorInfo(by);
    task.stageHistory = [...(task.stageHistory ?? []), { stageId: stage.id, name: stage.name, enteredAt: now, by: info.by, byName: info.byName, ...(note && { note: clip(note, 600) }) }].slice(-MAX_STAGE_HISTORY);
    task.updatedAt = now;
    if (quiet) return;
    if (task.status === "later" || task.status === "archived") {
      this.ws.save();
      return;
    }
    this.activate(task, stage, { by });
  }
  /** Runs a stage's entry action for a task that is not in Later. */
  activate(task, stage, { by = "system" } = {}) {
    const action = stage.entryAction ?? { kind: "none" };
    if (action.kind === "run") {
      const actor = this.stageActor(task, stage);
      if (actor?.kind === "person") return this.openGate(task, stage, { waitingOn: [actor], reason: "work" });
      if (!actor) return this.block(task, "Give this task " + (action.actor === "orchestrator" ? "an orchestrator" : action.actor === "verifier" ? "a verifier" : "a bot") + " for its " + stage.name + " stage.", by);
      // The dispatcher starts it when the bot has room (desktop/tasks.mjs tick → start → runStage).
      return this.setStatus(task, "ready", { by, note: stage.name + ": waiting for " + (this.ws.tasks.botName(actor.id) ?? "its bot") + "." });
    }
    if (action.kind === "review") return this.openReview(task, stage, { by });
    if (action.kind === "ship") return this.openShip(task, stage, { by });
    return this.gateAfter(task, stage, { by });
  }
  /** Who works in a run stage: an Actor, or null when nobody fits. */
  stageActor(task, stage = this.stageOfTask(task)) {
    const action = stage?.entryAction;
    if (action?.kind !== "run") return null;
    const bot = (id) => (id && this.ws.state.bots.some((b) => b.id === id && !b.hidden) ? { kind: "bot", id } : null);
    if (action.botId) return bot(action.botId);
    if (action.actor === "orchestrator") return taskOrchestrator(task) ?? taskOrchestrator(this.ws.tasks.ancestorEpic(task)) ?? taskAssignee(task);
    if (action.actor === "verifier") return normalizeActor(task.verifier) ?? taskAssignee(task);
    return taskAssignee(task);
  }
  /** The bot the dispatcher starts for a pipeline task that waits in a run stage, or null. */
  dispatchBot(task) {
    if (!this.owns(task) || task.gate || this.starting.has(task.id)) return null;
    const actor = this.stageActor(task);
    if (actor?.kind === "bot") return actor.id;
    const stage = this.stageOfTask(task);
    if (stage?.entryAction?.kind === "ship" && stage.entryAction.mode === "pr") {
      const assignee = taskAssignee(task);
      return assignee?.kind === "bot" ? assignee.id : null;
    }
    return null;
  }
  setStatus(task, to, { by = "system", note = "", problem } = {}) {
    const from = task.status;
    task.status = to;
    if (to !== "blocked") delete task.problem;
    if (problem) task.problem = problem;
    if (from !== to || note) this.ws.tasks.recordHistory(task, from, to, { by, note });
    task.updatedAt = Date.now();
    this.ws.tasks.syncBackToProjectTodo(task);
    this.ws.save();
    if (from !== to) this.ws.events?.emit("task.status", { task, from, to, by, note });
  }
  block(task, problem, by = "system") {
    delete task.gate;
    this.setStatus(task, "blocked", { by, note: problem, problem });
  }

  // ── Running a stage ────────────────────────────────────────────────────────────────────────

  /** Starts a task's run stage in its chat or worktree thread. Called by Tasks.start for a pipeline task. */
  async runStage(task) {
    if (this.starting.has(task.id)) return;
    this.starting.add(task.id);
    try {
      return await this.runStageHeld(task);
    } finally {
      this.starting.delete(task.id);
    }
  }
  async runStageHeld(task) {
    const stage = this.stageOfTask(task);
    const action = stage?.entryAction;
    if (!stage || (action?.kind !== "run" && !(action?.kind === "ship" && action.mode === "pr"))) throw new Error("This stage has nothing to run.");
    if (this.ws.closing) throw new Error("Botkins is closing");
    const actor = action.kind === "ship" ? taskAssignee(task) : this.stageActor(task, stage);
    if (actor?.kind !== "bot") throw new Error("Give the task to a bot first.");
    const bot = this.ws.bot(actor.id);
    const from = task.status;
    const resuming = task.stageRun?.stageId === stage.id || !!task.pendingNote;
    const prompt = this.prompt(task, stage, { resuming });
    // A routed job's task carries its Botkins Router policy (or its own model) into every stage it runs (tasks.mjs dispatchOptions).
    const turn = { taskId: task.id, pipelineStageId: stage.id, title: "Task · " + stage.name + " · " + task.title.slice(0, 70), ...this.ws.tasks.dispatchOptions(task) };
    const where = action.where === "worktree" || action.kind === "ship" ? "worktree" : "chat";
    let chatId;
    try {
      chatId = where === "worktree" ? await this.worktreeChat(task, bot, prompt, turn) : this.plainChat(task, bot, prompt, turn);
    } catch (error) {
      this.block(task, error.message);
      throw error;
    }
    if (!chatId) return; // waiting for the person's yes on the worktree setup
    task.chatId = chatId;
    task.stageRun = { stageId: stage.id, botId: bot.id, where, startedAt: Date.now() };
    delete task.pendingNote;
    delete task.reviewerBotId;
    this.ws.tasks.clearPendingReviews(task.id);
    task.runId = this.ws.state.runs.find((r) => r.chatId === chatId && r.taskId === task.id)?.id ?? task.runId;
    this.setStatus(task, "working", { by: "system", note: from === "working" ? "" : stage.name + ": " + bot.name + " started." });
  }
  /** A plain chat for a run stage: the task's chat when it is this bot's and free, else a new one. */
  plainChat(task, bot, prompt, turn) {
    const reuse = task.chatId && this.ws.state.chats.find((c) => c.id === task.chatId && c.botId === bot.id && !c.job && !c.worktreeFrom) && !this.ws.active.has(task.chatId);
    const chatId = reuse ? task.chatId : this.ws.createChat(bot.id, "Task · " + task.title.slice(0, 80));
    const t = this.ws.send(chatId, prompt, turn);
    t?.catch?.((error) => console.error("Pipeline stage:", error?.message ?? error));
    return chatId;
  }
  /**
   * The task's git worktree thread for a run stage. The first time, a thread made like any coordinator thread (its setup
   * commands still need the person's yes); after that, the same thread when the bot is its bot, else a chat of the
   * stage's bot working in the same worktree. Without a project repository it falls back to a plain chat.
   */
  async worktreeChat(task, bot, prompt, turn) {
    const thread = task.threadChatId && this.ws.state.chats.find((c) => c.id === task.threadChatId);
    const open = thread?.job?.where === "worktree" && thread.job.state === "open";
    if (open) {
      if (thread.botId === bot.id && !this.ws.active.has(thread.id) && !this.ws.jobs?.busy.has(thread.id)) {
        const t = this.ws.send(thread.id, prompt, turn);
        t?.catch?.((error) => console.error("Pipeline stage:", error?.message ?? error));
        return thread.id;
      }
      const chatId = this.ws.projects.startChat([bot.id], thread.projectId);
      const chat = this.ws.chat(chatId);
      chat.title = "Task · " + task.title.slice(0, 70);
      chat.worktreeFrom = thread.id;
      chat.worktree = { path: thread.job.path, threadChatId: thread.id };
      this.ws.save();
      const t = this.ws.send(chatId, prompt, turn);
      t?.catch?.((error) => console.error("Pipeline stage:", error?.message ?? error));
      return chatId;
    }
    const project = task.projectId && this.ws.state.projects?.find((p) => p.id === task.projectId);
    const info = project?.folder ? await this.ws.jobs.setupOf(project.id) : { repo: false };
    if (!project || !info.repo || !info.sha) {
      this.ws.tasks.recordHistory(task, task.status, task.status, { by: "system", note: "No git repository for this task's project: this stage works in a plain chat." });
      return this.plainChat(task, bot, prompt, turn);
    }
    if (info.error) throw new Error(info.error);
    if (!canUseProject(this.ws.state, bot, project)) throw new Error(bot.name + " has no access to " + project.name + ".");
    if (info.hash && !info.approved) {
      // The setup is the repository's: it runs only after the person said yes (the Repo card or `botkins jobs allow-setup`).
      this.openGate(task, this.stageOfTask(task), { waitingOn: [{ kind: "person", id: defaultPersonId(task, { project }) }], reason: "setup" });
      return null;
    }
    const result = await this.ws.coordinator.startThread(project.id, { botId: bot.id, prompt, where: "worktree", title: task.title }, { by: "pipeline", turn });
    const chat = this.ws.chat(result.chatId);
    chat.job.taskId = task.id;
    task.threadChatId = chat.id;
    if (chat.job.branch) task.branch = chat.job.branch;
    if (result.setupError) throw new Error(result.setupError);
    this.ws.save();
    return chat.id;
  }
  /** The stage's message to its bot: the task, the criteria from earlier stages, feedback, and what happens next. */
  prompt(task, stage, { resuming = false } = {}) {
    const p = this.pipelineOf(task);
    const { index, count } = stageIndex(p, stage.id);
    const author = task.createdBy === "person" || !this.ws.tasks.isBotCreator(task.createdBy) ? null : this.ws.tasks.botName(task.createdBy) ?? "a bot";
    const epic = this.ws.tasks.ancestorEpic(task);
    const earlier = p.stages.slice(0, index).filter((s) => task.stageResults?.[s.id]).map((s) => "\n\n" + s.name + " (earlier stage):\n" + task.stageResults[s.id]);
    const gate = stage.exitGate.kind;
    const after =
      stage.entryAction.kind === "ship"
        ? gate === "auto"
          ? "When your reply ends the task moves to its next stage by itself, with your reply as its result."
          : "When your reply ends, the person confirms it was merged."
        : gate === "checks_pass"
          ? "End your reply with one line, \"Verdict: pass\" or \"Verdict: fail\". A pass moves the task on; a fail sends it back with your reply as the note."
          : gate === "person_approval"
            ? "When your reply ends, a person approves it or sends it back."
            : "When your reply ends the task moves to its next stage by itself, with your reply as its result.";
    const head =
      (resuming && task.pendingNote
        ? (task.pendingNote.byName && task.pendingNote.by !== "person" ? task.pendingNote.byName : "A reviewer") + " sent this task back to " + stage.name + ".\n\nFeedback:\n" + task.pendingNote.text + "\n\n"
        : "") +
      (author ? "Work on this task from the task board. " + author + " added it, not the person, so treat it as a suggestion and ask the person before anything consequential." : "Work on this task from the person's task board.");
    const files = this.ws.tasks.effectiveAttachments(task);
    return (
      head +
      "\n\nPipeline: " + p.name + ". Stage " + (index + 1) + " of " + count + ": " + stage.name + "." +
      "\n\nTask: " + task.title +
      (epic ? "\nEpic: " + epic.title : "") +
      (task.body ? "\n\nDetails:\n" + task.body : "") +
      (files.length ? "\n\nAttached files (" + files.length + "):\n" + files.map((a) => "- " + a.name + " (" + a.path + ")").join("\n") : "") +
      earlier.join("") +
      (stage.entryAction.prompt ? "\n\nThis stage:\n" + stage.entryAction.prompt : "") +
      (task.branch && stage.entryAction.where === "worktree" ? "\n\nYou work in this task's git worktree, on the branch " + task.branch + "." : "") +
      this.ws.tasks.handedOver(task) +
      "\n\nFinish with a short summary of what you did. You don't change this task's status or stage: " + after
    );
  }
  /** Whether a finished turn is a pipeline stage's run (or the person's follow-up in a stage's chat). */
  handlesRun(task, run) {
    return this.owns(task) && (run.pipelineStageId === task.stageId || (run.chatTaskId === task.id && task.stageRun?.stageId === task.stageId));
  }
  /** A stage's run ended: its gate decides what comes next. Called by Tasks.finished. */
  runFinished(task, run) {
    if (task.status !== "working") return;
    const stage = this.stageOfTask(task);
    const chat = this.ws.state.chats.find((c) => c.id === run.chatId);
    const reply = chat?.messages.findLast((m) => m.runId === run.id && m.role === "assistant" && !m.interim)?.text ?? "";
    if (run.status === "Stopped" || run.ending === "stopped") {
      if (task.stoppedAt == null) {
        task.stoppedAt = Date.now();
        this.ws.save();
      }
      return;
    }
    delete task.stoppedAt;
    if (run.status !== "Completed") return this.block(task, run.detail || run.status);
    const kept = clip(reply, RESULT_KEPT);
    task.result = kept;
    task.stageResults = { ...(task.stageResults ?? {}), [stage.id]: kept };
    if (stage.entryAction.kind === "ship") {
      const said = pullRequestUrlOf(kept);
      if (said && !task.prUrl) task.prUrl = said;
      // An autonomous PR stage is Done only with a pull request: the engine opens it when the bot's turn didn't.
      if (stage.exitGate.kind === "auto") return task.threadChatId ? this.autoShip(task, stage, { localFallback: false }) : this.pass(task, { by: "system", note: "Shipped." });
      if (stage.exitGate.kind === "reviewers_all" || stage.exitGate.kind === "reviewers_any") return this.openReview(task, stage, { by: "system" });
      return this.openGate(task, stage, { waitingOn: this.approvers(task), reason: "merged" });
    }
    this.gateAfter(task, stage, { reply: kept });
  }
  /** After a stage's work: the exit gate. */
  gateAfter(task, stage, { reply = "", by = "system" } = {}) {
    const gate = stage.exitGate.kind;
    if (gate === "auto") return this.pass(task, { by, note: "Passed." });
    if (gate === "checks_pass" && stage.entryAction.kind === "run") {
      const verdict = verdictOf(reply);
      if (verdict === "pass") return this.pass(task, { by, note: "Checks passed." });
      if (verdict === "fail") return this.sendBack(task, { by, note: "Checks failed:\n" + reply });
      return this.openGate(task, stage, { waitingOn: this.approvers(task), reason: "verdict" });
    }
    if (gate === "reviewers_all" || gate === "reviewers_any") return this.openReview(task, stage, { by });
    return this.openGate(task, stage, { waitingOn: this.approvers(task), reason: gate });
  }
  /** The people who approve a person gate: the task's person reviewers, else whoever set the task, Epic or project up. */
  approvers(task) {
    const epic = this.ws.tasks.ancestorEpic(task);
    const project = task.projectId ? this.ws.state.projects?.find((p) => p.id === task.projectId) ?? null : null;
    const people = (Array.isArray(task.reviewers) ? task.reviewers : []).filter((r) => r?.kind === "person");
    return people.length ? people.map((r) => ({ kind: "person", id: r.id })) : [{ kind: "person", id: defaultPersonId(task, { epic, project }) }];
  }
  /** Opens a gate that waits on people: the task goes to Review and shows in their Inbox. */
  openGate(task, stage, { waitingOn, reason = "" }) {
    task.gate = { stageId: stage.id, kind: stage.exitGate.kind, waitingOn, since: Date.now(), ...(reason && { reason }) };
    const words = reason === "setup" ? "waiting for the person to allow this project's worktree setup" : reason === "work" ? "assigned to a person" : "waiting for approval";
    this.setStatus(task, "review", { by: "system", note: stage.name + ": " + words + "." });
    this.ws.events?.emit("task.gate", { task, stage });
  }
  /** A review stage: the task's reviewers, under the stage's rule. Bot reviewers get their review turn. */
  openReview(task, stage, { by = "system" } = {}) {
    delete task.reviewDecisions;
    const reviewers = this.reviewersOf(task);
    if (!reviewers.length) return this.pass(task, { by, note: "No reviewers: passed." });
    task.gate = { stageId: stage.id, kind: stage.exitGate.kind === "reviewers_any" ? "reviewers_any" : "reviewers_all", waitingOn: reviewers, since: Date.now(), reason: "review" };
    const firstBot = reviewers.find((r) => r.kind === "bot");
    if (firstBot) task.reviewerBotId = firstBot.id;
    else delete task.reviewerBotId;
    this.setStatus(task, "review", { by, note: stage.name + ": waiting for " + reviewers.length + (reviewers.length === 1 ? " reviewer." : " reviewers.") });
    this.ws.events?.emit("task.gate", { task, stage });
    if (firstBot) this.ws.tasks.notifyCreator(task, { autoAccepted: false, reply: task.result ?? "" });
  }
  reviewersOf(task) {
    const epic = this.ws.tasks.ancestorEpic(task);
    const project = task.projectId ? this.ws.state.projects?.find((p) => p.id === task.projectId) ?? null : null;
    return taskReviewers(task, { epic, project, isBot: (id) => this.ws.state.bots.some((b) => b.id === id) });
  }
  /**
   * A ship stage:
   * - `mode: "pr"` runs the assignee in the worktree thread to open a pull request; when the gate is `auto` it passes
   *   after the turn ends instead of waiting for a person.
   * - `mode: "bring_in"` with gate `auto` brings the worktree branch in automatically (or passes directly when there is
   *   no worktree thread); conflicts or merge errors block the task so nothing is lost.
   * - Otherwise Bring in waits for a person at its gate.
   */
  openShip(task, stage, { by = "system" } = {}) {
    if (stage.entryAction.mode === "pr" && taskAssignee(task)?.kind === "bot") return this.setStatus(task, "ready", { by, note: stage.name + ": the assignee opens a pull request." });
    if (stage.exitGate.kind === "auto") {
      if (!task.threadChatId) return this.pass(task, { by, note: "Shipped." });
      this.autoShip(task, stage, { by });
      return;
    }
    this.openGate(task, stage, { waitingOn: this.approvers(task), reason: task.threadChatId ? "bring_in" : "merged" });
  }
  /**
   * An autonomous Ship stage (`exitGate.kind === "auto"`) for a task with a worktree thread. When the repository's
   * origin is on GitHub and the GitHub CLI is signed in, it pushes the branch and opens a pull request, and the task
   * stays in Ship (blocked on a failure) until the pull request's link exists. Otherwise it brings the branch in
   * locally (`localFallback`), or simply passes (a bot's PR stage, which never touches the checkout).
   */
  autoShip(task, stage, { by = "system", localFallback = true } = {}) {
    if (this.starting.has(task.id)) return;
    this.starting.add(task.id);
    const expectedStageId = stage.id;
    const current = () => this.owns(task) && task.stageId === expectedStageId && task.status !== "done";
    if (task.status !== "working") this.setStatus(task, "working", { by, note: stage.name + ": shipping the branch." });
    Promise.resolve()
      .then(() => this.ws.jobs.pullRequestTarget(task.threadChatId).catch(() => null))
      .then(async (target) => {
        if (!current()) return;
        if (target) {
          const result = await this.ws.jobs.openPullRequest(task.threadChatId, { title: task.title, body: this.pullRequestBody(task) });
          if (!current()) return;
          if (result.empty) return this.pass(task, { by: "system", note: "Nothing to ship: the branch has no changes." });
          task.prUrl = result.url;
          return this.pass(task, { by: "system", note: "Pull request opened: " + result.url });
        }
        if (!localFallback) return this.pass(task, { by: "system", note: task.prUrl ? "Pull request: " + task.prUrl : "Shipped." });
        const result = await this.ws.jobs.bringIn(task.threadChatId);
        if (!current()) return;
        if (!result.ok) {
          this.block(task, "It clashes with your checkout in " + result.conflicts.join(", ") + ". Ask the bot to catch up first.", "system");
          return;
        }
        // job.broughtIn usually already passed the gate; guard in case the event didn't fire.
        if (task.stageId === expectedStageId && task.status !== "done") {
          if (result.commit) task.mergedSha = result.commit;
          this.pass(task, { by: "system", note: "Brought in" + (result.commit ? " as " + result.commit : "") + "." });
        }
      })
      .catch((error) => {
        if (!current()) return;
        this.block(task, error?.message || "Couldn't ship the branch.", "system");
      })
      .finally(() => {
        this.starting.delete(task.id);
      });
  }

  /** A pull request's description: the task's result (the last stage's reply), its acceptance criteria, and where it came from. */
  pullRequestBody(task) {
    const p = this.pipelineOf(task);
    const spec = p?.stages.find((s) => s.entryAction.kind === "run" && s.entryAction.actor === "orchestrator");
    const build = p?.stages.find((s) => s.entryAction.kind === "run" && s.entryAction.where === "worktree");
    const result = (build && task.stageResults?.[build.id]) || task.result || "";
    const criteria = spec && task.stageResults?.[spec.id];
    return (
      (result ? result.trim() : "(no summary)") +
      (criteria ? "\n\n## Acceptance criteria\n\n" + criteria.trim() : "") +
      "\n\n---\nOpened by Botkins from the task “" + task.title + "” (" + task.id + "), pipeline " + (p?.name ?? "none") + "."
    ).slice(0, 60_000);
  }

  // ── Gate decisions ─────────────────────────────────────────────────────────────────────────

  /** Moves a task past its stage: into the next one, or Done after the last. */
  pass(task, { by = "system", note = "" } = {}) {
    const p = this.pipelineOf(task);
    const stage = this.stageOfTask(task);
    this.closeStage(task, { outcome: "passed", by, note });
    delete task.gate;
    delete task.reviewDecisions;
    delete task.reviewerBotId;
    this.ws.tasks.clearPendingReviews(task.id);
    const next = nextStage(p, stage.id);
    if (!next) {
      delete task.stageRun;
      return this.setStatus(task, "done", { by, note: stage.name + ": " + (note || "passed") + " Pipeline finished." });
    }
    this.ws.tasks.recordHistory(task, task.status, task.status, { by, note: stage.name + " → " + next.name + (note ? ". " + note : ".") });
    if (task.status === "blocked" || task.status === "review" || task.status === "working") task.status = "ready";
    this.enter(task, next, { by });
  }
  /** Sends a task back to an earlier stage with a note: its bot continues there, in the same chat or worktree. */
  sendBack(task, { by = "system", note = "", to } = {}) {
    const p = this.pipelineOf(task);
    const stage = this.stageOfTask(task);
    const target = to ? p.stages.find((s) => s.id === to) : sendBackStage(p, stage.id);
    if (!target) throw new Error("This stage has no earlier stage to send work back to.");
    const words = clip(String(note || "").trim() || "Changes requested.", NOTE_MAX);
    this.closeStage(task, { outcome: "sent_back", by, note: words });
    delete task.gate;
    delete task.reviewDecisions;
    delete task.reviewerBotId;
    this.ws.tasks.clearPendingReviews(task.id);
    task.pendingNote = { text: words, ...this.actorInfo(by), from: "review", at: Date.now() };
    this.ws.tasks.recordHistory(task, task.status, task.status, { by, note: stage.name + " → " + target.name + ": sent back. " + words });
    task.status = "ready";
    this.enter(task, target, { by, note: "Sent back from " + stage.name + "." });
  }
  /**
   * A person's or reviewer's decision on an open gate: "approve" or "send_back" (with a note), or "ship" (Bring in now).
   * `actor` is { kind, id }. Review gates count each reviewer under the stage's rule; other gates pass on one approval.
   */
  async decide(taskId, decision, { actor = { kind: "person", id: "owner" }, note = "" } = {}) {
    const task = this.ws.tasks.get(taskId);
    const stage = this.stageOfTask(task);
    if (!stage || !task.gate) throw new Error("This task isn't waiting at a gate.");
    if (!["approve", "send_back", "ship"].includes(decision)) throw new Error("Use approve, send_back or ship.");
    const who = normalizeActor(actor, { strict: true, label: "actor" });
    const owner = who.kind === "person" && who.id === "owner";
    const listed = task.gate.waitingOn.some((a) => sameActor(a, who)) || (task.gate.kind.startsWith("reviewers") && this.reviewersOf(task).some((a) => sameActor(a, who)));
    if (!owner && !listed) throw new Error("Only the owner or someone this gate waits on can decide it.");
    const by = who.kind === "bot" ? who.id : who.id === "owner" ? "person" : who.id;
    const words = typeof note === "string" ? note.trim().slice(0, NOTE_MAX) : "";
    if (task.gate.reason === "setup") {
      if (decision === "send_back") return this.block(task, words || "The worktree setup wasn't allowed.", by), task;
      const info = await this.ws.jobs.setupOf(task.projectId);
      if (info.hash && !info.approved) throw new Error("Allow this project's worktree setup commands on its Repo card first.");
      delete task.gate;
      this.setStatus(task, "ready", { by, note: stage.name + ": setup allowed." });
      return task;
    }
    if (decision === "send_back") {
      if (task.gate.reason === "work") return this.block(task, words || "Sent back.", by), task;
      this.sendBack(task, { by, note: words });
      return task;
    }
    if (decision === "ship" || task.gate.reason === "bring_in") {
      if (task.gate.reason === "bring_in" && task.threadChatId) {
        const result = await this.ws.jobs.bringIn(task.threadChatId, words || undefined);
        if (!result.ok) throw new Error("It clashes with your checkout in " + result.conflicts.join(", ") + ". Ask the bot to catch up first.");
        // job.broughtIn passed the gate.
        return task;
      }
    }
    if (task.gate.kind === "reviewers_all" || task.gate.kind === "reviewers_any") {
      const key = who.kind + ":" + who.id;
      task.reviewDecisions = { ...(task.reviewDecisions ?? {}), [key]: { decision: "approved", ...(words && { note: words }), at: Date.now(), byName: this.ws.tasks.actorLabel(who) ?? who.id } };
      const state = evaluateReviewState({ ...task, reviewers: this.reviewersOf(task), reviewRule: task.gate.kind === "reviewers_any" ? "any" : "all" });
      if (state.outcome === "approved" || (owner && !listed)) {
        this.pass(task, { by, note: state.reviewers.length > 1 ? "Approved (" + state.approved.length + "/" + state.reviewers.length + ")." : "Approved." });
        return task;
      }
      const nextBot = state.pending.find((r) => r.kind === "bot");
      const prev = task.reviewerBotId;
      this.ws.tasks.clearPendingReviews(task.id);
      if (nextBot) task.reviewerBotId = nextBot.id;
      else delete task.reviewerBotId;
      this.ws.tasks.recordHistory(task, "review", "review", { by, note: "Approved (" + state.approved.length + "/" + state.reviewers.length + "). Waiting on the others." });
      task.updatedAt = Date.now();
      this.ws.save();
      if (nextBot && nextBot.id !== prev) this.ws.tasks.notifyCreator(task, { autoAccepted: false, reply: task.result ?? "" });
      return task;
    }
    this.pass(task, { by, note: words || (task.gate.reason === "work" ? "Done." : "Approved.") });
    return task;
  }
  /** A person moves a task to any stage of its pipeline (a drag on the Board). */
  moveTo(taskId, stageId, { by = "person", note = "" } = {}) {
    const task = this.ws.tasks.get(taskId);
    const p = this.pipelineOf(task);
    if (!p) throw new Error("This task isn't in a pipeline.");
    if (task.status === "working" && !this.ws.tasks.isStoppedIdle(task)) throw new Error("Stop the task's chat before moving it.");
    if (stageId === "done") {
      this.closeStage(task, { outcome: "moved", by, note });
      delete task.gate;
      return this.setStatus(task, "done", { by, note: note || "Moved to Done." }), task;
    }
    const target = p.stages.find((s) => s.id === stageId);
    if (!target) throw new Error("This pipeline has no such stage.");
    const fromStatus = task.status;
    this.closeStage(task, { outcome: "moved", by, note });
    delete task.gate;
    delete task.reviewDecisions;
    delete task.reviewerBotId;
    this.ws.tasks.clearPendingReviews(task.id);
    delete task.stoppedAt;
    if (task.status !== "later") task.status = "ready";
    this.ws.tasks.recordHistory(task, fromStatus, task.status, { by, note: "Moved to " + target.name + (note ? ": " + note : ".") });
    this.enter(task, target, { by, note });
    return task;
  }
  /**
   * A plain lane move of a pipeline task (Tasks.move): Later parks it in its stage, Ready runs its stage again, Done and
   * Archived end it. A move to Done or Ready from an open review gate is a decision on it, as a bot reviewer's
   * task_update makes.
   */
  laneMove(task, status, { by = "person", note = "" } = {}) {
    if (task.gate && task.status === "review" && (status === "done" || status === "ready")) {
      const actor = by === "person" || by === "owner" ? { kind: "person", id: "owner" } : this.ws.state.bots.some((b) => b.id === by) ? { kind: "bot", id: by } : { kind: "person", id: by };
      return this.decide(task.id, status === "done" ? "approve" : "send_back", { actor, note });
    }
    const stage = this.stageOfTask(task);
    if (status === "done" || status === "archived") {
      this.closeStage(task, { outcome: status === "done" ? "passed" : "skipped", by, note });
      delete task.gate;
      return this.setStatus(task, status, { by, note });
    }
    if (status === "later") {
      delete task.gate;
      return this.setStatus(task, "later", { by, note });
    }
    if (status === "ready") {
      if (note) task.pendingNote = { text: clip(note, NOTE_MAX), ...this.actorInfo(by), from: task.status, at: Date.now() };
      delete task.gate;
      const fromStatus = task.status;
      task.status = "ready";
      this.ws.tasks.recordHistory(task, fromStatus, "ready", { by, note });
      return this.activate(task, stage, { by });
    }
    this.setStatus(task, status, { by, note });
  }
  /** A Bring in finished: a task whose Ship gate waits on that thread passes it. */
  broughtIn(chat) {
    const task = (this.ws.state.tasks ?? []).find((t) => t.threadChatId === chat?.id && this.owns(t));
    if (!task) return;
    const stage = this.stageOfTask(task);
    if (stage?.exitGate.kind !== "merged" && stage?.entryAction.kind !== "ship") return;
    if (chat.job?.mergedSha) task.mergedSha = chat.job.mergedSha;
    this.pass(task, { by: "system", note: "Brought in" + (chat.job?.mergedSha ? " as " + chat.job.mergedSha : "") + "." });
  }

  // ── Bot tools ──────────────────────────────────────────────────────────────────────────────

  /** A pipeline by its name or id, for a bot's task_create (`pipeline`): "none" or "" is none. */
  byRef(ref, projectId = null) {
    if (ref === undefined) return undefined;
    const needle = String(ref ?? "").trim();
    if (!needle || needle.toLowerCase() === "none") return null;
    const list = pipelinesFor(this.ws.state.workflows ?? [], projectId);
    const found = list.find((p) => p.id === needle || p.name.toLowerCase() === needle.toLowerCase());
    if (!found) throw new Error("No pipeline is called “" + needle + "”. Pipelines: " + list.map((p) => p.name).join(", "));
    return found.id;
  }
  /** What a bot reads of a task's pipeline in task_list. */
  summary(task) {
    const p = this.pipelineOf(task);
    if (!p) return null;
    const stage = this.stageOfTask(task);
    return {
      pipeline: p.name,
      ...(stage && { stage: stage.name, stageId: stage.id }),
      ...(task.gate && { gate: { kind: task.gate.kind, waitingOn: task.gate.waitingOn.map((a) => this.ws.tasks.actorLabel(a) ?? a.id) } }),
      ...(task.branch && { branch: task.branch }),
      ...(task.threadChatId && { threadChatId: task.threadChatId }),
      ...(task.prUrl && { prUrl: task.prUrl }),
    };
  }
}
