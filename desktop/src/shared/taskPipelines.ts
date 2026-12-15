// Task pipelines on screen ("task-pipelines-v1"): the Board's lanes from a pipeline's stages, a task's stage strip and
// chip, gate words and tones, and the stage editor's choices. Plain logic shared by the computer's window and the phone
// (mobile/src/features/work/pipelines.ts re-exports it). It keeps no imports so both apps build it alone; the
// computer's engine has the same rules in desktop/link/task-pipelines.mjs, and test/task-pipelines.test.mjs keeps the two
// the same.

export type StageStatus = "later" | "ready" | "working" | "review" | "done";
export type ExitGateKind = "auto" | "person_approval" | "reviewers_all" | "reviewers_any" | "checks_pass" | "merged";
export type EntryActionKind = "none" | "run" | "review" | "ship";
export type StageActor = "assignee" | "orchestrator" | "verifier";
export type StageOutcome = "passed" | "sent_back" | "failed" | "moved" | "skipped";
export type PipelineActor = { kind: "bot" | "person" | "external"; id: string };
export type StageEntryAction = { kind: EntryActionKind; actor?: StageActor; where?: "chat" | "worktree"; prompt?: string; botId?: string; mode?: "bring_in" | "pr" };
export type StageExitGate = { kind: ExitGateKind; sendBackTo?: string };
export type PipelineStage = { id: string; name: string; mappedStatus: StageStatus; entryAction: StageEntryAction; exitGate: StageExitGate };
export type TaskPipeline = { id: string; name: string; description?: string; builtin?: boolean; mode: "pipeline"; projectId?: string | null; stages: PipelineStage[]; updatedAt?: number; hostId?: string };
export type StageHistoryEntry = { stageId: string; name: string; enteredAt: number; exitedAt?: number; by?: string; byName?: string; outcome?: StageOutcome; note?: string };
export type TaskGate = { stageId: string; kind: ExitGateKind; waitingOn: PipelineActor[]; since: number; reason?: string };
export type PipelineTask = {
  id: string;
  kind?: "task" | "epic";
  status: string;
  parentId?: string;
  projectId?: string;
  pipelineId?: string;
  stageId?: string;
  stageHistory?: StageHistoryEntry[];
  gate?: TaskGate;
  shipBypassRules?: boolean;
};
export type Tone = "positive" | "warning" | "negative" | "accent" | "neutral";

export const TASK_PIPELINES_CAPABILITY = "task-pipelines-v1";
export const SOFTWARE_PIPELINE_ID = "builtin:software";
export const SOFTWARE_AUTONOMOUS_PIPELINE_ID = "builtin:software-autonomous";
export const MAX_STAGES = 12;
export const STAGE_STATUSES: StageStatus[] = ["later", "ready", "working", "review", "done"];
export const EXIT_GATES: ExitGateKind[] = ["auto", "person_approval", "reviewers_all", "reviewers_any", "checks_pass", "merged"];
export const ENTRY_ACTIONS: EntryActionKind[] = ["none", "run", "review", "ship"];

/** The built-in "Software" pipeline (the same as desktop/link/task-pipelines.mjs). */
export const SOFTWARE_PIPELINE: TaskPipeline = {
  id: SOFTWARE_PIPELINE_ID,
  name: "Software",
  description: "Spec, Build in a git worktree, Review, Verify, Ship.",
  builtin: true,
  mode: "pipeline",
  stages: [
    { id: "spec", name: "Spec", mappedStatus: "working", entryAction: { kind: "run", actor: "orchestrator", where: "chat", prompt: "Write the acceptance criteria for this task: what must be true when it is done, as a short checklist a reviewer can verify. Do not build anything yet. Reply with the criteria only." }, exitGate: { kind: "person_approval" } },
    { id: "build", name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree", prompt: "Build this task in your git worktree so it meets the acceptance criteria. Commit your work on your branch. Finish with a short summary of what changed and how you checked it." }, exitGate: { kind: "auto" } },
    { id: "review", name: "Review", mappedStatus: "review", entryAction: { kind: "review" }, exitGate: { kind: "reviewers_all", sendBackTo: "build" } },
    { id: "verify", name: "Verify", mappedStatus: "review", entryAction: { kind: "run", actor: "verifier", where: "worktree", prompt: "Verify this task: run the project's checks (tests, type checks, linters) in the worktree and test the acceptance criteria. Do not change code. End your reply with one line: \"Verdict: pass\" or \"Verdict: fail\", with the reason for a failure above it." }, exitGate: { kind: "checks_pass", sendBackTo: "build" } },
    { id: "ship", name: "Ship", mappedStatus: "review", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "merged", sendBackTo: "build" } },
  ],
};

