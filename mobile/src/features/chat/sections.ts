// Sections on the Chats screen ("chat-sections-v1"): the list in order, the choices of a chat's
// "Move to section" menu, and a section's place among the others. A section is the person's own way
// to group their chats; the computer keeps it for them (docs/link-contract.md). No React Native
// imports, so tests/chat-sections.test.ts runs it.
import type { ChatSummary, Section } from "@/link/types";
import { dayBucket } from "@/state/time";
import type { AppState } from "@/state/store";
import { hostOfId } from "@/state/unified";
import { isChatsPageUnread } from "./unread";
import { chipAt, chipMoved, completedOf, inChipOrder, mergedChipOrder, threadComparator } from "./threadsOrder";

const NO_ACTIVE: ReadonlySet<string> = new Set();

/** The computer takes a section name up to this long. */
export const SECTION_NAME_MAX = 40;
export const sectionName = (value?: string) => value?.trim().slice(0, SECTION_NAME_MAX) ?? "";

/** A heading and its chats, identified by a stable key for folding. */
export type ChatGroup = { key: string; title: string; chats: ChatSummary[]; section?: Section };

/**
 * The Chats list, top to bottom: pinned chats; each of the person's sections, in their order, with
 * its chats; then the chats in no section, by day. In each group the working chats (`active`) come
 * first, newest made first, then the rest by when they last finished (threadsOrder.ts). A pinned
 * chat shows under Pinned, as a pinned bot does on Home. A section shows also when it is empty, so
 * a chat can be moved into it; while searching, only groups with a match show.
 */
export function arrangeChats(chats: ChatSummary[], sections: Section[] | undefined, now = Date.now(), { searching = false, dragging = false, active = NO_ACTIVE }: { searching?: boolean; dragging?: boolean; active?: ReadonlySet<string> } = {}): ChatGroup[] {
  const newest = [...chats].sort(threadComparator(active));
  const known = new Set((sections ?? []).map((section) => section.id));
  const groups: ChatGroup[] = [];
  const pinned = newest.filter((chat) => chat.pinned);
  // While a chat is dragged, Pinned shows also when empty, so the chat can be dropped there.
  if (pinned.length || dragging) groups.push({ key: "pinned", title: "Pinned", chats: pinned });
  for (const section of sections ?? []) {
    const list = newest.filter((chat) => !chat.pinned && chat.sectionId === section.id);
    if (list.length || !searching) groups.push({ key: "section:" + section.id, title: section.name, chats: list, section });
  }
  let days = 0;
  for (const day of ["Today", "Yesterday", "Earlier"] as const) {
    const list = newest.filter((chat) => !chat.pinned && !(chat.sectionId && known.has(chat.sectionId)) && (active.has(chat.id) ? "Today" : dayBucket(completedOf(chat), now)) === day);
    if (list.length) days = groups.push({ key: "day:" + day, title: day, chats: list });
  }
  // And when every chat is in a section, a place to take one out.
  if (dragging && !days) groups.push({ key: "none", title: "None", chats: [] });
  return groups;
}

/**
 * Unread above recent chats. Pass the local day to split recent chats into dated sections.
 * Pinned chats have their own row. During a drag the drop targets appear above the list.
 */
export function arrangeChatsFlat(chats: ChatSummary[], sections: Section[] | undefined, { dragging = false, active = NO_ACTIVE, today }: { dragging?: boolean; active?: ReadonlySet<string>; today?: number } = {}): ChatGroup[] {
  const unread: ChatSummary[] = [];
  const recent: ChatSummary[] = [];
  for (const chat of chats) {
    if (chat.pinned) continue;
    if (isChatsPageUnread(chat)) unread.push(chat);
    else recent.push(chat);
  }
  const compare = threadComparator(active);
  const groups: ChatGroup[] = [];
  if (dragging) {
    groups.push({ key: "pinned", title: "Pinned", chats: [] });
    for (const section of sections ?? []) groups.push({ key: "section:" + section.id, title: section.name, chats: [], section });
  }
  if (unread.length) groups.push({ key: "unread", title: "Unread", chats: unread.sort(compare) });
  if (today !== undefined) groups.push(...arrangeChats(recent, undefined, today, { active }));
  else if (recent.length || dragging) groups.push({ key: "recent", title: "Recent", chats: recent.sort(compare) });
  return groups;
}

