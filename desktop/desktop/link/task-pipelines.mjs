// Task pipelines ("task-pipelines-v1"): a workflow marked as a task pipeline is an ordered list of stages, each with an
// entry action and an exit gate. A pipeline bound to a project (`project.defaultPipelineId`) or an Epic
// (`epic.pipelineId`) moves every new task under it through its stages instead of the fixed six lanes.
//
// Platform-neutral: the computer (desktop/desktop/pipelines.mjs), its window, the phone and the demo computer all read
// it. Edit this copy (mobile/link-host) and run `npm run link:sync` in desktop/.
//
// A stage's `mappedStatus` is the lane an older app shows the task in while it waits in that stage. The task's own
// `status` stays the real one (ready while it waits for its bot, working while it runs, review while a gate waits),
// so the dispatcher, the phone and the command line keep working with tasks in a pipeline.

export const TASK_PIPELINES_CAPABILITY = "task-pipelines-v1";
export const PIPELINE_CALLS = ["taskPipelines", "saveTaskPipeline", "deleteTaskPipeline", "setProjectPipeline", "setProjectShipBypassRules", "setTaskPipeline", "moveTaskStage", "taskStageGate"];
export const STAGE_STATUSES = ["later", "ready", "working", "review", "done"];
export const EXIT_GATES = ["auto", "person_approval", "reviewers_all", "reviewers_any", "checks_pass", "merged"];
/** What a stage does when a task enters it. `run` gives the task to a bot; `review` asks its reviewers; `ship` brings it in. */
export const ENTRY_ACTIONS = ["none", "run", "review", "ship"];
export const STAGE_ACTORS = ["assignee", "orchestrator", "verifier"];
export const RUN_WHERE = ["chat", "worktree"];
export const SHIP_MODES = ["bring_in", "pr"];
export const STAGE_OUTCOMES = ["passed", "sent_back", "failed", "moved", "skipped"];
export const MAX_STAGES = 12;
export const MAX_STAGE_HISTORY = 50;
export const MAX_STAGE_PROMPT = 8000;
export const SOFTWARE_PIPELINE_ID = "builtin:software";
export const SOFTWARE_AUTONOMOUS_PIPELINE_ID = "builtin:software-autonomous";

/** The line a verifier ends its reply with. */
export const VERDICT_PATTERN = /^\s*verdict\s*:\s*(pass|passed|fail|failed)\b/im;

/** The built-in "Software" pipeline, ready to bind on any project or Epic. */
export const SOFTWARE_PIPELINE = Object.freeze({
  id: SOFTWARE_PIPELINE_ID,
  name: "Software",
  description: "Spec, Build in a git worktree, Review, Verify, Ship.",
  builtin: true,
  mode: "pipeline",
  stages: [
    {
      id: "spec",
      name: "Spec",
      mappedStatus: "working",
      entryAction: { kind: "run", actor: "orchestrator", where: "chat", prompt: "Write the acceptance criteria for this task: what must be true when it is done, as a short checklist a reviewer can verify. Do not build anything yet. Reply with the criteria only." },
      exitGate: { kind: "person_approval" },
    },
    {
      id: "build",
      name: "Build",
      mappedStatus: "working",
      entryAction: { kind: "run", actor: "assignee", where: "worktree", prompt: "Build this task in your git worktree so it meets the acceptance criteria. Commit your work on your branch. Finish with a short summary of what changed and how you checked it." },
      exitGate: { kind: "auto" },
    },
    {
      id: "review",
      name: "Review",
      mappedStatus: "review",
      entryAction: { kind: "review" },
      exitGate: { kind: "reviewers_all", sendBackTo: "build" },
    },
    {
      id: "verify",
      name: "Verify",
      mappedStatus: "review",
      entryAction: { kind: "run", actor: "verifier", where: "worktree", prompt: "Verify this task: run the project's checks (tests, type checks, linters) in the worktree and test the acceptance criteria. Do not change code. End your reply with one line: \"Verdict: pass\" or \"Verdict: fail\", with the reason for a failure above it." },
      exitGate: { kind: "checks_pass", sendBackTo: "build" },
    },
    {
      id: "ship",
      name: "Ship",
      mappedStatus: "review",
      entryAction: { kind: "ship", mode: "bring_in" },
      exitGate: { kind: "merged", sendBackTo: "build" },
    },
  ],
});

