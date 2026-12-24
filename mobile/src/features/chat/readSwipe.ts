// Leading-edge (swipe right) read/unread toggle for the Threads list:
// permission rules shared by the swipe action, hold menu, and accessibility actions,
// plus UI-thread swipe thresholds and rubber-band damping.
import type { ChatSummary } from "@/link/types";
import { EDGE_SWIPE_ZONE } from "@/ui/edgeSwipe";
import { isQuietRoutineChat } from "../../../link-host/routine-chat.mjs";

export const SWIPE_READ = {
  /** Horizontal inward travel before the swipe claims the touch (past DRAG.SWIPE_SLOP). */
  ACTIVATE_X: 16,
  /** Opposite horizontal travel that immediately fails the gesture (no trailing swipe). */
  FAIL_LEFT_X: -10,
  /** Vertical travel that immediately yields to list scrolling. */
  FAIL_Y: 10,
  /** Leading screen-edge margin (>= EDGE_SWIPE_ZONE) reserved for interactive back navigation. */
  EDGE_GUARD: Math.max(24, EDGE_SWIPE_ZONE),
  /** Trailing screen-edge margin reserved for side pane and forward navigation. */
  TRAILING_GUARD: EDGE_SWIPE_ZONE,
  /** Inward travel at which releasing toggles read/unread and triggers the haptic detent. */
  TRIGGER_X: 76,
  /** Maximum damped visual travel past the trigger threshold. */
  MAX_X: 112,
  /** Visual gap between the revealed action pill and the sliding row content. */
  GAP: 8,
} as const;

/** Whether a thread-row swipe starting at screen-space `x` leaves both navigation edge zones clear. */
export function readSwipeStartsAt(x: number, width: number, rtl: boolean = false): boolean {
  "worklet";
  if (width <= 0) return false;
  const leftGuard = rtl ? SWIPE_READ.TRAILING_GUARD : SWIPE_READ.EDGE_GUARD;
  const rightGuard = rtl ? SWIPE_READ.EDGE_GUARD : SWIPE_READ.TRAILING_GUARD;
  return x >= leftGuard && x <= width - rightGuard;
}

export type ReadToggle = {
  /** The `unread` flag to send to `api.setChatFlags(chat.id, { unread })`. */
  nextUnread: boolean;
  /** Compact label shown inside the revealed swipe pill. */
  swipeLabel: "Read" | "Unread";
  /** Full label used by the hold menu and VoiceOver accessibility action. */
  actionLabel: "Mark as read" | "Mark as unread";
  /** SF Symbol name for the native hold menu. */
  menuImage: "envelope.open" | "envelope.badge";
};

export type ReadTogglePermissions = {
  canView: boolean;
  canChat: boolean;
};

/**
 * Whether a chat row can toggle read/unread, and which state it transitions to.
 * Mirrors the hold-menu permission rules:
 * - Archived chats never get the action, and a routine's chat only while it is unread.
 * - `canChat` toggles both ways (`unread: !chat.unread`).
 * - View-only (`canView && !canChat`) may only mark an unread chat as read (`unread: false`).
 */
export function readToggleForChat(
  chat: Pick<ChatSummary, "unread" | "unreadFor" | "archived" | "schedules">,
  { canView, canChat }: ReadTogglePermissions,
): ReadToggle | null {
  if (chat.archived || isQuietRoutineChat(chat)) return null;
  if (canChat) {
    return chat.unread
      ? { nextUnread: false, swipeLabel: "Read", actionLabel: "Mark as read", menuImage: "envelope.open" }
      : { nextUnread: true, swipeLabel: "Unread", actionLabel: "Mark as unread", menuImage: "envelope.badge" };
  }
  if (canView && chat.unread) {
    return { nextUnread: false, swipeLabel: "Read", actionLabel: "Mark as read", menuImage: "envelope.open" };
  }
  return null;
}

/** Maps raw horizontal finger travel to damped rightward row shift (never negative). */
export function swipeOffset(translationX: number): number {
  "worklet";
  if (translationX <= 0) return 0;
  if (translationX <= SWIPE_READ.TRIGGER_X) return translationX;
  const extra = translationX - SWIPE_READ.TRIGGER_X;
  const room = SWIPE_READ.MAX_X - SWIPE_READ.TRIGGER_X;
  return SWIPE_READ.TRIGGER_X + room * (1 - Math.exp(-extra / (room * 2)));
}

/** Whether releasing at `translationX` should fire the read/unread toggle. */
export function shouldTriggerSwipe(translationX: number): boolean {
  "worklet";
  return translationX >= SWIPE_READ.TRIGGER_X;
}
