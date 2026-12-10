// What a list's rows tell the list about a touch that begins on them, so the rows need no gestures
// of their own (src/features/chat/FeedTouch.tsx has the list's). A part of a row says what a hold,
// a double tap or a sideways swipe would do there, from its plain `onTouchStart`; the innermost
// part to speak for a kind in one touch has it. Outside such a list the context is null, and a
// message brings its own hold (`MessageHold` in LinkHold.tsx).
import { createContext } from "react";

export type TouchClaim = {
  /** A hold on this part. */
  hold?: () => void;
  /** Two taps on this part. `id` says which part, so two taps on two different ones are no double tap. */
  twice?: { id: string; run: () => void };
  /** A sideways swipe on this part: it moves the part whose id this is, and replies when `reply` is there. */
  swipe?: { id: string; reply?: () => void };
};

export type TouchTargetsApi = {
  /** Called from a part's `onTouchStart` with that event. */
  claim: (event: { nativeEvent: unknown }, claim: TouchClaim) => void;
};

export const TouchTargets = createContext<TouchTargetsApi | null>(null);
