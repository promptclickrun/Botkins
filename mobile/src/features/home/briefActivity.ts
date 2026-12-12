import { runningChatIds } from "@/features/chat/sections";
import type { AgentRequest, BotTask, ChatSummary, Parts, WorkflowRun } from "@/link/types";
import type { PhoneParts, QuietLive } from "@/state/store";
import { can } from "@/state/team";
import { parseScopedId, scopeId } from "@/state/unified";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { memberCanAccessTask, taskNeedsSpecificPerson } from "../../../link-host/task-roles.mjs";

export function workAccess(parts: Partial<Pick<Parts, "meta" | "team">>, live: boolean) {
  const you = parts.meta?.you;
  return {
    live,
    main: !!parts.meta?.capabilities?.includes("main-chat-v1"),
    personId: you?.kind === "member" ? you.memberId : "owner",
    view: can(parts, "agents", "view"),
    chat: can(parts, "agents", "chat"),
    viewChats: can(parts, "chats", "view"),
    createChat: can(parts, "chats", "create"),
    projects: can(parts, "projects", "view"),
    useWorkflow: can(parts, "workflows", "approve"),
    review: can(parts, "tasks", "review"),
  };
}

export type AccessFor = (id: string) => ReturnType<typeof workAccess> | undefined;
type WaitingParts = Partial<Pick<PhoneParts, "meta" | "team" | "tasks" | "workflowRuns">> & { live?: Pick<QuietLive, "requests"> };
type Waiting = { request: AgentRequest } | { run: WorkflowRun; label: string } | { task: BotTask };

/** The badge and both lists count the same decisions. In unified view, use the item's own computer. */
export function waitingItems(parts: WaitingParts, accessFor?: AccessFor): Waiting[] {
  const local = workAccess(parts, true);
  const access = accessFor ?? (() => local);
  const items: Waiting[] = [];
  for (const request of parts.live?.requests ?? []) {
    const viewer = access(request.id);
    if (!viewer?.live || !viewer.chat) continue;
    if (viewer.personId !== "owner" && (request.kind === "permission" || request.kind === "secure" || request.nodeJob)) continue;
    items.push({ request });
  }
  for (const run of parts.workflowRuns ?? []) {
    if (run.status !== "waiting_approval" || !run.pendingApproval) continue;
    const viewer = access(run.id);
    if (viewer?.live && viewer.useWorkflow) items.push({ run, label: run.pendingApproval.label });
  }
  for (const task of parts.tasks ?? []) {
    if (task.status !== "blocked" && task.status !== "review") continue;
    const viewer = access(task.id);
    if (viewer?.live && (task.sharedReview !== undefined ? task.sharedReview && viewer.review : taskNeedsSpecificPerson(task, viewer.personId))) items.push({ task });
  }
  return items;
}

type Thread = Pick<ChatSummary, "id" | "title" | "time" | "projectId"> & { kind: "chat" | "task"; botId?: string | null };
type ThreadParts = Pick<PhoneParts, "chats"> & { tasks?: BotTask[]; live?: Partial<Pick<QuietLive, "active" | "streams" | "speakers" | "requests">> };

// Unlike chat.botId, lastAgent and threadChatId arrive as local IDs in a unified list.
export const chatBotId = (chat: ChatSummary) => chat.lastAgent ? scopeId(parseScopedId(chat.id)?.hostId ?? "", chat.lastAgent) : chat.botId;

/** A task and the turn doing it are one row. A question takes precedence over either. */
export function briefThreads({ chats, tasks, live }: ThreadParts, access: AccessFor) {
  const waiting = new Set(live?.requests?.map((request) => request.chatId));
  const occupied = new Set(waiting);
  const running = runningChatIds(live);
  const progress: Thread[] = [];
  let resume: ChatSummary | undefined;
  for (const task of tasks ?? []) {
    if (task.kind === "epic" || task.status === "archived") continue;
    const viewer = access(task.id);
    if (!viewer || !memberCanAccessTask(task, viewer.personId)) continue;
    const worktree = task.threadChatId && scopeId(parseScopedId(task.id)?.hostId ?? "", task.threadChatId);
    const threads = [task.chatId, task.orchestrationChatId, task.reviewChatId, worktree];
    const busy = (task.chatId && occupied.has(task.chatId)) || threads.some((id) => id && waiting.has(id));
    for (const id of threads) if (id) occupied.add(id);
    if (viewer.live && task.status === "working" && !busy) {
      progress.push({ kind: "task", id: task.id, botId: task.botId, projectId: task.projectId, title: task.title, time: task.updatedAt });
    }
  }
  for (const chat of chats) {
    if (occupied.has(chat.id) || chat.archived || chat.panelId || chat.hostDispatch || isRoutineChat(chat)) continue;
    const viewer = access(chat.id);
    if (!viewer?.chat) continue;
    if (viewer.live && running.has(chat.id)) {
      const botId = live?.speakers?.[chat.id] ?? chatBotId(chat);
      progress.push({ kind: "chat", id: chat.id, botId, projectId: chat.projectId, title: chat.title, time: chat.time });
    } else if (chat.count > 0 && (!resume || chat.time > resume.time)) {
      resume = chat;
    }
  }
  progress.sort((a, b) => b.time - a.time);
  return { progress, resume };
}
