// Both Inbox lists and their badges use the same live, already visibility-filtered inputs.
// The host owns resolution. Never infer a decision from history, unread state or a run's status.
import { actorKey, buildTaskInbox, effectiveAssignee, effectiveOrchestrator, effectiveReviewers, type TaskViewTask } from "./taskViews.ts";
import { allowed, type Scope } from "./teamRoles.ts";
import { inboxDay } from "./inboxUpdates.ts";

export type InboxAction = {
  key: string;
  kind: "question" | "approval" | "form" | "action" | "connection";
  time: number;
  at?: number; // Zero-based message position, not part of the identity.
  members?: "chat" | "workflow";
  optional?: true; // Only the host can distinguish a personal suggestion from a live or shared action.
  revision?: number;
};

export function isOptionalCard(action?: InboxAction) {
  return action?.optional === true && !action.members &&
    (action.kind === "question" || action.kind === "form" || action.kind === "action");
}

export const reviewGroups = ["Approvals", "Questions", "Tasks", "Chat cards"] as const;
export function reviewGroup(row: { request?: { kind: string; nodeJob?: boolean }; task?: unknown; action?: InboxAction; workflow?: unknown; run?: unknown }): typeof reviewGroups[number] {
  if (row.request) return row.request.nodeJob || row.request.kind === "permission" ? "Approvals" : "Questions";
  if (row.action) return row.action.kind === "approval" ? "Approvals" : "Chat cards";
  return row.task ? "Tasks" : "Approvals";
}

// Freeze identities, not the answers or permissions. New arrivals wait for the next pass.
export function reviewStep<T extends { key: string }>(keys: readonly string[], rows: readonly T[], skipped: readonly string[]) {
  const live = new Map(rows.map(row => [row.key, row]));
  const skip = new Set(skipped);
  for (const [index, key] of keys.entries()) {
    const item = live.get(key);
    if (item && !skip.has(key)) return { item, position: index + 1, total: keys.length };
  }
}

const labels = { question: "Answer a question", approval: "Review a decision", form: "Complete a form", action: "Review options", connection: "Reconnect an app" };

export type InboxAvailability = "live" | "partial" | "offline" | "unknown";
export function availability(sources: readonly (string | undefined)[]): InboxAvailability {
  if (sources.includes("online")) return sources.every(s => s === "online") ? "live" : "partial";
  return sources.length && sources.every(s => s === "offline" || s === "revoked") ? "offline" : "unknown";
}

export type InboxMember = { memberId: string; perms: Partial<Record<Scope, string[]>> };
export function decisionAccess(hostId: string | undefined, live: boolean, member?: InboxMember) {
  const can = (scope: Scope, action: string) => !member || allowed(member.perms, scope, action);
  return {
    hostId, live: live && (!member || !!member.memberId && !!member.perms), personId: member?.memberId ?? "owner",
    chat: can("agents", "chat"), work: can("today", "view"), useSpace: can("today", "use"),
    useWorkflow: can("workflows", "approve"), review: can("tasks", "review"),
  };
}

type Viewer = ReturnType<typeof decisionAccess>;
type Source = { id: string; hostId?: string; hostMember?: boolean };
type Request = Source & { kind: string; chatId: string; ownerOnly?: boolean; nodeJob?: boolean; time?: number; detached?: boolean; expiresAt?: number;
  freeform?: boolean; choices?: string[]; options?: { label: string }[]; questions?: { allowCustom?: boolean; options: { label: string }[] }[] };
type Task = TaskViewTask & Source & { sharedReview?: boolean; runId?: string };
type Workflow = Source & { status: string; workflowId: string; startedAt?: number; pendingApproval?: { nodeId: string; label: string; requestedAt?: number } | null };
type Thread = Source & { inboxActions?: InboxAction[] };
export type Decision<R, T, W, C> = { key: string; time: number } & (
  | { request: R } | { run: W; label: string } | { task: T; summary: string } | { chat: C; action: InboxAction; summary: string }
);

