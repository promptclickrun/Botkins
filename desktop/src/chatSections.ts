// Sections on the Chats page ("chat-sections-v1"): a person's own way to group their chats. This
// is the list's order, the same as on the phone: Pinned, then each section in the person's order,
// then the chats in no section by day. The link keeps the sections; this only arranges them.
import type { Chat, ChatSection, Section, State } from "./types";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";
import { chipAt, chipMoved, completedOf, inChipOrder, mergedChipOrder, pickedChip, threadComparator, type ThreadChipValue } from "./shared/threadsOrder.ts";
/**
 * Chats that count as unread on the Chats page (matches the Unread filter, count, and "Mark all as read").
 * Unlike the side menu, the Chats page lists panel chats too, so its Unread count and bulk clear include them.
 */
export function isChatsPageUnread(chat: Pick<Chat, "archived" | "unread" | "schedules">): boolean {
  return !chat.archived && !isRoutineChat(chat) && Boolean(chat.unread);
}

export function chatsPageUnreadChats<T extends Pick<Chat, "archived" | "unread" | "schedules">>(chats: readonly T[]): T[] {
  return chats.filter(isChatsPageUnread);
}

/** Whether a chat is visible in the chat list given the person's "Show routine chats" setting and any currently open chat. */
export function isVisibleInChatList(
  chat: Pick<Chat, "id" | "schedules">,
  { showRoutineChats = false, selectedChatId, query = "" }: { showRoutineChats?: boolean; selectedChatId?: string; query?: string } = {},
): boolean {
  if (showRoutineChats || !isRoutineChat(chat)) return true;
  if (selectedChatId && chat.id === selectedChatId) return true;
  return query.trim().length > 0;
}

/** What the chips over the list show: every chat, the unread ones, the working ones, the archived ones, or one of the person's sections. */
export type ChatFilter = ThreadChipValue;
export type ChatChip = { value: ChatFilter; label: string; count?: number };
export type DayLabel = "Today" | "Yesterday" | "Earlier";

export type ChatGroup =
  | { kind: "pinned"; key: string; label: "Pinned"; chats: Chat[] }
  | { kind: "section"; key: string; label: string; section: ChatSection; chats: Chat[] }
  | { kind: "day"; key: string; label: DayLabel; chats: Chat[] };

/** Whether the computer in use keeps chat sections: this one says so by sending them, another by its capability. */
export function hasChatSections(state: Pick<State, "chatSections" | "remote">) {
  return Array.isArray(state.chatSections) || !!state.remote?.using?.capabilities?.includes("chat-sections-v1");
}

// What people and bots said in a chat, lowercased once per list of messages. The window keeps a
// chat's messages as the same array until one changes (src/hotState.ts), so a search lowercases a
// transcript once, not on every keystroke.
const spoken = new WeakMap<object, string>();
/** A chat's user and assistant messages, lowercased, one per line. Text that is not a message's own never joins two messages. */
export function spokenText(messages: Chat["messages"] | undefined): string {
  if (!messages) return "";
  let text = spoken.get(messages);
  if (text === undefined) {
    text = messages
      .filter((message) => (message.role === "user" || message.role === "assistant") && typeof message.text === "string")
      .map((message) => message.text.toLowerCase())
      .join("\u0000");
    spoken.set(messages, text);
  }
  return text;
}

/** Whether a person's or a bot's message in the chat holds the search, so the Chats page finds a chat by what was said in it. */
function saysIt(chat: Chat, q: string) {
  return spokenText(chat.messages).includes(q);
}

/** The chats with a turn under way: one with a reply being written, or a run still working. */
export function activeChatIds(state: Pick<State, "streams" | "runs">): Set<string> {
  const ids = new Set(Object.keys(state.streams ?? {}));
  for (const run of state.runs ?? []) if (run.status === "Working") ids.add(run.chatId);
  return ids;
}

/** Whether a chat is in a section: put there by the person, or matched by its rules ("chat-section-filters-v1"). */
export const inSection = (chat: Pick<Chat, "sectionId" | "matchedSectionIds">, id: string) => chat.sectionId === id || !!chat.matchedSectionIds?.includes(id);

/**
 * The chips, in their usual order (All, Running, Unread, Archived, each section) and then in the
 * person's `order` (`settings.chatChipOrder`). Chips the order doesn't name, such as a new section,
 * follow in the usual order. The leftmost chip is the one Threads opens on.
 */
export function chatChips(
  sections: readonly Section[] | undefined,
  counts: { unread?: number; running?: number; archived?: number } = {},
  order: readonly string[] = [],
): ChatChip[] {
  const count = (n?: number) => (n ? { count: n } : {});
  const usual: ChatChip[] = [
    { value: "all", label: "All" },
    { value: "running", label: "Running", ...count(counts.running) },
    { value: "unread", label: "Unread", ...count(counts.unread) },
    { value: "archived", label: "Archived", ...count(counts.archived) },
    ...(sections ?? []).map((section) => ({ value: ("section:" + section.id) as ChatFilter, label: section.name })),
  ];
  return inChipOrder(usual, order);
}

/** The order to save after `value` is dropped at `index`, keeping chips this window doesn't show where the saved order had them. */
export const chipOrderWith = (chips: readonly ChatChip[], value: ChatFilter, index: number, saved?: readonly string[]) => mergedChipOrder(chipAt(chips, value, index), saved);
/** The order to save after `value` moves one place, or null at that end. */
export function chipOrderMoved(chips: readonly ChatChip[], value: ChatFilter, by: -1 | 1, saved?: readonly string[]) {
  const next = chipMoved(chips, value, by);
  return next && mergedChipOrder(next, saved);
}
/** The chip the list shows: the one picked while it exists (a deleted section's goes), else the leftmost. */
export const shownChip = (chips: readonly ChatChip[], picked: ChatFilter | null | undefined) => pickedChip(chips, picked, "all");

