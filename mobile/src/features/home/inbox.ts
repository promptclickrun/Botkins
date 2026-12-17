// Inbox presentation only. The host supplies the viewer's own flags and visible records.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { runningChatIds } from "@/features/chat/sections";
import { isUnreadChat } from "@/features/chat/unread";
import type { Bot, ChatSummary, Run, RunSummary } from "@/link/types";
import type { PhoneParts, QuietLive } from "@/state/store";
import { hostOfId, parseScopedId, scopeId, unscopeId } from "@/state/unified";
import { memberCanAccessTask } from "../../../link-host/task-roles.mjs";
import { isSilent } from "../../../link-host/silent-reply.mjs";
import { inboxDay, inboxTaskResult } from "../../../../desktop/src/shared/inboxUpdates";
import { decisionItems, isOptionalCard } from "../../../../desktop/src/shared/inboxDecisions";
import { type AccessFor, chatBotId, decisionFingerprint, waitingChatIds } from "./briefActivity";
import { carouselOrder } from "./homeBot";

export function inboxChatChoices(bots: Bot[], access: AccessFor) {
  const counts = new Map<string | undefined, number>();
  const one = bots.filter(bot => {
    const viewer = access(bot.id);
    if (bot.hidden || !viewer?.live || !viewer.view || !viewer.chat || !viewer.createChat || !viewer.viewChats) return false;
    counts.set(bot.hostId, (counts.get(bot.hostId) ?? 0) + 1);
    return true;
  });
  return { one, group: one.filter(bot => (counts.get(bot.hostId) ?? 0) > 1) };
}

export const PIN_SIZE = 96;

export function inboxPinLayout(width: number, count: number) {
  const visible = Math.max(1, Math.min(count, Math.floor(width / (PIN_SIZE + 4))));
  const steps = Math.max(0, count - visible);
  // Equal insets keep a full group at both ends and leave a glimpse of the next face.
  const cell = steps ? Math.max(PIN_SIZE, Math.floor(width / (visible + 0.65))) : Math.min(134, width / visible);
  return { cell, steps, middle: (visible - 1) / 2, inset: Math.max(0, (width - visible * cell) / 2) };
}

export function inboxRoster(bots: Bot[], chats: ChatSummary[], access: AccessFor, primary: string, saved?: string[]) {
  const held = new Set(chats.filter(chat => chat.main && !chat.archived && !chat.hostDispatch && !chat.botIds && !chat.panelId &&
    !chat.schedules?.some(schedule => schedule.routine) && (chat.createdBy ?? "owner") === access(chat.id)?.personId).map(chat => chat.botId));
  const entries = bots.flatMap(bot => {
    const viewer = access(bot.id);
    const host = bot.hostId ?? hostOfId(bot.id, primary);
    if (!host || bot.hidden || !viewer?.view || !viewer.chat || !viewer.viewChats) return [];
    if (!held.has(bot.id) && !(viewer.main && viewer.createChat)) return [];
    return [{ bot, viewer, host, id: JSON.stringify([host, viewer.personId, unscopeId(bot.id)]) }];
  });
  const pinned = entries.filter(entry => entry.bot.pinned);
  const seen = new Set<string>();
  const shown = pinned.length ? pinned : entries.filter(({ host, viewer }) => {
    if (!viewer.live || seen.has(host)) return false;
    seen.add(host);
    return true;
  });
  return { entries, roster: carouselOrder(shown, saved, false) };
}

export type InboxUpdate = {
  key: string; kind: "task" | "chat" | "feed" | "card"; id: string; time: number; at?: number; decision?: string;
  title: string; detail: string; botId?: string | null; hostName?: string;
};
type UpdateParts = Partial<Pick<PhoneParts, "chats" | "tasks" | "board">> & {
  day?: number;
  live?: Partial<Pick<QuietLive, "active" | "streams" | "requests">>;
};

// Only a fingerprint of the event identity goes in phone preferences. Changes to flags or
// computer order must not resurrect a cleared result. A new reply in that chat must appear.
function eventKey(host: string, person: string, kind: string, id: string, version: number) {
  const key = JSON.stringify([host, person, kind, unscopeId(id), version]);
  return bytesToHex(sha256(utf8ToBytes(key)).subarray(0, 16));
}

function preview(value?: string) {
  const text = value?.replace(/^\s*MEDIA:.*$/gim, "").trim();
  return text && !isSilent(text) ? text : undefined;
}