/** The built-in autonomous "Software (Autonomous)" pipeline: no human approval required on Spec or Ship. */
export const SOFTWARE_AUTONOMOUS_PIPELINE = Object.freeze({
  id: SOFTWARE_AUTONOMOUS_PIPELINE_ID,
  name: "Software (Autonomous)",
  description: "Spec, Build in a git worktree, Review, Verify, Ship without human approval gates.",
  builtin: true,
  mode: "pipeline",
  stages: [
    {
      id: "spec",
      name: "Spec",
      mappedStatus: "working",
      entryAction: { kind: "run", actor: "orchestrator", where: "chat", prompt: "Write the acceptance criteria for this task: what must be true when it is done, as a short checklist a reviewer can verify. Do not build anything yet. Reply with the criteria only." },
      exitGate: { kind: "auto" },
    },
    {
      id: "build",
      name: "Build",
      mappedStatus: "working",
      entryAction: { kind: "run", actor: "assignee", where: "worktree", prompt: "Build this task in your git worktree so it meets the acceptance criteria. Commit your work on your branch. Finish with a short summary of what changed and how you checked it." },
      exitGate: { kind: "auto" },
    },
    {
      id: "review",
      name: "Review",
      mappedStatus: "review",
      entryAction: { kind: "review" },
      exitGate: { kind: "reviewers_all", sendBackTo: "build" },
    },
    {
      id: "verify",
      name: "Verify",
      mappedStatus: "review",
      entryAction: { kind: "run", actor: "verifier", where: "worktree", prompt: "Verify this task: run the project's checks (tests, type checks, linters) in the worktree and test the acceptance criteria. Do not change code. End your reply with one line: \"Verdict: pass\" or \"Verdict: fail\", with the reason for a failure above it." },
      exitGate: { kind: "checks_pass", sendBackTo: "build" },
    },
    {
      id: "ship",
      name: "Ship",
      mappedStatus: "working",
      entryAction: { kind: "ship", mode: "bring_in" },
      exitGate: { kind: "auto", sendBackTo: "build" },
    },
  ],
});

export const BUILTIN_PIPELINES = [SOFTWARE_PIPELINE, SOFTWARE_AUTONOMOUS_PIPELINE];

const text = (value, max) => (typeof value === "string" && !value.includes("\0") ? value.trim().slice(0, max) : "");
const slug = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

/** One stage, checked. Throws with a sentence when `strict`, else repairs what it can. */
export function normalizeStage(raw, index = 0, { strict = false } = {}) {
  const fail = (message) => {
    if (strict) throw new Error(message);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("Each stage needs a name.");
    raw = {};
  }
  const name = text(raw.name, 40);
  if (!name) fail("Each stage needs a name.");
  const id = slug(raw.id) || slug(name) || "stage-" + (index + 1);
  const mappedStatus = STAGE_STATUSES.includes(raw.mappedStatus) ? raw.mappedStatus : (fail("A stage's lane is later, ready, working, review or done."), "working");
  const entry = raw.entryAction && typeof raw.entryAction === "object" ? raw.entryAction : { kind: "none" };
  const kind = ENTRY_ACTIONS.includes(entry.kind) ? entry.kind : (fail("A stage does none, run, review or ship when a task enters it."), "none");
  const entryAction = { kind };
  if (kind === "run") {
    entryAction.actor = STAGE_ACTORS.includes(entry.actor) ? entry.actor : "assignee";
    entryAction.where = RUN_WHERE.includes(entry.where) ? entry.where : "chat";
    const prompt = text(entry.prompt, MAX_STAGE_PROMPT);
    if (prompt) entryAction.prompt = prompt;
    const botId = text(entry.botId, 256);
    if (botId) entryAction.botId = botId;
  }
  if (kind === "ship") {
    entryAction.mode = SHIP_MODES.includes(entry.mode) ? entry.mode : "bring_in";
    const prompt = text(entry.prompt, MAX_STAGE_PROMPT);
    if (prompt) entryAction.prompt = prompt;
  }
  const gate = raw.exitGate && typeof raw.exitGate === "object" ? raw.exitGate : { kind: typeof raw.exitGate === "string" ? raw.exitGate : "auto" };
  const gateKind = EXIT_GATES.includes(gate.kind) ? gate.kind : (fail("A stage's gate is auto, person_approval, reviewers_all, reviewers_any, checks_pass or merged."), "auto");
  const exitGate = { kind: gateKind };
  const sendBackTo = slug(gate.sendBackTo);
  if (sendBackTo) exitGate.sendBackTo = sendBackTo;
  return { id, name: name || "Stage " + (index + 1), mappedStatus, entryAction, exitGate };
}

