// What a message offers on a right-click, in the drawer that rises from the bottom of the chat
// (MessageDrawer.tsx; the owner's layout, 2026-11-28, the phone's too: mobile/src/features/chat/
// messageMenu.ts, whose test checks that both offer the same reactions). A row of reactions first,
// then what to do with the message in the chat, then what to do with its words, then when it was
// sent. A reaction is one click: it is sent at once and the drawer closes.

import type { CopyFormat } from "./shared/messageExport";
import type { ReminderWhen } from "./messageReminder";

/** The eleven reactions in the drawer's first rows, in order. The twelfth place opens the rest. */
export const QUICK_REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🔥", "👏", "🙏", "🤔", "👀"];
/** The rest, behind the twelfth place. */
export const MORE_REACTIONS = [
  "😀", "😊", "😍", "🥰", "😎", "🤩", "🥳", "😅", "😭", "😢", "😤", "😡",
  "🤯", "😴", "🙌", "💪", "🤝", "👌", "✌️", "🫡", "💯", "✅", "❌", "⚠️",
  "💡", "🚀", "⭐", "✨", "🎯", "📌", "📝", "🐛", "☕", "🍕", "🌮", "🎂",
];

/** What the chat can do with a message. Each is left out where it can't be done. */
export type MessageMenuActions = {
  react?: (emoji: string) => void;
  edit?: () => void;
  reply?: () => void;
  /** Open the in-drawer reminder picker to schedule a one-shot self-destructing reminder for this message. */
  remind?: {
    preview?: string;
    autoDelete?: boolean;
    schedule: (when: ReminderWhen) => Promise<void> | void;
  };
  /** Fork the chat from here, into a new chat. */
  fork?: () => void;
  forkLabel?: string;
  /** A turn is under way, so forking waits. */
  busy?: boolean;
  /** Track this: one private Goals > Following up row for this message ("continuous-improvement-v1"). */
  track?: () => void;
  markUnread?: () => void;
  pin?: () => void;
  copy: () => void;
  /** Copy in a chosen format (Markdown, iMessage, PDF, TXT) when holding "Copy message". */
  copyFormat?: (format: CopyFormat) => void;
  /** Save a right-clicked A2UI surface or rich card as a PNG image. */
  saveCardImage?: () => void;
  /** Open the turn's full activity drawer — always available on replies with run activity. */
  activity?: { detail?: string; failed?: boolean; run: () => void };
  read?: () => void;
  stop?: () => void;
  select?: () => void;
};

export type MessageMenuTarget = {
  /** The reaction this person gave the message already, shown chosen. */
  mine?: string;
  /** When the message was sent. */
  time?: number;
  pinned?: boolean;
  /** The reply is being read aloud, so its item says Stop reading. */
  reading?: boolean;
  actions: MessageMenuActions;
};

export type MenuItem = { id: string; label: string; subtitle?: string; tone?: "danger"; disabled?: boolean; run: () => void };

/** The drawer's groups, top to bottom. A group with nothing in it is left out. */
export function messageMenuGroups(target: MessageMenuTarget): MenuItem[][] {
  const a = target.actions;
  const groups: MenuItem[][] = [];
  if (a.saveCardImage) groups.push([{ id: "save-card-image", label: "Save card as image", run: a.saveCardImage }]);
  if (a.activity) {
    groups.push([{
      id: "activity",
      label: "Turn activity",
      subtitle: a.activity.detail,
      tone: a.activity.failed ? "danger" : undefined,
      run: a.activity.run,
    }]);
  }
  const chat: MenuItem[] = [];
  if (a.edit) chat.push({ id: "edit", label: "Edit as new message", run: a.edit });
  if (a.reply) chat.push({ id: "reply", label: "Reply", run: a.reply });
  if (a.remind) chat.push({ id: "remind", label: "Remind me", run: () => {} });
  if (a.track) chat.push({ id: "track", label: "Track this", run: a.track });
  if (a.fork) chat.push({ id: "fork", label: a.forkLabel ?? "Fork from here", disabled: a.busy, run: a.fork });
  if (a.markUnread) chat.push({ id: "unread", label: "Mark unread", run: a.markUnread });
  if (a.pin) chat.push({ id: "pin", label: target.pinned ? "Unpin chat" : "Pin chat", run: a.pin });
  if (chat.length) groups.push(chat);
  const words: MenuItem[] = [{ id: "copy", label: "Copy message", run: a.copy }];
  if (target.reading && a.stop) words.push({ id: "stop", label: "Stop reading", run: a.stop });
  else if (a.read) words.push({ id: "read", label: "Read aloud", run: a.read });
  if (a.select) words.push({ id: "select", label: "Select text", run: a.select });
  groups.push(words);
  return groups;
}

const dateLine = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const clockLine = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
/** When a message was sent, at the drawer's foot: "Nov 28, 2026 at 11:53 AM". */
export const sentLine = (time: number) => dateLine.format(time) + " at " + clockLine.format(time);

/** One emoji, typed or picked: the first emoji in the text, or nothing. */
export function firstEmoji(text: string): string | null {
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text.trim()))
    if (/\p{Extended_Pictographic}/u.test(segment)) return segment;
  return null;
}
