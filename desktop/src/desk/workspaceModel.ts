import { canOpenActivity, inboxRows } from "../inboxQueue.ts";
import { inboxThreadSession } from "../inboxView.ts";
import { memberTeam, teamCan } from "../teamAccess.ts";
import type { Bot, BotTask, Chat, PanePanel, Run, State } from "../types";

/** A screen card can only be opened by an explicit click in its own thread. */
export function frontItem(chat: Chat): PanePanel | undefined {
  const items = chat.pane?.panels.filter(p => p.kind !== "screen" && p.kind !== "device") ?? [];
  return items.find(p => p.id === chat.pane?.active) ?? items.at(-1);
}

/** Never join chats, tasks or bots by unscoped IDs across hosts. */
export function studioThreads(state: State, projectId?: string) {
  if (!teamCan(state, "chats") || !teamCan(state, "agents", "chat")) return [];
  const visible = new Set(state.bots.filter(b => !b.hidden).map(b => b.id));
  return state.chats.filter(c => (!projectId || c.projectId === projectId) &&
    visible.has(c.botId) && !c.archived && !c.hostDispatch && !c.panelId && !c.hostMember &&
    !!inboxThreadSession(state, c))
    .sort((a, b) => {
      const left = frontItem(a), right = frontItem(b);
      return Number(!!right) - Number(!!left) || (right?.updatedAt ?? b.time) - (left?.updatedAt ?? a.time);
    });
}

type Status = "Needs you" | "Working" | "Done" | "Ready" | "Later" | "Blocked" | "Stopped" | "Recent";
export type Contribution = {
  id: string; title: string; status: Status; bot?: Bot; chat?: Chat; task?: BotTask;
  plan?: Run["todos"]; time: number;
};
const priority: Record<Status, number> = {
  "Needs you": 0, Working: 1, Blocked: 2, Ready: 3, Done: 4, Stopped: 5, Recent: 6, Later: 7,
};

/** Merge the same work once. A live decision takes precedence over a busy run,
 * and a task with a linked thread takes precedence over the thread's history. */
export function workspaceModel(state: State, day: number, projectId?: string) {
  const threads = studioThreads(state, projectId);
  const byChat = new Map(threads.map(c => [c.id, c]));
  const bots = new Map(state.bots.filter(b => !b.hidden).map(b => [b.id, b]));
  const items = new Map<string, Contribution>();
  const covered = new Set<string>();
  const canTasks = !memberTeam(state) && !state.remote?.using?.member && teamCan(state, "tasks");
  const tasks = new Map((canTasks ? state.tasks ?? [] : [])
    .filter(t => t.kind !== "epic" && t.status !== "archived" && (!projectId || t.projectId === projectId) &&
      (!state.remote?.unified || !t.hostId || t.hostId === "local" ||
        state.remote.unifiedHosts?.some(h => h.id === t.hostId && h.state === "online" && !h.member)))
    .map(t => [t.id, t]));
  for (const row of inboxRows(state, day)) {
    if (row.group !== "needs" && row.group !== "working") continue;
    const chat = row.chat && byChat.get(row.chat.id);
    const task = row.task && tasks.get(row.task.id);
    if (!chat && !task) continue;
    const id = task ? "task:" + task.id : "chat:" + chat!.id;
    if (chat) covered.add(chat.id);
    if (items.has(id)) continue;
    items.set(id, { id, chat, task, time: row.time, bot: row.bot ?? (chat && bots.get(chat.botId)),
      title: row.request?.title || task?.title || row.run?.title || row.summary || chat?.title || "Request",
      status: row.group === "needs" ? "Needs you" : "Working", plan: row.run?.todos });
  }
  for (const task of tasks.values()) {
    const id = "task:" + task.id;
    const thread = task.chatId ?? task.threadChatId;
    const chat = thread ? byChat.get(thread) : undefined;
    if (chat) covered.add(chat.id);
    if (items.has(id) || (chat && items.has("chat:" + chat.id))) continue;
    const status = task.status === "blocked" ? "Blocked" : task.status === "working" ?
      task.stoppedAt ? "Stopped" : "Working" : task.status === "review" ? "Ready" :
      task.status === "done" ? "Done" : task.status === "later" ? "Later" : "Ready";
    items.set(id, { id, task, chat, status, time: task.updatedAt, title: task.title,
      bot: task.botId ? bots.get(task.botId) : undefined });
  }
  const latest = new Map<string, Run>();
  for (const run of canOpenActivity(state) ? state.runs : []) {
    if (!byChat.has(run.chatId)) continue;
    const prior = latest.get(run.chatId);
    if (!prior || prior.time < run.time) latest.set(run.chatId, run);
  }
  for (const chat of threads) {
    if (covered.has(chat.id) || (!frontItem(chat) && !(chat.count ?? chat.messages.length) && !latest.has(chat.id))) continue;
    const run = latest.get(chat.id);
    const status = run?.status === "Completed" ? "Done" : run?.status === "Stopped" ? "Stopped" : "Recent";
    const id = "chat:" + chat.id;
    items.set(id, { id, chat, status, title: chat.title || run?.title || "Thread", bot: bots.get(chat.botId), time: chat.time });
  }
  const rows = [...items.values()].sort((a, b) => priority[a.status] - priority[b.status] || b.time - a.time);
  const result = threads.find(c => frontItem(c)) ?? rows.find(r => r.chat)?.chat;
  return { rows, result, panel: result && frontItem(result) };
}
