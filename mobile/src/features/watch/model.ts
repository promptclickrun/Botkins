// The small, versioned state sent from iPhone to the companion Watch app. Pure logic keeps it easy
// to prove that one host, its visible Botkins' recent sessions and bounded chat text cross the device boundary.
import type { Bot, BotkinLook, ChatSummary, Message } from "@/link/types";
import { lookOf } from "@/data/botLook";
import { hostOfId, isScopedId } from "@/state/unified";
import { activityLabel, chatActivity } from "@/state/sessionActivity";
import type { AppState, ChatView } from "@/state/store";
import type { WireStatus } from "@/features/voice/phase";
import { isSilentMessage } from "../../../link-host/silent-reply.mjs";

export const WATCH_PROTOCOL = 1;
export const WATCH_SNAPSHOT_BYTES = 32 * 1024;
export const WATCH_MESSAGE_LIMIT = 8;
export const WATCH_TEXT_LIMIT = 1_500;

/** The Watch app's words for a call, older than the voice phases; `features/watch/voice.ts` translates. */
export type WatchVoiceStatus = WireStatus;
export type WatchVoice = {
  status: WatchVoiceStatus;
  sessionId?: string;
  chatId?: string;
  muted: boolean;
  push: boolean;
  problem?: string;
  level: number;
  /** The bot still works on something for this call. */
  working?: boolean;
};
export type WatchBot = {
  id: string;
  name: string;
  role: string;
  look: BotkinLook;
};
export type WatchMessage = { id: string; who: "you" | "bot"; text: string; at?: number; final: boolean };
export type WatchChat = {
  id: string;
  requestId?: string;
  botId: string;
  title: string;
  updatedAt: number;
  activity: string;
  messages: WatchMessage[];
};
/** One row of the Watch's Sessions page: a recent one-to-one chat of any visible Botkin. */
export type WatchSessionRow = { id: string; botId: string; title: string; updatedAt: number; activity: string };
export type WatchSnapshot = {
  protocol: typeof WATCH_PROTOCOL;
  revision: number;
  at: number;
  computer: { id: string; name: string; online: boolean } | null;
  /** The Watch home and complications always show this Botkin. */
  bot: WatchBot | null;
  primaryChatId?: string;
  hydrating?: boolean;
  /** Every Botkin a session row names, primary first. */
  bots: WatchBot[];
  sessions: WatchSessionRow[];
  chat: WatchChat | null;
  voice: WatchVoice;
};

export type WatchSnapshotInput = {
  state: Pick<AppState, "pairing" | "link" | "parts" | "chats" | "texts" | "unified" | "unifiedHosts">;
  revision: number;
  voice?: Partial<WatchVoice>;
  /** Keep the active voice conversation visible even if a newer chat is opened on iPhone. */
  chatId?: string;
  /** The Botkin picked in Settings › Apple Watch for this computer. */
  primaryId?: string | null;
};

export const WATCH_SESSION_LIMIT = 12;

/** Keep the explicit Watch choice. Otherwise follow the primary computer's first visible Botkin. */
export function watchPrimaryBot<T extends Pick<Bot, "id" | "hidden">>(bots: readonly T[] | undefined, primaryId?: string | null): T | undefined {
  const visible = (bots ?? []).filter((bot) => !bot.hidden);
  return (primaryId ? visible.find((bot) => bot.id === primaryId) : undefined) ?? visible.find(bot => !isScopedId(bot.id));
}

type WatchState = WatchSnapshotInput["state"];

/** A private Main belongs to one person on one computer. Merged meta may be another computer's. */
function viewer(state: WatchState, botId: string) {
  const host = hostOfId(botId, state.pairing?.serverId ?? null);
  if (!host) return;
  if (state.unified) {
    const computer = state.unifiedHosts.find(item => item.id === host);
    if (!computer || !computer.included) return;
    return computer.memberId ?? (computer.member ? undefined : "owner");
  }
  const meta = state.parts.meta;
  if (meta?.serverId !== host) return;
  return meta.you?.kind === "member" ? meta.you.memberId : "owner";
}

/** Apply the same Main ownership check to the landing, recents, targeted reads, sends and calls. */
export function watchTalkable(chat: ChatSummary, state: WatchState) {
  return !chat.botIds && !chat.panelId && !chat.hostDispatch && !chat.schedules?.some((schedule) => schedule.routine)
    && (!chat.main || (chat.createdBy ?? "owner") === viewer(state, chat.botId));
}

