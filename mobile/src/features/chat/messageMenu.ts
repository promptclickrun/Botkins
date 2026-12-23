// What a held message offers, in the drawer that opens from the bottom (MessageSheet.tsx, the owner's
// layout, 2026-11-28): a row of reactions first, then what to do with the message in the chat, then
// what to do with its words, then when it was sent. A reaction is one tap: it is sent at once and the
// drawer closes. The desktop's menu is the same (desktop/src/messageMenu.ts).
// Plain logic, tested by tests/message-menu.test.ts; the drawer is opened by messageMenuOpen.ts.
import type { CopyFormat } from "./messageExport";
import type { ReminderWhen } from "./messageReminder";

/** The eleven reactions in the drawer's first rows, in order. The twelfth place opens the emoji keyboard. */
export const QUICK_REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🔥", "👏", "🙏", "🤔", "👀"] as const;

/**
 * The first whole emoji in typed text, or nothing: a flag, a keycap, or a pictograph with its tones,
 * selectors and joins. For Android's keyboard; the iPhone reads it natively. Hermes has no Intl.Segmenter.
 */
export const firstEmoji = (text: string): string | null =>
  /[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]*)*/u.exec(text)?.[0] ?? null;

/** What the chat can do with a held message. Each is left out where it can't be done. */
export type MessageMenuActions = {
  react?: (emoji: string) => void;
  edit?: () => void;
  reply?: () => void;
  /** Open the in-sheet reminder picker to schedule a one-shot self-destructing reminder for this message. */
  remind?: {
    preview?: string;
    autoDelete?: boolean;
    schedule: (when: ReminderWhen) => Promise<void> | void;
  };
  /** Fork the chat from here, into a new chat. */
  fork?: () => void;
  /** A turn is under way, so forking waits. */
  busy?: boolean;
  /** Track this: one private Goals > Following up row for this message ("continuous-improvement-v1"). */
  track?: () => void;
  markUnread?: () => void;
  pin?: () => void;
  copy: () => void;
  /** Copy the message in a chosen format (Markdown, iMessage, PDF, TXT) when holding "Copy message". */
  copyFormat?: (format: CopyFormat) => void;
  /** Save the held A2UI or rich card to Photos as a PNG image. */
  saveCardImage?: () => void;
  /** Always-on Turn activity shortcut when the held reply belongs to a run with work. */
  activity?: { detail?: string; failed?: boolean; run: () => void };
  read?: () => void;
  stop?: () => void;
  select?: () => void;
  share?: () => void;
  /** The link the finger was on, when the hold began on one. */
  link?: { title: string; open?: () => void; copy: () => void; share: () => void };
};

export type MessageMenuTarget = {
  /** The reaction this person gave the message already, shown chosen. */
  mine?: string;
  /** When the message was sent. */
  time?: number;
  /** The message is pinned, so its item says Unpin. */
  pinned?: boolean;
  /** The reply is being read aloud, so its item says Stop reading. */
  reading?: boolean;
  actions: MessageMenuActions;
};

export type MenuItem = { id: string; label: string; subtitle?: string; tone?: "danger"; disabled?: boolean; run: () => void };

/**
 * The drawer's groups, top to bottom. A group with nothing in it is left out. The link the hold
 * began on comes first, as its own group, so a link's menu is still one hold away.
 */
export function messageMenuGroups(target: MessageMenuTarget): MenuItem[][] {
  const a = target.actions;
  const groups: MenuItem[][] = [];
  if (a.link) {
    const link = a.link;
    groups.push([
      ...(link.open ? [{ id: "link-open", label: "Open link", run: link.open }] : []),
      { id: "link-copy", label: "Copy link", run: link.copy },
      { id: "link-share", label: "Share link", run: link.share },
    ]);
  }
  if (a.saveCardImage) {
    groups.push([{ id: "save-card-image", label: "Save card as image", run: a.saveCardImage }]);
  }
  if (a.activity) {
    groups.push([{ id: "activity", label: "Turn activity", subtitle: a.activity.detail, tone: a.activity.failed ? "danger" : undefined, run: a.activity.run }]);
  }
  const chat: MenuItem[] = [];
  if (a.edit) chat.push({ id: "edit", label: "Edit as new message", run: a.edit });
  if (a.reply) chat.push({ id: "reply", label: "Reply", run: a.reply });
  if (a.remind) chat.push({ id: "remind", label: "Remind me", run: () => {} });
  if (a.track) chat.push({ id: "track", label: "Track this", run: a.track });
  if (a.fork) chat.push({ id: "fork", label: "Fork from here", disabled: a.busy, run: a.fork });
  if (a.markUnread) chat.push({ id: "unread", label: "Mark unread", run: a.markUnread });
  if (a.pin) chat.push({ id: "pin", label: target.pinned ? "Unpin message" : "Pin message", run: a.pin });
  if (chat.length) groups.push(chat);
  const words: MenuItem[] = [{ id: "copy", label: "Copy message", run: a.copy }];
  if (target.reading && a.stop) words.push({ id: "stop", label: "Stop reading", run: a.stop });
  else if (a.read) words.push({ id: "read", label: "Read aloud", run: a.read });
  if (a.select) words.push({ id: "select", label: "Select text", run: a.select });
  if (a.share) words.push({ id: "share", label: "Share", run: a.share });
  groups.push(words);
  return groups;
}

const dateLine = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const clockLine = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
/** When a message was sent, at the drawer's foot: "Nov 28, 2026 at 11:53 AM". */
export const sentLine = (time: number) => dateLine.format(time) + " at " + clockLine.format(time);
