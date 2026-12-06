// Pure helpers for the phone bot page: settings group definitions, activity rows, and counts.
// No React Native imports, so mobile/tests/bot-page-groups.test.ts runs it directly under tsx.
import type { ChatSchedule, ChatSummary, Panel, RunSummary } from "@/link/types";
import type { QuietLive } from "@/state/store";
import { ago, cadenceLabel, upcoming } from "@/state/time";

export type BotPageTab = "activity" | "settings";

export const BOT_PAGE_TABS: { value: BotPageTab; label: string }[] = [
  { value: "activity", label: "Activity" },
  { value: "settings", label: "Settings" },
];

export type BotSettingsGroupId = "brain" | "knowledge" | "actions" | "safety" | "advanced" | "manage";

export type BotSettingsGroupSpec = {
  id: BotSettingsGroupId;
  /** Visible section label. Null for the first group, which renders a Brain icon instead of text. */
  label: string | null;
  accessibilityLabel: string;
};

/** Ordered groups for the phone bot Settings segment. Never uses Knows, Does, or Rules. */
export const BOT_SETTINGS_GROUPS: readonly BotSettingsGroupSpec[] = [
  { id: "brain", label: null, accessibilityLabel: "Brain" },
  { id: "knowledge", label: "Knowledge", accessibilityLabel: "Knowledge" },
  { id: "actions", label: "Actions", accessibilityLabel: "Actions" },
  { id: "safety", label: "Safety", accessibilityLabel: "Safety" },
  { id: "advanced", label: "Advanced", accessibilityLabel: "Advanced" },
  { id: "manage", label: "Manage", accessibilityLabel: "Manage" },
] as const;

export type BotActivityKind = "active" | "completed" | "upcoming" | "chat";

export type BotActivityTopic = "active" | "work" | "error" | "schedule" | "chat";

export type BotActivityRow = {
  id: string;
  kind: BotActivityKind;
  topic: BotActivityTopic;
  title: string;
  subtitle: string;
  timestamp: string;
  /** Sort timestamp (ms). Active runs sort first, then newest completed/chat, then soonest upcoming. */
  time: number;
  chatId?: string;
  routineId?: string;
};

export type BotRoutineLike = {
  id: string;
  chat: Pick<ChatSummary, "id" | "botId" | "title">;
  entry: Pick<ChatSchedule, "name" | "cadence" | "enabled" | "nextAt">;
};

export type BotActivityInput = {
  botId: string;
  runs?: readonly RunSummary[];
  live?: Pick<QuietLive, "streams" | "intents" | "requests" | "speakers">;
  chats?: readonly ChatSummary[];
  routines?: readonly BotRoutineLike[];
  now?: number;
  limit?: number;
};

const isBotConversation = (chat: ChatSummary, botId: string) =>
  chat.botId === botId && !chat.botIds && !chat.archived && !chat.panelId && !chat.schedules?.some((schedule) => schedule.routine);

const isBotChat = (chat: ChatSummary, botId: string) => chat.botId === botId || !!chat.botIds?.includes(botId);

function runSubtitle(run: RunSummary): string {
  if (run.summary?.trim()) return run.summary.trim();
  if (run.detail?.trim()) return run.detail.trim();
  if (run.status === "Working") return "Working now";
  if (run.status === "Needs you") return "Needs your attention";
  if (run.status === "Stopped") return "Stopped";
  if (run.status === "Interrupted") return "Interrupted";
  return run.trigger === "scheduled" ? "Scheduled run completed" : "Completed";
}

function runTopic(run: RunSummary): BotActivityTopic {
  if (run.status === "Working") return "active";
  if (run.status === "Needs you" || run.status === "Stopped" || run.status === "Interrupted") return "error";
  if (run.trigger === "scheduled") return "schedule";
  return "work";
}

/**
 * Builds the scannable Activity rows for one bot:
 * 1. Active runs and live sessions (newest first)
 * 2. Recent completed runs and recent conversations (newest first, deduped by chat when a run already represents it)
 * 3. Upcoming scheduled routines (soonest first)
 */