export function inboxUpdates({ chats, tasks, live, board, day }: UpdateParts, access: AccessFor, primary: string, now = Date.now()) {
  const rows: InboxUpdate[] = [];
  const today = inboxDay(day ?? now);
  const unread = new Map<string, ChatSummary>();
  for (const chat of chats ?? []) if (isUnreadChat(chat) && !chat.hostDispatch) unread.set(chat.id, chat);
  const occupied = runningChatIds(live);
  for (const id of waitingChatIds(live?.requests, access, today)) occupied.add(id);
  for (const item of decisionItems({ chats }, access, today.start)) {
    if (!("action" in item)) continue;
    const { chat, action, summary } = item;
    // Link summaries omit the final reply's run ID. A later message and a later
    // timestamp distinguish a fresh reply from the card's own unread preview.
    const time = action.revision ?? action.time;
    const later = action.at !== undefined && action.at + 1 < chat.count && (chat.last?.time ?? 0) > time;
    if (!later) occupied.add(chat.id);
    if (!isOptionalCard(action)) continue;
    const viewer = access(chat.id);
    if (!viewer) continue;
    const key = eventKey(chat.hostId ?? primary, viewer.personId, `card:${action.key}`, chat.id, time);
    rows.push({ key, kind: "card", decision: decisionFingerprint(item), id: chat.id, at: action.at, title: chat.title, detail: summary, time, botId: chat.botId, hostName: chat.hostName });
  }
  for (const task of tasks ?? []) {
    const thread = task.threadChatId && scopeId(parseScopedId(task.id)?.hostId ?? "", task.threadChatId);
    const ids = [task.chatId, task.reviewChatId, task.orchestrationChatId, thread];
    const busy = ids.some(id => id && occupied.has(id));
    for (const id of ids) if (id) occupied.add(id);
    const chatId = task.chatId ?? thread;
    if (busy || !inboxTaskResult(task) || !chatId) continue;
    const chat = unread.get(chatId);
    if (!chat) continue;
    const time = task.history?.findLast(entry => entry.to === "done")?.at ?? chat.completedAt ?? chat.last?.time;
    if (time === undefined || !today.includes(time)) continue;
    const viewer = access(task.id);
    if (!viewer || !memberCanAccessTask(task, viewer.personId)) continue;
    const detail = preview(task.result);
    if (!detail) continue;
    const key = eventKey(task.hostId ?? primary, viewer.personId, "task", task.id, time);
    rows.push({ key, kind: "task", id: task.id, time, title: task.title, detail, botId: task.botId, hostName: task.hostName });
  }
  for (const chat of unread.values()) {
    if (occupied.has(chat.id) || chat.last?.role !== "assistant" || chat.last.interim) continue;
    const time = chat.last.time ?? chat.completedAt;
    if (time === undefined || !today.includes(time)) continue;
    const viewer = access(chat.id);
    if (!viewer?.viewChats) continue;
    const detail = preview(chat.last.text);
    if (!detail) continue;
    const key = eventKey(chat.hostId ?? primary, viewer.personId, "chat", chat.id, time);
    rows.push({ key, kind: "chat", id: chat.id, time, title: chat.title, detail, botId: chat.last.botId ?? chatBotId(chat), hostName: chat.hostName });
  }
  for (const item of board ?? []) {
    if (item.kind !== "feed" || item.status !== "open" || item.read || !today.includes(item.createdAt) || (item.snoozedUntil ?? 0) > now || (item.expiresAt ?? Infinity) <= now) continue;
    const viewer = access(item.id);
    if (!viewer?.view || !item.title.trim()) continue;
    const key = eventKey(item.hostId ?? primary, viewer.personId, "feed", item.id, item.createdAt);
    rows.push({ key, kind: "feed", id: item.id, time: item.createdAt, title: item.title, detail: preview(item.body) ?? "", botId: item.botId, hostName: item.hostName });
  }
  return rows.sort((a, b) => b.time - a.time);
}

export function progressText(run?: RunSummary | Run | null) {
  if (run?.status !== "Working") return;
  const todos = "todos" in run && run.todos;
  if (todos && todos.length) {
    const done = todos.filter(todo => todo.status === "done").length;
    return [`${done} of ${todos.length} done`, todos.find(todo => todo.status === "in_progress")?.title].filter(Boolean).join(" · ");
  }
  const count = run.stepCount ?? ("steps" in run ? run.steps?.length : undefined);
  return count ? `${count} ${count === 1 ? "step" : "steps"}` : undefined;
}
