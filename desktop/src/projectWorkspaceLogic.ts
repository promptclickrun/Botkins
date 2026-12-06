// Pure logic for a project's workspace ("project-chat-v1", src/ProjectWorkspace.tsx): its threads grouped by
// what they need, and its board's counts. No DOM, React or relative runtime imports, so test/*.test.mjs runs it.
import type { BotTask, Chat, State } from "./types";
import { taskChatIds, threadMatches, type ThreadFilter } from "./shared/projectCoordinator.ts";

export type ThreadStatus = "needs-you" | "working" | null;
/** A thread's chip beside its status: how its work ended or where it stands. */
export type ThreadChip = { label: string; tone: "positive" | "warning" | "negative" | "accent" | "neutral" } | null;
export type ProjectThread = { chat: Chat; subtitle: string; status: ThreadStatus; chip: ThreadChip; branch?: string; byCoordinator: boolean };
export type ThreadGroup = { key: "needs-you" | "working" | "recent"; title: string; threads: ProjectThread[] };

/** How many of a project's other threads are listed under Recent. */
export const RECENT_THREADS = 30;

/**
 * A project's own chat, and its other chats (its threads) grouped as Needs you, Working and Recent, newest
 * first. Archived chats are left out.
 */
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
  const status = (id: string): ThreadStatus =>
    state.requests?.some((r) => r.chatId === id) ? "needs-you" : state.streams?.[id] !== undefined ? "working" : null;
  const name = (id: string) => state.bots.find((b) => b.id === id)?.name ?? "Removed bot";
  const subtitle = (chat: Chat) => {
    const who = (chat.botIds?.length ?? 0) > 1 ? chat.botIds!.length + " agents" : name(chat.botId);
    if (chat.job && !chat.job.branch) return who + " · " + (chat.job.where === "checkout" ? "your checkout" : "worktree");
    return who;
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

/** A thread's chip for what its work came to: a job's setup or bring-in, else nothing (its status says the rest). */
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

/** A project's tasks counted by lane, the lanes that need someone first; epics and archived tasks are left out. */
export function taskCounts(tasks: BotTask[], projectId: string): { total: number; lanes: [string, number][] } {
  const mine = tasks.filter((t) => t.projectId === projectId && t.kind !== "epic" && t.status !== "archived");
  const lanes = LANES.map(([status, label]) => [label, mine.filter((t) => t.status === status).length] as [string, number]).filter(([, n]) => n > 0);
  return { total: mine.length, lanes };
}
