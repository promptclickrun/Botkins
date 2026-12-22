// The conversations, tasks and waiting decisions that belong to a channel's project.
import { projectChats } from "@/features/projects/logic";
import { STATUS_ORDER } from "@/features/work/taskViews";
import type { AgentRequest, BotTask, ChatSummary, Project, ProjectTodo } from "@/link/types";
import { parseScopedId, scopeId } from "@/state/unified";

export type ChannelDecision = { request: AgentRequest; todo?: ProjectTodo; /** What a dismissal keeps. */ ref?: string };

/** The channel's decisions without what was put aside on this phone, by the same list Home and the bots' pages read. */
export function channelDecisions(waiting: readonly ChannelDecision[], attention: Record<"all" | "dismissed", readonly { requestId?: string; ref?: string }[]>) {
  const shown = new Map(attention.all.map((item) => [item.requestId, item.ref]));
  const aside = new Map(attention.dismissed.map((item) => [item.requestId, item.ref]));
  const split: { waiting: ChannelDecision[]; dismissed: ChannelDecision[] } = { waiting: [], dismissed: [] };
  for (const item of waiting) {
    const hidden = aside.get(item.request.id);
    if (hidden) split.dismissed.push({ ...item, ref: hidden });
    else split.waiting.push({ ...item, ref: shown.get(item.request.id) });
  }
  return split;
}

export function channelWork(project: Project, chats: ChatSummary[], allTasks: BotTask[], requests: AgentRequest[], projectChat: boolean) {
  const tasks = allTasks.filter((task) => task.projectId === project.id && task.status !== "archived")
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.updatedAt - a.updatedAt);
  const host = parseScopedId(project.id)?.hostId ?? "";
  // A task's separate execution, orchestration, review or worktree chat can lack a projectId.
  // Never infer a to-do from a shared bot, a title or the chat where the task was created.
  const taskByChat = new Map<string, BotTask | null>();
  for (const task of tasks) {
    for (const id of new Set([task.chatId, task.orchestrationChatId, task.reviewChatId, task.threadChatId && scopeId(host, task.threadChatId)])) {
      if (id) taskByChat.set(id, taskByChat.has(id) ? null : task);
    }
  }
  const visible = new Map<string, ChatSummary>();
  for (const chat of chats) {
    if (chat.archived || (chat.projectChat && !projectChat)) continue;
    if (chat.projectId === project.id || (!chat.projectId && taskByChat.has(chat.id))) visible.set(chat.id, chat);
  }
  const waiting: ChannelDecision[] = [];
  const seen = new Set<string>();
  const todos = new Map(project.todos.map((todo) => [todo.id, todo]));
  for (const request of requests) {
    if (request.nodeJob || !visible.has(request.chatId) || seen.has(request.id)) continue;
    seen.add(request.id);
    const todoId = taskByChat.get(request.chatId)?.todoId;
    waiting.push({ request, todo: todoId ? todos.get(todoId) : undefined });
  }
  return { tasks, visible, waiting, threads: projectChats(chats, project.id) };
}
