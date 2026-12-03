import type { PhoneParts, QuietLive } from "./store";
import type { BotkinState } from "@/data/botkinMotion";
import type { ChatSummary } from "@/link/types";
import { activeEmoteState, busyStateFromIntent, requestAvatarState } from "../../link-host/avatar-activity.mjs";

/**
 * What a bot is doing, as its avatar acts it out. Most are the design kit's own states. Three are
 * the app's words: "waiting" is a bot waiting for the person (the kit's Needs input), "talking" is
 * a reply being written, and "pending" is the kit's Waiting (something outside is pending).
 */
export type AvatarState = Exclude<BotkinState, "waiting"> | "waiting" | "pending" | "talking" | "happy" | "sleeping" | "wave";

/** What a chat's bot is doing: waiting for the person, expressing an emote, writing a reply, some kind of work, or nothing. */
export function chatActivity(live: QuietLive | undefined, chatId: string): AvatarState {
  if (!live) return "idle";
  const reqState = requestAvatarState(live.requests.filter((request) => request.chatId === chatId));
  if (reqState) return reqState as AvatarState;
  const emote = activeEmoteState(live.emotes?.[chatId]);
  if (emote) return emote as AvatarState;
  if (!(chatId in live.streams)) {
    if (live.typing?.[chatId]?.length) return "listening";
    return "idle";
  }
  return live.streams[chatId] ? "talking" : (busyStateFromIntent(live.intents[chatId]) as AvatarState);
}
// Chats by id, built once per chats array: every bot row and the widgets ask about the same array.
// A short list is searched instead, which is cheaper than building the index.
const INDEX_FROM = 64;
const chatIndexes = new WeakMap<ChatSummary[], Map<string, ChatSummary>>();
function chatById(chats: ChatSummary[], id: string) {
  if (chats.length < INDEX_FROM) return chats.find((chat) => chat.id === id);
  let index = chatIndexes.get(chats);
  if (!index) {
    index = new Map();
    // The first chat with an id wins, as `chats.find` does.
    for (let i = 0; i < chats.length; i++) if (!index.has(chats[i].id)) index.set(chats[i].id, chats[i]);
    chatIndexes.set(chats, index);
  }
  return index.get(id);
}

/** The same across all of a bot's chats. */
export function botActivity(live: QuietLive | undefined, chats: ChatSummary[], botId: string): AvatarState {
  if (!live) return "idle";
  const reqState = requestAvatarState(live.requests.filter((request) => request.botId === botId));
  if (reqState) return reqState as AvatarState;
  for (const [chatId, entry] of Object.entries(live.emotes ?? {})) {
    const emote = activeEmoteState(entry);
    if (!emote) continue;
    const targetBot = entry.botId ?? chatById(chats, chatId)?.botId;
    if (targetBot === botId) return emote as AvatarState;
  }
  let busy: AvatarState = "idle";
  for (const chatId of Object.keys(live.streams)) {
    const chat = chatById(chats, chatId);
    if (!chat || (chat.botId !== botId && !chat.botIds?.includes(botId))) continue;
    if (chat.botIds && live.speakers[chatId] && live.speakers[chatId] !== botId) continue;
    if (live.streams[chatId]) return "talking";
    busy = busyStateFromIntent(live.intents[chatId]) as AvatarState;
  }
  if (busy !== "idle") return busy;
  for (const [chatId, people] of Object.entries(live.typing ?? {})) {
    if (!people?.length) continue;
    const chat = chatById(chats, chatId);
    if (chat && !chat.botIds?.length && chat.botId === botId) return "listening";
  }
  return "idle";
}
/** A few words for what a bot is doing, or "" when it is idle. */
export function activityLabel(state: AvatarState): string {
  switch (state) {
    case "waiting":
    case "needs-input":
      return "Needs you";
    case "talking":
      return "Replying…";
    case "listening":
      return "Listening…";
    case "thinking":
      return "Thinking…";
    case "planning":
      return "Planning…";
    case "browsing":
      return "Looking things up…";
    case "coding":
      return "Coding…";
    case "working":
      return "Working…";
    case "retrying":
      return "Trying again…";
    case "pending":
      return "Waiting…";
    default:
      return "";
  }
}

export function needsYou(parts: Partial<PhoneParts>) {
  return (parts.live?.requests.length ?? 0) + (parts.tasks?.filter((task) => task.status === "blocked" || (task.status === "review" && !task.reviewerBotId)).length ?? 0);
}

export function panelRefreshing(streams: QuietLive["streams"] | undefined, chatId: string | undefined) {
  return !!chatId && !!streams && chatId in streams;
}