/** A pipeline's stages, checked: 1 to MAX_STAGES, unique ids, and send-backs that name an earlier stage. */
export function normalizeStages(list, { strict = false } = {}) {
  if (!Array.isArray(list) || !list.length) {
    if (strict) throw new Error("A pipeline needs at least one stage.");
    return [];
  }
  if (list.length > MAX_STAGES) {
    if (strict) throw new Error("A pipeline has up to " + MAX_STAGES + " stages.");
    list = list.slice(0, MAX_STAGES);
  }
  const seen = new Set();
  const stages = list.map((raw, i) => {
    const stage = normalizeStage(raw, i, { strict });
    let id = stage.id;
    for (let n = 2; seen.has(id); n++) id = stage.id + "-" + n;
    seen.add(id);
    return { ...stage, id };
  });
  stages.forEach((stage, i) => {
    const back = stage.exitGate.sendBackTo;
    if (!back) return;
    const at = stages.findIndex((s) => s.id === back);
    if (at < 0 || at >= i) {
      if (strict) throw new Error("“" + stage.name + "” can send work back only to an earlier stage.");
      delete stage.exitGate.sendBackTo;
    }
  });
  return stages;
}

/** Whether a workflow is a task pipeline. */
export const isPipeline = (wf) => !!wf && wf.mode === "pipeline" && Array.isArray(wf.stages);

/** Every pipeline a project can bind: the built-in ones, the computer's own, and the project's. */
export function pipelinesFor(workflows, projectId = null) {
  const own = (Array.isArray(workflows) ? workflows : []).filter((wf) => isPipeline(wf) && (!wf.projectId || !projectId || wf.projectId === projectId));
  return [...BUILTIN_PIPELINES, ...own];
}

/** A pipeline by id among the built-in ones and `workflows`. */
export function findPipeline(workflows, id) {
  if (!id) return null;
  return BUILTIN_PIPELINES.find((p) => p.id === id) ?? (Array.isArray(workflows) ? workflows : []).find((wf) => wf.id === id && isPipeline(wf)) ?? null;
}

/**
 * The pipeline a task moves through: its own `pipelineId` (set when it was made), else its Epic's, else its project's
 * default. Null for a task with none: it keeps the six lanes. `tasks` is the board (to find the Epic).
 */
export function pipelineIdOf(task, { tasks = [], projects = [] } = {}) {
  if (!task) return null;
  if (task.pipelineId) return task.pipelineId;
  if (task.kind === "epic") return null;
  const seen = new Set([task.id]);
  for (let at = tasks.find((t) => t.id === task.parentId); at && !seen.has(at.id); at = at.parentId ? tasks.find((t) => t.id === at.parentId) : null) {
    seen.add(at.id);
    if (at.kind === "epic" && at.pipelineId) return at.pipelineId;
  }
  const project = task.projectId ? projects.find((p) => p.id === task.projectId) : null;
  return project?.defaultPipelineId ?? null;
}

/** The stage a task is in: its `stageId`, else the first stage whose lane is its status. Null outside a pipeline. */
export function stageOf(task, pipeline) {
  if (!task || !pipeline?.stages?.length) return null;
  const own = task.stageId && pipeline.stages.find((s) => s.id === task.stageId);
  if (own) return own;
  const status = task.status === "blocked" ? "working" : task.status;
  return pipeline.stages.find((s) => s.mappedStatus === status) ?? (status === "done" ? pipeline.stages.at(-1) : pipeline.stages[0]);
}

/** A stage's place: { index, count }. */
export function stageIndex(pipeline, stageId) {
  const index = pipeline?.stages?.findIndex((s) => s.id === stageId) ?? -1;
  return { index, count: pipeline?.stages?.length ?? 0 };
}

/** The stage after `stageId`, or null at the end. */
export function nextStage(pipeline, stageId) {
  const { index } = stageIndex(pipeline, stageId);
  return index >= 0 ? pipeline.stages[index + 1] ?? null : null;
}

/** Where a stage sends work back to: its gate's `sendBackTo`, else the nearest earlier stage that runs a bot, else the one before. */
export function sendBackStage(pipeline, stageId) {
  const { index } = stageIndex(pipeline, stageId);
  if (index <= 0) return null;
  const stage = pipeline.stages[index];
  const named = stage.exitGate?.sendBackTo && pipeline.stages.find((s) => s.id === stage.exitGate.sendBackTo);
  if (named) return named;
  for (let i = index - 1; i >= 0; i--) if (pipeline.stages[i].entryAction?.kind === "run") return pipeline.stages[i];
  return pipeline.stages[index - 1];
}

