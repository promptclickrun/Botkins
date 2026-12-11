// Pure logic for the Desktop Studio project workspace ("project-chat-v1", src/ProjectWorkspace.tsx):
// grouped threads, task summary, attention items, chronological activity, and team access.
// No DOM, React or extensionless relative runtime imports, so test/*.test.mjs runs it directly.
import type { Bot, BotTask, Chat, Project, State } from "./types";
import { briefByline, cardBadge, cardCaption, cardTarget, taskChatIds, threadMatches, type CardTone, type ThreadFilter } from "./shared/projectCoordinator.ts";
import { buildTaskInbox, effectiveAssignee } from "./shared/taskViews.ts";

export type ThreadStatus = "needs-you" | "working" | null;
export type ThreadChip = { label: string; tone: CardTone } | null;
export type ProjectThread = { chat: Chat; subtitle: string; status: ThreadStatus; chip: ThreadChip; branch?: string; byCoordinator: boolean };
export type ThreadGroup = { key: "needs-you" | "working" | "recent"; title: string; threads: ProjectThread[] };
export const RECENT_THREADS = 30;

export type StudioTab = "plan" | "threads" | "tasks" | "files" | "activity";
export const STUDIO_TABS: readonly { id: StudioTab; label: string }[] = [
  { id: "plan", label: "Plan" },
  { id: "threads", label: "Threads" },
  { id: "tasks", label: "Tasks" },
  { id: "files", label: "Files" },
  { id: "activity", label: "Activity" },
];

export function projectThreads(
  state: Pick<State, "chats" | "bots" | "requests" | "streams"> & { tasks?: BotTask[] },
  projectId: string,
  filter: ThreadFilter = "all",
): { own: Chat | undefined; groups: ThreadGroup[]; counts: Record<ThreadFilter, number> } {
  const all = state.chats.filter((c) => c.projectId === projectId && !c.archived);
  const taskChats = taskChatIds(state.tasks ?? [], projectId);
  const counts = { all: 0, mine: 0, coordinator: 0, tasks: 0 } as Record<ThreadFilter, number>;
  for (const c of all) if (!c.projectChat) for (const f of Object.keys(counts) as ThreadFilter[]) if (threadMatches(c, f, taskChats)) counts[f]++;
  const chats = all.filter((c) => c.projectChat || threadMatches(c, filter, taskChats));
  const own = chats.find((c) => c.projectChat);
  const status = (id: string): ThreadStatus => (state.requests?.some((r) => r.chatId === id) ? "needs-you" : state.streams?.[id] !== undefined ? "working" : null);
  const name = (id: string) => state.bots.find((b) => b.id === id)?.name ?? "Removed bot";
  const subtitle = (chat: Chat) => {
    const who = (chat.botIds?.length ?? 0) > 1 ? chat.botIds!.length + " agents" : name(chat.botId);
    return chat.job && !chat.job.branch ? who + " · " + (chat.job.where === "checkout" ? "your checkout" : "worktree") : who;
  };
  const threads = chats
    .filter((c) => !c.projectChat)
    .sort((a, b) => b.time - a.time)
    .map((chat) => ({ chat, subtitle: subtitle(chat), status: status(chat.id), chip: chipOf(chat), ...(chat.job?.branch && { branch: chat.job.branch }), byCoordinator: chat.thread?.by === "coordinator" }));
  const groups: ThreadGroup[] = [
    { key: "needs-you", title: "Needs you", threads: threads.filter((t) => t.status === "needs-you") },
    { key: "working", title: "Working", threads: threads.filter((t) => t.status === "working") },
    { key: "recent", title: "Recent", threads: threads.filter((t) => !t.status).slice(0, RECENT_THREADS) },
  ];
  return { own, groups: groups.filter((g) => g.threads.length), counts };
}

export function chipOf(chat: Pick<Chat, "job">): ThreadChip {
  const job = chat.job;
  if (!job) return null;
  if (job.setup === "failed") return { label: "Setup failed", tone: "negative" };
  if (job.setup === "waiting" || job.setup === "running") return { label: "Setting up", tone: "accent" };
  if (job.state === "brought-in") return { label: "Brought in", tone: "positive" };
  if (job.state === "removed") return { label: "Removed", tone: "neutral" };
  return null;
}

