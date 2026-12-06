// A project's Coordinator on screen ("project-coordinator-v1", desktop/coordinator.mjs): the words and tones of a
// result card in the project chat, the Threads rail's filters, and the coordinator setting's summary. Plain logic
// shared by the computer's window and the phone (mobile/src/features/projects/coordinator.ts re-exports it).

export type CoordinatorSetting = { botId: string; model?: { model: string; provider?: string; source?: string }; thinking?: "low" | "medium" | "high" | "xhigh" };
export type ProjectBrief = { text: string; updatedAt?: number; updatedBy?: string };
export type ProjectCard = {
  kind: "thread" | "task" | "epic";
  state: "started" | "finished" | "failed" | "stopped" | "done" | "review" | "blocked";
  title: string;
  chatId?: string;
  taskId?: string;
  botId?: string;
  branch?: string;
  where?: "worktree" | "checkout" | "chat";
  summary?: string;
  by?: "coordinator" | "person" | "pipeline";
  at?: number;
  /** A task card's pipeline stage, and whether its gate waits on a person ("task-pipelines-v1"). */
  stage?: string;
  needsYou?: boolean;
};
export type CardTone = "positive" | "warning" | "negative" | "accent" | "neutral";

/** A card's state as a short badge, and its tone (Botkins catalog Badge tones). */
export function cardBadge(card: Pick<ProjectCard, "kind" | "state"> & { needsYou?: boolean }): { label: string; tone: CardTone } {
  // A pipeline gate that waits on a person ("task-pipelines-v1").
  if (card.state === "review" && card.needsYou) return { label: "Needs you", tone: "warning" };
  switch (card.state) {
    case "started":
      return { label: "Started", tone: "accent" };
    case "finished":
      return { label: "Finished", tone: "positive" };
    case "done":
      return { label: "Done", tone: "positive" };
    case "review":
      return { label: "Ready for review", tone: "warning" };
    case "blocked":
      return { label: "Blocked", tone: "negative" };
    case "failed":
      return { label: "Failed", tone: "negative" };
    default:
      return { label: "Stopped", tone: "neutral" };
  }
}

/** The card's caption line: what it is, who did it, and where. */
export function cardCaption(card: ProjectCard, botName: (id: string) => string | undefined): string {
  const kind = card.kind === "thread" ? (card.where === "worktree" ? "Worktree thread" : card.where === "checkout" ? "Thread in your checkout" : "Thread") : card.kind === "epic" ? "Epic" : "Task";
  const who = card.botId ? botName(card.botId) : undefined;
  return [kind, who, card.stage ? "at " + card.stage : undefined, card.by === "coordinator" ? "started by the coordinator" : card.by === "pipeline" ? "started by its pipeline" : undefined].filter(Boolean).join(" · ");
}

/** What opening the card leads to: its thread's chat, or its task. */
export function cardTarget(card: ProjectCard): { chatId: string } | { taskId: string } | null {
  if (card.kind === "thread" && card.chatId) return { chatId: card.chatId };
  if (card.taskId) return { taskId: card.taskId };
  if (card.chatId) return { chatId: card.chatId };
  return null;
}

export type ThreadFilter = "all" | "mine" | "coordinator" | "tasks";
export const THREAD_FILTERS: { id: ThreadFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "mine", label: "Mine" },
  { id: "coordinator", label: "Coordinator" },
  { id: "tasks", label: "Tasks" },
];

type ThreadChat = { id: string; job?: unknown; thread?: { by?: string } };
/**
 * Whether a thread shows under a filter. Mine: what the person started (a chat, a job, a thread they asked for);
 * Coordinator: what the coordinator started; Tasks: the chats of the project's tasks and epics.
 */
export function threadMatches(chat: ThreadChat, filter: ThreadFilter, taskChatIds: ReadonlySet<string>): boolean {
  if (filter === "all") return true;
  const task = taskChatIds.has(chat.id);
  if (filter === "tasks") return task;
  if (filter === "coordinator") return chat.thread?.by === "coordinator";
  return !task && chat.thread?.by !== "coordinator";
}

/** The chats of a project's tasks and epics (their work chats and orchestration chats). */
export function taskChatIds(tasks: readonly { projectId?: string | null; chatId?: string; orchestrationChatId?: string; status?: string }[], projectId: string): Set<string> {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (task.projectId !== projectId || task.status === "archived") continue;
    if (task.chatId) ids.add(task.chatId);
    if (task.orchestrationChatId) ids.add(task.orchestrationChatId);
  }
  return ids;
}

const THINKING: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };
export const THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export const thinkingLabel = (level: string | undefined) => (level ? THINKING[level] ?? level : "Default");

/** One line that says who coordinates a project, on which model and thinking. */
export function coordinatorSummary(setting: CoordinatorSetting | undefined | null, botName: (id: string) => string | undefined, modelName?: (model: string) => string): string {
  if (!setting) return "No coordinator. You pick the agent for each message.";
  const name = botName(setting.botId) ?? "A removed bot";
  const parts = [name];
  if (setting.model) parts.push(modelName ? modelName(setting.model.model) : setting.model.model);
  if (setting.thinking) parts.push(thinkingLabel(setting.thinking) + " thinking");
  return parts.join(" · ");
}

/** The agent a project chat's next message goes to: the person's pick, else the coordinator, else the last agent, else its first bot. */
export function nextAgent<B extends { id: string }>(chat: { botId: string; lastAgent?: string }, agents: readonly B[], picked?: string, coordinatorId?: string): B | undefined {
  return [picked, coordinatorId, chat.lastAgent, chat.botId].map((id) => (id ? agents.find((bot) => bot.id === id) : undefined)).find(Boolean) ?? agents[0];
}

/** "Updated 5 min ago by Pip": who changed the Brief last. */
export function briefByline(brief: ProjectBrief | undefined, who: (id: string) => string | undefined, now = Date.now()): string {
  if (!brief?.updatedAt) return "";
  const minutes = Math.max(0, Math.round((now - brief.updatedAt) / 60000));
  const when = minutes < 1 ? "just now" : minutes < 60 ? minutes + " min ago" : minutes < 60 * 24 ? Math.round(minutes / 60) + " h ago" : Math.round(minutes / (60 * 24)) + " d ago";
  const by = !brief.updatedBy || brief.updatedBy === "person" ? "you" : who(brief.updatedBy) ?? "a team member";
  return "Updated " + when + " by " + by;
}
