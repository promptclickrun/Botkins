import { runningChatIds } from "@/features/chat/sections";
import type { AgentRequest, BotTask, ChatSummary, Parts, WorkflowRun } from "@/link/types";
import type { PhoneParts, QuietLive } from "@/state/store";
import { fingerprint } from "@/state/fingerprint";
import { can, canArrangeBots } from "@/state/team";
import { parseScopedId, scopeId } from "@/state/unified";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { memberCanAccessTask } from "../../../link-host/task-roles.mjs";
import { type Decision, canAnswer, currentRequest, decisionAccess, decisionItems, decisionRef, isOptionalCard } from "../../../../desktop/src/shared/inboxDecisions";
import { inboxDay } from "../../../../desktop/src/shared/inboxUpdates";

export function workAccess(parts: Partial<Pick<Parts, "meta" | "team">>, live: boolean) {
  const you = parts.meta?.you;
  const me = parts.team && "me" in parts.team ? parts.team.me : undefined;
  const member = you?.kind === "member" || !!me;
  const personId = you?.kind === "member" ? you.memberId : me?.memberId;
  const resolved = !member || !!me && !!personId && (!me.memberId || me.memberId === personId) && you?.kind !== "owner";
  return {
    ...decisionAccess(parts.meta?.serverId, live && resolved, member ? { memberId: personId ?? "", perms: me?.role.perms ?? {} } : undefined),
    main: !!parts.meta?.capabilities?.includes("main-chat-v1"),
    view: can(parts, "agents", "view"),
    arrangeBots: canArrangeBots(parts),
    manageBots: can(parts, "agents", "manage"),
    createBots: can(parts, "agents", "create"),
    deleteBots: can(parts, "agents", "delete"),
    viewChats: can(parts, "chats", "view"),
    manageChats: can(parts, "chats", "manage"),
    deleteChats: can(parts, "chats", "delete"),
    exportChats: can(parts, "chats", "export"),
    capabilities: parts.meta?.capabilities,
    createChat: resolved && can(parts, "chats", "create"),
    projects: can(parts, "projects", "view"),
  };
}

export type AccessFor = (id: string) => ReturnType<typeof workAccess> | undefined;
type WaitingParts = Partial<Pick<PhoneParts, "meta" | "team" | "tasks" | "workflowRuns" | "chats">> & { live?: Pick<QuietLive, "requests"> };
export type Waiting = Decision<AgentRequest, BotTask, WorkflowRun, ChatSummary>;

export function decisionFingerprint(item: Parameters<typeof decisionRef>[0]) {
  return fingerprint(decisionRef(item));
}

/** The badge and both lists count the same decisions. In unified view, use the item's own computer. */
export function waitingItems(parts: WaitingParts, accessFor?: AccessFor, now = Date.now(), hidden?: ReadonlySet<string>): Waiting[] {
  const local = workAccess(parts, true);
  const access = accessFor ?? (() => local);
  return decisionItems({ requests: parts.live?.requests, tasks: parts.tasks, workflowRuns: parts.workflowRuns, chats: parts.chats }, access, now)
    .filter(item => !("action" in item && isOptionalCard(item.action)) && (!hidden?.size || !hidden.has(decisionFingerprint(item))));
}

type Thread = Pick<ChatSummary, "id" | "title" | "time" | "projectId"> & { kind: "chat" | "task"; botId?: string | null };
type ThreadParts = Pick<PhoneParts, "chats"> & { tasks?: BotTask[]; live?: Partial<Pick<QuietLive, "active" | "streams" | "speakers" | "requests">> };

// Unlike chat.botId, lastAgent and threadChatId arrive as local IDs in a unified list.
export const chatBotId = (chat: ChatSummary) => chat.lastAgent ? scopeId(parseScopedId(chat.id)?.hostId ?? "", chat.lastAgent) : chat.botId;

export function waitingChatIds(requests: QuietLive["requests"] | undefined, access: AccessFor, today: ReturnType<typeof inboxDay>) {
  const waiting = new Set<string>();
  for (const request of requests ?? []) {
    if (!request.nodeJob && currentRequest(request, today) && canAnswer(request, access(request.id))) waiting.add(request.chatId);
  }
  return waiting;
}

/** A task and the turn doing it are one row. A question takes precedence over either. */
export function briefThreads({ chats, tasks, live }: ThreadParts, access: AccessFor, now = Date.now()) {
  const waiting = waitingChatIds(live?.requests, access, inboxDay(now));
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
