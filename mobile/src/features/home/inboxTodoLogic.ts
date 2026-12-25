// My to-dos on Inbox ("inbox-todos-v1"): the plain rules behind InboxTodos.tsx. No React Native
// imports, so tests/inbox-todos.test.ts runs it. A list belongs to one computer (the one Settings
// is for) and one person on it; ids, bot ids and revisions are that computer's own, never rescoped.
import type { InboxTodo, InboxTodoRequest, InboxTodoView } from "@/link/types";

export const INBOX_TODOS = "inbox-todos-v1";
export const TITLE_MAX = 120;
const HOUR = 3_600_000;
const MORNING_HOUR = 9;

/** What the computer accepts as a to-do's id. A UUID fits. */
export const isTodoId = (id: string) => /^[a-zA-Z0-9_-]{16,80}$/.test(id);

type GateMeta = { serverId?: string; name?: string; capabilities?: string[]; you?: { kind: "owner" } | { kind: "member"; memberId: string } } | undefined;
export type TodoGate =
  | { kind: "loading" }
  | { kind: "offline" }
  | { kind: "update"; name: string; hostId: string }
  | { kind: "denied" }
  | { kind: "ready"; hostId: string; key: string };

/**
 * Whether the phone may ask this computer for this person's list. `meta` must be the target's own;
 * a member's phone waits until the computer says who it is. The key names the computer and person,
 * so an answer for one never lands on the other.
 */
export function todoGate(input: { target: string | null | undefined; online: boolean; meta: GateMeta; memberPairing: boolean; isolated: boolean; canView: boolean }): TodoGate {
  const { target, online, meta, memberPairing } = input;
  if (!target) return { kind: "loading" };
  if (!online) return { kind: "offline" };
  if (!meta || meta.serverId !== target) return { kind: "loading" };
  if (memberPairing && meta.you?.kind !== "member") return { kind: "loading" };
  if (!meta.capabilities?.includes(INBOX_TODOS)) return { kind: "update", name: meta.name || "your computer", hostId: target };
  if (input.isolated || !input.canView) return { kind: "denied" };
  const person = meta.you?.kind === "member" ? "member:" + meta.you.memberId : "owner";
  return { kind: "ready", hostId: target, key: JSON.stringify([target, person]) };
}

export type Access = "private" | "shared" | "assign";
export type Reminder = "keep" | "hour" | "morning" | "none";
export type TodoDraft = { id: string; revision: number; title: string; access: Access; shared: string[]; assignee?: string; reminder: Reminder };
type SaveRequest = Extract<InboxTodoRequest, { op: "save" }>;

/** The next 9:00 after today, on this phone's clock. */
export function tomorrowMorning(now: number) {
  const day = new Date(now);
  day.setDate(day.getDate() + 1);
  day.setHours(MORNING_HOUR, 0, 0, 0);
  return day.getTime();
}

export function remindAtOf(choice: Reminder, existing: InboxTodo | undefined, now: number): number | null {
  if (choice === "hour") return now + HOUR;
  if (choice === "morning") return tomorrowMorning(now);
  if (choice === "none") return null;
  return existing?.remindAt ?? null;
}

/** A draft for a new to-do, or one held. */
export function draftOf(item: InboxTodo | undefined, newId: () => string): TodoDraft {
  if (!item) return { id: newId(), revision: 0, title: "", access: "private", shared: [], reminder: "none" };
  return {
    id: item.id, revision: item.revision, title: item.title,
    access: item.taskId ? "assign" : item.sharedWith.length ? "shared" : "private",
    shared: [...item.sharedWith], assignee: item.assignedTo, reminder: "keep",
  };
}

/**
 * Validate against the current picker, not the choices when the sheet opened.
 * Keep the original grants intact for removedSharing. A retry with the same
 * choices and draft time sends the same request.
 */
export function saveRequest(draft: TodoDraft, existing: InboxTodo | undefined, now: number, view: InboxTodoView): SaveRequest | { error: string } {
  const remindAt = view.reminders ? remindAtOf(draft.reminder, existing, now) : existing?.remindAt ?? null;
  const base = { op: "save" as const, id: draft.id, revision: draft.revision };
  if (existing?.taskId) return { ...base, title: existing.title, sharedWith: [], remindAt };
  const title = draft.title.trim();
  if (!title) return { error: "Write a to-do first." };
  if (title.length > TITLE_MAX) return { error: `Keep it to ${TITLE_MAX} characters.` };
  if (draft.access === "assign") {
    if (view.assignment !== "ready" || !draft.assignee || !view.bots.some(bot => bot.id === draft.assignee)) return { error: "Choose a bot to assign." };
    if (existing?.done) return { error: "Reopen this to-do to assign it." };
    return { ...base, title, sharedWith: [], remindAt, assignTo: draft.assignee };
  }
  if (draft.access === "shared") {
    const available = new Set(view.bots.map(bot => bot.id));
    const sharedWith = [...new Set(draft.shared)].filter(id => available.has(id));
    if (!sharedWith.length) return { error: "Choose an available bot or switch to Private." };
    return { ...base, title, sharedWith, remindAt };
  }
  return { ...base, title, sharedWith: [], remindAt };
}

