// Pure logic for a channel's shared work (src/face/ChannelPage.tsx): what waits on the person.
// No DOM, React or extensionless relative runtime imports, so test/*.test.mjs runs it directly.
import type { State } from "./types";
import { effectiveAssignee } from "./shared/taskViews.ts";
import { inboxDecisions } from "./inboxQueue.ts";
import { decisionRef } from "./shared/inboxDecisions.ts";

export type AttentionItem = { id: string; kind: "thread" | "task"; title: string; subtitle: string; badge: string; tone: "warning" | "negative"; time: number; botId?: string; chatId?: string; taskId?: string; /** What a dismissal keeps (decisionRef). */ ref: string };

const BADGE: Record<string, string> = { request: "Needs you", review: "Review", blocked: "Blocked", assigned: "Assigned to you" };

/** Scope the same decisions as the sidebar to the project's current chats and tasks. */
export function projectAttention(state: State, projectId: string, decisions = inboxDecisions(state)): AttentionItem[] {
  const botName = (id?: string | null) => (id ? state.bots.find((b) => b.id === id)?.name : undefined);
  const chats = new Map(state.chats.filter((c) => c.projectId === projectId && !c.archived).map((c) => [c.id, c]));
  const items: AttentionItem[] = [];
  for (const row of decisions.values()) {
    const { request, task, time, summary } = row;
    const ref = decisionRef(row);
    if (request && !request.nodeJob) {
      const chat = chats.get(request.chatId);
      if (!chat) continue;
      items.push({ id: "req:" + request.id, kind: "thread", title: chat.projectChat ? "Channel chat" : chat.title || "Thread", subtitle: [botName(request.botId), request.title].filter(Boolean).join(" · "), badge: BADGE.request, tone: "warning", time, botId: request.botId, chatId: chat.id, ref });
    }
    if (!task || task.projectId !== projectId) continue;
    const actor = effectiveAssignee(task);
    const botId = actor?.kind === "bot" ? actor.id : undefined;
    const reason = task.status === "review" || task.status === "blocked" ? task.status : "assigned";
    items.push({ id: reason + ":" + task.id, kind: "task", title: task.title, subtitle: [botName(botId), summary].filter(Boolean).join(" · "), badge: BADGE[reason], tone: reason === "blocked" ? "negative" : "warning", time, botId, taskId: task.id, ref });
  }
  return items;
}