// Inbox presentation only. A request can acquire task context in the desktop list, and a
// live card can move to Optional. Neither changes what was dismissed. Never include drafts.
export function decisionRef(row: {
  key: string; time: number; action?: InboxAction; task?: { status: string };
  request?: { kind: string; group?: { items: readonly { id: string }[] } };
}) {
  const { request, action, task } = row;
  return JSON.stringify([row.key, row.time, action?.revision ?? row.time,
    request?.kind ?? action?.kind ?? task?.status, request?.group?.items.map(item => item.id)]);
}

// The viewer already identifies the computer. Its routing prefix is present only when
// that same computer is secondary in Unified. Keep the original IDs on the live rows.
function localId(who: Viewer, id: string) {
  if (!who.hostId || !id.startsWith("rh~")) return id;
  const prefix = `rh~${encodeURIComponent(who.hostId).replace(/~/g, "%7E")}~`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

// A blocked bot can already have a reviewer or orchestrator handling its failure (Tasks.notifyCreator).
// A direct human assignment takes precedence; otherwise only the person responsible for retry sees it.
function humanBlock(task: Task, epic: Task | undefined, me: string) {
  const assigned = effectiveAssignee(task);
  if (assigned?.kind === "person") return assigned.id === me;
  const lead = effectiveOrchestrator(task) ?? (epic && effectiveOrchestrator(epic));
  if (lead) return lead.kind === "person" && lead.id === me;
  const reviewers = effectiveReviewers(task, epic);
  if (task.reviewerBotId || reviewers.some(r => r.kind === "bot")) return false;
  return reviewers.length ? reviewers.some(r => r.id === me) : me === "owner";
}

// Detached answers wake the chat. Keep them in the transcript, out of the review queue.
export function currentRequest(request: Request, day: Pick<ReturnType<typeof inboxDay>, "includes"> = inboxDay(Date.now())) {
  if (request.detached || (request.time !== undefined && !day.includes(request.time))) return false;
  if (request.expiresAt !== undefined && request.expiresAt <= Date.now()) return false;
  if (request.kind !== "question" || request.nodeJob) return true;
  const ack = (value: string) => typeof value === "string" && /^(?:ok(?:ay)?|got it|understood|noted|thanks|thank you|ack|acknowledged?|dismiss|close|sounds good|👍)[.!\s]*$/i.test(value.trim());
  if (request.questions?.length) return !request.questions.every(q => !q.allowCustom && q.options?.length && q.options.every(o => ack(o.label)));
  if (request.freeform) return true;
  const choices = request.options?.length ? request.options.map(o => o.label) : request.choices;
  return !choices?.length || !choices.every(ack);
}

export function canAnswer(request: Request, who?: Viewer) {
  if (!who?.live || !who.chat || !request.id || (!request.nodeJob && !request.chatId)) return false;
  return who.personId === "owner" ? !request.hostMember : !request.ownerOnly && !request.nodeJob && (request.kind === "question" || request.kind === "form");
}

export function taskDecisionTime(task: Task) {
  // Editing a task is not a new request for a review.
  if (task.gate?.since !== undefined) return task.gate.since;
  const history = task.history ?? [];
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.to === task.status && entry.from !== entry.to && entry.at !== undefined) return entry.at;
  }
  return task.updatedAt;
}

export function currentTaskInbox<T extends Task, R extends Request & { title: string; botId: string }>(
  tasks: T[], person: string, requests: readonly R[], epics: ReadonlyMap<string, T>, now: number,
) {
  const day = inboxDay(now);
  return buildTaskInbox(tasks.filter(task => day.includes(taskDecisionTime(task))), person,
    requests.filter(request => currentRequest(request, day)), epics);
}