/** What the chips over the Chats list show: every chat, the unread ones, the ones with a turn under way, or one of the person's sections. */
export type ChatFilter = "all" | "unread" | "running" | `section:${string}`;

/** The chats with a turn under way: the computer's live `active` list, and any chat with a reply being written. */
export function runningChatIds(live: { active?: readonly string[]; streams?: Readonly<Record<string, unknown>> } | undefined): Set<string> {
  return new Set([...(live?.active ?? []), ...Object.keys(live?.streams ?? {})]);
}

/**
 * `runningChatIds` as one string. A screen asks the store for this, not for `live`, so it hears of a
 * turn starting or ending and of nothing else that `live` carries (requests, typing, queues).
 */
export function runningKey(live: Parameters<typeof runningChatIds>[0]): string {
  return [...runningChatIds(live)].sort().join("\n");
}
// Worked out once per `live`, whoever asks.
let keyedLive: AppState["parts"]["live"];
let keyOfLive = "";
/** A store selector for `runningKey`: a list hears of a turn starting or ending, and of nothing else `live` carries. */
export function selectRunning(state: Pick<AppState, "parts">): string {
  const live = state.parts.live;
  if (live !== keyedLive) {
    keyedLive = live;
    keyOfLive = runningKey(live);
  }
  return keyOfLive;
}
export const runningFromKey = (key: string): Set<string> => new Set(key ? key.split("\n") : []);

/** The chats a chip shows. A section that is gone shows every chat. */
export function chatsForFilter<T extends Pick<ChatSummary, "id" | "sectionId" | "matchedSectionIds">>(chats: T[], filter: ChatFilter, sections: Section[] | undefined, unread: ReadonlySet<string>, running: ReadonlySet<string> = new Set()): T[] {
  if (filter === "unread") return chats.filter((chat) => unread.has(chat.id));
  if (filter === "running") return chats.filter((chat) => running.has(chat.id));
  if (filter.startsWith("section:")) {
    const id = filter.slice("section:".length);
    if (!sections?.some((section) => section.id === id)) return chats;
    return chats.filter((chat) => chat.sectionId === id || chat.matchedSectionIds?.includes(id));
  }
  return chats;
}

export type ChatChip = { value: ChatFilter; label: string; count?: number };

/**
 * The chips, in their usual order: All, Unread (with its count, only for someone who may read chats),
 * Running (with its count), then each section. `order` is the person's own order (`prefs.chatChipOrder`, synced with the desktop app
 * as `settings.chatChipOrder`): the chips it names come first, in its order, and any it doesn't
 * name (a new section) follow in the usual order.
 */
export function chatChips(sections: Section[] | undefined, unreadCount: number, canView: boolean, runningCount = 0, order: readonly string[] = []): ChatChip[] {
  const usual: ChatChip[] = [
    { value: "all", label: "All" },
    ...(canView ? [{ value: "unread" as const, label: "Unread", ...(unreadCount ? { count: unreadCount } : {}) }] : []),
    { value: "running", label: "Running", ...(runningCount ? { count: runningCount } : {}) },
    ...(sections ?? []).map((section) => ({ value: ("section:" + section.id) as ChatFilter, label: section.name })),
  ];
  return inChipOrder(usual, order);
}

/**
 * The chip order after `value` is dropped at `index` among the others. The leftmost chip is the one
 * the Chats screen opens on. Chips in `saved` this screen doesn't show (the desktop app's Archived
 * chip) keep their place after the rest, so the two apps can share one order.
 */
export function withChipAt(chips: readonly ChatChip[], value: ChatFilter, index: number, saved?: readonly string[]): ChatFilter[] {
  return mergedChipOrder(chipAt(chips, value, index), saved) as ChatFilter[];
}