const LANES: [BotTask["status"], string][] = [
  ["blocked", "blocked"],
  ["review", "in review"],
  ["working", "working"],
  ["ready", "ready"],
  ["later", "later"],
  ["done", "done"],
];

export function taskCounts(tasks: BotTask[], projectId: string): { total: number; lanes: [string, number][] } {
  const mine = tasks.filter((t) => t.projectId === projectId && t.kind !== "epic" && t.status !== "archived");
  const lanes = LANES.map(([status, label]) => [label, mine.filter((t) => t.status === status).length] as [string, number]).filter(([, n]) => n > 0);
  return { total: mine.length, lanes };
}

export type StudioTaskStatus = "later" | "ready" | "working" | "review" | "blocked" | "done";
export type StudioTaskFilter = "all" | StudioTaskStatus;
export const TASK_STATUS_LABEL: Record<StudioTaskStatus, string> = { later: "Later", ready: "Ready", working: "Working", review: "Review", blocked: "Blocked", done: "Done" };
const PRIORITY_RANK: Record<BotTask["priority"], number> = { urgent: 0, high: 1, normal: 2, low: 3 };

/** Epics, prioritized non-epic tasks, status counts, and filtered list for the Studio Tasks tab. */
export function projectTasksSummary(tasks: readonly BotTask[], projectId: string, filter: StudioTaskFilter = "all") {
  const active = tasks.filter((t) => t.projectId === projectId && t.status !== "archived");
  const items = active
    .filter((t) => t.kind !== "epic")
    .sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const epics = active
    .filter((t) => t.kind === "epic")
    .sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((epic) => {
      const kids = items.filter((t) => t.parentId === epic.id);
      return { epic, done: kids.filter((c) => c.status === "done").length, total: kids.length };
    });
  const counts: Record<StudioTaskFilter, number> = { all: items.length, later: 0, ready: 0, working: 0, review: 0, blocked: 0, done: 0 };
  for (const t of items) if (t.status in counts) counts[t.status as StudioTaskStatus]++;
  return { items, visible: filter === "all" ? items : items.filter((t) => t.status === filter), epics, counts, openCount: items.length - counts.done };
}

/** Non-hidden bots with access to `project`, coordinator first. */
export function projectMembers(state: Pick<State, "bots" | "settings">, project: Pick<Project, "id" | "coordinator">): Bot[] {
  const globalAll = state.settings?.access?.allBots !== false;
  const coordId = project.coordinator?.botId;
  return state.bots
    .filter((b) => !b.hidden && (globalAll || b.access?.all === true || (b.access?.projects ?? []).includes(project.id)))
    .sort((a, b) => (a.id === coordId ? -1 : b.id === coordId ? 1 : a.name.localeCompare(b.name, undefined, { sensitivity: "base" })));
}

export type AttentionItem = { id: string; kind: "thread" | "task"; title: string; subtitle: string; badge: string; tone: "warning" | "negative"; time: number; botId?: string; chatId?: string; taskId?: string };

/** The person the Inbox is built for: a team member's id, else the owner (as src/Tasks.tsx picks it). */
export const inboxPersonId = (state: Pick<State, "team">): string => (state.team && "me" in state.team ? state.team.me.memberId : "owner");

/** What a task's pipeline gate waits for, in words (`gate.reason` is a code such as bring_in or setup). */
export function gateReasonLabel(gate: BotTask["gate"] | undefined): string {
  if (!gate) return "";
  switch (gate.reason) {
    case "setup": return "Worktree setup needs approval";
    case "bring_in": return "Ready to bring in";
    case "work": return "Assigned to a person";
    case "merged": return "Waiting for merge";
    case "verdict": return "Waiting for a check verdict";
    case "review": return "Waiting for review";
    default: return gate.kind === "person_approval" ? "Waiting for approval" : "";
  }
}

const BADGE: Record<string, string> = { request: "Needs you", review: "Review", blocked: "Blocked", assigned: "Assigned to you" };

/**
 * What in this project waits on the person, exactly as the Tasks Inbox counts it (shared/taskViews buildTaskInbox):
 * requests in this project's chats, reviews and gates waiting on them, blocked tasks, and tasks assigned to them.
 */
