// Swiping a message bubble sideways: right to reply to it (the quote goes with the next message),
// left to peek at its time. The numbers keep it out of the way of the rest of the screen:
// - the left edge stays the system's back swipe and the drawer's pan (EDGE_GUARD),
// - the right edge stays the scroll timeline's (TIMELINE_GUARD: its bar sits there),
// - an up or down move gives the touch to the list's scroll at once (FAIL_Y).
// Worklets, so they run on the UI thread; no React Native imports, so tests/message-swipe.test.ts runs them.

import { EDGE_SWIPE_ZONE, edgeSafeStartsAt } from "@/ui/edgeSwipe";

export const MESSAGE_SWIPE = {
  /** Sideways travel before the swipe takes the touch. */
  ACTIVATE_X: 18,
  /** Up or down travel that hands the touch to the list. */
  FAIL_Y: 10,
  /** Leading screen edge (>= EDGE_SWIPE_ZONE): native interactive back swipe and drawer. */
  EDGE_GUARD: Math.max(28, EDGE_SWIPE_ZONE),
  /** Trailing screen edge (>= EDGE_SWIPE_ZONE): trailing side pane / forward swipe and scroll timeline. */
  TIMELINE_GUARD: Math.max(36, EDGE_SWIPE_ZONE),
  /** Travel at which letting go replies (inward from leading) or how far the time is revealed (toward leading). */
  REPLY_X: 64,
  PEEK_X: 72,
  /** The furthest the bubble moves, with a rubber band past the trigger. */
  MAX_X: 96,
} as const;

/**
 * Whether a touch that starts at `x` on a screen `width` wide may start a swipe (mirrored for RTL).
 * `rail` is the side rail's width on each side (railEdges): the edge zones begin past it.
 */
export function swipeStartsAt(
  x: number, width: number, rtl = false,
  rail: { leading: number; trailing: number } = { leading: 0, trailing: 0 },
  leadingGuard?: number,
): boolean {
  "worklet";
  return edgeSafeStartsAt(x, width, rtl, (leadingGuard ?? MESSAGE_SWIPE.EDGE_GUARD) + rail.leading, MESSAGE_SWIPE.TIMELINE_GUARD + rail.trailing);
}

/** How far the bubble is drawn for a finger `dx` away: 1:1 up to the trigger, then damped, capped at MAX_X. */
export function swipeDrawn(dx: number): number {
  "worklet";
  const sign = dx < 0 ? -1 : 1;
  const travel = Math.abs(dx);
  const trigger = sign > 0 ? MESSAGE_SWIPE.REPLY_X : MESSAGE_SWIPE.PEEK_X;
  const drawn = travel <= trigger ? travel : trigger + (travel - trigger) * 0.35;
  return sign * Math.min(MESSAGE_SWIPE.MAX_X, drawn);
}

/** What letting go does: "reply" past the trigger to the right, nothing otherwise (the time peek springs back). */
export function swipeRelease(dx: number, canReply: boolean): "reply" | null {
  "worklet";
  return canReply && dx >= MESSAGE_SWIPE.REPLY_X ? "reply" : null;
}

/** How visible the revealed time is for a drawn offset: 0 to 1 as the bubble moves left. */
export function peekOpacity(drawn: number): number {
  "worklet";
  return drawn >= 0 ? 0 : Math.min(1, -drawn / MESSAGE_SWIPE.PEEK_X);
}

/** What letting go of a swipe between bots does, for a finger `dx` toward the trailing edge: 1 the next bot, -1 the one before. A short flick counts too. */
export function turnRelease(dx: number, velocity: number): 1 | -1 | 0 {
  "worklet";
  const far = Math.abs(dx) >= MESSAGE_SWIPE.REPLY_X || (Math.abs(dx) >= 24 && Math.abs(velocity) >= 600 && dx * velocity > 0);
  return !far ? 0 : dx < 0 ? 1 : -1;
}
