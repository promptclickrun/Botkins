// Shared pure logic for Task Actor roles, Inbox aggregation, Epics roll-up, and List/Board filtering.
// Platform-neutral: imported by desktop (`src/`) and mobile (`src/features/work/taskViews.ts`).
// Keep zero imports from outside `src/shared/` so mobile typechecks cleanly without `desktop/node_modules`.

export type TasksViewMode = "board" | "list" | "epics" | "inbox";

export type TaskActorKind = "bot" | "person" | "external";
export type TaskActor = { kind: TaskActorKind; id: string };
export type TaskReviewRule = "all" | "any";
export type TaskPriority = "low" | "normal" | "high" | "urgent";
export type TaskStatus = "later" | "ready" | "working" | "review" | "blocked" | "done";
export type TaskReviewMode = "person" | "creator" | "auto" | "bot";

export type TaskReviewDecision = {
  decision: "approved" | "changes_requested";
  note?: string;
  at: number;
  byName?: string;
};

export type TaskViewTask = {
  id: string;
  kind?: "task" | "epic";
  title: string;
  body?: string;
  botId: string | null;
  assignee?: TaskActor;
  orchestrator?: TaskActor;
  reviewers?: TaskActor[];
  reviewRule?: TaskReviewRule;
  reviewDecisions?: Record<string, TaskReviewDecision>;
  targetDate?: string;
  priority: TaskPriority;
  status: TaskStatus | "archived";
  createdBy: string;
  createdByPerson?: string;
  review?: TaskReviewMode;
  orchestratorBotId?: string;
  reviewerBotId?: string;
  orchestrationChatId?: string;
  reviewChatId?: string;
  projectId?: string;
  parentId?: string;
  dependsOn?: string[];
  updatedAt: number;
  chatId?: string;
  result?: string;
  problem?: string;
  history?: { note?: string; to?: string; from?: string; at?: number }[];
  /** Pipeline gate metadata ("task-pipelines-v1"): when present on a review task, Inbox uses gate.waitingOn. */
  gate?: { stageId: string; kind: string; waitingOn: TaskActor[]; since: number; reason?: string };
  stageId?: string;
};

export type PersonOption = { id: string; name: string; avatar?: string };

export type TaskQuickFilter = "all" | "mine" | "unassigned" | "review" | "blocked" | "high";

export const PRIORITY_ORDER: Record<TaskPriority, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export const STATUS_ORDER: Record<TaskStatus | "archived", number> = {
  blocked: 0,
  review: 1,
  working: 2,
  ready: 3,
  later: 4,
  done: 5,
  archived: 6,
};

export function actorKey(actor?: TaskActor | null): string {
  if (!actor) return "";
  return `${actor.kind}:${actor.id}`;
}

export function sameActor(a?: TaskActor | null, b?: TaskActor | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id;
}

