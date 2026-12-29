import { isBotThread, type ThreadLike } from "./botSpace.ts";
import type { ChannelView } from "./channel";

export type BotFilter = "All bots" | "Pinned" | "Needs you";
type ListedBot = { id: string; pinned?: boolean; hidden?: boolean };

// Keep the person's order inside each group. The primary can come from a different
// computer than the first bot in that order. An explicit null means no primary.
export function sidebarGroups<T extends ListedBot>(roster: readonly T[], filter: BotFilter, waiting: (id: string) => number, primary: string | null = roster.find(bot => !bot.hidden)?.id ?? null) {
  const visible = roster.filter(bot => !bot.hidden);
  if (filter === "Needs you") return [{ name: filter, bots: visible.filter(bot => waiting(bot.id) > 0) }];
  const first = visible.find(bot => bot.id === primary);
  const pinned = visible.filter(bot => bot !== first && bot.pinned);
  if (first) pinned.unshift(first);
  const groups = [{ name: "Pinned", bots: pinned }];
  if (filter === "Pinned") return groups;
  groups.push({ name: "Bots", bots: visible.filter(bot => bot !== first && !bot.pinned) });
  return groups.filter(group => group.bots.length);
}

const AGE_LIMIT = 30 * 24 * 60 * 60 * 1000;
const THREAD_LIMIT = 10;

/** One pass over summaries. A group thread belongs under each visible participant.
 * A pinned thread keeps its pin but competes on activity time like every other thread. */
export function recentBotThreads<C extends ThreadLike & { hostDispatch?: boolean }>(
  chats: readonly C[], bots: readonly ListedBot[], isRoutine?: (chat: C) => boolean, now = Date.now(),
) {
  const byBot = new Map<string, C[]>();
  const visible = new Set(bots.filter(bot => !bot.hidden).map(bot => bot.id));
  if (!visible.size) return byBot;
  const add = (id: string, chat: C) => {
    if (!visible.has(id)) return;
    const rows = byBot.get(id) ?? [];
    const index = rows.findIndex(row => chat.time > row.time || (chat.time === row.time && chat.id < row.id));
    if (index < 0 && rows.length === THREAD_LIMIT) return;
    rows.splice(index < 0 ? rows.length : index, 0, chat);
    if (rows.length > THREAD_LIMIT) rows.pop();
    byBot.set(id, rows);
  };
  for (const chat of chats) {
    if (chat.archived || chat.hostDispatch || !isBotThread(chat) || !Number.isFinite(chat.time) || chat.time < now - AGE_LIMIT || isRoutine?.(chat)) continue;
    add(chat.botId, chat);
    if (chat.botIds) for (const id of new Set(chat.botIds)) if (id !== chat.botId) add(id, chat);
  }
  return byBot;
}

/** Schedule only the first visible expiry. A whole month can exceed a native timer's range. */
export function nextThreadExpiry(threads: ReadonlyMap<string, readonly { time: number }[]>, now = Date.now()) {
  let oldest = Infinity;
  for (const rows of threads.values()) {
    if (rows.length) oldest = Math.min(oldest, rows[rows.length - 1].time);
  }
  if (oldest !== Infinity) return Math.min(2_147_483_647, Math.max(1, oldest + AGE_LIMIT + 1 - now));
}

/** channelList has already joined projects with their topic chats and ordered by activity.
 * As on the Channels page, keep pins first without changing order inside either group. */
export function sidebarChannels<C extends { id: string; pinned?: boolean }>(channels: readonly ChannelView[], chats: readonly C[]) {
  if (!channels.length) return [];
  const byId = new Map(chats.map(chat => [chat.id, chat]));
  return channels.map(channel => ({ channel, chat: channel.chatId ? byId.get(channel.chatId) : undefined }))
    .sort((a, b) => Number(!!b.chat?.pinned) - Number(!!a.chat?.pinned));
}