/** The chip order with `value` one place left (-1) or right (1), or null when it is already at that end. */
export function withChipMoved(chips: readonly ChatChip[], value: ChatFilter, by: -1 | 1, saved?: readonly string[]): ChatFilter[] | null {
  const next = chipMoved(chips, value, by);
  return next && (mergedChipOrder(next, saved) as ChatFilter[]);
}

/** The list as a flat run of items: each group's heading, then its chats unless the section is folded. */
export type ListItem = { key: string; kind: "head"; group: string } | { key: string; kind: "row"; group: string; chatId: string };
export function listItems(groups: ChatGroup[], folded: readonly string[]): ListItem[] {
  const items: ListItem[] = [];
  for (const group of groups) {
    items.push({ key: "head:" + group.key, kind: "head", group: group.key });
    if (group.section && folded.includes(group.section.id)) continue;
    for (const chat of group.chats) items.push({ key: "chat:" + chat.id, kind: "row", group: group.key, chatId: chat.id });
  }
  return items;
}

/**
 * The group a dragged chat is over: the one whose heading and rows span `center` (the list's own
 * coordinates), else the nearest. `ys` and `hs` are each item's top and height. Archived chats are
 * no place to drop. Runs on the UI thread.
 */
export function groupAt(items: readonly ListItem[], ys: readonly number[], hs: readonly number[], center: number): string {
  "worklet";
  let best = "";
  let bestDistance = Infinity;
  let start = -1;
  for (let i = 0; i <= items.length; i++) {
    if (i < items.length && items[i]!.kind !== "head") continue;
    if (start >= 0 && items[start]!.group !== "archived") {
      const top = ys[start] ?? 0;
      const bottom = (ys[i - 1] ?? 0) + (hs[i - 1] ?? 0);
      const distance = center < top ? top - center : center > bottom ? center - bottom : 0;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = items[start]!.group;
      }
    }
    start = i;
  }
  return best;
}

/** A place a dragged chat can be dropped on: Pinned, or one of the person's sections. Its `key` is a group's, as `chatDropPlan` takes it. */
export type DropTarget = { key: string; title: string };

/**
 * The places that show over the list while a chat is dragged: Pinned, then each section in the
 * person's order. The list itself is no target: letting go anywhere else puts the chat back.
 */
export function dropTargets(sections: readonly Section[] | undefined): DropTarget[] {
  return [{ key: "pinned", title: "Pinned" }, ...(sections ?? []).map((section) => ({ key: "section:" + section.id, title: section.name }))];
}

/** Where a drop target is on the screen (the window's coordinates). */
export type TargetRect = { x: number; y: number; w: number; h: number };

/**
 * The drop target under the finger: its place in `rects`, or -1 over none of them. A target reaches
 * `slop` points past its edges, so the gaps between two are not dead; of two that both reach the
 * finger, the nearer middle wins. Only these few frames are tested, never the list's rows. Runs on
 * the UI thread.
 */
export function targetAt(rects: readonly TargetRect[], x: number, y: number, slop = 4): number {
  "worklet";
  let best = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    if (!rect || x < rect.x - slop || x > rect.x + rect.w + slop || y < rect.y - slop || y > rect.y + rect.h + slop) continue;
    const dx = x - (rect.x + rect.w / 2);
    const dy = y - (rect.y + rect.h / 2);
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}

/**
 * What dropping a chat on a group asks of the computer: Pinned pins it; a section puts it there and
 * unpins it, so it shows there; a day's group (or "No section") takes it out of its section.
 * Undefined when nothing changes.
 */
export function chatDropPlan(chat: Pick<ChatSummary, "pinned" | "sectionId">, sections: Section[] | undefined, group: string): { pinned?: boolean; sectionId?: string | null } | undefined {
  const own = sectionOfChat(chat, sections)?.id;
  const plan: { pinned?: boolean; sectionId?: string | null } = {};
  if (group === "pinned") {
    if (!chat.pinned) plan.pinned = true;
  } else if (group.startsWith("section:")) {
    const id = group.slice("section:".length);
    if (!sections?.some((section) => section.id === id)) return undefined;
    if (chat.pinned) plan.pinned = false;
    if (own !== id) plan.sectionId = id;
  } else if (group === "recent") {
    // The one list under the chips holds every chat, in a section or not: a drop there only unpins.
    if (chat.pinned) plan.pinned = false;
  } else if (group === "none" || group.startsWith("day:")) {
    if (chat.pinned) plan.pinned = false;
    if (own) plan.sectionId = null;
  } else return undefined;
  return Object.keys(plan).length ? plan : undefined;
}

