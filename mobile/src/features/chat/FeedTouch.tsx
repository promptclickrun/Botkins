// The open chat's gestures, once for the whole list: a hold opens a message's drawer, a double tap
// selects its text, a sideways swipe replies to it or shows its time. A row has none of its own.
// When a touch begins on a row, its parts say what each of those would do there (`TouchTargets`,
// from their plain `onTouchStart`), and the list's one hold, one double tap and one swipe act on
// that. So mounting a row makes no gesture handler, no shared value and no animated style, however
// many rows are mounted; the swipe's style is put on the one row under the finger.
//
// The three are native gestures for the same reasons as before: a hold must win over the text's own
// long press, two quick presses on a view do not both arrive as taps, and the swipe moves on the UI
// thread. A touch that begins where nothing spoke for it (a gap, a button, a card's own control)
// makes the hold and the double tap give up at once, so a long or a double press there is still a press.
import { CornerUpLeft } from "lucide-react-native";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { I18nManager, Platform, useWindowDimensions, View } from "react-native";
import { GestureDetector, GestureStateManager, useCompetingGestures, useLongPressGesture, usePanGesture, useTapGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { haptic, T, useTheme } from "@/ui";
import { EDGE_SWIPE, edgeSafeHitSlop, leadingDirection } from "@/ui/edgeSwipe";
import { HOLD_MS } from "@/ui/Tap";
import { BotTurn, type TouchClaim, TouchTargets, type TouchTargetsApi } from "@/ui/touchTargets";
import { EdgeRail } from "@/ui/windowRegion";
import { MESSAGE_SWIPE, peekOpacity, swipeDrawn, swipeRelease, swipeStartsAt, turnRelease } from "./messageSwipe";
import { DOUBLE_TAP_MS, useSelecting } from "./selecting";

const SPRING = { damping: 20, stiffness: 260 };

// Disabling cancels the current recognition. Re-enable immediately for the next finger, even if
// this view never gets touch end. Unlike fail(tag) from JS, configuration needs no attached detector.
function yieldTouch(enabled: SharedValue<boolean>) {
  enabled.value = false;
  enabled.value = true;
}

type SwipeLook = {
  /** The id of the part the swipe would move: the one under the finger since the last touch began. */
  row: StoreApi<string | null>;
  moving: object;
  replyMark: object;
  stamp: object;
};
const FeedSwipe = createContext<SwipeLook | null>(null);

/** Around a chat's list: its rows' holds, double taps and swipes are recognized here. */
export function FeedTouch({ children }: { children: ReactNode }) {
  const { width } = useWindowDimensions();
  const rtl = Boolean(I18nManager?.isRTL);
  const rail = useContext(EdgeRail);
  const leadingGuard = Platform.OS === "ios" ? EDGE_SWIPE.CHAT_ZONE : MESSAGE_SWIPE.EDGE_GUARD;
  const replyDir = leadingDirection(rtl);
  // What the touch under way would do, said by the row's parts as it began.
  const [touch] = useState(() => ({ event: null as unknown, hold: undefined as TouchClaim["hold"], twice: undefined as TouchClaim["twice"], swipe: undefined as TouchClaim["swipe"], turn: undefined as TouchClaim["turn"], own: undefined as TouchClaim["own"], lastTwice: undefined as string | undefined }));
  const [row] = useState(() => createStore<string | null>(() => null));
  const x = useSharedValue(0);
  const armed = useSharedValue(false);
  /**
   * What a swipe may do in this touch: 0 nothing, 1 show the time, 2 reply as well, 3 move between bots; -1 while it is
   * not known yet. The touch begins on the UI thread, and what is under the finger is said from JS a
   * moment later (`onTouchStart` below): until then nothing is decided, so a busy JS thread makes a
   * swipe start a little late rather than fail, and the last touch's answer is never used for this one.
   */
  const may = useSharedValue(0);
  const down = useSharedValue({ x: 0, y: 0 });

  const fireHold = () => {
    if (!touch.hold) return;
    haptic.tap();
    touch.hold();
  };
  const fireTwice = () => {
    if (touch.twice && touch.twice.id === touch.lastTwice) touch.twice.run();
  };
  const fireReply = () => touch.swipe?.reply?.();
  // In a bot's Main chat a swipe on its words goes to the next bot (Face spec page 18).
  const turn = useContext(BotTurn);
  const turnX = turn?.x;
  const fireTurn = (step: 1 | -1) => turn?.step(step);

  const holdEnabled = useSharedValue(true);
  const twiceEnabled = useSharedValue(true);
  const hold = useLongPressGesture({
    enabled: holdEnabled,
    minDuration: HOLD_MS,
    onActivate: () => {
      "worklet";
      scheduleOnRN(fireHold);
    },
  });
  const twice = useTapGesture({
    enabled: twiceEnabled,
    numberOfTaps: 2,
    maxDelay: DOUBLE_TAP_MS,
    onActivate: () => {
      "worklet";
      scheduleOnRN(fireTwice);
    },
  });
  // The swipe takes the touch only after a clear sideways move on a message, away from both screen
  // edges (messageSwipe.ts): the list's scroll, the back swipe and the scroll timeline keep theirs.
  const pan = usePanGesture({
    manualActivation: true,
    hitSlop: edgeSafeHitSlop(),
    onTouchesDown: (event) => {
      "worklet";
      const first = event.allTouches[0];
      if (first) down.value = { x: first.absoluteX, y: first.absoluteY };
      armed.value = false;
      may.value = -1;
      // A bubble still springing back from the last swipe is put back at once: the one sliding style is about to move to this touch's row.
      if (x.value !== 0) x.value = 0;
      if (first && !swipeStartsAt(first.absoluteX, width, rtl, rail, leadingGuard)) {
        GestureStateManager.fail(event.handlerTag);
      }
    },
    onTouchesMove: (event) => {
      "worklet";
      const first = event.allTouches[0];
      if (!first) return;
      const dx = first.absoluteX - down.value.x;
      const dy = first.absoluteY - down.value.y;
      if (Math.abs(dy) > MESSAGE_SWIPE.FAIL_Y) GestureStateManager.fail(event.handlerTag);
      else if (Math.abs(dx) >= MESSAGE_SWIPE.ACTIVATE_X) {
        if (!swipeStartsAt(down.value.x, width, rtl, rail, leadingGuard) || may.value === 0) GestureStateManager.fail(event.handlerTag);
        else if (may.value > 0) GestureStateManager.activate(event.handlerTag);
        // Not known yet: the next move decides.
      }
    },
    onUpdate: (event) => {
      "worklet";
      if (may.value === 3) {
        if (turnX) turnX.value = event.translationX;
        const far = turnRelease(event.translationX * replyDir, 0) !== 0;
        if (far && !armed.value) scheduleOnRN(haptic.select);
        armed.value = far;
        return;
      }
      const canReply = may.value > 1;
      const logicalDx = event.translationX * replyDir;
      x.value = swipeDrawn(canReply ? logicalDx : Math.min(0, logicalDx)) * replyDir;
      const nowArmed = swipeRelease(logicalDx, canReply) === "reply";
      if (nowArmed && !armed.value) scheduleOnRN(haptic.select);
      armed.value = nowArmed;
    },
    onDeactivate: (event) => {
      "worklet";
      const logicalDx = event.translationX * replyDir;
      if (may.value === 3) {
        const step = event.canceled ? 0 : turnRelease(logicalDx, event.velocityX * replyDir);
        armed.value = false;
        if (turnX) turnX.value = withSpring(0, SPRING);
        if (step) scheduleOnRN(fireTurn, step);
        return;
      }
      if (!event.canceled && swipeRelease(logicalDx, may.value > 1) === "reply") scheduleOnRN(fireReply);
      armed.value = false;
      x.value = withSpring(0, SPRING);
    },
  });
  const gesture = useCompetingGestures(pan, hold, twice);

  const moving = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const replyMark = useAnimatedStyle(() => {
    const logical = x.value * replyDir;
    return { opacity: logical > 0 ? Math.min(1, logical / MESSAGE_SWIPE.REPLY_X) : 0 };
  }, [replyDir]);
  const stamp = useAnimatedStyle(() => ({ opacity: peekOpacity(x.value * replyDir) }), [replyDir]);
  const look = useMemo<SwipeLook>(() => ({ row, moving, replyMark, stamp }), [row, moving, replyMark, stamp]);

  const targets = useMemo<TouchTargetsApi>(() => ({
    claim(event, claim) {
      // A part can hear of a touch the list didn't (it is drawn outside the list's own view): it starts the touch then.
      if (touch.event !== event.nativeEvent) Object.assign(touch, { event: event.nativeEvent, hold: undefined, twice: undefined, swipe: undefined, turn: undefined, own: undefined });
      if (claim.hold && !touch.hold) touch.hold = claim.hold;
      if (claim.twice && !touch.twice) touch.twice = claim.twice;
      if (claim.swipe && !touch.swipe) touch.swipe = claim.swipe;
      touch.turn ||= claim.turn;
      touch.own ||= claim.own;
    },
  }), [touch]);

  return (
    <TouchTargets.Provider value={targets}>
      <FeedSwipe.Provider value={look}>
        <GestureDetector gesture={gesture}>
          <View
            collapsable={false}
            style={{ flex: 1 }}
            // Before the row's parts hear of the touch: what the last touch would have done is forgotten.
            onTouchStartCapture={(event) => {
              touch.lastTwice = touch.twice?.id;
              Object.assign(touch, { event: event.nativeEvent, hold: undefined, twice: undefined, swipe: undefined, turn: undefined, own: undefined });
            }}
            // After they did: what nobody spoke for gives up, and the swipe knows what it may do.
            onTouchStart={() => {
              if (!touch.hold) yieldTouch(holdEnabled);
              if (!touch.twice) yieldTouch(twiceEnabled);
              const turns = !!turn && !!touch.turn;
              may.value = turns ? (touch.own || useSelecting.getState().id ? 0 : 3) : touch.swipe ? (touch.swipe.reply ? 2 : 1) : 0;
              const id = turns ? null : touch.swipe?.id ?? null;
              if (row.getState() !== id) row.setState(id, true);
            }}
          >
            {children}
          </View>
        </GestureDetector>
      </FeedSwipe.Provider>
    </TouchTargets.Provider>
  );
}

/** A part of a row that a double tap acts on (a message's text: it becomes selectable). One tap does nothing here, so a link inside still opens. */
export function TwiceTarget({ id, onTwice, children }: { id: string; onTwice: () => void; children: ReactNode }) {
  const targets = useContext(TouchTargets);
  return (
    <View collapsable={false} onTouchStart={(event) => targets?.claim(event, { twice: { id, run: onTwice } })}>
      {children}
    </View>
  );
}

/**
 * A bubble that swipes: right replies (the same as Reply in its drawer), left shows its time. It is
 * a still view until a touch begins on it; then it wears the list's one swipe style and its marks.
 */
export function SwipeTarget({ id, onReply, time, format, turn, children }: { /** A bot's own words: see TouchClaim.turn. */ turn?: boolean; id: string; /** Left out where the chat takes no messages: then only the time peek. */ onReply?: () => void; time?: number; format: (time: number) => string; children: ReactNode }) {
  const targets = useContext(TouchTargets);
  const look = useContext(FeedSwipe);
  if (!targets || !look) return <>{children}</>;
  return (
    <SwipeBody id={id} onReply={onReply} time={time} format={format} turn={turn} targets={targets} look={look}>
      {children}
    </SwipeBody>
  );
}

function SwipeBody({ id, onReply, time, format, turn, targets, look, children }: { turn?: boolean; id: string; onReply?: () => void; time?: number; format: (time: number) => string; targets: TouchTargetsApi; look: SwipeLook; children: ReactNode }) {
  const { colors } = useTheme();
  const touched = useStore(look.row, (row) => row === id);
  return (
    <View onTouchStart={(event) => targets.claim(event, { swipe: onReply || time ? { id, reply: onReply } : undefined, turn })}>
      {touched && !!onReply && (
        <Animated.View key="reply" pointerEvents="none" style={[{ position: "absolute", left: 4, top: 0, bottom: 0, justifyContent: "center" }, look.replyMark]}>
          <CornerUpLeft size={18} color={colors.muted} strokeWidth={2.2} />
        </Animated.View>
      )}
      {touched && !!time && (
        <Animated.View key="time" pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={[{ position: "absolute", right: 4, top: 0, bottom: 0, justifyContent: "center" }, look.stamp]}>
          <T variant="caption" color="muted">
            {format(time)}
          </T>
        </Animated.View>
      )}
      <Animated.View key="body" style={touched ? look.moving : undefined}>
        {children}
      </Animated.View>
    </View>
  );
}
