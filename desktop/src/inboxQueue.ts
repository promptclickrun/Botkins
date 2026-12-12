import { actorKey, buildTaskInbox } from "./shared/taskViews.ts";
import { gateWaitsOn } from "./shared/taskPipelines.ts";
import { memberTeam, teamCan } from "./teamAccess.ts";
import type { AgentRequest, Bot, BotTask, Chat, Project, Run, State, WorkflowRun } from "./types";

export type InboxRow = {
  key: string;
  group: "needs" | "working" | "finished";
  time: number;
  request?: AgentRequest;
  task?: BotTask;
  summary?: string;
  run?: Run;
  workflow?: WorkflowRun;
  chat?: Chat;
  project?: Project;
  bot?: Bot;
};

export function canOpenActivity(state: State) {
  return teamCan(state, "today", "view") || teamCan(state, "today", "use");
}

function access(state: State) {
  const member = memberTeam(state);
  const work = canOpenActivity(state);
  // A joined view carries the local role, not the member's role on each other computer.
  // Never apply local owner rights to that computer's rows.
  const memberHosts = new Set(state.remote?.unifiedHosts?.filter(h => h.member).map(h => h.id));
  const inScope = (item: { hostId?: string; hostMember?: boolean }) => !item.hostMember && !memberHosts.has(item.hostId ?? "");
  return {
    me: member?.me.memberId ?? "owner",
    owner: !member && !state.remote?.using?.member,
    view: teamCan(state, "agents"),
    chat: teamCan(state, "agents", "chat"),
    work,
    tasks: work || teamCan(state, "tasks") ? (state.tasks ?? []).filter(inScope) : [],
    inScope,
  };
}

// The sidebar only needs decisions. Don't walk the run history or load any transcripts for it.
export function inboxDecisions(state: State, rights = access(state)) {
  const rows = new Map<string, InboxRow>();
  for (const request of rights.chat ? state.requests ?? [] : []) {
    if (!rights.inScope(request)) continue;
    if (!rights.owner && (request.kind === "permission" || request.kind === "secure" || request.nodeJob)) continue;
    const key = "request:" + request.id;
    rows.set(key, { key, group: "needs", time: request.time ?? 0, request });
  }

  // The board resolves inherited reviewers and assignments. Later is not a live decision.
  const { tasks, me } = rights;
  if (teamCan(state, "workflows", "approve")) {
    for (const workflow of state.workflowRuns ?? []) {
      if (workflow.status !== "waiting_approval" || !workflow.pendingApproval || !rights.inScope(workflow as { hostId?: string })) continue;
      const key = "workflow:" + workflow.id;
      rows.set(key, { key, group: "needs", time: workflow.pendingApproval.requestedAt, workflow, summary: workflow.pendingApproval.label });
    }
  }
  if (teamCan(state, "tasks", "review")) for (const task of tasks) {
    if (!task.sharedReview || task.status !== "review") continue;
    const key = "task:" + task.id;
    rows.set(key, { key, group: "needs", time: task.updatedAt, task, summary: "Shared project review" });
  }
  const epics = new Map(tasks.filter(t => t.kind === "epic").map(t => [t.id, t]));
  const myKey = actorKey({ kind: "person", id: me });
  for (const { task, reason, summary } of buildTaskInbox(tasks.filter(t => t.status !== "later"), me, [], epics)) {
    if (!task || task.sharedReview !== undefined) continue;
    if (task.gate && reason !== "assigned") {
      if (!gateWaitsOn(task, me)) continue;
      if (task.gate.kind.startsWith("reviewers") && task.reviewDecisions?.[myKey]) continue;
    }
    const key = "task:" + task.id;
    rows.set(key, { key, group: "needs", time: task.updatedAt, task, summary });
  }
  return rows;
}

export function inboxCount(state: State) {
  return inboxDecisions(state).size;
}

export function inboxRows(state: State, now = Date.now()): InboxRow[] {
  const rights = access(state);
  const items = inboxDecisions(state, rights);
  const chats = new Map(rights.view ? state.chats.filter(rights.inScope).map(c => [c.id, c]) : []);
  const projects = new Map(rights.owner ? state.projects?.map(p => [p.id, p]) : []);
  const bots = new Map(rights.view ? state.bots.filter(rights.inScope).map(b => [b.id, b]) : []);
  // Several children can share an Epic's review chat. Only link a unique review
  // destination, and give the task's own thread priority over inherited links.
  const byChat = new Map<string, BotTask | undefined>();
  for (const task of rights.tasks) {
    for (const id of [task.reviewChatId, task.orchestrationChatId]) {
      if (id) byChat.set(id, byChat.has(id) && byChat.get(id)?.id !== task.id ? undefined : task);
    }
  }
  for (const task of rights.tasks) {
    if (task.chatId) byChat.set(task.chatId, task);
    if (task.threadChatId) byChat.set(task.threadChatId, task);
    if (task.kind === "epic" && task.orchestrationChatId) byChat.set(task.orchestrationChatId, task);
  }

  const asking = new Set<string>();
  for (const { request } of items.values()) {
    if (request && !request.detached && !request.nodeJob) asking.add(request.chatId);
  }
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const tomorrow = new Date(now).setHours(24, 0, 0, 0);
  for (const run of rights.work ? state.runs : []) {
    const chat = chats.get(run.chatId);
    if (!chat) continue;
    const live = run.status === "Working";
    const time = run.finished ?? run.time;
    if (live ? asking.has(run.chatId) : time < midnight || time >= tomorrow) continue;
    // In a joined view the chat and run IDs are scoped but task.runId can still be local
    // to its host. Only compare within that same chat, never by a bare ID across computers.
    const task = byChat.get(chat.id);
    if (task?.runId && items.has("task:" + task.id) &&
        (run.id === task.runId || (chat.id.startsWith("rh~") && run.id.endsWith("~" + task.runId)))) continue;
    const key = "run:" + run.id;
    items.set(key, { key, group: live ? "working" : "finished", time, run, chat, task });
  }

  const rows = [...items.values()];
  for (const row of rows) {
    const { request, task, chat } = row;
    if (request && !request.nodeJob) {
      row.chat = chats.get(request.chatId);
      row.task = byChat.get(request.chatId);
    } else if (!chat && task) {
      row.chat = chats.get(task.chatId ?? "") ?? chats.get(task.threadChatId ?? "") ?? chats.get(task.reviewChatId ?? "");
    }
    row.bot = bots.get(request?.botId ?? chat?.botId ?? task?.botId ?? row.chat?.botId ?? "");
    row.project = projects.get(row.task?.projectId ?? row.chat?.projectId ?? "");
  }
  const rank = { needs: 0, working: 1, finished: 2 };
  return rows.sort((a, b) => rank[a.group] - rank[b.group] || b.time - a.time);
}