export function decisionItems<R extends Request, T extends Task, W extends Workflow, C extends Thread>(
  parts: { requests?: readonly R[]; tasks?: readonly T[]; workflowRuns?: readonly W[]; chats?: readonly C[] },
  access: (id: string, source: Source) => Viewer | undefined,
  now = Date.now(),
  /** The days that count. Inbox keeps today's; Face also keeps older requests in reach (faceAttention.ts). */
  day: Pick<ReturnType<typeof inboxDay>, "includes"> = inboxDay(now),
): Decision<R, T, W, C>[] {
  const rows = new Map<string, Decision<R, T, W, C>>();
  const viewer = (item: Source) => {
    const who = item.id && access(item.id, item);
    return who && who.live && !(item.hostMember && who.personId === "owner") ? who : undefined;
  };
  // The primary's IDs are unprefixed. Include its actual computer and viewer even in single-host mode.
  const identity = (who: Viewer, kind: string, id: string, part?: string) =>
    JSON.stringify([who.hostId ?? "local", who.personId, kind, localId(who, id), kind === "task" && part ? localId(who, part) : part]);
  for (const request of parts.requests ?? []) {
    const who = viewer(request);
    if (!who || !canAnswer(request, who) || !currentRequest(request, day)) continue;
    const key = identity(who, "request", request.id);
    rows.set(key, { key, time: request.time ?? 0, request });
  }
  for (const run of parts.workflowRuns ?? []) {
    if (run.status !== "waiting_approval" || !run.workflowId || !run.pendingApproval?.nodeId) continue;
    const who = viewer(run);
    if (!who?.useWorkflow) continue;
    const time = run.pendingApproval.requestedAt ?? run.startedAt;
    if (time === undefined || !day.includes(time)) continue;
    const key = identity(who, "workflow", run.id, run.pendingApproval.nodeId);
    rows.set(key, { key, time, run, label: run.pendingApproval.label });
  }
  for (const chat of parts.chats ?? []) {
    if (!chat.inboxActions?.length) continue;
    const who = viewer(chat);
    if (!who?.chat) continue;
    for (const action of chat.inboxActions) {
      // A fresh prompt can reuse a card created on a previous day. Local draft
      // edits do not change the host's prompt revision.
      const time = Math.max(action.time, action.revision ?? action.time);
      if (!action.key || !Object.hasOwn(labels, action.kind) || !day.includes(time)) continue;
      if (who.personId !== "owner" && !(action.members === "chat" || action.members === "workflow" && who.useSpace)) continue;
      const key = identity(who, "chat", chat.id, action.key);
      rows.set(key, { key, time, chat, action, summary: labels[action.kind] });
    }
  }

  // Preserve the Board's inherited review roles, summaries and assignments. A projected shared
  // task lacks private roles and must never fall through to the Board's legacy owner fallback.
  const epics = new Map<string, T>();
  const groups = new Map<Viewer, T[]>();
  for (const task of parts.tasks ?? []) {
    const who = viewer(task);
    if (!who) continue;
    if (task.kind === "epic") { epics.set(task.id, task); continue; }
    const time = taskDecisionTime(task);
    if (time !== undefined && !day.includes(time)) continue;
    if (task.sharedReview !== undefined) {
      if (task.sharedReview && who.review && task.status === "review" && !task.gate) {
        const key = identity(who, "task", task.id, task.runId);
        rows.set(key, { key, time: time ?? 0, task, summary: "Shared project review" });
      }
    } else if (who.work && task.status !== "later") {
      const group = groups.get(who) ?? [];
      group.push(task);
      groups.set(who, group);
    }
  }
  for (const [who, tasks] of groups) {
    const me = who.personId;
    for (const { task, summary } of buildTaskInbox(tasks, me, [], epics)) {
      if (!task) continue;
      const gate = task.gate;
      if (gate && (!gate.waitingOn?.some(r => r.kind === "person" && r.id === me) || task.stageId && gate.stageId !== task.stageId)) continue;
      if (task.status === "blocked" && !gate && !humanBlock(task, epics.get(task.parentId ?? ""), me)) continue;
      if (task.status === "review" && (!gate || gate.kind.startsWith("reviewers"))) {
        const decisions = task.reviewDecisions;
        if (decisions?.["person:" + me]) continue;
        const any = gate ? gate.kind === "reviewers_any" : task.reviewRule === "any";
        if (decisions && (gate?.waitingOn ?? task.reviewers)?.some(r => {
          const vote = decisions[actorKey(r)]?.decision;
          return vote === "changes_requested" || any && vote === "approved";
        })) continue;
      }
      const key = identity(who, "task", task.id, gate ? JSON.stringify([gate.stageId, gate.since]) : task.runId);
      rows.set(key, { key, time: taskDecisionTime(task) ?? 0, task, summary });
    }
  }
  return [...rows.values()].sort((a, b) => b.time - a.time);
}
