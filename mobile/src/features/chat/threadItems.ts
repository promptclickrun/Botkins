// The Threads list as one flat run of typed items for a recycling list: rows of pinned faces,
// pinned messages, Unread, Recent, and the Archived row with its chats. An item keeps its
// object while what it shows is the same, so a change to one chat redraws one row; everything a row
// shows that is worked out from the whole list (its bot, its title and preview, when, whether it is
// the chat open beside the list) is on the item, never in the list's `extraData`.
// The flat typed array, its stable keys and the equality by content follow T3 Code's thread list
// (apps/mobile/src/features/threads/threadListV2.ts, MIT; see THIRD-PARTY-NOTICES.txt).
// No React Native imports, so tests/thread-items.test.ts runs it.
import type { Bot, ChatSummary, MessagePin } from "@/link/types";
import { ago } from "@/state/time";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import type { ChildWorkRow } from "./childWork";
import { messagePinKey } from "./messagePins";
import { plainPreview } from "./preview";
import { readToggleForChat } from "./readSwipe";
import type { ChatGroup } from "./sections";

/** Pinned chats sit three to a row above the list. */
export const FACES_PER_ROW = 3;

/** One pinned chat as a face: its bot (or a group's first two), its name, and whether it is unread. */
export type FaceEntry = { chat: ChatSummary; bot: Bot | undefined; first: Bot | undefined; second: Bot | undefined; group: boolean; title: string; unread: boolean };
export type FacesItem = { type: "faces"; key: string; faces: FaceEntry[] };
export type LabelItem = { type: "label"; key: string; title: string };
export type PinItem = { type: "pin"; key: string; chat: ChatSummary; title: string; pin: MessagePin };
export type ChatItem = {
  type: "chat";
  key: string;
  chat: ChatSummary;
  /** The chat's bot; a group chat's two faces are `first` and `second`. */
  bot: Bot | undefined;
  first: Bot | undefined;
  second: Bot | undefined;
  group: boolean;
  title: string;
  preview: string;
  /** When, as the row says it ("5m", "Mon"), and the moment those words stop being true. */
  time: string;
  timeUntil: number;
  unread: boolean;
  /** The computer it is on, in the unified view. */
  hostName: string | undefined;
  /** It is the chat open beside the list (two panes). */
  picked: boolean;
  /** Subagents and teammates under it ("child-work-v1"). */
  workers: readonly ChildWorkRow[] | undefined;
  /** What a swipe sets `unread` to, or null when the row has no such action. */
  nextUnread: boolean | null;
  /** It can be dragged onto Pinned or a section. */
  movable: boolean;
};
export type ArchivedItem = { type: "archived"; key: string; count: number; open: boolean };
export type EmptyItem = { type: "empty"; key: string; text: string };
export type ThreadItem = FacesItem | LabelItem | PinItem | ChatItem | ArchivedItem | EmptyItem;

/** What every row is worked out from besides its own chat. */
export type ThreadEnv = {
  bots: ReadonlyMap<string, Bot>;
  /** Two computers in one list: a row names its own. */
  unified: boolean;
  canView: boolean;
  canChat: boolean;
  /** Chats can be filed: the person may chat and the computer keeps sections. */
  movable: boolean;
  /** The chat open beside the list, or null. */
  markedId: string | null;
  workers: ReadonlyMap<string, readonly ChildWorkRow[]> | undefined;
  now: number;
};

export type ThreadListInput = {
  /** Pinned chats, in order: the row of faces. */
  pinned: readonly ChatSummary[];
  pins: readonly { chat: ChatSummary; title: string; pin: MessagePin }[];
  /** Nonempty groups of unpinned chats in display order. */
  groups: readonly ChatGroup[];
  /** How many archived chats the Archived row counts; none means no row. */
  archivedCount: number;
  archivedOpen: boolean;
  /** The archived chats to draw under their row, in order (none while it is closed). */
  archived: readonly ChatSummary[];
  /** What to say when there is nothing to list. */
  emptyText: string;
  env: ThreadEnv;
};

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;

