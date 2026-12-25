// A surface the system gives no swipe to dismiss (a full-screen sheet on iPhone Duo, a chat's work
// page beside or over the chat) is dragged away here: down by the strip at its top, where its
// header is, or sideways from its leading edge. It follows the finger and comes back when let go
// early. Everything else inside keeps its own touches, and the surface's close button stays.
import type { ReactNode } from "react";
import { I18nManager, type StyleProp, useWindowDimensions, type ViewStyle } from "react-native";
import { GestureDetector, useCompetingGestures, usePanGesture } from "react-native-gesture-handler";
import Animated, { type SharedValue, useAnimatedStyle, useReducedMotion, useSharedValue, withDelay, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { EDGE_SWIPE, edgeStripHitSlop, leadingDirection, shouldCommitEdgeSwipe, shouldDismissSheetDown } from "./edgeSwipe";

const LEAVE_MS = 160;
/** Longer than a stack's own dismissal: a close that was refused (unsaved changes) gets its sheet back. */
const RETURN_MS = 600;

export function SwipeAway({ close, leaves = false, held = false, style, children }: {
  close: () => void;
  /** A sheet with `gestureEnabled: false`: the swipe down is off. The sideways one is Back, and stays. */
  held?: boolean;
  /** Closing removes the surface at once, with no transition of its own: it slides off first. */
  leaves?: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const { width, height } = useWindowDimensions();
  const reduceMotion = !!useReducedMotion();
  const rtl = I18nManager.isRTL;
  const direction = leadingDirection(rtl);
  const x = useSharedValue(0);
  const y = useSharedValue(0);

  const back = (offset: SharedValue<number>) => {
    "worklet";
    offset.value = reduceMotion ? withTiming(0, { duration: 120 }) : withSpring(0, { damping: 24, stiffness: 320, mass: 0.7 });
  };
  const away = (offset: SharedValue<number>, far: number) => {
    "worklet";
    if (leaves && !reduceMotion) {
      offset.value = withTiming(far, { duration: LEAVE_MS }, (done) => {
        if (done) scheduleOnRN(close);
      });
      return;
    }
    // The stack's own dismissal carries the sheet the rest of the way from where the finger left it.
    scheduleOnRN(close);
    offset.value = withDelay(RETURN_MS, withTiming(0, { duration: 0 }));
  };

  const side = usePanGesture({
    hitSlop: edgeStripHitSlop("leading", rtl),
    maxPointers: 1,
    activeOffsetX: direction * EDGE_SWIPE.ACTIVATE_X,
    failOffsetX: -direction * EDGE_SWIPE.FAIL_OPPOSITE_X,
    failOffsetY: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: (event) => {
      "worklet";
      x.value = Math.max(0, event.translationX * direction);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldCommitEdgeSwipe(event.translationX, event.velocityX, direction, width)) away(x, width);
      else back(x);
    },
  });
  const down = usePanGesture({
    enabled: !held,
    hitSlop: { top: 0, height: EDGE_SWIPE.SHEET_GRAB_HEIGHT },
    maxPointers: 1,
    activeOffsetY: 10,
    failOffsetY: -10,
    failOffsetX: [-EDGE_SWIPE.FAIL_Y, EDGE_SWIPE.FAIL_Y],
    onUpdate: (event) => {
      "worklet";
      y.value = Math.max(0, event.translationY);
    },
    onDeactivate: (event) => {
      "worklet";
      if (!event.canceled && shouldDismissSheetDown(event.translationY, event.velocityY)) away(y, height);
      else back(y);
    },
  });
  const gesture = useCompetingGestures(side, down);

  const moved = useAnimatedStyle(() => {
    // Reduce Motion: the surface dims under the finger in place of moving.
    if (reduceMotion) {
      const gone = Math.max(width > 0 ? x.value / width : 0, height > 0 ? y.value / height : 0);
      return { opacity: Math.max(0.25, 1 - gone), transform: [{ translateX: 0 }, { translateY: 0 }] };
    }
    return { opacity: 1, transform: [{ translateX: x.value * direction }, { translateY: y.value }] };
  }, [direction, reduceMotion, width, height]);

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View style={[style ?? { flex: 1 }, moved]}>{children}</Animated.View>
    </GestureDetector>
  );
}
