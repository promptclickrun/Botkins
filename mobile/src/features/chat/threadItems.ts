// Pinned and dated sections share the same chat rows. Keep stable keys across moves and
// reuse unchanged items so a change to one chat redraws only its row.
// The flat typed array, its stable keys and the equality by content follow T3 Code's thread list
// (apps/mobile/src/features/threads/threadListV2.ts, MIT; see THIRD-PARTY-NOTICES.txt).
// No React Native imports, so tests/thread-items.test.ts runs it.
import type { Bot, ChatSummary, MessagePin } from "@/link/types";
import { chatBotId } from "../home/briefActivity";
import type { ChatGroup } from "./sections";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { CHANNEL_PREVIEW, channelInfo, type ChannelProject } from "./channelRows";
import type { ChildWorkRow } from "./childWork";
import { messagePinKey } from "./messagePins";
import { plainPreview } from "./preview";
import { readToggleForChat } from "./readSwipe";

export type LabelItem = { type: "label"; key: string; title: string; open: boolean };
export type ChannelsItem = { type: "channels"; key: string; count: number; canCreate: boolean; open: boolean; preview: boolean | null };
export type PinItem = { type: "pin"; key: string; chat: ChatSummary; title: string; pin: MessagePin };
export type ChatItem = {
  type: "chat";
  key: string;
  chat: ChatSummary;
  title: string;
  participants: readonly (Bot | undefined)[];
  preview: string;
  running: boolean;
  unread: boolean;
  /** The computer it is on, in the unified view. */
  hostName: string | undefined;
  /** It is the chat open beside the list (two panes). */
  picked: boolean;
  /** What a swipe sets `unread` to, or null when the row has no such action. */
  nextUnread: boolean | null;
  /** It can be dragged onto Pinned or a section. */
  movable: boolean;
};
/** Separate from the title so a tall list of workers cannot keep an offscreen spinner running. */
export type WorkersItem = { type: "workers"; key: string; rows: readonly ChildWorkRow[] };
export type ArchivedItem = { type: "archived"; key: string; count: number; open: boolean };
export type EmptyItem = { type: "empty"; key: string; text: string };
export type ThreadItem = ChannelsItem | LabelItem | PinItem | ChatItem | WorkersItem | ArchivedItem | EmptyItem;

/** What every row is worked out from besides its own chat. */
export type ThreadEnv = {
  bots: ReadonlyMap<string, Bot>;
  projects?: ReadonlyMap<string, ChannelProject>;
  /** Two computers in one list: a row names its own. */
  unified: boolean;
  canView: boolean;
  canChat: boolean;
  /** Chats can be filed: the person may chat and the computer keeps sections. */
  movable: boolean;
  /** The chat open beside the list, or null. */
  markedId: string | null;
  workers: ReadonlyMap<string, readonly ChildWorkRow[]> | undefined;
  running: ReadonlySet<string>;
};

export type ThreadListInput = {
  channels?: readonly ChatSummary[];
  canCreateChannel?: boolean;
  browsing?: boolean;
  pinned: readonly ChatSummary[];
  groups: readonly ChatGroup[];
  folded: ReadonlySet<string>;
  pins: readonly { chat: ChatSummary; title: string; pin: MessagePin }[];
  /** How many archived chats the Archived row counts; none means no row. */
  archivedCount: number;
  archivedOpen: boolean;
  /** The archived chats to draw under their row, in order (none while it is closed). */
  archived: readonly ChatSummary[];
  /** What to say when there is nothing to list. */
  emptyText: string;
  env: ThreadEnv;
};

const haystacks = new WeakMap<object, WeakMap<ChatSummary, string>>();
/** A channel is also searchable by its purpose. Project details may change independently of a chat. */
export function chatHaystack(chat: ChatSummary, bots: ReadonlyMap<string, Bot>, projects?: ThreadEnv["projects"]): string {
  let held = haystacks.get(bots);
  if (!held) haystacks.set(bots, (held = new WeakMap()));
  let text = held.get(chat);
  if (text === undefined) {
    const names = (chat.botIds ?? [chat.botId]).map((id) => bots.get(id)?.name ?? "").join(" ");
    text = (chat.title + " " + names + " " + (chat.last?.text ?? "")).toLowerCase();
    if (chat.topicChannel) text += " " + chat.topicChannel.purpose.toLowerCase();
    held.set(chat, text);
  }
  const project = chat.projectChat && chat.projectId && projects?.get(chat.projectId);
  if (project) return text + " " + (project.name + " " + (project.description ?? "")).toLowerCase();
  return text;
}