/**
 * `ago(time, now)` and the moment it next changes: the next minute for "5m", the next hour or
 * midnight for "2h", midnight for "Yesterday" and a weekday, never for a date. A list of a thousand
 * chats then formats a time again only when its words can have changed.
 */
export function timeLabel(time: number | undefined, now: number): { label: string; until: number } {
  const label = ago(time, now);
  if (!time) return { label, until: Infinity };
  const diff = now - time;
  if (diff < 60_000) return { label, until: time + 60_000 };
  if (diff < 3_600_000) return { label, until: time + (Math.floor(diff / 60_000) + 1) * 60_000 };
  const midnight = new Date(now).setHours(24, 0, 0, 0);
  // Eight days back is a date whatever the clocks did in between; nearer, the words turn at midnight.
  if (diff > WEEK + DAY) return { label, until: Infinity };
  return { label, until: Math.min(midnight, time + (Math.floor(diff / 3_600_000) + 1) * 3_600_000) };
}

const haystacks = new WeakMap<object, WeakMap<ChatSummary, string>>();
/** What a search looks in for one chat: its title, its bots' names and its last message, in lower case. Worked out once per chat. */
export function chatHaystack(chat: ChatSummary, bots: ReadonlyMap<string, Bot>): string {
  let held = haystacks.get(bots);
  if (!held) haystacks.set(bots, (held = new WeakMap()));
  let text = held.get(chat);
  if (text === undefined) {
    const names = (chat.botIds ?? [chat.botId]).map((id) => bots.get(id)?.name ?? "").join(" ");
    text = (chat.title + " " + names + " " + (chat.last?.text ?? "")).toLowerCase();
    held.set(chat, text);
  }
  return text;
}

const sameRows = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) => a === b || (!!a && !!b && a.length === b.length && a.every((row, index) => row === b[index]));

const sameFace = (a: FaceEntry, b: FaceEntry) => a.chat === b.chat && a.bot === b.bot && a.first === b.first && a.second === b.second && a.title === b.title && a.unread === b.unread;

/**
 * Whether two items draw the same row. The list is told so (`itemsAreEqual`), and the builder below
 * keeps the earlier object when they do.
 */
export function threadItemsEqual(a: ThreadItem, b: ThreadItem): boolean {
  if (a === b) return true;
  if (a.type !== b.type || a.key !== b.key) return false;
  switch (a.type) {
    case "chat": {
      const other = b as ChatItem;
      return (
        a.chat === other.chat &&
        a.bot === other.bot &&
        a.first === other.first &&
        a.second === other.second &&
        a.title === other.title &&
        a.preview === other.preview &&
        a.time === other.time &&
        a.unread === other.unread &&
        a.hostName === other.hostName &&
        a.picked === other.picked &&
        a.nextUnread === other.nextUnread &&
        a.movable === other.movable &&
        sameRows(a.workers, other.workers)
      );
    }
    case "faces": {
      const other = b as FacesItem;
      return a.faces.length === other.faces.length && a.faces.every((face, index) => sameFace(face, other.faces[index]!));
    }
    case "pin": {
      const other = b as PinItem;
      return a.chat === other.chat && a.title === other.title && a.pin === other.pin;
    }
    case "label":
      return a.title === (b as LabelItem).title;
    case "archived":
      return a.count === (b as ArchivedItem).count && a.open === (b as ArchivedItem).open;
    case "empty":
      return a.text === (b as EmptyItem).text;
  }
}

/** The list pools rows by this: a chat with workers under it is a taller row than one without. */
export function threadItemType(item: ThreadItem): string {
  return item.type === "chat" && item.workers ? "chat-workers" : item.type;
}
export const threadItemKey = (item: ThreadItem) => item.key;

const titleOf = (chat: ChatSummary, bot: Bot | undefined) => chat.title || bot?.name || "Chat";

function face(chat: ChatSummary, bots: ReadonlyMap<string, Bot>): FaceEntry {
  const bot = bots.get(chat.botId);
  const group = !!chat.botIds && chat.botIds.length > 1;
  return {
    chat,
    bot,
    first: group ? bots.get(chat.botIds![0]!) : undefined,
    second: group ? bots.get(chat.botIds![1]!) : undefined,
    group,
    title: titleOf(chat, bot),
    unread: !!chat.unread && !isRoutineChat(chat),
  };
}