/** The section a chat is in, or undefined when it is in none (or in one that is gone). */
export const sectionOfChat = (chat: Pick<ChatSummary, "sectionId">, sections: Section[] | undefined) => (chat.sectionId ? sections?.find((section) => section.id === chat.sectionId) : undefined);

/** "Move to section": each section (the chat's own marked), "None", then "New section…". The bots' menu on Home has the same words. */
export function moveChoices(chat: Pick<ChatSummary, "sectionId">, sections: Section[] | undefined): { id: string; title: string; on: boolean }[] {
  const list = sections ?? [];
  const own = sectionOfChat(chat, list);
  return [
    ...list.map((section) => ({ id: "section:" + section.id, title: section.name, on: own?.id === section.id })),
    { id: "section:none", title: "None", on: !own },
    { id: "section:new", title: "New section…", on: false },
  ];
}

/** One computer as the Sections sheet sees it: live is online and synced; filing is "chat-sections-v1". */
export type SectionHost = { id: string; name: string; live: boolean; filing: boolean; canView: boolean };
/** One computer's sections in the Sections sheet. Changes go to that computer only, and only while `editable`. */
export type SectionShelf = { host: string; name: string; sections: Section[]; editable: boolean };

/** The Sections sheet: each computer that keeps sections, with its own in their order, empty ones too. */
export function sectionShelves(sections: readonly Section[] | undefined, hosts: readonly SectionHost[], primary: string | null): SectionShelf[] {
  return hosts.filter((host) => host.filing).map((host) => ({
    host: host.id,
    name: host.name,
    sections: (sections ?? []).filter((section) => hostOfId(section.id, primary) === host.id),
    editable: host.live && host.canView,
  }));
}

/** One computer's section order after `id` is dropped at `index` among its others, or null when nothing moves. */
export function sectionsMoved(ids: readonly string[], id: string, index: number): string[] | null {
  if (!ids.includes(id)) return null;
  const next = ids.filter((one) => one !== id);
  next.splice(Math.max(0, Math.min(index, next.length)), 0, id);
  return next.join("\n") === ids.join("\n") ? null : next;
}

/**
 * The chip order to save after one computer's sections are put in `next` order, so the picker shows
 * the new order even when the person saved one. `chips` are the chips as shown. The leftmost chip
 * (the default view) and every other chip keep their places; that computer's other section chips
 * trade places among themselves. Null when the saved order names none of them or already follows.
 */
export function chipOrderForSections(chips: readonly ChatChip[], next: readonly string[], saved: readonly string[]): string[] | null {
  const moved = new Set<string>(next.map(id => `section:${id}`));
  if (!saved.some((value) => moved.has(value))) return null;
  const values: string[] = chips.map(chip => chip.value);
  const queue = [...moved].filter(value => value !== values[0] && values.includes(value));
  const order = values.map((value, at) => (at > 0 && moved.has(value) ? queue.shift() ?? value : value));
  return order.some((value, i) => value !== values[i]) ? mergedChipOrder(order, saved) : null;
}

/** The order to send for "Move up" and "Move down" on a section, or null when it is first or last. */
export function sectionMoves(sections: Section[], id: string): { up: string[] | null; down: string[] | null } {
  const ids = sections.map((section) => section.id);
  const at = ids.indexOf(id);
  const swap = (other: number) => {
    if (at < 0 || other < 0 || other >= ids.length) return null;
    const next = [...ids];
    [next[at], next[other]] = [next[other]!, next[at]!];
    return next;
  };
  return { up: swap(at - 1), down: swap(at + 1) };
}