/** The built-in autonomous "Software (Autonomous)" pipeline: no human approval required on Spec or Ship. */
export const SOFTWARE_AUTONOMOUS_PIPELINE: TaskPipeline = {
  id: SOFTWARE_AUTONOMOUS_PIPELINE_ID,
  name: "Software (Autonomous)",
  description: "Spec, Build in a git worktree, Review, Verify, Ship without human approval gates.",
  builtin: true,
  mode: "pipeline",
  stages: [
    { id: "spec", name: "Spec", mappedStatus: "working", entryAction: { kind: "run", actor: "orchestrator", where: "chat", prompt: "Write the acceptance criteria for this task: what must be true when it is done, as a short checklist a reviewer can verify. Do not build anything yet. Reply with the criteria only." }, exitGate: { kind: "auto" } },
    { id: "build", name: "Build", mappedStatus: "working", entryAction: { kind: "run", actor: "assignee", where: "worktree", prompt: "Build this task in your git worktree so it meets the acceptance criteria. Commit your work on your branch. Finish with a short summary of what changed and how you checked it." }, exitGate: { kind: "auto" } },
    { id: "review", name: "Review", mappedStatus: "review", entryAction: { kind: "review" }, exitGate: { kind: "reviewers_all", sendBackTo: "build" } },
    { id: "verify", name: "Verify", mappedStatus: "review", entryAction: { kind: "run", actor: "verifier", where: "worktree", prompt: "Verify this task: run the project's checks (tests, type checks, linters) in the worktree and test the acceptance criteria. Do not change code. End your reply with one line: \"Verdict: pass\" or \"Verdict: fail\", with the reason for a failure above it." }, exitGate: { kind: "checks_pass", sendBackTo: "build" } },
    { id: "ship", name: "Ship", mappedStatus: "working", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "auto", sendBackTo: "build" } },
  ],
};
export const BUILTIN_PIPELINES: TaskPipeline[] = [SOFTWARE_PIPELINE, SOFTWARE_AUTONOMOUS_PIPELINE];

type WorkflowLike = { id: string; name: string; mode?: string; stages?: PipelineStage[]; projectId?: string | null; description?: string; updatedAt?: number; hostId?: string };
export const isPipeline = (wf: WorkflowLike | null | undefined): boolean => !!wf && wf.mode === "pipeline" && Array.isArray(wf.stages);
const asPipeline = (wf: WorkflowLike): TaskPipeline => ({ id: wf.id, name: wf.name, ...(wf.description && { description: wf.description }), mode: "pipeline", ...(wf.projectId && { projectId: wf.projectId }), stages: wf.stages ?? [], ...(wf.updatedAt && { updatedAt: wf.updatedAt }), ...(wf.hostId && { hostId: wf.hostId }) });