function chatItem(chat: ChatSummary, env: ThreadEnv): ChatItem {
  const { bot, first, second, group, title, unread } = face(chat, env.bots);
  // A message another bot or an outside agent sent is theirs, never "You": it carries no author.
  const speaker = (chat.last?.from ?? chat.last?.handoffFrom)?.name?.trim() || (chat.last?.role === "user" ? "You" : group && chat.last?.botId ? env.bots.get(chat.last.botId)?.name : undefined);
  const { label, until } = timeLabel(chat.time, env.now);
  return {
    type: "chat",
    key: "chat:" + chat.id,
    chat,
    bot,
    first,
    second,
    group,
    title,
    preview: chat.last ? (speaker ? speaker + ": " : "") + plainPreview(chat.last.text) : "No messages yet",
    time: label,
    timeUntil: until,
    unread,
    hostName: env.unified ? chat.hostName || bot?.hostName : undefined,
    picked: env.markedId === chat.id,
    workers: env.workers?.get(chat.id),
    nextUnread: readToggleForChat(chat, env)?.nextUnread ?? null,
    movable: env.movable && !chat.archived,
  };
}

/**
 * Builds the list's items, keeping each earlier item whose row is unchanged, and the earlier array
 * when every item is. One per mounted list (`useState(createThreadItems)`): it remembers the last
 * list it built.
 */
export function createThreadItems(): (input: ThreadListInput) => ThreadItem[] {
  let held = new Map<string, ThreadItem>();
  let last: ThreadItem[] = [];
  let before: Pick<ThreadEnv, "bots" | "unified" | "canView" | "canChat" | "movable"> | undefined;

  return function build({ pinned, pins, groups, archivedCount, archivedOpen, archived, emptyText, env }) {
    // The same bots and rights as last time: a row whose chat is the same object draws the same.
    const steady = !!before && before.bots === env.bots && before.unified === env.unified && before.canView === env.canView && before.canChat === env.canChat && before.movable === env.movable;
    const next = new Map<string, ThreadItem>();
    const items: ThreadItem[] = [];
    const keep = (item: ThreadItem) => {
      const earlier = held.get(item.key);
      const kept = earlier && threadItemsEqual(earlier, item) ? earlier : item;
      next.set(kept.key, kept);
      items.push(kept);
    };
    const chatRow = (chat: ChatSummary) => {
      const key = "chat:" + chat.id;
      // A chat listed twice (it cannot be, but a key must never repeat in a recycling list) is drawn once.
      if (next.has(key)) return;
      const earlier = held.get(key);
      if (steady && earlier?.type === "chat" && earlier.chat === chat && earlier.picked === (env.markedId === chat.id) && earlier.workers === env.workers?.get(chat.id) && env.now < earlier.timeUntil) {
        next.set(key, earlier);
        items.push(earlier);
        return;
      }
      keep(chatItem(chat, env));
    };

    for (let at = 0; at < pinned.length; at += FACES_PER_ROW) {
      keep({ type: "faces", key: "faces:" + at / FACES_PER_ROW, faces: pinned.slice(at, at + FACES_PER_ROW).map((chat) => face(chat, env.bots)) });
    }
    if (pins.length) {
      keep({ type: "label", key: "label:pins", title: "Pinned messages" });
      for (const { chat, title, pin } of pins) {
        const key = "pin:" + chat.id + ":" + messagePinKey(pin);
        if (!next.has(key)) keep({ type: "pin", key, chat, title, pin });
      }
    }
    if (!pinned.length && !pins.length && !groups.length && !archived.length) keep({ type: "empty", key: "empty", text: emptyText });
    for (const group of groups) {
      keep({ type: "label", key: "label:" + group.key, title: group.title });
      for (const chat of group.chats) chatRow(chat);
    }
    if (archivedCount > 0) {
      keep({ type: "archived", key: "archived", count: archivedCount, open: archivedOpen });
      for (const chat of archived) chatRow(chat);
    }

    held = next;
    before = env;
    if (items.length === last.length && items.every((item, index) => item === last[index])) return last;
    last = items;
    return items;
  };
}
