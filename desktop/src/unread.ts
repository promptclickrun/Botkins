import type { Chat } from "./types";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";

/** Whether a chat counts toward its bot's unread dot. */
export function isUnreadChat(chat: Pick<Chat, "panelId" | "archived" | "unread" | "schedules">): boolean {
  return !chat.panelId && !chat.archived && !isRoutineChat(chat) && !!chat.unread;
}

/** The chats that make a bot's unread dot. */
export function botUnreadChats<T extends Pick<Chat, "id" | "botId" | "panelId" | "archived" | "unread" | "schedules">>(
  chats: readonly T[],
  botId: string,
): T[] {
  return chats.filter((chat) => chat.botId === botId && isUnreadChat(chat));
}

/** Bot IDs that currently have an unread dot. */
export function unreadBotIds(
  chats: readonly Pick<Chat, "botId" | "panelId" | "archived" | "unread" | "schedules">[],
): Set<string> {
  const out = new Set<string>();
  for (const chat of chats) {
    if (isUnreadChat(chat)) out.add(chat.botId);
  }
  return out;
}

/**
 * Chats marked unread from a message's drawer while they were open. An open chat is read again at
 * once, so a chat here is left unread until another chat is opened (src/app.tsx).
 */
export const keptUnread = new Set<string>();
