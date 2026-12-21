// Shared logic for "Remind me" on a chat message: Microsoft Teams-style canned presets,
// custom date/time validation, and one-shot self-destructing routine payload creation.
import type { Chat, Message, RoutineDelivery, RoutineInput } from "./types";

export type ReminderPreset = {
  id: "1h" | "4h" | "8h" | "tomorrow-9am" | "tomorrow-4pm";
  label: string;
  detail: string;
  date: string;
  time: string;
  at: Date;
};

export type ReminderWhen = {
  date: string;
  time: string;
};

const pad = (n: number) => String(n).padStart(2, "0");

export function localDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localTime(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function localTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function addDays(base: Date, days: number): Date {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + days);
  return d;
}

function formatClock(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function formatShortDay(d: Date): string {
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function relativeDetail(target: Date, now: Date): string {
  const clock = formatClock(target);
  if (sameDay(target, now)) return clock;
  if (sameDay(target, addDays(now, 1))) return `Tomorrow, ${clock}`;
  return `${target.toLocaleDateString(undefined, { weekday: "short" })}, ${clock}`;
}

/** The five canned presets shown in the "Remind me" picker, resolved against local time. */
export function reminderPresets(now = new Date()): ReminderPreset[] {
  const inHours = (hours: number) => new Date(now.getTime() + hours * 60 * 60_000);
  const tomorrowAt = (hour: number) => {
    const d = addDays(now, 1);
    d.setHours(hour, 0, 0, 0);
    return d;
  };
  const h1 = inHours(1);
  const h4 = inHours(4);
  const h8 = inHours(8);
  const t9 = tomorrowAt(9);
  const t16 = tomorrowAt(16);
  return [
    { id: "1h", label: "1 hour", detail: relativeDetail(h1, now), date: localDay(h1), time: localTime(h1), at: h1 },
    { id: "4h", label: "4 hours", detail: relativeDetail(h4, now), date: localDay(h4), time: localTime(h4), at: h4 },
    { id: "8h", label: "8 hours", detail: relativeDetail(h8, now), date: localDay(h8), time: localTime(h8), at: h8 },
    { id: "tomorrow-9am", label: "Tomorrow at 9am", detail: formatShortDay(t9), date: localDay(t9), time: localTime(t9), at: t9 },
    { id: "tomorrow-4pm", label: "Tomorrow at 4pm", detail: formatShortDay(t16), date: localDay(t16), time: localTime(t16), at: t16 },
  ];
}

/** Default custom date/time: 1 hour ahead, rounded up to a 5-minute mark. */
export function defaultCustomReminder(now = new Date()): ReminderWhen {
  const step = 5 * 60_000;
  const target = new Date(Math.ceil((now.getTime() + 60 * 60_000) / step) * step);
  return { date: localDay(target), time: localTime(target) };
}

/** Parse a local YYYY-MM-DD + HH:MM pair into a Date, or null if invalid. */
export function parseReminderDateTime(date: string, time: string): Date | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const tm = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!dm || !tm) return null;
  const year = Number(dm[1]);
  const month = Number(dm[2]);
  const day = Number(dm[3]);
  const hour = Number(tm[1]);
  const minute = Number(tm[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const parsed = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day ||
    parsed.getHours() !== hour ||
    parsed.getMinutes() !== minute
  ) {
    return null;
  }
  return parsed;
}

export function validateReminderDateTime(
  date: string,
  time: string,
  now = new Date(),
): { ok: true; at: Date } | { ok: false; error: string } {
  const at = parseReminderDateTime(date, time);
  if (!at) return { ok: false, error: "Pick a valid date and time." };
  if (at.getTime() <= now.getTime()) return { ok: false, error: "Pick a date and time in the future." };
  return { ok: true, at };
}

export function formatReminderConfirmation(date: string, time: string, now = new Date()): string {
  const at = parseReminderDateTime(date, time);
  if (!at) return `Reminder set for ${date} at ${time}`;
  const clock = formatClock(at);
  if (sameDay(at, now)) return `Reminder set for Today at ${clock}`;
  if (sameDay(at, addDays(now, 1))) return `Reminder set for Tomorrow at ${clock}`;
  return `Reminder set for ${formatShortDay(at)} at ${clock}`;
}

export function reminderExcerpt(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}

export type ReminderChatRef = Pick<Chat, "id" | "title" | "botId" | "botIds" | "topicChannel" | "invited" | "archived" | "panelId" | "schedules"> & {
  hostDispatch?: boolean;
};

/**
 * Whether a reminder created from this chat can deliver directly back into the same chat.
 * Group chats (multi-bot or multi-person), routine/panel chats, host dispatches, and archived
 * chats route to the person's 1:1 chat with the bot instead so private reminders never leak
 * into shared chats or fail delivery validation.
 */
export function canDeliverReminderToChat(chat: ReminderChatRef, botId: string): boolean {
  if (!botId || chat.botId !== botId) return false;
  if (chat.topicChannel || (chat.botIds && chat.botIds.length > 1)) return false;
  if (chat.invited && chat.invited.length > 0) return false;
  if (chat.archived || chat.panelId || chat.hostDispatch) return false;
  if (chat.schedules?.some((s) => s.routine)) return false;
  return true;
}

export function buildMessageReminderInput(opts: {
  chat: ReminderChatRef;
  message: Pick<Message, "role" | "text" | "time" | "botId">;
  when: ReminderWhen;
  botId?: string;
  timezone?: string;
  deleteAfterRun?: boolean;
}): RoutineInput {
  const botId = opts.botId || opts.message.botId || opts.chat.botId || opts.chat.botIds?.[0] || "";
  const titleExcerpt = reminderExcerpt(opts.message.text, 44);
  const chatTitle = opts.chat.title?.trim() || "this chat";
  const name = titleExcerpt ? `Remind: ${titleExcerpt}` : `Remind: ${reminderExcerpt(chatTitle, 44)}`;
  const bodyExcerpt = reminderExcerpt(opts.message.text, 800);
  const sentAt = opts.message.time
    ? new Date(opts.message.time).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "";
  const speaker = opts.message.role === "user" ? "the person's message" : "your earlier message";
  const sameChat = canDeliverReminderToChat(opts.chat, botId);
  const deliver: RoutineDelivery = sameChat ? { to: "chat", chatId: opts.chat.id } : { to: "chat" };

  const lines = [
    `Send a brief, helpful reminder about ${speaker} from the chat "${chatTitle}"${sentAt ? ` (sent ${sentAt})` : ""}.`,
  ];
  if (bodyExcerpt) {
    lines.push(`Message: "${bodyExcerpt}"`);
  } else {
    lines.push("The message contained an attachment or card without plain text.");
  }
  lines.push(
    sameChat
      ? "Remind the person what this message was about in 1-2 short sentences and ask if they want to pick it up now. Always send the reminder (do not answer [SILENT])."
      : `Mention that this came from "${chatTitle}", summarize what it was about in 1-2 short sentences, and ask if they want to follow up. Always send the reminder (do not answer [SILENT]).`,
  );

  return {
    botId,
    name,
    prompt: lines.join("\n\n"),
    cadence: { kind: "once", date: opts.when.date, time: opts.when.time },
    timezone: opts.timezone || localTimezone(),
    deliver,
    notify: true,
    ...(opts.deleteAfterRun === false ? {} : { deleteAfterRun: true }),
  };
}
