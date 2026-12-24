// The command palette's plain logic (⌘K / Ctrl+K): what a query finds among bots, threads, messages,
// projects, routines, places and Settings, in that order, and the "@bot prompt" quick thread.
// Platform-neutral, kept here so the phone's search can share it. test/command-palette.test.mjs runs it.

export type PaletteKind = "bot" | "thread" | "message" | "project" | "routine" | "place" | "setting";

export type PaletteItem = {
  /** Unique in one list. */
  key: string;
  kind: PaletteKind;
  title: string;
  /** The heading it goes under, where that isn't its kind's (KIND_TITLES). */
  group?: string;
  /** One short line under the title: where it is, or the words around a match. */
  detail?: string;
  /** What opening it needs: a bot, chat, project or place id, a Settings tab name. */
  target: string;
  /** A message's place in its chat. */
  messageIndex?: number;
};

export type PaletteSource = {
  bots: { id: string; name: string; role?: string; hidden?: boolean }[];
  chats: { id: string; title: string; botId?: string; archived?: boolean; time: number; routine?: boolean; /** A bot's Main chat, which goes by the bot's name. */ main?: boolean; from?: number; messages?: { role: string; text: string }[] }[];
  projects?: { id: string; name: string }[];
  places: { id: string; title: string }[];
  /** What a person can start from here, such as a new chat. Opens like a place. */
  start?: { id: string; title: string }[];
  settings: { tab: string; title: string; words?: string }[];
};

export const KIND_TITLES: Record<PaletteKind, string> = {
  bot: "Bots",
  thread: "Threads",
  message: "Messages",
  project: "Channels",
  routine: "Flows",
  place: "Go to",
  setting: "Settings",
};

/** How many of each kind a query shows, so one kind never pushes out the rest. */
const LIMIT: Record<PaletteKind, number> = { bot: 5, thread: 6, message: 6, project: 4, routine: 4, place: 6, setting: 5 };
/** The messages searched per chat, newest first, so a long history doesn't slow each keystroke. */
const MESSAGES_PER_CHAT = 200;

const norm = (text: string) => text.toLocaleLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");