export function taskShortKey(task: Pick<TaskViewTask, "id" | "kind">): string {
  const prefix = task.kind === "epic" ? "E" : "T";
  const clean = String(task.id ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase();
  return `${prefix}-${clean || "0000"}`;
}

export function effectiveAssignee(task: Pick<TaskViewTask, "kind" | "assignee" | "botId">): TaskActor | null {
  if (task.kind === "epic") return null;
  if (task.assignee) return task.assignee;
  if (task.botId) return { kind: "bot", id: task.botId };
  return null;
}

export function effectiveOrchestrator(task: Pick<TaskViewTask, "orchestrator" | "orchestratorBotId">): TaskActor | null {
  if (task.orchestrator) return task.orchestrator;
  if (task.orchestratorBotId) return { kind: "bot", id: task.orchestratorBotId };
  return null;
}

export function effectiveReviewers(
  task: Pick<TaskViewTask, "kind" | "reviewers" | "reviewerBotId" | "review" | "orchestrator" | "orchestratorBotId" | "createdBy" | "createdByPerson">,
  epic?: Pick<TaskViewTask, "orchestrator" | "orchestratorBotId" | "createdBy" | "createdByPerson"> | null,
): TaskActor[] {
  if (task.kind === "epic") return [];
  if (Array.isArray(task.reviewers)) return task.reviewers;
  if (task.review === "auto") return [];
  if (task.reviewerBotId) return [{ kind: "bot", id: task.reviewerBotId }];
  if (task.review === "bot") {
    const orch = effectiveOrchestrator(task) ?? (epic ? effectiveOrchestrator(epic) : null);
    if (orch) return [orch];
  }
  if (task.review === "creator" && task.createdBy && task.createdBy !== "person" && task.createdBy !== "owner") {
    return [{ kind: "bot", id: task.createdBy }];
  }
  const fallbackPerson =
    task.createdByPerson ||
    (task.createdBy?.startsWith("m_") ? task.createdBy : undefined) ||
    epic?.createdByPerson ||
    "owner";
  return [{ kind: "person", id: fallbackPerson === "person" ? "owner" : fallbackPerson }];
}

export function effectiveReviewRule(task: Pick<TaskViewTask, "reviewRule">): TaskReviewRule {
  return task.reviewRule === "any" ? "any" : "all";
}

/** Walks `parentId` links (cycle-guarded) to find a task's nearest ancestor Epic. */
export function ancestorEpicOf<T extends Pick<TaskViewTask, "id" | "kind" | "parentId">>(
  task: T | null | undefined,
  allTasks: readonly T[],
): T | null {
  if (!task?.parentId) return null;
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  const seen = new Set<string>([task.id]);
  let cur: string | undefined = task.parentId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const parent = byId.get(cur);
    if (!parent) return null;
    if (parent.kind === "epic") return parent;
    cur = parent.parentId;
  }
  return null;
}

/** Whether a team member may interject updates on `task` (owner, creator, orchestrator, or reviewer only). */
export function memberCanInterjectTask(
  task: Pick<TaskViewTask, "kind" | "createdBy" | "createdByPerson" | "orchestrator" | "orchestratorBotId" | "reviewers" | "reviewerBotId" | "review"> | null | undefined,
  memberId: string | null | undefined,
  opts: {
    epic?: Pick<TaskViewTask, "createdBy" | "createdByPerson" | "orchestrator" | "orchestratorBotId"> | null;
    isBot?: ((id: string) => boolean) | null;
  } = {},
): boolean {
  if (!task || !memberId) return false;
  if (memberId === "owner") return true;
  if (task.createdBy === memberId || task.createdByPerson === memberId) return true;
  const orch = effectiveOrchestrator(task);
  if (orch?.kind === "person" && orch.id === memberId) return true;
  if (opts.epic) {
    if (opts.epic.createdBy === memberId || opts.epic.createdByPerson === memberId) return true;
    const epicOrch = effectiveOrchestrator(opts.epic);
    if (epicOrch?.kind === "person" && epicOrch.id === memberId) return true;
  }
  if (Array.isArray(task.reviewers) && task.reviewers.some((r) => r.kind === "person" && r.id === memberId)) return true;
  const derived = effectiveReviewers(task, opts.epic);
  return derived.some((r) => {
    if (r.kind === "person" && r.id === memberId) return true;
    if (r.kind === "bot" && opts.isBot && !opts.isBot(r.id) && r.id === memberId) return true;
    return false;
  });
}

export function reviewProgress<T extends Pick<TaskViewTask, "kind" | "reviewers" | "reviewerBotId" | "review" | "orchestrator" | "orchestratorBotId" | "createdBy" | "createdByPerson" | "reviewRule" | "reviewDecisions">>(
  task: T,
  epic?: Pick<TaskViewTask, "orchestrator" | "orchestratorBotId" | "createdBy" | "createdByPerson"> | null,
): {
  reviewers: TaskActor[];
  rule: TaskReviewRule;
  approved: TaskActor[];
  rejected: TaskActor[];
  pending: TaskActor[];
} {
  const reviewers = effectiveReviewers(task, epic);
  const rule = effectiveReviewRule(task);
  const decisions = task.reviewDecisions ?? {};
  const approved: TaskActor[] = [];
  const rejected: TaskActor[] = [];
  const pending: TaskActor[] = [];
  for (const r of reviewers) {
    const entry = decisions[actorKey(r)];
    if (entry?.decision === "approved") approved.push(r);
    else if (entry?.decision === "changes_requested") rejected.push(r);
    else pending.push(r);
  }
  return { reviewers, rule, approved, rejected, pending };
}