/** Older computers may have no Main yet. Keep their latest one-to-one chat as the fallback. */
export function watchHomeChat(state: WatchState, botId: string) {
  let latest: ChatSummary | undefined;
  for (const chat of state.parts.chats ?? []) {
    if (chat.botId !== botId || chat.archived || !watchTalkable(chat, state)) continue;
    if (chat.main) return chat;
    if (!latest || chat.time > latest.time) latest = chat;
  }
  return latest;
}

/** Recent sessions across every visible Botkin, newest first. */
function watchSessions(state: WatchState, visible: Set<string>, keep?: string): ChatSummary[] {
  return (state.parts.chats ?? [])
    .filter((chat) => visible.has(chat.botId) && watchTalkable(chat, state) && (chat.id === keep || (!chat.archived && chat.count > 0)))
    .sort((a, b) => b.time - a.time)
    .slice(0, WATCH_SESSION_LIMIT);
}

const clip = (text: unknown, max = WATCH_TEXT_LIMIT) => {
  if (typeof text !== "string") return "";
  const clean = text.replace(/\u0000/g, "").trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
};

function watchBot(bot: Bot): WatchBot {
  return {
    id: bot.id,
    name: clip(bot.name, 120),
    role: clip(bot.role, 300),
    look: lookOf(bot),
  };
}

function messageId(message: Message, index: number) {
  return message.clientMessageId ?? message.voiceId ?? `${message.role}:${message.time ?? 0}:${index}`;
}

/** The watch has two sides. A message another bot or an outside agent sent goes on the bot's: it is not yours. */
function messageWho(message: Pick<Message, "role" | "from">): WatchMessage["who"] {
  return message.role === "user" && !message.from ? "you" : "bot";
}

function visibleMessages(view: ChatView | undefined, chat: ChatSummary): WatchMessage[] {
  const messages = (view?.messages ?? [])
    .filter((message) => message.role !== "command" && !message.answer && !isSilentMessage(message) && message.text?.trim())
    .slice(-WATCH_MESSAGE_LIMIT)
    .map((message, index) => ({
      id: messageId(message, view ? view.from + index : index),
      who: messageWho(message),
      text: clip(message.text),
      ...(message.time !== undefined && { at: message.time }),
      final: !message.voicePartial && !message.interim,
    }));
  if (messages.length || !chat.last || chat.last.role === "command" || isSilentMessage(chat.last) || !chat.last.text?.trim()) return messages;
  return [{
    id: `${chat.id}:last:${chat.last.time ?? chat.time}`,
    who: messageWho(chat.last),
    text: clip(chat.last.text),
    at: chat.last.time,
    final: true,
  }];
}

export function watchRequestId(live: AppState["parts"]["live"], chatId: string) {
  return live?.requests?.find(r => r.chatId === chatId && !r.nodeJob && r.id && r.id.length <= 200 && (!r.expiresAt || r.expiresAt > Date.now()))?.id;
}

/** One bounded Watch view, with no pairing fields or unrelated host data. */
export function watchSnapshotOf({ state, revision, voice = {}, chatId, primaryId }: WatchSnapshotInput): WatchSnapshot {
  const pairing = state.pairing;
  const bots = state.parts.bots ?? [];
  const primary = watchPrimaryBot(bots, primaryId);
  const visible = new Set(bots.filter((bot) => !bot.hidden).map((bot) => bot.id));
  const primaryChatId = primary ? watchHomeChat(state, primary.id)?.id : undefined;
  const selectedId = chatId ?? primaryChatId;
  const summary = state.parts.chats?.find((chat) => chat.id === selectedId && visible.has(chat.botId) && watchTalkable(chat, state));
  const chatBot = summary ? bots.find((bot) => bot.id === summary.botId) : undefined;
  const view = summary ? state.chats[summary.id] : undefined;
  const chat: WatchChat | null = chatBot && summary ? {
    id: summary.id,
    requestId: watchRequestId(state.parts.live, summary.id),
    botId: summary.botId,
    title: clip(summary.title, 300) || chatBot.name,
    updatedAt: summary.time,
    activity: activityLabel(chatActivity(state.parts.live, summary.id)),
    messages: visibleMessages(view, summary),
  } : null;
  const stream = summary ? state.texts[summary.id]?.stream : undefined;
  if (stream && chat && !chat.messages.some((message) => !message.final && message.who === "bot")) {
    chat.messages = [...chat.messages, {
      id: `${summary!.id}:stream`,
      who: "bot" as const,
      text: clip(stream),
      final: false,
    }].slice(-WATCH_MESSAGE_LIMIT);
  }
  const sessions = watchSessions(state, visible, chat?.id).map((item) => ({
    id: item.id,
    botId: item.botId,
    title: clip(item.title, 120) || bots.find((bot) => bot.id === item.botId)?.name || "Chat",
    updatedAt: item.time,
    activity: activityLabel(chatActivity(state.parts.live, item.id)),
  }));
  const named = new Set([primary?.id, chat?.botId, ...sessions.map((item) => item.botId)]);
  return {
    protocol: WATCH_PROTOCOL,
    revision,
    at: Date.now(),
    computer: pairing ? { id: pairing.serverId, name: clip(pairing.name, 160), online: state.link === "online" } : null,
    bot: primary ? watchBot(primary) : null,
    primaryChatId,
    hydrating: state.parts.bots === undefined,
    bots: [...(primary ? [primary] : []), ...bots.filter((bot) => bot !== primary && !bot.hidden && named.has(bot.id))].map(watchBot),
    sessions,
    chat,
    voice: {
      status: voice.status ?? "idle",
      ...(voice.sessionId && { sessionId: voice.sessionId }),
      ...(voice.chatId && { chatId: voice.chatId }),
      muted: voice.muted ?? false,
      push: voice.push ?? false,
      ...(voice.working && { working: true }),
      ...(voice.problem && { problem: clip(voice.problem, 500) }),
      level: Math.max(0, Math.min(voice.level ?? 0, 1)),
    },
  };
}

