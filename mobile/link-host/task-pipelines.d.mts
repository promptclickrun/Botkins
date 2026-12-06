export declare const TASK_PIPELINES_CAPABILITY: "task-pipelines-v1";
export declare const PIPELINE_CALLS: readonly string[];
export declare const STAGE_STATUSES: readonly ["later", "ready", "working", "review", "done"];
export declare const EXIT_GATES: readonly ["auto", "person_approval", "reviewers_all", "reviewers_any", "checks_pass", "merged"];
export declare const ENTRY_ACTIONS: readonly ["none", "run", "review", "ship"];
export declare const STAGE_ACTORS: readonly ["assignee", "orchestrator", "verifier"];
export declare const RUN_WHERE: readonly ["chat", "worktree"];
export declare const SHIP_MODES: readonly ["bring_in", "pr"];
export declare const STAGE_OUTCOMES: readonly ["passed", "sent_back", "failed", "moved", "skipped"];
export declare const MAX_STAGES: number;
export declare const MAX_STAGE_HISTORY: number;
export declare const MAX_STAGE_PROMPT: number;
export declare const SOFTWARE_PIPELINE_ID: "builtin:software";
export declare const VERDICT_PATTERN: RegExp;

export type StageStatus = "later" | "ready" | "working" | "review" | "done";
export type ExitGateKind = "auto" | "person_approval" | "reviewers_all" | "reviewers_any" | "checks_pass" | "merged";
export type EntryActionKind = "none" | "run" | "review" | "ship";
export type StageActor = "assignee" | "orchestrator" | "verifier";
export type StageOutcome = "passed" | "sent_back" | "failed" | "moved" | "skipped";
export type PipelineActor = { kind: "bot" | "person"; id: string };

export type StageEntryAction = {
  kind: EntryActionKind;
  actor?: StageActor;
  where?: "chat" | "worktree";
  prompt?: string;
  botId?: string;
  mode?: "bring_in" | "pr";
};
export type StageExitGate = { kind: ExitGateKind; sendBackTo?: string };
export type PipelineStage = {
  id: string;
  name: string;
  mappedStatus: StageStatus;
  entryAction: StageEntryAction;
  exitGate: StageExitGate;
};
export type TaskPipeline = {
  id: string;
  name: string;
  description?: string;
  builtin?: boolean;
  mode: "pipeline";
  projectId?: string | null;
  stages: PipelineStage[];
  updatedAt?: number;
};
export type StageHistoryEntry = {
  stageId: string;
  name: string;
  enteredAt: number;
  exitedAt?: number;
  by?: string;
  byName?: string;
  outcome?: StageOutcome;
  note?: string;
};
export type TaskGate = {
  stageId: string;
  kind: ExitGateKind;
  waitingOn: PipelineActor[];
  since: number;
  reason?: string;
};
export type TaskLikeForPipelines = {
  id: string;
  kind?: "task" | "epic";
  status?: string;
  parentId?: string;
  projectId?: string;
  pipelineId?: string;
  stageId?: string;
  stageHistory?: StageHistoryEntry[];
  gate?: TaskGate;
};
export type ProjectLikeForPipelines = { id: string; defaultPipelineId?: string | null };
export type PipelineLane<T> = { id: string; name: string; gate: ExitGateKind; gateLabel: string; mappedStatus: StageStatus; tasks: T[] };
export type StageProgressItem = {
  id: string;
  name: string;
  state: "done" | "current" | "waiting" | "upcoming";
  gate: ExitGateKind;
  gateLabel: string;
  enteredAt?: number;
  exitedAt?: number;
  outcome?: StageOutcome;
  forMs?: number;
};

export declare const SOFTWARE_PIPELINE: TaskPipeline;
export declare const BUILTIN_PIPELINES: TaskPipeline[];
export declare function normalizeStage(raw: unknown, index?: number, options?: { strict?: boolean }): PipelineStage;
export declare function normalizeStages(list: unknown, options?: { strict?: boolean }): PipelineStage[];
export declare function isPipeline(wf: unknown): boolean;
export declare function pipelinesFor<W>(workflows: readonly W[] | undefined, projectId?: string | null): TaskPipeline[];
export declare function findPipeline<W>(workflows: readonly W[] | undefined, id: string | null | undefined): TaskPipeline | null;
export declare function pipelineIdOf(task: TaskLikeForPipelines | null | undefined, options?: { tasks?: readonly TaskLikeForPipelines[]; projects?: readonly ProjectLikeForPipelines[] }): string | null;
export declare function stageOf(task: TaskLikeForPipelines | null | undefined, pipeline: TaskPipeline | null | undefined): PipelineStage | null;
export declare function stageIndex(pipeline: TaskPipeline | null | undefined, stageId: string | null | undefined): { index: number; count: number };
export declare function nextStage(pipeline: TaskPipeline, stageId: string): PipelineStage | null;
export declare function sendBackStage(pipeline: TaskPipeline, stageId: string): PipelineStage | null;
export declare function verdictOf(reply: string | null | undefined): "pass" | "fail" | null;
export declare function gateLabel(gate: StageExitGate | ExitGateKind | null | undefined): string;
export declare function entryLabel(action: StageEntryAction | null | undefined): string;
export declare function pipelineLanes<T extends TaskLikeForPipelines>(pipeline: TaskPipeline | null | undefined, tasks: readonly T[]): PipelineLane<T>[] | null;
export declare function stageProgress(task: TaskLikeForPipelines | null | undefined, pipeline: TaskPipeline | null | undefined, now?: number): StageProgressItem[];
export declare function gateWaitsOn(task: TaskLikeForPipelines | null | undefined, personId: string): boolean;
export declare function gateNeedsPerson(task: TaskLikeForPipelines | null | undefined): boolean;
