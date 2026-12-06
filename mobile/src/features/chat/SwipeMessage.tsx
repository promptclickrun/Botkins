// A message that answers a sideways swipe: right to reply (its text goes with the next message as a
// quote, as Reply in its menu does), left to show its time. It claims the touch only after a clear
// sideways move away from both screen edges (messageSwipe.ts), so the list's scroll, the back swipe,
// the drawer's pan and the scroll timeline keep theirs. One move on the UI thread; no loop runs.
import { CornerUpLeft } from "lucide-react-native";
import type { ReactNode } from "react";
import { useWindowDimensions, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { haptic, T, useTheme } from "@/ui";
import { MESSAGE_SWIPE, peekOpacity, swipeDrawn, swipeRelease, swipeStartsAt } from "./messageSwipe";

const SPRING = { damping: 20, stiffness: 260 };

export function SwipeMessage({ children, onReply, time, format }: { children: ReactNode; /** Left out where the chat takes no messages: then only the time peek. */ onReply?: () => void; time?: number; format: (time: number) => string }) {
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const x = useSharedValue(0);
  const armed = useSharedValue(false);
  const canReply = !!onReply;
  const reply = () => onReply?.();
  const pan = usePanGesture({
    activeOffsetX: [-MESSAGE_SWIPE.ACTIVATE_X, MESSAGE_SWIPE.ACTIVATE_X],
    failOffsetY: [-MESSAGE_SWIPE.FAIL_Y, MESSAGE_SWIPE.FAIL_Y],
    onBegin: () => {
      "worklet";
      armed.value = false;
    },
    onUpdate: (event) => {
      "worklet";
      if (!swipeStartsAt(event.absoluteX - event.translationX, width)) return;
      const drawn = swipeDrawn(canReply ? event.translationX : Math.min(0, event.translationX));
      x.value = drawn;
      const nowArmed = swipeRelease(event.translationX, canReply) === "reply";
      if (nowArmed && !armed.value) scheduleOnRN(haptic.select);
      armed.value = nowArmed;
    },
    onDeactivate: (event) => {
      "worklet";
      const start = event.absoluteX - event.translationX;
      if (!event.canceled && swipeStartsAt(start, width) && swipeRelease(event.translationX, canReply) === "reply") scheduleOnRN(reply);
      armed.value = false;
      x.value = withSpring(0, SPRING);
    },
  });
  const moving = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const replyMark = useAnimatedStyle(() => ({ opacity: x.value > 0 ? Math.min(1, x.value / MESSAGE_SWIPE.REPLY_X) : 0 }));
  const stamp = useAnimatedStyle(() => ({ opacity: peekOpacity(x.value) }));
  return (
    <GestureDetector gesture={pan}>
      <View>
        {canReply && (
          <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 4, top: 0, bottom: 0, justifyContent: "center" }, replyMark]}>
            <CornerUpLeft size={18} color={colors.muted} strokeWidth={2.2} />
          </Animated.View>
        )}
        {!!time && (
          <Animated.View pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={[{ position: "absolute", right: 4, top: 0, bottom: 0, justifyContent: "center" }, stamp]}>
            <T variant="caption" color="muted">
              {format(time)}
            </T>
          </Animated.View>
        )}
        <Animated.View style={moving}>{children}</Animated.View>
      </View>
    </GestureDetector>
  );
}