/** Every pipeline a project can bind: the built-in ones, then the computer's own (a project's own only for it). */
export function pipelinesFor(workflows: readonly WorkflowLike[] | undefined, projectId: string | null = null): TaskPipeline[] {
  const own = (workflows ?? []).filter((wf) => isPipeline(wf) && (!wf.projectId || !projectId || wf.projectId === projectId)).map(asPipeline);
  return [...BUILTIN_PIPELINES, ...own];
}
/** A pipeline by id among the built-in ones and `workflows`. */
export function findPipeline(workflows: readonly WorkflowLike[] | undefined, id: string | null | undefined): TaskPipeline | null {
  if (!id) return null;
  const builtin = BUILTIN_PIPELINES.find((p) => p.id === id);
  if (builtin) return builtin;
  const wf = (workflows ?? []).find((w) => w.id === id && isPipeline(w));
  return wf ? asPipeline(wf) : null;
}
/** The pipeline a task moves through: its own, its Epic's, else its project's default. */
export function pipelineIdOf(task: PipelineTask | null | undefined, { tasks = [], projects = [] }: { tasks?: readonly PipelineTask[]; projects?: readonly { id: string; defaultPipelineId?: string | null }[] } = {}): string | null {
  if (!task) return null;
  if (task.pipelineId) return task.pipelineId;
  if (task.kind === "epic") return null;
  const seen = new Set([task.id]);
  for (let at = tasks.find((t) => t.id === task.parentId); at && !seen.has(at.id); at = at.parentId ? tasks.find((t) => t.id === at!.parentId) : undefined) {
    seen.add(at.id);
    if (at.kind === "epic" && at.pipelineId) return at.pipelineId;
  }
  const project = task.projectId ? projects.find((p) => p.id === task.projectId) : null;
  return project?.defaultPipelineId ?? null;
}
export function draftReviewers(pipeline: string | null, orchestrator: PipelineActor | null, coordinator?: string, inherited?: PipelineActor | null): PipelineActor[] {
  if (pipeline === SOFTWARE_AUTONOMOUS_PIPELINE_ID) {
    if (orchestrator) return [orchestrator];
    if (coordinator) return [{ kind: "bot", id: coordinator }];
  }
  return [inherited ?? { kind: "person", id: "owner" }];
}
/** The pipeline the Board shows lanes for: an Epic's when one is picked, else the project's. Null keeps the six lanes. */
export function boardPipelineId({ epic, project }: { epic?: { pipelineId?: string } | null; project?: { defaultPipelineId?: string | null } | null }): string | null {
  return epic?.pipelineId ?? project?.defaultPipelineId ?? null;
}
/** The stage a task is in: its `stageId`, else the first stage whose lane is its status. */
export function stageOf(task: PipelineTask | null | undefined, pipeline: TaskPipeline | null | undefined): PipelineStage | null {
  if (!task || !pipeline?.stages?.length) return null;
  const own = task.stageId ? pipeline.stages.find((s) => s.id === task.stageId) : undefined;
  if (own) return own;
  const status = task.status === "blocked" ? "working" : task.status;
  return pipeline.stages.find((s) => s.mappedStatus === status) ?? (status === "done" ? pipeline.stages[pipeline.stages.length - 1] : pipeline.stages[0]);
}

const GATE_WORDS: Record<ExitGateKind, string> = {
  auto: "Moves on by itself",
  person_approval: "A person approves",
  reviewers_all: "All reviewers approve",
  reviewers_any: "Any reviewer approves",
  checks_pass: "Checks pass",
  merged: "Merged or brought in",
};
const GATE_SHORT: Record<ExitGateKind, string> = {
  auto: "Auto",
  person_approval: "Approval",
  reviewers_all: "All reviewers",
  reviewers_any: "Any reviewer",
  checks_pass: "Checks",
  merged: "Merged",
};
export const gateLabel = (gate: StageExitGate | ExitGateKind | null | undefined): string => GATE_WORDS[(typeof gate === "string" ? gate : gate?.kind) ?? "auto"] ?? GATE_WORDS.auto;
/** A gate as a short badge on a lane's head. */
export const gateBadge = (gate: StageExitGate | ExitGateKind | null | undefined): string => GATE_SHORT[(typeof gate === "string" ? gate : gate?.kind) ?? "auto"] ?? GATE_SHORT.auto;

export function entryLabel(action: StageEntryAction | null | undefined): string {
  if (!action || action.kind === "none") return "Nothing runs";
  if (action.kind === "run") {
    const who = action.actor === "orchestrator" ? "Orchestrator" : action.actor === "verifier" ? "Verifier" : "Assignee";
    return who + (action.where === "worktree" ? " works in a git worktree" : " works in a chat");
  }
  if (action.kind === "ship") return action.mode === "pr" ? "Open a pull request" : "Bring in the branch";
  return "Reviewers review";
}