export function actorDisplayName(
  actor: TaskActor | null | undefined,
  bots: readonly { id: string; name: string }[],
  people: readonly PersonOption[],
): string {
  if (!actor) return "Unassigned";
  if (actor.kind === "external") return "External agent " + actor.id.slice(-8);
  if (actor.kind === "bot") {
    return bots.find((b) => b.id === actor.id)?.name ?? actor.id;
  }
  if (actor.id === "owner" || actor.id === "person") {
    return people.find((p) => p.id === "owner")?.name ?? "You";
  }
  return people.find((p) => p.id === actor.id)?.name ?? actor.id;
}

export function extractPrUrl(task: Pick<TaskViewTask, "body" | "result" | "history">): string | null {
  const text = [task.result, task.body, ...(task.history ?? []).map((h) => h.note ?? "")].filter(Boolean).join("\n");
  const match = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i.exec(text);
  return match ? match[0] : null;
}

export type InboxReason = "review" | "assigned" | "blocked" | "request";

export type TaskInboxItem<T extends TaskViewTask = TaskViewTask> = {
  id: string;
  reason: InboxReason;
  priority: TaskPriority;
  updatedAt: number;
  task?: T;
  requestId?: string;
  requestTitle?: string;
  requestChatId?: string;
  requestBotId?: string;
  summary: string;
};

/**
 * Builds the unified "Needs you" Inbox for `personId` ("owner" or member id):
 * - Pending reviews where `personId` is a pending reviewer (or owner on legacy human review)
 * - Human-assigned tasks (`assignee.kind === "person" && assignee.id === personId`) in later/ready/working
 * - Blocked tasks
 * - Pending approval/question requests tied to task chats (or all pending requests for owner)
 */
export function buildTaskInbox<T extends TaskViewTask>(
  tasks: readonly T[],
  personId: string,
  requests: readonly { id: string; title: string; chatId: string; botId: string; at?: number }[] = [],
  epicMap?: ReadonlyMap<string, T>,
): TaskInboxItem<T>[] {
  const items: TaskInboxItem<T>[] = [];
  const taskChatIds = new Set<string>();
  for (const t of tasks) {
    if (t.chatId) taskChatIds.add(t.chatId);
    if (t.orchestrationChatId) taskChatIds.add(t.orchestrationChatId);
    if (t.reviewChatId) taskChatIds.add(t.reviewChatId);
  }

  for (const req of requests) {
    if (personId === "owner" || taskChatIds.has(req.chatId)) {
      items.push({
        id: "req:" + req.id,
        reason: "request",
        priority: "urgent",
        updatedAt: req.at ?? Date.now(),
        requestId: req.id,
        requestTitle: req.title,
        requestChatId: req.chatId,
        requestBotId: req.botId,
        summary: "Approval or question waiting",
      });
    }
  }

  for (const task of tasks) {
    if (task.kind === "epic" || task.status === "archived" || task.status === "done") continue;
    const epic = task.parentId && epicMap ? epicMap.get(task.parentId) : undefined;
    const assignee = effectiveAssignee(task);
    if (task.status === "review") {
      if (Array.isArray(task.gate?.waitingOn)) {
        const waitsOnMe = task.gate.waitingOn.some((a) => a.kind === "person" && a.id === personId);
        const isReviewGate = task.gate.kind === "reviewers_all" || task.gate.kind === "reviewers_any";
        if (waitsOnMe && !(isReviewGate && task.reviewDecisions?.["person:" + personId])) {
          const prog = isReviewGate ? reviewProgress(task, epic) : null;
          const summary =
            task.gate.reason === "bring_in"
              ? "Ready to bring in"
              : task.gate.reason === "setup"
                ? "Worktree setup needs approval"
                : task.gate.reason === "work"
                  ? "Assigned to you"
                  : prog && prog.reviewers.length > 1
                    ? `Review requested (${prog.approved.length}/${prog.reviewers.length} approved)`
                    : task.gate.kind === "person_approval"
                      ? "Waiting for your approval"
                      : "Ready for your review";
          items.push({
            id: "review:" + task.id,
            reason: "review",
            priority: task.priority,
            updatedAt: task.updatedAt,
            task,
            summary,
          });
          continue;
        }
        continue;
      }
      const prog = reviewProgress(task, epic);
      const pendingForMe = prog.pending.some((r) => r.kind === "person" && r.id === personId);
      const legacyOwner = personId === "owner" && !task.reviewerBotId && prog.reviewers.length === 0 && task.review !== "auto";
      if (pendingForMe || legacyOwner) {
        items.push({
          id: "review:" + task.id,
          reason: "review",
          priority: task.priority,
          updatedAt: task.updatedAt,
          task,
          summary: prog.reviewers.length > 1
            ? `Review requested (${prog.approved.length}/${prog.reviewers.length} approved)`
            : "Ready for your review",
        });
      }
      continue;
    }
    if (task.status === "blocked") {
      const isMine = personId === "owner" ||
        (assignee?.kind === "person" && assignee.id === personId) ||
        effectiveOrchestrator(task)?.id === personId ||
        effectiveReviewers(task, epic).some((r) => r.kind === "person" && r.id === personId);
      if (isMine) {
        items.push({
          id: "blocked:" + task.id,
          reason: "blocked",
          priority: task.priority,
          updatedAt: task.updatedAt,
          task,
          summary: task.problem || "Task is blocked",
        });
      }
      continue;
    }
    if (assignee?.kind === "person" && assignee.id === personId && (task.status === "ready" || task.status === "working" || task.status === "later")) {
      items.push({
        id: "assigned:" + task.id,
        reason: "assigned",
        priority: task.priority,
        updatedAt: task.updatedAt,
        task,
        summary: task.status === "later" ? "Assigned to you (Later)" : "Assigned to you",
      });
    }
  }

  const reasonRank: Record<InboxReason, number> = { request: 0, review: 1, blocked: 2, assigned: 3 };
  return items.sort(
    (a, b) =>
      reasonRank[a.reason] - reasonRank[b.reason] ||
      PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
      b.updatedAt - a.updatedAt,
  );
}

