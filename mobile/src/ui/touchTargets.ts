// What a list's rows tell the list about a touch that begins on them, so the rows need no gestures
// of their own (src/features/chat/FeedTouch.tsx has the list's). A part of a row says what a hold,
// a double tap or a sideways swipe would do there, from its plain `onTouchStart`; the innermost
// part to speak for a kind in one touch has it. Outside such a list the context is null, and a
// message brings its own hold (`MessageHold` in LinkHold.tsx).
import { createContext } from "react";
import type { SharedValue } from "react-native-reanimated";

export type TouchClaim = {
  /** A hold on this part. */
  hold?: () => void;
  /** Two taps on this part. `id` says which part, so two taps on two different ones are no double tap. */
  twice?: { id: string; run: () => void };
  /** A sideways swipe on this part: it moves the part whose id this is, and replies when `reply` is there. */
  swipe?: { id: string; reply?: () => void };
  /** Plain reading matter: where the chat can move between bots, a sideways swipe on it does that instead. */
  turn?: boolean;
  /** This part scrolls sideways itself (code, a table), so a swipe on it never moves between bots. */
  own?: boolean;
};

export type TouchTargetsApi = {
  /** Called from a part's `onTouchStart` with that event. */
  claim: (event: { nativeEvent: unknown }, claim: TouchClaim) => void;
};

export const TouchTargets = createContext<TouchTargetsApi | null>(null);

/** Moving between bots' Main chats. `x` is how far the finger has gone, for the face that follows it. Null in any other chat. */
export type BotTurnApi = { step: (step: 1 | -1) => void; x: SharedValue<number> };
export const BotTurn = createContext<BotTurnApi | null>(null);
