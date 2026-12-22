// The Threads list and drawer share these rules. A project's own chat stays put
// alongside topic channels. A one-off thread in the same project stays a thread.
import type { ChatSummary, Project } from "@/link/types";
import { threadComparator } from "./threadsOrder";

type Conversation = Pick<ChatSummary, "id" | "time" | "pinned" | "main" | "count" | "topicChannel" | "projectChat">;
export type ChannelProject = Pick<Project, "name" | "description">;
export const CHANNEL_PREVIEW = 3;

export function isChannel(chat: Pick<Conversation, "topicChannel" | "projectChat">) {
  return !!(chat.topicChannel || chat.projectChat);
}

/**
 * The primary bot's Main chat lives on Chat: name it in `primaryMain` to leave it out unless it is
 * pinned. A search or a section filter passes none, so it can still be found there. Other bots'
 * Main chats are listed like any thread; browsing skips the ones nothing was ever said in.
 */
export function conversationGroups<T extends Conversation>(chats: readonly T[], browsing: boolean, active?: ReadonlySet<string>, primaryMain?: string) {
  const channels: T[] = [];
  const threads: T[] = [];
  for (const chat of chats) {
    if (isChannel(chat)) channels.push(chat);
    else if (chat.pinned || (chat.id !== primaryMain && (!browsing || !chat.main || chat.count))) threads.push(chat);
  }
  const compare = threadComparator(active);
  channels.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || compare(a, b));
  return { channels, threads };
}

export function channelInfo(chat: Pick<ChatSummary, "title" | "projectChat" | "topicChannel">, project?: ChannelProject) {
  if (chat.projectChat) return { title: project?.name || chat.title || "Project", purpose: project?.description?.trim() || "Project chat" };
  if (chat.topicChannel) return { title: chat.title || "Channel", purpose: chat.topicChannel.purpose };
}