export function projectAttention(state: Pick<State, "chats" | "bots" | "requests" | "tasks" | "team">, projectId: string): AttentionItem[] {
  const botName = (id?: string | null) => (id ? state.bots.find((b) => b.id === id)?.name : undefined);
  const chats = new Map(state.chats.filter((c) => c.projectId === projectId && !c.archived).map((c) => [c.id, c]));
  const all = (state.tasks ?? []).filter((t) => t.status !== "archived");
  const tasks = all.filter((t) => t.projectId === projectId && t.kind !== "epic");
  const epics = new Map(all.filter((t) => t.kind === "epic").map((t) => [t.id, t]));
  const requests = (state.requests ?? [])
    .filter((r) => chats.has(r.chatId))
    .map((r) => ({ id: r.id, title: r.title, chatId: r.chatId, botId: r.botId, at: r.time ?? chats.get(r.chatId)?.time }));
  return buildTaskInbox(tasks, inboxPersonId(state), requests, epics).map((item): AttentionItem => {
    if (item.reason === "request") {
      const chat = chats.get(item.requestChatId!);
      return { id: item.id, kind: "thread", title: chat?.projectChat ? "Project chat" : chat?.title || "Thread", subtitle: [botName(item.requestBotId), item.requestTitle || item.summary].filter(Boolean).join(" · "), badge: BADGE.request, tone: "warning", time: item.updatedAt, botId: item.requestBotId, chatId: item.requestChatId };
    }
    const task = item.task!;
    const actor = effectiveAssignee(task);
    const botId = actor?.kind === "bot" ? actor.id : undefined;
    return { id: item.id, kind: "task", title: task.title, subtitle: [botName(botId), item.summary].filter(Boolean).join(" · "), badge: BADGE[item.reason], tone: item.reason === "blocked" ? "negative" : "warning", time: item.updatedAt, botId, taskId: task.id };
  });
}

export type ProjectActivityItem = { id: string; kind: "card" | "run" | "task" | "todo" | "brief"; title: string; detail?: string; badge?: { label: string; tone: CardTone }; botId?: string; time: number; chatId?: string; taskId?: string; tabTarget?: StudioTab };

const taskBadge = (status: string): { label: string; tone: CardTone } =>
  status === "done" ? { label: "Done", tone: "positive" } : status === "review" ? { label: "In review", tone: "warning" } : status === "blocked" ? { label: "Blocked", tone: "negative" } : status === "working" ? { label: "Working", tone: "accent" } : { label: TASK_STATUS_LABEL[status as StudioTaskStatus] ?? status, tone: "neutral" };

const runBadge = (status: string, ending?: string): { label: string; tone: CardTone } =>
  ending === "failed" || ending === "timed-out" || status === "Failed" ? { label: "Failed", tone: "negative" } : ending === "stopped" || ending === "interrupted" || status === "Stopped" ? { label: "Stopped", tone: "neutral" } : status === "Working" ? { label: "Working", tone: "accent" } : status === "Needs you" ? { label: "Needs you", tone: "warning" } : { label: "Finished", tone: "positive" };

