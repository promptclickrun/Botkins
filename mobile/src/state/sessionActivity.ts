import type { QuietLive } from "./store";
import type { BotkinState } from "@/data/botkinMotion";
import type { ChatSummary } from "@/link/types";
import { type AccessFor, waitingItems } from "@/features/home/briefActivity";
import { currentRequest } from "../../../desktop/src/shared/inboxDecisions";
import type { inboxDay } from "../../../desktop/src/shared/inboxUpdates";
import { byId } from "./byId";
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
// Every bot row and the widgets ask about the same chats array (byId.ts).
const chatById = (chats: ChatSummary[], id: string) => byId(chats, id);

/** The same across all of a bot's chats. */
export function botActivity(live: QuietLive | undefined, chats: ChatSummary[], botId: string, day?: ReturnType<typeof inboxDay>): AvatarState {
  if (!live) return "idle";
  const reqState = requestAvatarState(live.requests.filter((request) => request.botId === botId && currentRequest(request, day)));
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

export function needsYou(parts: Parameters<typeof waitingItems>[0], accessFor?: AccessFor, now = Date.now(), hidden?: ReadonlySet<string>) {
  return waitingItems(parts, accessFor, now, hidden).length;
}

export function panelRefreshing(streams: QuietLive["streams"] | undefined, chatId: string | undefined) {
  return !!chatId && !!streams && chatId in streams;
}