/** The verifier's verdict in its reply: "pass", "fail", or null when it gave none. */
export function verdictOf(reply) {
  const m = VERDICT_PATTERN.exec(String(reply ?? ""));
  if (!m) return null;
  return m[1].toLowerCase().startsWith("pass") ? "pass" : "fail";
}

const GATE_WORDS = {
  auto: "Moves on by itself",
  person_approval: "A person approves",
  reviewers_all: "All reviewers approve",
  reviewers_any: "Any reviewer approves",
  checks_pass: "Checks pass",
  merged: "Merged or brought in",
};
/** A gate in words, for a badge. */
export const gateLabel = (gate) => GATE_WORDS[gate?.kind ?? gate] ?? "Moves on by itself";

const ACTION_WORDS = { none: "Nothing runs", review: "Reviewers review", ship: "Ship" };
/** A stage's entry action in words. */
export function entryLabel(action) {
  if (!action || action.kind === "none") return ACTION_WORDS.none;
  if (action.kind === "run") {
    const who = action.actor === "orchestrator" ? "Orchestrator" : action.actor === "verifier" ? "Verifier" : "Assignee";
    return who + (action.where === "worktree" ? " works in a git worktree" : " works in a chat");
  }
  if (action.kind === "ship") return action.mode === "pr" ? "Open a pull request" : "Bring in the branch";
  return ACTION_WORDS[action.kind] ?? ACTION_WORDS.none;
}

/**
 * The Board's lanes for a pipeline: one per stage, in order, with its gate, and the tasks in it. Done tasks go in the
 * last stage's lane marked done. Without a pipeline, null: the Board keeps its six lanes.
 */
export function pipelineLanes(pipeline, tasks) {
  if (!pipeline?.stages?.length) return null;
  const lanes = pipeline.stages.map((stage) => ({ id: stage.id, name: stage.name, gate: stage.exitGate.kind, gateLabel: gateLabel(stage.exitGate), mappedStatus: stage.mappedStatus, tasks: [] }));
  const done = { id: "done", name: "Done", gate: "auto", gateLabel: "", mappedStatus: "done", tasks: [] };
  for (const task of tasks ?? []) {
    if (task.kind === "epic" || task.status === "archived") continue;
    if (task.status === "done") {
      done.tasks.push(task);
      continue;
    }
    const stage = stageOf(task, pipeline);
    lanes.find((l) => l.id === stage?.id)?.tasks.push(task);
  }
  return [...lanes, done];
}

/**
 * The progress strip for a task: each stage with its state ("done" | "current" | "waiting" | "upcoming"), what the
 * current one waits on, and how long the task has been in it.
 */
export function stageProgress(task, pipeline, now = Date.now()) {
  if (!task || !pipeline?.stages?.length) return [];
  const current = stageOf(task, pipeline);
  const { index } = stageIndex(pipeline, current?.id);
  const finished = task.status === "done";
  return pipeline.stages.map((stage, i) => {
    const state = finished || i < index ? "done" : i === index ? (task.gate?.stageId === stage.id ? "waiting" : "current") : "upcoming";
    const entry = [...(task.stageHistory ?? [])].reverse().find((h) => h.stageId === stage.id);
    return {
      id: stage.id,
      name: stage.name,
      state,
      gate: stage.exitGate.kind,
      gateLabel: gateLabel(stage.exitGate),
      ...(entry && { enteredAt: entry.enteredAt, ...(entry.exitedAt && { exitedAt: entry.exitedAt }), ...(entry.outcome && { outcome: entry.outcome }) }),
      ...(state !== "upcoming" && state !== "done" && entry && { forMs: Math.max(0, now - entry.enteredAt) }),
    };
  });
}

/** The people a gate waits on, as `person:<id>` keys. */
export function gateWaitsOn(task, personId) {
  const list = task?.gate?.waitingOn;
  if (!Array.isArray(list)) return false;
  return list.some((actor) => actor?.kind === "person" && actor.id === personId);
}

/** A gate that waits for a person to act (approve, send back, bring in). */
export const gateNeedsPerson = (task) => Array.isArray(task?.gate?.waitingOn) && task.gate.waitingOn.some((a) => a?.kind === "person");
