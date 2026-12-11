import { STATUS_ORDER } from "@/features/work/taskViews";
import type { AgentRequest, Bot, BotTask, ChatSummary, Preferences, Project, ProjectTodo } from "@/link/types";
import { parseScopedId, scopeId } from "@/state/unified";
import { projectChats } from "./logic";
import { projectAgents } from "./projectChat";

export type StudioDecision = { request: AgentRequest; todo?: ProjectTodo };

export function studioWork(project: Project, chats: ChatSummary[], allTasks: BotTask[], requests: AgentRequest[], projectChat: boolean) {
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
  const waiting: StudioDecision[] = [];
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

/** Access alone isn't participation. Prefer the coordinator, then bots actually asking or working here. */
export function studioCrew<B extends Pick<Bot, "id" | "access" | "hidden">>(
  project: Project, bots: B[], settings: Pick<Preferences, "access"> | undefined, work: ReturnType<typeof studioWork>,
): B[] {
  const eligible = new Map(projectAgents(bots, settings, project).map((bot) => [bot.id, bot]));
  const host = parseScopedId(project.id)?.hostId ?? "";
  const crew = new Set<B>();
  function add(id?: string | null) {
    const bot = id && eligible.get(scopeId(host, id));
    if (bot && crew.size < 3) crew.add(bot);
  }
  add(project.coordinator?.botId);
  for (const { request } of work.waiting) add(request.botId);
  const own = [...work.visible.values()].find((chat) => chat.projectChat);
  add(own?.lastAgent ?? own?.botId);
  for (const thread of work.threads) {
    if (crew.size === 3) break;
    for (const id of thread.botIds ?? [thread.botId]) add(id);
  }
  for (const task of work.tasks) {
    if (crew.size === 3) break;
    add(task.botId);
    add(task.orchestratorBotId);
    add(task.reviewerBotId);
  }
  return [...crew];
}
