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

/** The tasks a chip shows, in order. Archived tasks and Epics show under none. Done is newest first; the others go by status, then priority, then the latest change. */
export function tasksIn<T extends TaskLike>(tasks: T[], view: TaskView): T[] {
  const shown = tasks.filter((task) => isWorkerTask(task) && VIEW_OF[task.status as TaskStatus] === view);
  if (view === "done") return shown.sort((a, b) => b.updatedAt - a.updatedAt);
  return shown.sort(
    (a, b) => rankOf(a) - rankOf(b) || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.updatedAt - a.updatedAt,
  );
}

/** How many tasks each chip holds. */
export function taskCounts(tasks: TaskLike[]): Record<TaskView, number> {
  const counts = { active: 0, later: 0, done: 0 };
  for (const task of tasks) if (isWorkerTask(task)) counts[VIEW_OF[task.status as TaskStatus]]++;
  return counts;
}

/** The Tasks page's Active chip in its groups, each already in order. */
export function activeGroups<T extends TaskLike>(tasks: T[], personId = "owner"): { title: "Needs you" | "Reviewing" | "Working" | "Ready"; tasks: T[] }[] {
  const active = tasksIn(tasks, "active");
  return [
    { title: "Needs you" as const, tasks: active.filter((task) => taskNeedsPerson(task, personId)) },
    { title: "Reviewing" as const, tasks: active.filter((task) => task.status === "review" && !taskNeedsPerson(task, personId)) },
    { title: "Working" as const, tasks: active.filter((task) => task.status === "working") },
    { title: "Ready" as const, tasks: active.filter((task) => task.status === "ready") },
  ].filter((group) => group.tasks.length);
}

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

/** The routines that run next: on, with a next run, soonest first; at most `count`. */
export function upNext<R extends { entry: { enabled?: boolean; nextAt: number | null } }>(routines: R[], count: number): R[] {
  return routines
    .filter((routine) => routine.entry.enabled !== false && typeof routine.entry.nextAt === "number")
    .sort((a, b) => (a.entry.nextAt as number) - (b.entry.nextAt as number))
    .slice(0, count);
}

/** A project's to-dos as progress: how many are done of all, and the line under its name. */
export function projectProgress(project: Pick<Project, "todos">): { done: number; total: number; share: number; line: string } {
  const total = project.todos.length;
  const done = project.todos.filter((todo) => todo.done).length;
  return { done, total, share: total ? done / total : 0, line: total ? done + " of " + total + " to-dos" : "No to-dos yet" };
}

const DAY = 24 * 60 * 60 * 1000;
const startOfDay = (time: number) => new Date(time).setHours(0, 0, 0, 0);

/** The word under a routine's time in "Up next": "Today", "Tonight" (from 6 PM), "Tomorrow", a weekday within the week, else the date. */
export function dayWord(time: number, now = Date.now()): string {
  const days = Math.round((startOfDay(time) - startOfDay(now)) / DAY);
  if (days <= 0) return new Date(time).getHours() >= 18 ? "Tonight" : "Today";
  if (days === 1) return "Tomorrow";
  if (days < 7) return new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(time);
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(time);
}
