// The Threads list as one flat list of typed items, so only the items near the viewport are drawn
// (src/Pages.tsx, ChatList). The groups (Pinned, each section, Today, Yesterday, Earlier) stay
// groups on screen: every item knows its group, and each group knows where its items start and end.
import type { Chat } from "./types";
import type { ChatGroup } from "./chatSections";

export type ListItem<W = unknown> =
  /** A group's label, or a section's head with its fold button and ⋯. */
  | { kind: "head"; key: string; group: string; first: boolean }
  /** A chat's row. `top` and `bottom` say whether it starts or ends its group's card. */
  | { kind: "row"; key: string; group: string; chat: Chat; top: boolean; bottom: boolean }
  /** The subagents and teammates under a chat, in its card. */
  | { kind: "workers"; key: string; group: string; chatId: string; rows: W[]; top: false; bottom: boolean }
  /** An open section with no chats: "No chats here yet." */
  | { kind: "empty"; key: string; group: string };

export type ListGroup = {
  key: string;
  group: ChatGroup;
  /** Whether a section is open (always true for other groups). */
  open: boolean;
  /** Index of the group's head item, and of its last item. */
  start: number;
  end: number;
  /** A day group of chats in no section: these sit together in one place a chat can be dropped on. */
  loose: boolean;
};

export type FlatList<W = unknown> = { items: ListItem<W>[]; groups: ListGroup[]; byKey: Map<string, number> };

/**
 * The groups as one list of items. `folded` holds the sections folded shut; while searching every
 * section is open, so its matches show. `workers` gives the rows under a chat, when there are any.
 * `loose` says the day groups sit in one drop place (sections are shown and chats can move).
 */
export function flattenChatList<W>(
  groups: readonly ChatGroup[],
  { folded, query = "", workers, loose = false }: { folded?: ReadonlySet<string>; query?: string; workers?: (chatId: string) => W[] | undefined; loose?: boolean } = {},
): FlatList<W> {
  const items: ListItem<W>[] = [];
  const meta: ListGroup[] = [];
  const byKey = new Map<string, number>();
  const push = (item: ListItem<W>) => {
    byKey.set(item.key, items.length);
    items.push(item);
  };
  for (const group of groups) {
    const start = items.length;
    const open = group.kind !== "section" || !!query || !folded?.has(group.section.id);
    push({ kind: "head", key: "head:" + group.key, group: group.key, first: start === 0 });
    if (open && group.kind === "section" && !group.chats.length) push({ kind: "empty", key: "empty:" + group.key, group: group.key });
    if (open)
      group.chats.forEach((chat, i) => {
        const kids = workers?.(chat.id);
        const last = i === group.chats.length - 1;
        push({ kind: "row", key: chat.id, group: group.key, chat, top: i === 0, bottom: last && !kids?.length });
        if (kids?.length) push({ kind: "workers", key: chat.id + ":workers", group: group.key, chatId: chat.id, rows: kids, top: false, bottom: last });
      });
    meta.push({ key: group.key, group, open, start, end: items.length - 1, loose: loose && group.kind === "day" });
  }
  return { items, groups: meta, byKey };
}

/**
 * The indexes to draw: the window's range plus the ones that must stay (the row being dragged,
 * the row with focus, the open chat's row), sorted with no repeats. A dragged row that left the DOM
 * would end its drag, and a focused one would drop the focus.
 */
export function withKept(range: readonly number[], keep: readonly (number | undefined)[], count: number): number[] {
  const extra = keep.filter((i): i is number => i !== undefined && i >= 0 && i < count && !range.includes(i));
  if (!extra.length) return range as number[];
  return [...range, ...extra].sort((a, b) => a - b);
}

/**
 * The rows drawn in one group, as the stretches of neighbours that each get one card drawn behind
 * them. `shown` is what is drawn of the group, in order (anything with the item's `index`). A row
 * kept mounted far from the others (focused, dragged, a menu open) is a stretch of its own.
 *
 * The cards are only grounds: the list draws every row as a child of its group, keyed by its chat,
 * never inside a card, so a row keeps its element whatever is scrolled, focused or pressed.
 */
export type CardRun<V extends { index: number }> = { from: number; to: number; items: V[] };
export function cardRuns<V extends { index: number }>(shown: readonly V[], items: readonly ListItem[]): CardRun<V>[] {
  const runs: CardRun<V>[] = [];
  for (const v of shown) {
    const item = items[v.index];
    if (!item || (item.kind !== "row" && item.kind !== "workers")) continue;
    const last = runs.at(-1);
    if (last && last.to === v.index - 1) {
      last.to = v.index;
      last.items.push(v);
    } else runs.push({ from: v.index, to: v.index, items: [v] });
  }
  return runs;
}

/** How tall an item is before it has been measured: near enough that the scrollbar does not jump. */
export function estimateSize(item: ListItem | undefined, look: "page" | "column") {
  if (!item) return 0;
  if (item.kind === "head") return item.first ? 28 : look === "page" ? 52 : 38;
  if (item.kind === "empty") return 24;
  if (item.kind === "workers") return 34 * Math.max(1, item.rows.length);
  return (look === "page" ? 64 : 62) + (look === "page" && item.chat.projectId ? 18 : 0);
}

/** A message as one quiet preview line: its first lines of prose, without markdown marks. Tables and code are left out. */
export const previewOf = (text: string) =>
  text
    .slice(0, 600)
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .split("\n")
    .filter((line) => !/^\s*\|/.test(line))
    .join(" ")
    .replace(/(^|\s)[-+*]\s+(\[[ xX]\]\s+)?/g, " ")
    .replace(/[`*#>]+/g, "")
    .replace(/-{3,}/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

const previews = new WeakMap<object, string>();
/** `previewOf` for a message, worked out once per message object (the window keeps unchanged ones). */
export function previewOfMessage(message: { text?: string }): string {
  let preview = previews.get(message);
  if (preview === undefined) {
    preview = typeof message.text === "string" ? previewOf(message.text) : "";
    previews.set(message, preview);
  }
  return preview;
}

/** The start of the day `now` is in, by this computer's clock. */
export function startOfDay(now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start.getTime();
}

/** A list's time: the hour today, "Yesterday", the weekday this week, else the date. `today` is the start of today. */
export function shortTimeFrom(time: number, today: number) {
  if (!time) return "";
  if (time >= today) return new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (time >= today - 86400000) return "Yesterday";
  if (time >= today - 6 * 86400000) return new Date(time).toLocaleDateString(undefined, { weekday: "long" });
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** `next` when it holds other ids than `prev`, else `prev`: a set that only changes when its members do. */
export function sameSetOr<T>(prev: ReadonlySet<T> | undefined, next: ReadonlySet<T>): ReadonlySet<T> {
  if (prev && prev.size === next.size) {
    let same = true;
    for (const id of next)
      if (!prev.has(id)) {
        same = false;
        break;
      }
    if (same) return prev;
  }
  return next;
}
