// A sideways swipe between bots' Main chats (Face spec page 18), for the parts of a chat outside its
// list: the face in the header and an empty chat. The list has its own in chat/FeedTouch.tsx, where
// cards, code and the person's own bubbles keep their gestures.
import { type ReactNode, useContext } from "react";
import { I18nManager, type StyleProp, View, type ViewStyle } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { MESSAGE_SWIPE, turnRelease } from "@/features/chat/messageSwipe";
import { haptic } from "@/ui";
import { edgeSafeHitSlop, leadingDirection } from "@/ui/edgeSwipe";
import { BotTurn } from "@/ui/touchTargets";

export function BotSwipe({ style, children }: { style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const turn = useContext(BotTurn);
  const x = turn?.x;
  const direction = leadingDirection(Boolean(I18nManager?.isRTL));
  const armed = useSharedValue(false);
  const go = (step: 1 | -1) => turn?.step(step);
  const pan = usePanGesture({
    enabled: !!turn,
    maxPointers: 1,
    hitSlop: edgeSafeHitSlop(),
    activeOffsetX: [-MESSAGE_SWIPE.ACTIVATE_X, MESSAGE_SWIPE.ACTIVATE_X],
    failOffsetY: [-MESSAGE_SWIPE.FAIL_Y, MESSAGE_SWIPE.FAIL_Y],
    onUpdate: (event) => {
      "worklet";
      if (x) x.value = event.translationX;
      const now = turnRelease(event.translationX * direction, 0) !== 0;
      if (now && !armed.value) scheduleOnRN(haptic.select);
      armed.value = now;
    },
    onDeactivate: (event) => {
      "worklet";
      const step = event.canceled ? 0 : turnRelease(event.translationX * direction, event.velocityX * direction);
      armed.value = false;
      if (x) x.value = withSpring(0, { damping: 20, stiffness: 260 });
      if (step) scheduleOnRN(go, step);
    },
  });
  return <GestureDetector gesture={pan}><View collapsable={false} style={style}>{children}</View></GestureDetector>;
}
