// Pure logic for a channel's shared work (src/face/ChannelPage.tsx): grouped threads and what waits on the person.
// No DOM, React or extensionless relative runtime imports, so test/*.test.mjs runs it directly.
import type { BotTask, Chat, State } from "./types";
import { taskChatIds, threadMatches, type CardTone, type ThreadFilter } from "./shared/projectCoordinator.ts";
import { effectiveAssignee } from "./shared/taskViews.ts";
import { inboxDecisions } from "./inboxQueue.ts";

export type ThreadStatus = "needs-you" | "working" | null;
export type ThreadChip = { label: string; tone: CardTone } | null;
export type ProjectThread = { chat: Chat; subtitle: string; status: ThreadStatus; chip: ThreadChip; branch?: string; byCoordinator: boolean };
export type ThreadGroup = { key: "needs-you" | "working" | "recent"; title: string; threads: ProjectThread[] };
export const RECENT_THREADS = 30;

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

export type AttentionItem = { id: string; kind: "thread" | "task"; title: string; subtitle: string; badge: string; tone: "warning" | "negative"; time: number; botId?: string; chatId?: string; taskId?: string };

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

/** Scope the same decisions as the sidebar to the project's current chats and tasks. */
export function projectAttention(state: State, projectId: string, decisions = inboxDecisions(state)): AttentionItem[] {
  const botName = (id?: string | null) => (id ? state.bots.find((b) => b.id === id)?.name : undefined);
  const chats = new Map(state.chats.filter((c) => c.projectId === projectId && !c.archived).map((c) => [c.id, c]));
  const items: AttentionItem[] = [];
  for (const { request, task, time, summary } of decisions.values()) {
    if (request && !request.nodeJob) {
      const chat = chats.get(request.chatId);
      if (!chat) continue;
      items.push({ id: "req:" + request.id, kind: "thread", title: chat.projectChat ? "Channel chat" : chat.title || "Thread", subtitle: [botName(request.botId), request.title].filter(Boolean).join(" · "), badge: BADGE.request, tone: "warning", time, botId: request.botId, chatId: chat.id });
    }
    if (!task || task.projectId !== projectId) continue;
    const actor = effectiveAssignee(task);
    const botId = actor?.kind === "bot" ? actor.id : undefined;
    const reason = task.status === "review" || task.status === "blocked" ? task.status : "assigned";
    items.push({ id: reason + ":" + task.id, kind: "task", title: task.title, subtitle: [botName(botId), summary].filter(Boolean).join(" · "), badge: BADGE[reason], tone: reason === "blocked" ? "negative" : "warning", time, botId, taskId: task.id });
  }
  return items;
}
