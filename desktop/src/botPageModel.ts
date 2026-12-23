// The bot page's plain logic: its Activity rows (work under way, upcoming flows, recent finished
// work) and the parts of Edit bot. Everything both apps share is in shared/botSpace.ts.
// No React or DOM, so test/bot-page-model.test.mjs reads it as it is. src/BotProfile.tsx draws it.

export type ActivityKind = "working" | "upcoming" | "done" | "failed";
export type ActivityRow = { id: string; kind: ActivityKind; title: string; sub: string; time: number; chatId?: string; routineId?: string };

type RunLike = { id: string; chatId: string; title: string; time: number; status: string; detail?: string };
type ChatLike = { id: string; botId: string; botIds?: string[]; title: string; schedules?: { id: string | number; name?: string; routine?: boolean; enabled?: boolean; nextAt?: number | null }[] };

/** What finished runs say they ended as, in a word for the row. */
const FAILED = new Set(["Failed", "Needs you", "Interrupted", "Stopped", "Timed out"]);

/**
 * The bot's Activity: its turns under way first (newest first), then flows that will run (soonest
 * first), then finished turns (newest first), `limit` rows at most in each of the last two. A turn
 * named after its chat doesn't say the name twice.
 */
export function activityRows(botId: string, chats: ChatLike[], runs: RunLike[], now = Date.now(), limit = 6): ActivityRow[] {
  const mine = new Map(chats.filter((c) => c.botId === botId || c.botIds?.includes(botId)).map((c) => [c.id, c]));
  const own = runs.filter((r) => mine.has(r.chatId));
  const elsewhere = (r: RunLike, title: string) => {
    const chat = mine.get(r.chatId)!.title;
    return chat === title ? "" : chat;
  };
  const working = own
    .filter((r) => r.status === "Working")
    .sort((a, b) => b.time - a.time)
    .map((r): ActivityRow => {
      const title = r.title || mine.get(r.chatId)!.title || "Chat";
      return { id: "w:" + r.id, kind: "working", title, sub: elsewhere(r, title), time: r.time, chatId: r.chatId };
    });
  const upcoming: ActivityRow[] = [];
  for (const chat of mine.values())
    for (const entry of chat.schedules ?? [])
      if (entry.routine && entry.enabled !== false && entry.nextAt != null && entry.nextAt >= now)
        upcoming.push({ id: "u:" + chat.id + ":" + entry.id, kind: "upcoming", title: entry.name || chat.title || "Flow", sub: "Flow", time: entry.nextAt, routineId: chat.id });
  upcoming.sort((a, b) => a.time - b.time);
  const done = own
    .filter((r) => r.status !== "Working")
    .sort((a, b) => b.time - a.time)
    .slice(0, limit)
    .map((r): ActivityRow => {
      const title = r.title || mine.get(r.chatId)!.title || "Chat";
      const failed = FAILED.has(r.status);
      return { id: "d:" + r.id, kind: failed ? "failed" : "done", title, sub: failed ? r.status : elsewhere(r, title) || "Done", time: r.time, chatId: r.chatId };
    });
  return [...working, ...upcoming.slice(0, limit), ...done];
}

/** A bot's own part of the workspace, by the same rule as its rows above: chats it leads and chats it is in. */
export function botPart<C extends { id: string; botId: string; botIds?: string[] }, R extends { chatId: string }, W extends { chatId: string; workerBotId?: string }, P extends { botId: string }>(
  state: { chats: C[]; runs: R[]; childWork?: W[]; panels: P[] }, botId: string,
) {
  const chats = state.chats.filter((c) => c.botId === botId || c.botIds?.includes(botId));
  const ids = new Set(chats.map((c) => c.id));
  return { chats, runs: state.runs.filter((r) => ids.has(r.chatId)), childWork: state.childWork?.filter((w) => ids.has(w.chatId) || w.workerBotId === botId), panels: state.panels.filter((p) => p.botId === botId) };
}

/** What is open on the bot's page. Each ask from outside (`n`) is a new spot, so a second link to the same part opens its own item. */
export const pageSpot = (at: { view?: string; n?: number }, detail?: string) => [at.view ?? "", detail ?? "", at.n ?? ""].join(":");

/** A row's time: "now", "5m ago" for what happened, "in 3h" or a date for what comes. */
export function activityWhen(time: number, now = Date.now()): string {
  const past = time <= now;
  const m = Math.round(Math.abs(now - time) / 60000);
  if (m < 1) return "now";
  const span = m < 60 ? m + "m" : m < 60 * 24 ? Math.round(m / 60) + "h" : "";
  if (span) return past ? span + " ago" : "in " + span;
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** What Edit bot can have open, one row deep (src/BotEdit.tsx). */
export type BotDetail =
  | "look" | "identity" | "personality" | "voice" | "instructions"
  | "model" | "memory" | "files" | "learning"
  | "apps" | "routines" | "proactive" | "tools"
  | "access" | "vault";

/** The detail an older Settings view name opens ("capabilities", "tools", "memory", "profile", "model"). */
export function detailForView(view: string | undefined): BotDetail | undefined {
  if (!view) return undefined;
  const map: Record<string, BotDetail> = { capabilities: "apps", tools: "tools", memory: "memory", profile: "instructions", model: "model" };
  return map[view];
}

/** "3 on", "1 skill", "No grants": a count with its word, singular or plural. */
export const counted = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
