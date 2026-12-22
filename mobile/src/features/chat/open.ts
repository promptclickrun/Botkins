import { openChat } from "./navigate";
import type { BoardItem } from "@/link/types";
import { byId } from "@/state/byId";
import { api, attempt, boundApi, defaultThreadProject, hostView, startBotThread } from "@/state/link";
import { parseScopedId } from "@/state/unified";
import { detectClientTimeZone } from "@/state/timezones";
import type { BotTap } from "./habits";
import { primaryMainChatId } from "@/state/homeTarget";
import { showToast, useApp } from "@/state/store";
import { boardMessage } from "./compose";
import { chatForTap } from "./habits";
import { allUnreadChats, botUnreadChats, chatsPageUnreadChats, MARK_CHATS_READ_CAPABILITY, runMarkChatsRead } from "./unread";

async function clearChats(ids: string[], { quiet = false }: { quiet?: boolean } = {}) {
  if (ids.length === 0) return;
  const { api: bound, isCurrent } = boundApi();
  const hasBatch = useApp.getState().parts.meta?.capabilities.includes(MARK_CHATS_READ_CAPABILITY) ?? false;
  const result = await runMarkChatsRead(ids, {
    hasBatch,
    isCurrent,
    markChatsRead: (list) => bound.markChatsRead(list),
    setChatFlags: (id, flags) => bound.setChatFlags(id, flags),
  });
  if (!result.ok && !quiet && isCurrent()) {
    showToast(result.error instanceof Error && result.error.message ? result.error.message : "Couldn't mark as read.", "error");
  }
}

/** Marks every unread chat that lights this bot's dot on Home as read. */
export async function markBotRead(botId: string, options?: { quiet?: boolean }) {
  const chats = useApp.getState().parts.chats ?? [];
  const ids = botUnreadChats(chats, botId).map((chat) => chat.id);
  await clearChats(ids, options);
}

/** Marks every non-archived, non-panel unread chat across bots as read (matches Home bot dots / desktop side menu). */
export async function markAllChatsRead() {
  const chats = useApp.getState().parts.chats ?? [];
  const ids = allUnreadChats(chats).map((chat) => chat.id);
  await clearChats(ids);
}

/** Marks every unread chat on the Chats page as read (matches desktop Chats page, including panel and routine chats). */
export async function markChatsPageRead() {
  const chats = useApp.getState().parts.chats ?? [];
  const ids = chatsPageUnreadChats(chats, primaryMainChatId(useApp.getState())).map((chat) => chat.id);
  await clearChats(ids);
}

/**
 * Selecting a bot opens its Main chat. An older saved choice for this ("When you select a bot") stays
 * on the phone unread.
 */
export async function openBotChat(botId: string, tap: BotTap = "main") {
  const { chats = [], meta } = useApp.getState().parts;
  const main = meta?.capabilities.includes("main-chat-v1");
  const person = meta?.you?.kind === "member" ? meta.you.memberId : "owner";
  // Don't reopen an unrelated empty chat in place of a new project thread.
  const held = tap === "new" && defaultThreadProject(botId) ? null : chatForTap(chats, botId, tap === "main" && !main ? "latest" : tap, person);
  // An empty chat that was archived when it was left is used again.
  if (held?.archived) api.setChatFlags(held.id, { archived: false }).catch(() => {});
  const wantsMain = tap === "main" && main;
  // Main lists what waits in the bot's other threads (FaceAttention.tsx), so they stay unread until shown.
  if (!wantsMain) void markBotRead(botId, { quiet: true });
  const id = held?.id ?? (await attempt(wantsMain ? api.mainChat(botId) : startBotThread(botId)));
  if (!id) return;
  if (wantsMain) openChat(id, undefined, { main: true });
  else openChat(id);
}

/** From a list of what waits (Work): a Main chat opens as a sheet over it, and any other as a page. */
export function openInboxChat(id: string, extra?: { at?: string }) {
  if (byId(useApp.getState().parts.chats, id)?.main) openChat(id, { ...extra, sheet: "1" });
  else openChat(id, extra);
}

/** Starts a fresh chat with a bot. */
export async function newBotChat(botId: string) {
  const id = await attempt(startBotThread(botId));
  if (id) openChat(id);
}

/**
 * Discuss on a Today card: starts a new chat with the card's bot, as the desktop does, and opens it
 * with the card pinned above the field. The card goes with the person's first message.
 */
export async function discussBoardItem(item: BoardItem) {
  const id = await attempt(startBotThread(item.botId));
  if (id) openChat(id, { board: item.id });
}

/**
 * "Let's do it" on an idea, as on the desktop (src/Board.tsx): a new chat with the idea's bot opens,
 * "Let's do it! **title**" and the body are sent there, and then the idea is marked as said yes.
 */
export async function actOnIdea(item: BoardItem) {
  const id = await attempt(startBotThread(item.botId));
  if (!id) return;
  openChat(id);
  const destHostId = parseScopedId(id)?.hostId ?? useApp.getState().pairing?.serverId;
  const tz = destHostId && hostView(destHostId).parts.meta?.you?.kind === "owner" ? detectClientTimeZone() : undefined;
  await attempt(api.send(id, boardMessage(item, "Let's do it!"), tz ? { tz } : undefined).then(() => api.boardAct(item.id, "yes")));
}