/** Bots that could read this to-do and won't after the save: the person confirms first. */
export function removedSharing(before: InboxTodo | undefined, request: SaveRequest): string[] {
  return before ? before.sharedWith.filter((id) => !request.sharedWith.includes(id)) : [];
}

export const completeRequest = (item: InboxTodo, done: boolean): InboxTodoRequest => ({ op: "complete", id: item.id, revision: item.revision, done });

export function nameList(names: string[]) {
  if (names.length <= 1) return names[0] ?? "";
  return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}
const nameOf = (bots: { id: string; name: string }[], id: string) => bots.find((bot) => bot.id === id)?.name ?? "a bot that isn't available";

/** The sign on a row and what a screen reader says for it. */
export function accessOf(item: InboxTodo, bots: { id: string; name: string }[]): { kind: "private" | "shared" | "assigned"; label: string } {
  if (item.taskId) return { kind: "assigned", label: "Assigned to " + (item.assignedTo ? nameOf(bots, item.assignedTo) : "a bot") };
  if (item.sharedWith.length) return { kind: "shared", label: "Shared with " + nameList(item.sharedWith.map((id) => nameOf(bots, id))) };
  return { kind: "private", label: "Private" };
}

/** What Assign does for this person, in the words the sheet shows. */
export function assignWords(assignment: string): { allowed: boolean; button: string; line: string } {
  if (assignment === "ready") return { allowed: true, button: "Assign task", line: "Creates one task on the Task Board. The bot can start right away." };
  return { allowed: false, button: "Assign task", line: "Your role can't assign tasks." };
}

export const ACCESS_LINES: Record<Access, string> = {
  private: "Only you can see this to-do.",
  shared: "These bots can read this to-do in your individual chats. This doesn’t assign work.",
  assign: "",
};

// The computer's own sentences for this call (desktop/desktop/inbox-todos.mjs). Anything else it
// says could carry a path or an internal detail, so it is not shown.
const STALE = "This to-do changed. Refresh your list and try again.";
const KNOWN = new Set([
  STALE,
  "Invalid to-do. Check the title and access choices.",
  "Choose available bots on this computer.",
  "This to-do already has a task.",
  "Choose a future reminder or turn reminders off for this to-do.",
  "Couldn’t save this to-do. Try again.",
  "Your role can’t open My to-dos.",
]);

export const UNREACHABLE = "Can't reach your computer. Try again when it's back.";
/** The waits before a list that didn't reach the computer is read again. Only the list: a write is never sent again by itself. */
export const LIST_RETRY_MS = [1000, 2000, 4000] as const;
/** The call didn't get through, so the computer may still answer the next one. */
export const isUnreachable = (error: unknown) => ["offline", "closed", "not-found"].includes((error as { code?: string } | null)?.code ?? "");

export function todoError(error: unknown): { text: string; stale: boolean } {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "";
  if (code === "remote" && message === STALE) return { text: "This to-do changed on your computer. Check it and try again.", stale: true };
  if (code === "remote" && KNOWN.has(message)) return { text: message, stale: false };
  if (isUnreachable(error)) return { text: UNREACHABLE, stale: false };
  if (code === "revoked") return { text: "This phone was removed from that computer.", stale: false };
  return { text: "That didn't work. Try again.", stale: false };
}

/** Each call gets a turn; only the newest one for the same computer and person may land. */
export function createLatest() {
  let seq = 0;
  return {
    start(key: string) {
      const mine = ++seq;
      return (current: string | undefined) => mine === seq && current === key;
    },
    /** Drops every call under way (a switch of computer or person). */
    reset() {
      seq++;
    },
  };
}

/** What Inbox shows: open to-dos first, at most three. */
export function previewItems(items: InboxTodo[], limit = 3) {
  return [...items.filter((item) => !item.done), ...items.filter((item) => item.done)].slice(0, limit);
}
