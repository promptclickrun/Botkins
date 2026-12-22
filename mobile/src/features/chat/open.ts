import { router } from "expo-router";
import { openChat } from "./navigate";
import type { BoardItem } from "@/link/types";
import { workAccess } from "@/features/home/briefActivity";
import { byId } from "@/state/byId";
import { api, attempt, boundApi, defaultThreadProject, hostView, startBotThread } from "@/state/link";
import { hostOfId, parseScopedId } from "@/state/unified";
import { detectClientTimeZone } from "@/state/timezones";
import { useChatPrefs } from "@/state/chatPrefs";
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
 * Selecting a bot opens Main chat by default. It can open the latest chat or a new one, as the person
 * chose in Settings › Chat ("When you select a bot"; chatForTap in habits.ts has the rule).
 */
export async function openBotChat(botId: string, tap = useChatPrefs.getState().botTap, viewer?: { live: boolean; main: boolean; personId: string; createChat: boolean; viewChats: boolean }, openThread = openChat) {
  const { chats = [], meta } = useApp.getState().parts;
  // In the unified Inbox the merged meta can belong to an entirely different computer.
  const main = viewer?.main ?? meta?.capabilities.includes("main-chat-v1");
  const person = viewer?.personId ?? (meta?.you?.kind === "member" ? meta.you.memberId : "owner");
  // Don't reopen an unrelated empty chat in place of a new project thread.
  const held = tap === "new" && defaultThreadProject(botId) ? null : chatForTap(chats, botId, tap === "main" && !main ? "latest" : tap, person);
  if (viewer && (!viewer.live || !viewer.createChat || !viewer.viewChats)) {
    // A cached chat can open while reconnecting. Never create, unarchive or mark read offline.
    if (viewer.viewChats && held && !held.archived) openThread(held.id);
    else router.push({ pathname: "/bot/[id]", params: { id: botId } });
    return;
  }
  // An empty chat that was archived when it was left is used again.
  if (held?.archived) api.setChatFlags(held.id, { archived: false }).catch(() => {});
  const wantsMain = tap === "main" && main;
  // Main lists what waits in the bot's other threads (FaceAttention.tsx), so they stay unread until shown.
  if (!wantsMain) void markBotRead(botId, { quiet: true });
  const id = held?.id ?? (await attempt(wantsMain ? api.mainChat(botId) : startBotThread(botId)));
  if (!id) return;
  if (wantsMain) openThread(id, undefined, { main: true });
  else openThread(id);
}

/** Only Main uses the preferred Inbox sheet, including a Main created before the next sync. */
function inboxChatParams() {
  return useChatPrefs.getState().inboxPinView === "full"
    ? { sheet: "1", expanded: "1" } as const : { sheet: "1" } as const;
}

function openMainSheet(id: string, extra?: { at?: string }) {
  openChat(id, { ...extra, ...inboxChatParams() });
}

export function openInboxChat(id: string, extra?: { at?: string }, options?: { main?: boolean }) {
  if (options?.main || byId(useApp.getState().parts.chats, id)?.main) return openMainSheet(id, extra);
  openChat(id, extra);
}

/** Unlike a bot tap elsewhere, an Inbox pin always opens this person's Main. It never marks
 * the bot's other chats read or falls back to an ordinary chat on older computers. */
export async function openInboxMain(botId: string, viewer: ReturnType<typeof workAccess>, host: string, visible: () => boolean, open: (id: string) => void = openMainSheet) {
  const currentHost = (id: string) => hostOfId(id, useApp.getState().pairing?.serverId ?? null) === host;
  if (!viewer.view || !viewer.chat || !viewer.viewChats || !visible() || !currentHost(botId)) return;
  const { chats = [] } = useApp.getState().parts;
  const held = chatForTap(chats.filter(chat => !chat.archived), botId, "main", viewer.personId);
  if (held && currentHost(held.id)) return open(held.id);
  if (!viewer.live || !viewer.createChat || !viewer.main) {
    showToast(viewer.live ? "Main chat isn’t available on this computer." : "Reconnect to open Main chat.");
    return;
  }
  const { api: bound, isCurrent } = boundApi();
  const id = await attempt(bound.mainChat(botId));
  if (!id || !visible() || !isCurrent() || !currentHost(id)) return;
  const source = hostView(host);
  const now = workAccess(source.parts, source.link === "online");
  if (source.parts.meta && now.live && now.view && now.chat && now.viewChats && now.personId === viewer.personId) open(id);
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