/** Today, Yesterday or Earlier, from the start of today. */
function dayOf(time: number, today: number): DayLabel {
  return time >= today ? "Today" : time >= today - 86400000 ? "Yesterday" : "Earlier";
}

/** The chats by day, in the list's order; a day with no chat is left out. A working chat is today's; another goes by when it last finished. */
function byDay(chats: Chat[], today: number, active: ReadonlySet<string>): ChatGroup[] {
  const day = (chat: Chat) => (active.has(chat.id) ? "Today" : dayOf(completedOf(chat), today));
  return (["Today", "Yesterday", "Earlier"] as const)
    .map((label) => ({ kind: "day" as const, key: "day:" + label, label, chats: chats.filter((chat) => day(chat) === label) }))
    .filter((group) => group.chats.length);
}

/**
 * The groups the Chats page draws. `sections` is undefined when the computer has none, and the
 * list is then as it always was. A pinned chat shows under Pinned even when it is in a section. A
 * section shows also when it is empty, except while searching or showing only unread chats, when
 * only groups with a match show. A chat the person didn't file goes in the first section whose
 * rules match it. Archived chats are listed by day, without Pinned or sections. One section's chip
 * shows its chats, filed or matched, as one group; Running shows the working chats as one group.
 *
 * In every group, working chats (`active`) come first, the newest made first; the rest follow by
 * when they last finished (src/shared/threadsOrder.ts).
 */
export function chatGroups(input: {
  chats: Chat[];
  sections?: ChatSection[];
  /** The chats with a turn under way (`activeChatIds`). */
  active?: ReadonlySet<string>;
  query?: string;
  /** A chip's value. The older "All", "Unread" and "Archived" are read as theirs. */
  filter?: ChatFilter | "All" | "Unread" | "Archived";
  /** Whether routine-owned chats are shown in the list (default false). */
  showRoutineChats?: boolean;
  /** Currently open chat id: stays visible in the list even if it is a hidden routine chat. */
  selectedChatId?: string;
  /** A chat's bot's name, which a search also matches. */
  botName?: (chat: Chat) => string | undefined;
  /** The start of today; the default is now's. */
  today?: number;
}): ChatGroup[] {
  const { sections, showRoutineChats = false, selectedChatId, botName = () => undefined } = input;
  const active = input.active ?? new Set<string>();
  const known = new Set((sections ?? []).map((section) => section.id));
  // The older names ("All", "Unread", "Archived") still read. A section's chip for a section that is gone shows every chat, as All does.
  const asked = (input.filter && !input.filter.startsWith("section:") ? input.filter.toLowerCase() : input.filter) as ChatFilter | undefined;
  const filter: ChatFilter = asked?.startsWith("section:") && !known.has(asked.slice(8)) ? "all" : (asked ?? "all");
  const q = (input.query ?? "").trim().toLowerCase();
  let today = input.today;
  if (today === undefined) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    today = start.getTime();
  }
  const sectionId = filter.startsWith("section:") ? filter.slice(8) : undefined;
  const matches = [...input.chats]
    .sort(threadComparator(active))
    .filter(
      (chat) =>
        isVisibleInChatList(chat, { showRoutineChats, selectedChatId, query: q }) &&
        (filter === "archived"
          ? chat.archived
          : !chat.archived &&
            (filter === "unread" ? isChatsPageUnread(chat) : filter === "running" ? active.has(chat.id) : sectionId ? inSection(chat, sectionId) : true)) &&
        (!q || (chat.title + " " + (botName(chat) ?? "")).toLowerCase().includes(q) || saysIt(chat, q)),
    );
  if (filter === "archived") return byDay(matches, today, active);
  const groups: ChatGroup[] = [];
  const pinned = matches.filter((chat) => chat.pinned);
  if (pinned.length) groups.push({ kind: "pinned", key: "pinned", label: "Pinned", chats: pinned });
  const loose = matches.filter((chat) => !chat.pinned);
  if (sectionId) {
    const section = sections!.find((one) => one.id === sectionId)!;
    return loose.length || !q ? [...groups, { kind: "section", key: "section:" + section.id, label: section.name, section, chats: loose }] : groups;
  }
  if (filter === "running") return loose.length ? [...groups, { kind: "day", key: "day:Today", label: "Today", chats: loose }] : groups;
  // Each chat in one place: the section it was filed in, else the first whose rules match it.
  const home = (chat: Chat) => (chat.sectionId && known.has(chat.sectionId) ? chat.sectionId : (sections ?? []).find((section) => chat.matchedSectionIds?.includes(section.id))?.id);
  const placed = new Map(loose.map((chat) => [chat.id, home(chat)]));
  const showEmpty = !q && filter === "all";
  for (const section of sections ?? []) {
    const chats = loose.filter((chat) => placed.get(chat.id) === section.id);
    if (chats.length || showEmpty) groups.push({ kind: "section", key: "section:" + section.id, label: section.name, section, chats });
  }
  return [...groups, ...byDay(loose.filter((chat) => !placed.get(chat.id)), today, active)];
}

/** The person's section order with one section moved up (-1) or down (1), or null when it is already at that end. */
export function movedSection(sections: Section[], id: string, by: -1 | 1): string[] | null {
  const ids = sections.map((section) => section.id);
  const at = ids.indexOf(id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= ids.length) return null;
  [ids[at], ids[to]] = [ids[to], ids[at]];
  return ids;
}