export function buildBotActivity({
  botId,
  runs = [],
  live,
  chats = [],
  routines = [],
  now = Date.now(),
  limit = 20,
}: BotActivityInput): { active: BotActivityRow[]; recent: BotActivityRow[]; upcoming: BotActivityRow[]; all: BotActivityRow[] } {
  const chatById = new Map<string, ChatSummary>();
  for (const chat of chats) chatById.set(chat.id, chat);

  const botRuns = runs.filter((run) => {
    const chat = chatById.get(run.chatId);
    return chat ? isBotChat(chat, botId) : false;
  });

  const activeRows: BotActivityRow[] = [];
  const activeChatIds = new Set<string>();

  // Active runs from the runs feed.
  const workingRuns = botRuns.filter((run) => run.status === "Working").sort((a, b) => b.time - a.time);
  for (const run of workingRuns) {
    activeChatIds.add(run.chatId);
    const chat = chatById.get(run.chatId);
    const intent = live?.intents?.[run.chatId]?.trim();
    activeRows.push({
      id: "run:" + run.id,
      kind: "active",
      topic: "active",
      title: run.title || chat?.title || "Active run",
      subtitle: intent || runSubtitle(run),
      timestamp: ago(run.time, now) || "now",
      time: run.time,
      chatId: run.chatId,
    });
  }

  // Live streams or pending requests not already represented by a working run.
  if (live) {
    for (const request of live.requests) {
      if (request.botId !== botId || activeChatIds.has(request.chatId)) continue;
      activeChatIds.add(request.chatId);
      const chat = chatById.get(request.chatId);
      activeRows.push({
        id: "req:" + request.id,
        kind: "active",
        topic: "error",
        title: chat?.title || "Needs you",
        subtitle: request.title || "Waiting for your answer",
        timestamp: ago(chat?.time ?? now, now) || "now",
        time: chat?.time ?? now,
        chatId: request.chatId,
      });
    }
    for (const chatId of Object.keys(live.streams)) {
      if (activeChatIds.has(chatId)) continue;
      const chat = chatById.get(chatId);
      if (!chat || !isBotChat(chat, botId)) continue;
      if (chat.botIds && live.speakers[chatId] && live.speakers[chatId] !== botId) continue;
      activeChatIds.add(chatId);
      const intent = live.intents[chatId]?.trim();
      activeRows.push({
        id: "live:" + chatId,
        kind: "active",
        topic: "active",
        title: chat.title || "Working",
        subtitle: live.streams[chatId] ? "Replying now" : intent || "Working now",
        timestamp: ago(chat.time || now, now) || "now",
        time: chat.time || now,
        chatId,
      });
    }
  }
  activeRows.sort((a, b) => b.time - a.time);

  // Completed runs (non-working), newest first.
  const completedRuns = botRuns.filter((run) => run.status !== "Working").sort((a, b) => (b.finished ?? b.time) - (a.finished ?? a.time));
  const recentRows: BotActivityRow[] = [];
  const seenRecentChats = new Set<string>(activeChatIds);

  for (const run of completedRuns) {
    const when = run.finished ?? run.time;
    const chat = chatById.get(run.chatId);
    seenRecentChats.add(run.chatId);
    recentRows.push({
      id: "run:" + run.id,
      kind: "completed",
      topic: runTopic(run),
      title: run.title || chat?.title || "Run",
      subtitle: runSubtitle(run),
      timestamp: ago(when, now),
      time: when,
      chatId: run.chatId,
    });
  }

  // Recent conversations for this bot not already covered above.
  const recentChats = chats
    .filter((chat) => isBotConversation(chat, botId) && !seenRecentChats.has(chat.id))
    .sort((a, b) => b.time - a.time)
    .slice(0, 6);

  for (const chat of recentChats) {
    const preview = chat.last?.text?.replace(/\s+/g, " ").trim();
    recentRows.push({
      id: "chat:" + chat.id,
      kind: "chat",
      topic: "chat",
      title: chat.title || "New chat",
      subtitle: preview || (chat.count > 0 ? chat.count + (chat.count === 1 ? " message" : " messages") : "Conversation"),
      timestamp: ago(chat.time, now),
      time: chat.time,
      chatId: chat.id,
    });
  }

  recentRows.sort((a, b) => b.time - a.time);
  const trimmedRecent = recentRows.slice(0, limit);

  // Upcoming scheduled routines for this bot, soonest first.
  const upcomingRows: BotActivityRow[] = routines
    .filter((routine) => routine.chat.botId === botId && routine.entry.enabled !== false && typeof routine.entry.nextAt === "number")
    .sort((a, b) => (a.entry.nextAt as number) - (b.entry.nextAt as number))
    .map((routine) => {
      const nextAt = routine.entry.nextAt as number;
      return {
        id: "routine:" + routine.id,
        kind: "upcoming" as const,
        topic: "schedule" as const,
        title: routine.entry.name || routine.chat.title || "Routine",
        subtitle: cadenceLabel(routine.entry.cadence),
        timestamp: upcoming(nextAt, now),
        time: nextAt,
        routineId: routine.id,
        chatId: routine.chat.id,
      };
    });

  return {
    active: activeRows,
    recent: trimmedRecent,
    upcoming: upcomingRows,
    all: [...activeRows, ...trimmedRecent, ...upcomingRows],
  };
}

/** Count of non-hidden Today panels owned by a bot. */
export function botPanelCount(panels: readonly Pick<Panel, "botId" | "hidden">[] | undefined, botId: string): number {
  if (!panels) return 0;
  let count = 0;
  for (const panel of panels) {
    if (panel.botId === botId && !panel.hidden) count++;
  }
  return count;
}