const sameRows = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) => a === b || (!!a && !!b && a.length === b.length && a.every((row, index) => row === b[index]));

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
        a.title === other.title &&
        sameRows(a.participants, other.participants) &&
        a.preview === other.preview &&
        a.running === other.running &&
        a.unread === other.unread &&
        a.hostName === other.hostName &&
        a.picked === other.picked &&
        a.nextUnread === other.nextUnread &&
        a.movable === other.movable
      );
    }
    case "workers":
      return sameRows(a.rows, (b as WorkersItem).rows);
    case "pin": {
      const other = b as PinItem;
      return a.chat === other.chat && a.title === other.title && a.pin === other.pin;
    }
    case "label":
      return a.title === (b as LabelItem).title && a.open === (b as LabelItem).open;
    case "channels": {
      const other = b as ChannelsItem;
      return a.count === other.count && a.open === other.open && a.canCreate === other.canCreate && a.preview === other.preview;
    }
    case "archived":
      return a.count === (b as ArchivedItem).count && a.open === (b as ArchivedItem).open;
    case "empty":
      return a.text === (b as EmptyItem).text;
  }
}

export function threadItemType(item: ThreadItem): string {
  return item.type;
}
export const threadItemKey = (item: ThreadItem) => item.key;

// Every bot's Main chat has the same title, so its row is named for the bot.
const titleOf = (chat: ChatSummary, bot: Bot | undefined) => (chat.main && bot?.name) || chat.title || bot?.name || "Chat";

function chatItem(chat: ChatSummary, env: ThreadEnv): ChatItem {
  const bot = env.bots.get(chatBotId(chat)) ?? env.bots.get(chat.botId);
  const group = !!chat.botIds && chat.botIds.length > 1;
  const channel = channelInfo(chat, chat.projectId ? env.projects?.get(chat.projectId) : undefined);
  const title = channel?.title ?? titleOf(chat, bot);
  const author = group ? chat.last?.botId ? env.bots.get(chat.last.botId) : undefined : bot;
  // A message another bot or an outside agent sent is theirs, never "You": it carries no author.
  const speaker = (chat.last?.from ?? chat.last?.handoffFrom)?.name?.trim() ||
    (chat.last?.role === "user" ? "You" : chat.last?.role === "assistant" && author?.name !== title ? author?.name : undefined);
  return {
    type: "chat",
    key: "chat:" + chat.id,
    chat,
    title,
    participants: group ? chat.botIds!.map((id) => env.bots.get(id)) : [bot],
    preview: channel?.purpose || (chat.last ? (speaker ? speaker + ": " : "") + (plainPreview(chat.last.text) || "View message") : "No messages yet"),
    running: env.running.has(chat.id),
    unread: !!chat.unread && !isRoutineChat(chat),
    hostName: env.unified ? chat.hostName || bot?.hostName : undefined,
    picked: env.markedId === chat.id,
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
  let before: Pick<ThreadEnv, "bots" | "projects" | "unified" | "canView" | "canChat" | "movable"> | undefined;

  return function build({ channels = [], canCreateChannel = false, browsing = false, pinned, groups, folded, pins, archivedCount, archivedOpen, archived, emptyText, env }) {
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
      const sameProject = !chat.projectChat || before?.projects === env.projects;
      if (steady && sameProject && earlier?.type === "chat" && earlier.chat === chat && earlier.picked === (env.markedId === chat.id) && earlier.running === env.running.has(chat.id)) {
        next.set(key, earlier);
        items.push(earlier);
      } else {
        keep(chatItem(chat, env));
      }
      const rows = env.workers?.get(chat.id);
      if (rows?.length) keep({ type: "workers", key: "workers:" + chat.id, rows });
    };

    const header = (id: string, title: string) => {
      const key = "label:" + id;
      const open = !folded.has(key);
      keep({ type: "label", key, title, open });
      return open;
    };
    if (channels.length || canCreateChannel) {
      const key = "label:channels";
      const open = !folded.has(key);
      const preview = browsing && channels.length > CHANNEL_PREVIEW ? folded.has("channels:more") : null;
      keep({ type: "channels", key, open, preview, count: channels.length, canCreate: canCreateChannel });
      if (open) (preview ? channels.slice(0, CHANNEL_PREVIEW) : channels).forEach(chatRow);
    }
    if (pinned.length && header("pinned", "Pinned")) pinned.forEach(chatRow);
    if (pins.length && header("pins", "Pinned messages")) {
      for (const { chat, title, pin } of pins) {
        const key = "pin:" + chat.id + ":" + messagePinKey(pin);
        if (!next.has(key)) keep({ type: "pin", key, chat, title, pin });
      }
    }
    const recent = channels.length ? groups.find(group => group.key.startsWith("day:")) : undefined;
    for (const group of groups) if (header(group.key, group === recent ? "Recent threads" : group.title)) group.chats.forEach(chatRow);
    if (!channels.length && !pinned.length && !pins.length && !groups.length && !archived.length) keep({ type: "empty", key: "empty", text: emptyText });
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