/** A JSON snapshot that always remains within the Watch application-context budget. */
export function encodeWatchSnapshot(snapshot: WatchSnapshot): string {
  let value = snapshot;
  let json = JSON.stringify(value);
  while (utf8Bytes(json) > WATCH_SNAPSHOT_BYTES && value.chat?.messages.length) {
    value = { ...value, chat: value.chat && { ...value.chat, messages: value.chat.messages.slice(1) } };
    json = JSON.stringify(value);
  }
  while (utf8Bytes(json) > WATCH_SNAPSHOT_BYTES && value.sessions.length) {
    value = { ...value, sessions: value.sessions.slice(0, -1) };
    json = JSON.stringify(value);
  }
  return json;
}

function utf8Bytes(value: string) {
  let bytes = 0;
  for (const char of value) {
    const point = char.codePointAt(0) ?? 0;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return bytes;
}

export type WatchTarget = { computerId: string; botId: string; chatId?: string };
export type WatchSend = WatchTarget & { command: "sendMessage"; requestId: string; text: string };

export type WatchCommand =
  /** No chatId: the primary Botkin's latest chat (older Watches). `fresh`: a new chat with it. */
  | { command: "startVoice"; chatId?: string; fresh?: boolean }
  | { command: "mute"; value: boolean }
  | { command: "interrupt" }
  | { command: "press" }
  | { command: "release" }
  | { command: "endVoice" }
  | { command: "refresh"; target?: WatchTarget }
  | WatchSend
  | { command: "openOnPhone"; chatId?: string; requestId?: string };

/** Only known controls with bounded IDs enter application code. */
export function parseWatchCommand(value: unknown): WatchCommand | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const command = input.command;
  if (command === "sendMessage" || command === "refresh") {
    const { computerId, botId, chatId, requestId, text } = input;
    if (command === "refresh" && chatId === undefined) return { command };
    const validId = (id: unknown): id is string => typeof id === "string" && !!id.trim() && id.length <= 200;
    if (!validId(computerId) || !validId(botId) || (chatId !== undefined && !validId(chatId))) return null;
    const target = { computerId, botId, ...(chatId && { chatId }) };
    if (command === "refresh") return { command, target };
    if (!validId(requestId) || typeof text !== "string" || text.includes("\0") || !text.trim() || text.length > WATCH_TEXT_LIMIT) return null;
    return { command, ...target, requestId, text: text.trim() };
  }
  if (command === "mute") return typeof input.value === "boolean" ? { command, value: input.value } : null;
  if (command === "openOnPhone") {
    const chatId = typeof input.chatId === "string" && input.chatId.length <= 200 ? input.chatId : undefined;
    if (input.requestId !== undefined) {
      if (!chatId || typeof input.requestId !== "string" || !input.requestId || input.requestId.length > 200) return null;
      return { command, chatId, requestId: input.requestId };
    }
    return { command, ...(chatId && { chatId }) };
  }
  if (command === "startVoice") {
    const chatId = typeof input.chatId === "string" && input.chatId.length > 0 && input.chatId.length <= 200 ? input.chatId : undefined;
    if (chatId) return { command, chatId };
    return input.fresh === true ? { command, fresh: true } : { command };
  }
  if (command === "interrupt" || command === "press" || command === "release" || command === "endVoice") {
    return { command };
  }
  return null;
}