/** Chronological project history from real state: result cards, chat runs, task moves/updates, completed to-dos, brief edits. */
export function projectActivity(state: Pick<State, "chats" | "bots" | "runs" | "tasks">, project: Pick<Project, "id" | "todos" | "brief">, limit = 30, now = Date.now()): { items: ProjectActivityItem[]; total: number; remaining: number } {
  const botName = (id?: string | null) => (id ? state.bots.find((b) => b.id === id)?.name : undefined);
  const chats = state.chats.filter((c) => c.projectId === project.id && !c.archived);
  const chatMap = new Map(chats.map((c) => [c.id, c]));
  const raw: ProjectActivityItem[] = [];
  const seen = new Set<string>();
  const add = (item: ProjectActivityItem) => { if (!seen.has(item.id)) { seen.add(item.id); raw.push(item); } };

  for (const chat of chats) {
    (chat.messages ?? []).forEach((m, i) => {
      if (!m?.projectCard) return;
      const card = m.projectCard;
      const target = cardTarget(card);
      add({ id: card.key ? "card:" + card.key : `card:${chat.id}:${i}`, kind: "card", title: card.title, detail: card.summary || cardCaption(card, botName), badge: cardBadge(card), botId: card.botId, time: card.history?.at(-1)?.at ?? card.at ?? m.time ?? chat.time ?? 0, ...(target && "chatId" in target ? { chatId: target.chatId } : {}), ...(target && "taskId" in target ? { taskId: target.taskId } : {}) });
    });
  }
  for (const run of state.runs ?? []) {
    const chat = chatMap.get(run.chatId);
    if (!chat) continue;
    const botId = run.speakers?.at(-1) ?? chat.botId;
    add({ id: "run:" + run.id, kind: "run", title: run.summary || run.title || (chat.projectChat ? "Project chat turn" : chat.title || "Thread run"), detail: [botName(botId), chat.projectChat ? "Project chat" : chat.title].filter(Boolean).join(" · "), badge: runBadge(run.status, run.ending), botId, time: run.finished ?? run.time ?? 0, chatId: run.chatId });
  }
  for (const task of state.tasks ?? []) {
    if (task.projectId !== project.id || task.status === "archived") continue;
    const botId = task.assignee?.kind === "bot" ? task.assignee.id : task.botId ?? undefined;
    const hist = task.history?.at(-1);
    const upd = task.updates?.at(-1);
    if (hist) add({ id: `task-h:${task.id}:${hist.at}`, kind: "task", title: task.title, detail: [hist.byName || botName(hist.by), "Moved to " + (TASK_STATUS_LABEL[hist.to as StudioTaskStatus] ?? hist.to), hist.note].filter(Boolean).join(" · "), badge: taskBadge(hist.to), botId: state.bots.some((b) => b.id === hist.by) ? hist.by : botId, time: hist.at, taskId: task.id });
    else if (upd) add({ id: `task-u:${task.id}:${upd.id}`, kind: "task", title: task.title, detail: [upd.byName, upd.text].filter(Boolean).join(" · "), badge: taskBadge(task.status), botId: state.bots.some((b) => b.id === upd.by) ? upd.by : botId, time: upd.at, taskId: task.id });
    else add({ id: "task:" + task.id, kind: "task", title: task.title, detail: [botName(botId), task.kind === "epic" ? "Epic" : "Task"].filter(Boolean).join(" · "), badge: taskBadge(task.status), botId, time: task.updatedAt ?? task.createdAt ?? 0, taskId: task.id });
  }
  for (const todo of project.todos ?? []) {
    if (todo.done && todo.doneAt) add({ id: "todo:" + todo.id, kind: "todo", title: todo.text, detail: "Completed to-do", badge: { label: "Done", tone: "positive" }, time: todo.doneAt, tabTarget: "plan" });
  }
  if (project.brief?.text && project.brief.updatedAt) {
    const botId = project.brief.updatedBy && project.brief.updatedBy !== "person" ? project.brief.updatedBy : undefined;
    add({ id: `brief:${project.id}:${project.brief.updatedAt}`, kind: "brief", title: "Updated project brief", detail: briefByline(project.brief, botName, now) || "Brief updated", badge: { label: "Brief", tone: "neutral" }, botId, time: project.brief.updatedAt, tabTarget: "plan" });
  }
  raw.sort((a, b) => b.time - a.time);
  const items = raw.slice(0, Math.max(10, limit));
  return { items, total: raw.length, remaining: Math.max(0, raw.length - items.length) };
}

/** Label and subtitle for the active conversation shown in the Studio chat dock. */
export function projectDockLabel(chat: Pick<Chat, "title" | "projectChat" | "botId" | "botIds" | "job">, bots: readonly Pick<Bot, "id" | "name">[], coordinatorId?: string) {
  const nameOf = (id: string) => bots.find((b) => b.id === id)?.name;
  if (chat.projectChat) {
    const coord = coordinatorId ? nameOf(coordinatorId) : undefined;
    const n = chat.botIds?.length ?? 0;
    return { heading: "Project chat", subtitle: coord ? coord + " coordinates" : n > 1 ? n + " agents" : nameOf(chat.botId) || "", isProjectChat: true };
  }
  const who = (chat.botIds?.length ?? 0) > 1 ? chat.botIds!.length + " agents" : nameOf(chat.botId) ?? "Thread";
  return { heading: chat.title || "New chat", subtitle: chat.job?.branch ? `${who} · ${chat.job.branch}` : who, isProjectChat: false };
}