/** 3 when `text` starts with the query, 2 when a word in it does, 1 when it holds it anywhere, 0 when not. */
export function matchScore(text: string, query: string): number {
  const hay = norm(text);
  const needle = norm(query.trim());
  if (!needle) return 0;
  if (hay.startsWith(needle)) return 3;
  const at = hay.indexOf(needle);
  if (at < 0) return 0;
  return /[\s\-_/.·:(]/.test(hay[at - 1] ?? "") ? 2 : 1;
}

/** The words around a match, about `width` characters, with an ellipsis where text was cut. */
export function snippet(text: string, query: string, width = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = norm(flat).indexOf(norm(query.trim()));
  if (at < 0 || flat.length <= width) return flat.slice(0, width);
  const start = Math.max(0, at - Math.floor((width - query.length) / 3));
  const end = Math.min(flat.length, start + width);
  return (start > 0 ? "…" : "") + flat.slice(start, end).trim() + (end < flat.length ? "…" : "");
}

/**
 * A quick thread typed as "@name prompt": the bot whose name starts with `name` (an exact name wins),
 * and the prompt. Undefined while there is no prompt yet or no such bot, so the list keeps searching.
 */
export function quickThread(query: string, bots: PaletteSource["bots"], canStart = true): { botId: string; botName: string; prompt: string } | undefined {
  if (!canStart) return undefined;
  const m = /^@(\S+)\s+([\s\S]*\S)\s*$/.exec(query.trimStart());
  if (!m) return undefined;
  const name = norm(m[1]!);
  const shown = bots.filter((bot) => !bot.hidden);
  const bot = shown.find((b) => norm(b.name) === name) ?? shown.find((b) => norm(b.name).replace(/\s+/g, "").startsWith(name));
  return bot && { botId: bot.id, botName: bot.name, prompt: m[2]! };
}

/** Bots offered while "@name" is still being typed, before the prompt. */
export function mentionBots(query: string, bots: PaletteSource["bots"]): PaletteItem[] {
  const m = /^@(\S*)$/.exec(query.trimStart());
  if (!m) return [];
  const name = norm(m[1]!);
  return bots
    .filter((bot) => !bot.hidden && norm(bot.name).replace(/\s+/g, "").startsWith(name))
    .slice(0, LIMIT.bot)
    .map((bot) => ({ key: "bot:" + bot.id, kind: "bot", title: "@" + bot.name, detail: bot.role || undefined, group: "Ask a bot", target: bot.id }));
}

const ranked = <T>(list: T[], score: (item: T) => number, limit: number): T[] =>
  list
    .map((item, at) => ({ item, at, s: score(item) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.at - b.at)
    .slice(0, limit)
    .map((x) => x.item);

/**
 * What a query finds, in the palette's order. An empty query offers the latest threads, what can be
 * started, then the places. A query that starts with "@" offers bots for a quick thread instead, when `canStart`.
 */
export function paletteResults(query: string, source: PaletteSource, canStart = true, hits?: ReadonlyMap<string, { index: number; text: string }>): PaletteItem[] {
  const q = query.trim();
  const botName = new Map(source.bots.map((bot) => [bot.id, bot.name]));
  const live = source.chats.filter((chat) => !chat.archived).sort((a, b) => b.time - a.time);
  const thread = (chat: PaletteSource["chats"][number]): PaletteItem => {
    const bot = chat.botId ? botName.get(chat.botId) : undefined;
    return {
      key: "thread:" + chat.id,
      kind: chat.routine ? "routine" : "thread",
      ...(chat.main && bot ? { title: bot, detail: "Main chat" } : { title: chat.title || "New chat", detail: bot }),
      target: chat.id,
    };
  };
  const place = (kept: { id: string; title: string }, group?: string): PaletteItem => ({ key: "place:" + kept.id, kind: "place", title: kept.title, target: kept.id, ...(group && { group }) });
  const started = source.start ?? [];
  if (!q) {
    return [
      ...live.filter((chat) => !chat.routine).slice(0, LIMIT.thread).map(thread),
      ...started.map((action) => place(action, "Start")),
      ...source.places.map((kept) => place(kept)),
    ];
  }
  // "@" starts a thread; a person who may not chat searches the bots by name instead.
  if (q.startsWith("@")) return canStart ? mentionBots(q, source.bots) : paletteResults(q.slice(1), source, false);

  const bots = ranked(source.bots.filter((bot) => !bot.hidden), (bot) => Math.max(matchScore(bot.name, q), matchScore(bot.role ?? "", q) && 1), LIMIT.bot).map(
    (bot): PaletteItem => ({ key: "bot:" + bot.id, kind: "bot", title: bot.name, detail: bot.role || undefined, target: bot.id }),
  );
  const threads = ranked(live.filter((chat) => !chat.routine), (chat) => matchScore(chat.title, q), LIMIT.thread).map(thread);
  const routines = ranked(live.filter((chat) => chat.routine), (chat) => matchScore(chat.title, q), LIMIT.routine).map(thread);
  const projects = ranked(source.projects ?? [], (project) => matchScore(project.name, q), LIMIT.project).map(
    (project): PaletteItem => ({ key: "project:" + project.id, kind: "project", title: project.name, target: project.id }),
  );
  const actions = ranked(started, (action) => matchScore(action.title, q), LIMIT.place).map((action) => place(action, "Start"));
  const places = ranked(source.places, (kept) => matchScore(kept.title, q), LIMIT.place).map((kept) => place(kept));
  const settings = ranked(source.settings, (s) => Math.max(matchScore(s.title, q), matchScore(s.words ?? "", q) && 1), LIMIT.setting).map(
    (s): PaletteItem => ({ key: "setting:" + s.tab, kind: "setting", title: s.title, target: s.tab }),
  );
  // Messages: newest chats first, newest messages first in each; only queries of two or more characters.
  const messages: PaletteItem[] = [];
  if (q.length >= 2) {
    const needle = norm(q);
    for (const chat of live) {
      const hit = hits?.get(chat.id);
      const list = hit ? [{ role: "user", text: hit.text }] : chat.messages ?? [];
      for (let i = list.length - 1; i >= Math.max(0, list.length - MESSAGES_PER_CHAT) && messages.length < LIMIT.message; i--) {
        const message = list[i]!;
        if (message.role === "command" || !message.text || !norm(message.text).includes(needle)) continue;
        const at = hit?.index ?? (chat.from ?? 0) + i;
        messages.push({ key: "message:" + chat.id + ":" + at, kind: "message", title: snippet(message.text, q), detail: chat.title || "New chat", target: chat.id, messageIndex: at });
        break; // One match per chat keeps the list varied.
      }
      if (messages.length >= LIMIT.message) break;
    }
  }
  return [...bots, ...threads, ...messages, ...projects, ...routines, ...actions, ...places, ...settings];
}