export type PipelineLane<T> = { id: string; name: string; gate: ExitGateKind; gateLabel: string; mappedStatus: StageStatus; tasks: T[] };
/** The Board's lanes: one per stage, in order, then Done. Null without a pipeline (the Board keeps its six lanes). */
export function pipelineLanes<T extends PipelineTask>(pipeline: TaskPipeline | null | undefined, tasks: readonly T[]): PipelineLane<T>[] | null {
  if (!pipeline?.stages?.length) return null;
  const lanes: PipelineLane<T>[] = pipeline.stages.map((stage) => ({ id: stage.id, name: stage.name, gate: stage.exitGate.kind, gateLabel: gateLabel(stage.exitGate), mappedStatus: stage.mappedStatus, tasks: [] }));
  const done: PipelineLane<T> = { id: "done", name: "Done", gate: "auto", gateLabel: "", mappedStatus: "done", tasks: [] };
  for (const task of tasks) {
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

export type StageProgressItem = { id: string; name: string; state: "done" | "current" | "waiting" | "upcoming"; gate: ExitGateKind; gateLabel: string; enteredAt?: number; exitedAt?: number; outcome?: StageOutcome; forMs?: number };
/** A task's stage strip: each stage done, current, waiting at its gate, or upcoming. */
export function stageProgress(task: PipelineTask | null | undefined, pipeline: TaskPipeline | null | undefined, now = Date.now()): StageProgressItem[] {
  if (!task || !pipeline?.stages?.length) return [];
  const current = stageOf(task, pipeline);
  const index = pipeline.stages.findIndex((s) => s.id === current?.id);
  const finished = task.status === "done";
  return pipeline.stages.map((stage, i) => {
    const state: StageProgressItem["state"] = finished || i < index ? "done" : i === index ? (task.gate?.stageId === stage.id ? "waiting" : "current") : "upcoming";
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

/** A gate that waits on a person (approve, send back, Bring in). */
export const gateNeedsPerson = (task: PipelineTask | null | undefined): boolean => !!task?.gate?.waitingOn?.some((a) => a?.kind === "person");
/** Whether a gate waits on this person ("owner" or a member id). */
export const gateWaitsOn = (task: PipelineTask | null | undefined, personId: string): boolean => !!task?.gate?.waitingOn?.some((a) => a?.kind === "person" && a.id === personId);

/** A task's stage as a chip for lists and cards: its name and a tone (waiting on someone, blocked, done, or running). */
export function stageChip(task: PipelineTask, pipeline: TaskPipeline | null | undefined): { label: string; tone: Tone } | null {
  const stage = stageOf(task, pipeline);
  if (!stage) return null;
  if (task.status === "done") return { label: "Done", tone: "positive" };
  if (task.status === "blocked") return { label: stage.name + " · blocked", tone: "negative" };
  if (task.gate) return { label: stage.name + " · " + gateBadge(task.gate.kind), tone: gateNeedsPerson(task) ? "warning" : "accent" };
  return { label: stage.name, tone: task.status === "working" ? "accent" : "neutral" };
}

/** What a gate's buttons say. `reason` is the gate's: setup, work, review, verdict, bring_in or a gate kind. */
export function gateActions(task: PipelineTask): { approve: string; sendBack: string | null; prompt: string } | null {
  if (!task.gate) return null;
  switch (task.gate.reason) {
    case "setup":
      return { approve: "Setup allowed", sendBack: "Don't allow", prompt: "This project's worktree setup commands need your yes. Allow them on the project's Repo card, then go on." };
    case "work":
      return { approve: "Mark done", sendBack: "Can't do it", prompt: "This stage is yours to do." };
    case "bring_in":
      return { approve: "Bring in", sendBack: "Send back", prompt: "Bring this task's branch into your checkout. It can't be undone." };
    case "merged":
      return { approve: "It's merged", sendBack: "Send back", prompt: "Confirm the work was merged." };
    case "verdict":
      return { approve: "Checks passed", sendBack: "Send back", prompt: "The verifier gave no verdict. Did the checks pass?" };
    case "review":
      return { approve: "Approve", sendBack: "Send back", prompt: "Review the work, then approve it or send it back with a note." };
    default:
      return { approve: "Approve", sendBack: "Send back", prompt: "Approve this stage, or send it back with a note." };
  }
}

/** A stage history entry's outcome in words. */
export const outcomeLabel = (outcome?: StageOutcome): string =>
  outcome === "passed" ? "Passed" : outcome === "sent_back" ? "Sent back" : outcome === "failed" ? "Failed" : outcome === "moved" ? "Moved" : outcome === "skipped" ? "Skipped" : "Now";

/** A duration as a short phrase: "4 min", "3 h", "2 d". */
export function shortDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return Math.max(1, min) + " min";
  const h = Math.round(min / 60);
  if (h < 48) return h + " h";
  return Math.round(h / 24) + " d";
}

/** A new blank stage for the editor. */
export function blankStage(index: number): PipelineStage {
  return { id: "stage-" + (index + 1), name: "Stage " + (index + 1), mappedStatus: "working", entryAction: { kind: "none" }, exitGate: { kind: "auto" } };
}
/** Stage editor choices, with their words. */
export const GATE_CHOICES = EXIT_GATES.map((kind) => ({ value: kind, label: GATE_WORDS[kind] }));
export const ACTION_CHOICES: { value: string; label: string; action: StageEntryAction }[] = [
  { value: "none", label: "Nothing runs", action: { kind: "none" } },
  { value: "run:assignee:chat", label: "Assignee works in a chat", action: { kind: "run", actor: "assignee", where: "chat" } },
  { value: "run:assignee:worktree", label: "Assignee works in a git worktree", action: { kind: "run", actor: "assignee", where: "worktree" } },
  { value: "run:orchestrator:chat", label: "Orchestrator works in a chat", action: { kind: "run", actor: "orchestrator", where: "chat" } },
  { value: "run:verifier:worktree", label: "Verifier checks in the worktree", action: { kind: "run", actor: "verifier", where: "worktree" } },
  { value: "review", label: "Reviewers review", action: { kind: "review" } },
  { value: "ship:bring_in", label: "Bring in the branch", action: { kind: "ship", mode: "bring_in" } },
  { value: "ship:pr", label: "Assignee opens a pull request", action: { kind: "ship", mode: "pr" } },
];
/** The editor's choice for an entry action. */
export function actionChoice(action: StageEntryAction | undefined): string {
  if (!action || action.kind === "none") return "none";
  if (action.kind === "review") return "review";
  if (action.kind === "ship") return "ship:" + (action.mode ?? "bring_in");
  return "run:" + (action.actor ?? "assignee") + ":" + (action.where ?? "chat");
}

/** Whether a Ship merge refusal looks like a branch protection or ruleset refusal (never a merge conflict). */
export function isBranchRuleRefusal(detail: string | null | undefined): boolean {
  const text = String(detail ?? "");
  if (/merge conflict|cannot be cleanly/i.test(text)) return false;
  return /policy prohibits|rule violation|ruleset|branch protection|protected branch|approving review|review is required|required review|code ?owner|pull_request rule/i.test(text);
}

/** Effective Ship branch-rule bypass for a task: an explicit task boolean wins, otherwise inherits its project (default false). */
export function effectiveShipBypassRules(
  task: { shipBypassRules?: boolean } | null | undefined,
  project: { shipBypassRules?: boolean } | null | undefined,
): boolean {
  return typeof task?.shipBypassRules === "boolean" ? task.shipBypassRules : Boolean(project?.shipBypassRules);
}

/** Whether a blocked task should offer the owner-only "Enable bypass & Retry" quick action. */
export function canOfferEnableBypassAndRetry(
  task: { kind?: string; status?: string; problem?: string; shipBypassRules?: boolean } | null | undefined,
  project: { shipBypassRules?: boolean } | null | undefined,
): boolean {
  if (!task || task.kind === "epic" || task.status !== "blocked") return false;
  if (effectiveShipBypassRules(task, project)) return false;
  return isBranchRuleRefusal(task.problem);
}