export type EpicRollup<T extends TaskViewTask = TaskViewTask> = {
  epic: T;
  children: T[];
  counts: { total: number; done: number; working: number; review: number; blocked: number; ready: number; later: number };
  percent: number;
  blockers: T[];
};

export function buildEpicRollups<T extends TaskViewTask>(tasks: readonly T[], epics: readonly T[]): EpicRollup<T>[] {
  const byParent = new Map<string, T[]>();
  for (const t of tasks) {
    if (t.status === "archived" || t.kind === "epic" || !t.parentId) continue;
    const list = byParent.get(t.parentId) ?? [];
    list.push(t);
    byParent.set(t.parentId, list);
  }
  return epics.map((epic) => {
    const children = byParent.get(epic.id) ?? [];
    const counts = { total: children.length, done: 0, working: 0, review: 0, blocked: 0, ready: 0, later: 0 };
    const blockers: T[] = [];
    for (const child of children) {
      if (child.status in counts) counts[child.status as keyof typeof counts]++;
      if (child.status === "blocked") blockers.push(child);
    }
    const percent = counts.total ? Math.round((counts.done / counts.total) * 100) : (epic.status === "done" ? 100 : 0);
    return { epic, children, counts, percent, blockers };
  });
}

export function matchesQuickFilter<T extends TaskViewTask>(
  task: T,
  filter: TaskQuickFilter,
  personId: string,
  epicMap?: ReadonlyMap<string, T>,
): boolean {
  if (filter === "all") return true;
  if (filter === "unassigned") return !effectiveAssignee(task);
  if (filter === "review") return task.status === "review";
  if (filter === "blocked") return task.status === "blocked";
  if (filter === "high") return task.priority === "high" || task.priority === "urgent";
  if (filter === "mine") {
    const assignee = effectiveAssignee(task);
    if (assignee?.kind === "person" && assignee.id === personId) return true;
    const orch = effectiveOrchestrator(task);
    if (orch?.kind === "person" && orch.id === personId) return true;
    const epic = task.parentId && epicMap ? epicMap.get(task.parentId) : undefined;
    return effectiveReviewers(task, epic).some((r) => r.kind === "person" && r.id === personId);
  }
  return true;
}
