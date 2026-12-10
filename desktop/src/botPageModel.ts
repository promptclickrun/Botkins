// The bot page's plain logic: its Activity rows (work under way, upcoming routines, recent finished
// work) and its Settings groups, in the owner's words (Brain, Knowledge, Actions, Safety, Advanced).
// No React or DOM, so test/bot-page-model.test.mjs reads it as it is. src/BotProfile.tsx draws it.

export type ActivityKind = "working" | "upcoming" | "done" | "failed";
export type ActivityRow = { id: string; kind: ActivityKind; title: string; sub: string; time: number; chatId?: string; routineId?: string };

type RunLike = { id: string; chatId: string; title: string; time: number; status: string; detail?: string };
type ChatLike = { id: string; botId: string; botIds?: string[]; title: string; schedules?: { id: string | number; name?: string; routine?: boolean; enabled?: boolean; nextAt?: number | null }[] };

/** What finished runs say they ended as, in a word for the row. */
const FAILED = new Set(["Failed", "Needs you", "Interrupted", "Stopped", "Timed out"]);

/**
 * The bot's Activity: its turns under way first (newest first), then routines that will run (soonest
 * first), then finished turns (newest first), `limit` rows at most in each of the last two.
 */
export function activityRows(botId: string, chats: ChatLike[], runs: RunLike[], now = Date.now(), limit = 6): ActivityRow[] {
  const mine = new Map(chats.filter((c) => c.botId === botId || c.botIds?.includes(botId)).map((c) => [c.id, c]));
  const own = runs.filter((r) => mine.has(r.chatId));
  const working = own
    .filter((r) => r.status === "Working")
    .sort((a, b) => b.time - a.time)
    .map((r): ActivityRow => ({ id: "w:" + r.id, kind: "working", title: r.title || mine.get(r.chatId)!.title || "Working", sub: mine.get(r.chatId)!.title || "Chat", time: r.time, chatId: r.chatId }));
  const upcoming: ActivityRow[] = [];
  for (const chat of mine.values())
    for (const entry of chat.schedules ?? [])
      if (entry.routine && entry.enabled !== false && entry.nextAt != null && entry.nextAt >= now)
        upcoming.push({ id: "u:" + chat.id + ":" + entry.id, kind: "upcoming", title: entry.name || chat.title || "Routine", sub: "Routine", time: entry.nextAt, routineId: chat.id });
  upcoming.sort((a, b) => a.time - b.time);
  const done = own
    .filter((r) => r.status !== "Working")
    .sort((a, b) => b.time - a.time)
    .slice(0, limit)
    .map((r): ActivityRow => ({
      id: "d:" + r.id,
      kind: FAILED.has(r.status) ? "failed" : "done",
      title: r.title || mine.get(r.chatId)!.title || "Chat",
      sub: FAILED.has(r.status) ? r.status : mine.get(r.chatId)!.title || "Done",
      time: r.time,
      chatId: r.chatId,
    }));
  return [...working, ...upcoming.slice(0, limit), ...done];
}

/** A row's time: "now", "5m ago" for what happened, "in 3h" or a date for what comes. */
export function activityWhen(time: number, now = Date.now()): string {
  const past = time <= now;
  const m = Math.round(Math.abs(now - time) / 60000);
  if (m < 1) return "now";
  const span = m < 60 ? m + "m" : m < 60 * 24 ? Math.round(m / 60) + "h" : "";
  if (span) return past ? span + " ago" : "in " + span;
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The bot page's Settings groups, in order. The first is drawn with a Brain icon, not a word. */
export const BOT_GROUPS = ["Brain", "Knowledge", "Actions", "Safety", "Advanced"] as const;
export type BotGroup = (typeof BOT_GROUPS)[number];

/** Each detail one click deeper, and the group its row sits in. */
export const BOT_DETAILS = {
  model: "Brain",
  voice: "Brain",
  look: "Brain",
  vault: "Brain",
  instructions: "Knowledge",
  memory: "Knowledge",
  files: "Knowledge",
  apps: "Actions",
  routines: "Actions",
  proactive: "Actions",
  access: "Safety",
  tools: "Advanced",
  learning: "Advanced",
} as const satisfies Record<string, BotGroup>;
export type BotDetail = keyof typeof BOT_DETAILS;

/** The detail an older Settings view name opens ("capabilities", "tools", "memory", "profile", "model"). */
export function detailForView(view: string | undefined): BotDetail | undefined {
  if (!view) return undefined;
  const map: Record<string, BotDetail> = { capabilities: "apps", tools: "tools", memory: "memory", profile: "instructions", model: "model" };
  return map[view];
}

/** "3 on", "1 skill", "No grants": a count with its word, singular or plural. */
export const counted = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
