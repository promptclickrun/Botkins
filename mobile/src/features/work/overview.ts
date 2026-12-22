// The plain logic of the Work tab's overview and the Tasks page: which tasks each chip shows and in
// what order, the routines that run next, a project's progress, and the day word beside a routine's
// time. No React Native imports, so tests/work-overview.test.ts runs it.
import type { BotTask, Project, TaskStatus } from "@/link/types";
import { reviewProgress } from "./taskViews";

/** The chips over the tasks: what is moving (or waiting on the person), what was put off, and what is done. */
export type TaskView = "active" | "later" | "done";

const VIEW_OF: Record<TaskStatus, TaskView> = { review: "active", blocked: "active", working: "active", ready: "active", later: "later", done: "done" };
/** Within Active: what needs the person first, then bot-reviewed tasks, then working, then ready. */
const STATUS_RANK: Record<TaskStatus, number> = { review: 0, blocked: 0, working: 2, ready: 3, later: 4, done: 5 };
const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 } as const;

type TaskLike = Pick<BotTask, "id" | "kind" | "status" | "priority" | "updatedAt" | "reviewerBotId"> &
  Partial<Pick<BotTask, "reviewers" | "reviewRule" | "reviewDecisions" | "review" | "orchestrator" | "orchestratorBotId" | "createdBy" | "createdByPerson" | "assignee" | "botId" | "gate">>;

const isWorkerTask = (task: Pick<BotTask, "kind" | "status">) => task.status !== "archived" && task.kind !== "epic";

const rankOf = (task: TaskLike) => (task.status === "review" && !taskNeedsPerson(task) ? 1 : STATUS_RANK[task.status as TaskStatus]);

/** Whether a task waits for `personId` (defaults to "owner") rather than solely on a bot reviewer. */
export const taskNeedsPerson = (
  task: Pick<BotTask, "kind" | "status" | "reviewerBotId"> &
    Partial<Pick<BotTask, "reviewers" | "reviewRule" | "reviewDecisions" | "review" | "orchestrator" | "orchestratorBotId" | "createdBy" | "createdByPerson" | "gate">>,
  personId = "owner",
): boolean => {
  if (task.kind === "epic") return false;
  if (task.status === "blocked") return true;
  if (task.status !== "review") return false;
  if (Array.isArray(task.gate?.waitingOn)) {
    if (task.gate.waitingOn.some((a) => a?.kind === "person" && a.id === personId)) return true;
    if (task.gate.kind !== "reviewers_all" && task.gate.kind !== "reviewers_any") return false;
  }
  if (Array.isArray(task.reviewers)) {
    const prog = reviewProgress({ ...task, createdBy: task.createdBy ?? "person" });
    if (prog.pending.some((r) => r.kind === "person" && r.id === personId)) return true;
    // If explicit reviewers are set and none of the pending reviewers is this person, it does not need them.
    if (prog.reviewers.length > 0) return false;
  }
  return !task.reviewerBotId;
};

/**
 * The Tasks page as a pipeline, left to right, the columns of the computer's board: what was put off, what
 * starts when its bot is free, what a bot is on, what its creator bot reviews, and what is done. A task that
 * waits on the person (blocked, or in review for them) is in none: it is in Needs you, above the stages.
 */
export type TaskStage = "later" | "ready" | "working" | "reviewing" | "done";
export const STAGES: { id: TaskStage; label: string; empty: string }[] = [
  { id: "later", label: "Later", empty: "Nothing put off" },
  { id: "ready", label: "Ready", empty: "Nothing waiting for a bot" },
  { id: "working", label: "Working", empty: "No bot is on a task" },
  { id: "reviewing", label: "Review", empty: "Nothing in review" },
  { id: "done", label: "Done", empty: "Nothing done yet" },
];
export function stageOf(
  task: Pick<BotTask, "kind" | "status" | "reviewerBotId"> &
    Partial<Pick<BotTask, "reviewers" | "reviewRule" | "reviewDecisions" | "review" | "orchestrator" | "orchestratorBotId" | "createdBy" | "createdByPerson">>,
  personId = "owner",
): TaskStage | null {
  if (task.kind === "epic") return null;
  if (taskNeedsPerson(task, personId)) return null;
  if (task.status === "review") return "reviewing";
  return task.status === "later" || task.status === "ready" || task.status === "working" || task.status === "done" ? task.status : null;
}
/** Needs you, and each stage's tasks in order: by priority then the latest change, Done newest first. */
export function pipeline<T extends TaskLike>(tasks: T[], personId = "owner"): { needs: T[]; stages: Record<TaskStage, T[]> } {
  const live = tasks.filter((task) => isWorkerTask(task));
  const stages: Record<TaskStage, T[]> = { later: [], ready: [], working: [], reviewing: [], done: [] };
  for (const task of live) {
    const stage = stageOf(task, personId);
    if (stage) stages[stage].push(task);
  }
  for (const id of Object.keys(stages) as TaskStage[])
    stages[id].sort((a, b) => (id === "done" ? b.updatedAt - a.updatedAt : PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.updatedAt - a.updatedAt));
  const needs = live.filter((task) => taskNeedsPerson(task, personId)).sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.updatedAt - a.updatedAt);
  return { needs, stages };
}
/** The stage the page opens on: where something moves (Working, then Ready, Review, Later), else Done. */
export function firstStage(stages: Record<TaskStage, unknown[]>): TaskStage {
  return (["working", "ready", "reviewing", "later"] as const).find((id) => stages[id].length) ?? "done";
}

/** Split visible Epics into open and completed buckets, and return the ordered list to display. */
export function partitionEpics<T extends Pick<BotTask, "kind" | "status">>(
  epics: T[],
  showDone: boolean,
): { open: T[]; done: T[]; shown: T[] } {
  const open = epics.filter((epic) => epic.kind === "epic" && epic.status !== "done" && epic.status !== "archived");
  const done = epics.filter((epic) => epic.kind === "epic" && epic.status === "done");
  return { open, done, shown: showDone ? [...open, ...done] : open };
}

