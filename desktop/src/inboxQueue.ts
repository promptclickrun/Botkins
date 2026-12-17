import { availability, decisionAccess, decisionItems, decisionRef, isOptionalCard, type InboxAction } from "./shared/inboxDecisions.ts";
import { inboxDay, inboxTaskResult } from "./shared/inboxUpdates.ts";
import { memberTeam, teamCan } from "./teamAccess.ts";
import { isUnreadChat } from "./unread.ts";
import type { AgentRequest, Bot, BotTask, Chat, Project, Run, State, WorkflowRun } from "./types";

export type InboxRow = {
  key: string;
  group: "needs" | "working" | "finished" | "optional";
  time: number;
  request?: AgentRequest;
  action?: InboxAction;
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

export function inboxAvailability(state: State) {
  const { using, unified, unifiedHosts } = state.remote ?? {};
  if (using) return availability([using.member && !memberTeam(state) && using.state === "online" ? undefined : using.state]);
  return availability(["online", ...unified ? (unifiedHosts ?? []).map(h =>
    h.member && !state.inboxMembers?.[h.id] && h.state === "online" ? undefined : h.state) : []]);
}

function access(state: State) {
  const member = memberTeam(state);
  const work = canOpenActivity(state);
  const { using, unified, unifiedHosts, localServerId } = state.remote ?? {};
  const primary = decisionAccess(using?.id ?? localServerId, !using || using.state === "online" && (!using.member || !!member),
    member && { memberId: member.me.memberId, perms: member.me.role.perms });
  const viewers = new Map([["local", primary]]);
  if (unified) for (const host of unifiedHosts ?? []) {
    if (host.local || host.id === "local") continue;
    const role = state.inboxMembers?.[host.id];
    viewers.set(host.id, decisionAccess(host.id, host.state === "online" && (!host.member || !!role), role));
  }
  const viewer = (item: { hostId?: string }) => unified ? viewers.get(item.hostId ?? "local") : primary;
  // Activity and associated links keep the previous owner-only boundary for joined member hosts.
  const inScope = (item: { hostId?: string; hostMember?: boolean }) => {
    const who = viewer(item);
    return !!who?.live && !item.hostMember && (!unified || who.personId === "owner");
  };
  return {
    viewer,
    owner: !member && !state.remote?.using?.member,
    view: teamCan(state, "agents"),
    work,
    tasks: work || teamCan(state, "tasks") ? (state.tasks ?? []).filter(inScope) : [],
    inScope,
  };
}

// The sidebar only needs decisions. Don't walk the run history or load any transcripts for it.
export function inboxDecisions(state: State, now = Date.now(), rights = access(state)) {
  const rows = new Map<string, InboxRow>();
  for (const item of decisionItems(state, (_, source) => rights.viewer(source), now)) {
    const { key, time } = item;
    const row: InboxRow = "run" in item ? { key, time, group: "needs", workflow: item.run, summary: item.label } : { ...item, group: "needs" };
    if (isOptionalCard(row.action)) row.group = "optional";
    rows.set(key, row);
  }
  return rows;
}

export function visibleInboxNeeds(needs: InboxRow[], dismissed?: ReadonlySet<string>) {
  return dismissed?.size ? needs.filter(row => !dismissed.has(decisionRef(row))) : needs;
}

export function inboxNeeds(state: State, now = Date.now(), dismissed?: ReadonlySet<string>) {
  return visibleInboxNeeds([...inboxDecisions(state, now).values()].filter(row => row.group === "needs"), dismissed);
}

export function inboxCount(state: State, now = Date.now(), dismissed?: ReadonlySet<string>) {
  return inboxNeeds(state, now, dismissed).length;
}

export function inboxRows(state: State, now = Date.now()): InboxRow[] {
  const rights = access(state);
  const items = inboxDecisions(state, now, rights);
  const chats = new Map(rights.view ? state.chats.filter(rights.inScope).map(c => [c.id, c]) : []);
  const projects = new Map(rights.owner ? state.projects?.filter(rights.inScope).map(p => [p.id, p]) : []);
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
  const waitingTasks = new Set<string>();
  for (const { request, task } of items.values()) {
    if (task) waitingTasks.add(task.id);
    if (request && !request.detached && !request.nodeJob) asking.add(request.chatId);
  }
  const today = inboxDay(now);
  const latest = new Map<string, { chat: Chat; run: Run; time: number }>();
  const busy = new Set(asking);
  for (const run of rights.work ? state.runs : []) {
    const chat = chats.get(run.chatId);
    if (!chat) continue;
    if (run.status !== "Working") {
      if (!isUnreadChat(chat) || chat.hostDispatch) continue;
      const time = run.finished ?? run.time;
      if (!today.includes(time) || (chat.completedAt ?? time) > time) continue;
      const previous = latest.get(chat.id);
      if (!previous || time > previous.time) latest.set(chat.id, { chat, run, time });
      continue;
    }
    if (asking.has(chat.id)) continue;
    busy.add(chat.id);
    // In a joined view the chat and run IDs are scoped but task.runId can still be local
    // to its host. Only compare within that same chat, never by a bare ID across computers.
    const task = byChat.get(chat.id);
    if (task?.runId && waitingTasks.has(task.id) &&
        (run.id === task.runId || (chat.id.startsWith("rh~") && run.id.endsWith("~" + task.runId)))) continue;
    const key = "run:" + run.id;
    items.set(key, { key, group: "working", time: run.finished ?? run.time, run, chat, task });
  }
  // Don't repeat the card's own reply as an update, even after dismissing the card.
  // An older unresolved approval must not hide a different run in the same chat.
  for (const { action, chat } of items.values()) {
    if (!action || !chat) continue;
    const entry = latest.get(chat.id);
    if (!entry) continue;
    const runId = action.at === undefined ? undefined : chat.messages?.[action.at - (chat.loaded?.from ?? 0)]?.runId;
    const prompt = action.revision ?? action.time;
    if (runId ? runId === entry.run.id : prompt >= entry.run.time && prompt <= entry.time) latest.delete(chat.id);
  }
  // Choose one turn before filtering or applying dismissals. An older turn must never take its place.
  for (const { chat, run, time } of latest.values()) {
    if (busy.has(chat.id) || run.status === "Stopped" || run.noOutput || run.panelId) continue;
    const task = byChat.get(chat.id);
    if (byChat.has(chat.id) && (!task || !inboxTaskResult(task) || (task.chatId ?? task.threadChatId) !== chat.id)) continue;
    const key = "run:" + run.id;
    items.set(key, { key, group: "finished", time, run, chat, task });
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
  const rank = { needs: 0, working: 1, finished: 2, optional: 3 };
  return rows.sort((a, b) => rank[a.group] - rank[b.group] || b.time - a.time);
}
