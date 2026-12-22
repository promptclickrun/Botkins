// The typing dots, with the marks of the turn's active calls to their left (LiveBubble.tsx supplies
// them). The dots stay mounted and slide by transform alone, so their beat holds as the marks change.
// Every movement runs on native animations while the chat's loop runs, and rests otherwise.
import { createContext, memo, type ReactNode, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Animated, Easing, StyleSheet, useAnimatedValue, View } from "react-native";
import { T, useTheme } from "@/ui";
import { ChatLoop, ChatSeen } from "@/ui/chatMotion";
import { FEED } from "./feedModel";
import { bubbleSize, type BubbleMarks, MARK_SETTLE_MS, MARK_SWAP_MS, markLeft, NO_MARKS } from "./liveMark";

/** The marks, from LiveBubble to the dots inside it. */
export const RippleMarks = createContext<BubbleMarks<ReactNode>>(NO_MARKS);

// Sample a soft rise and fall once. Native interpolation fills the frames between these
// points. The last dot lands as the loop restarts, so the wave never pauses.
const inputRange = Array.from({ length: 33 }, (_, i) => i / 32);
const dots = [0, 1, 2].map(index => {
  const wave = inputRange.map(t => {
    const x = (t - 0.1875 * index) / 0.625;
    return x <= 0 || x >= 1 ? 0 : Math.sin(Math.PI * x) ** 2;
  });
  return {
    lift: { inputRange, outputRange: wave.map(n => -5 * n) },
    opacity: { inputRange, outputRange: wave.map(n => 0.72 + 0.28 * n) },
  };
});
const breath = { inputRange, outputRange: inputRange.map(t => 1 + 0.07 * Math.sin(Math.PI * t) ** 2) };
const SWAP = Easing.bezier(0.2, 0.8, 0.22, 1);
const ENTER = { scale: { inputRange: [0, 1], outputRange: [0.6, 1] }, lift: { inputRange: [0, 1], outputRange: [5, 0] } };
const native = { useNativeDriver: true, isInteraction: false } as const;

/** One mark. It grows in when it joins a moving bubble, and leaves with its call. */
function Mark({ left, moving, children }: { left: number; moving: boolean; children: ReactNode }) {
  const phase = useContext(ChatLoop);
  const [enters] = useState(moving);
  const shown = useAnimatedValue(enters ? 0 : 1, { useNativeDriver: true });
  useEffect(() => {
    if (!moving) return shown.setValue(1);
    if (!enters) return;
    const grow = Animated.timing(shown, { toValue: 1, duration: MARK_SWAP_MS, easing: SWAP, ...native });
    grow.start();
    return () => grow.stop();
  }, [enters, moving, shown]);
  return (
    <Animated.View testID="ripple-mark" style={{ position: "absolute", left, top: 0, bottom: 0, width: 20, alignItems: "center", justifyContent: "center",
      opacity: shown, transform: [{ scale: shown.interpolate(ENTER.scale) }, { translateY: shown.interpolate(ENTER.lift) }] }}>
      <Animated.View style={{ transform: [{ scale: phase?.interpolate(breath) ?? 1 }] }}>{children}</Animated.View>
    </Animated.View>
  );
}

export const Ripple = memo(function Ripple() {
  const { colors } = useTheme();
  const phase = useContext(ChatLoop);
  const seen = useContext(ChatSeen);
  const next = useContext(RippleMarks);
  const [marks, setMarks] = useState(next);
  const latest = useRef(next);
  const settled = marks.key === next.key;
  useLayoutEffect(() => {
    latest.current = next;
  });
  useLayoutEffect(() => {
    if (settled) return;
    const show = () => setMarks(latest.current);
    // One short wait for a quick change, and only where someone would see it flash.
    if (!seen) return show();
    const timer = setTimeout(show, MARK_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settled, seen]);

  const moving = phase !== null;
  const { width, dots: x } = bubbleSize(marks.icons.length, marks.more);
  const slide = useAnimatedValue(x, { useNativeDriver: true });
  // A bubble that gets narrower keeps its width until its dots have moved in.
  const [held, setHeld] = useState(width);
  const at = useRef(x);
  useEffect(() => {
    const rest = () => {
      slide.setValue(x);
      setHeld(width);
    };
    if (at.current === x || !moving) {
      at.current = x;
      return rest();
    }
    at.current = x;
    const move = Animated.timing(slide, { toValue: x, duration: MARK_SWAP_MS, easing: SWAP, ...native });
    move.start(({ finished }) => finished && setHeld(width));
    return () => move.stop();
  }, [x, width, moving, slide]);

  return (
    <View testID="chat-ripple" pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ alignSelf: "flex-start", width: moving ? Math.max(width, held) : width, height: FEED.RIPPLE_HEIGHT, borderRadius: 21, borderTopLeftRadius: 6,
        backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
      {marks.icons.map(({ key, icon }, index) => <Mark key={key} left={markLeft(index)} moving={moving}>{icon}</Mark>)}
      {marks.more > 0 && (
        <View style={{ position: "absolute", left: markLeft(marks.icons.length), top: 0, bottom: 0, justifyContent: "center" }}>
          <T variant="caption" weight="600" color="ink2" maxFontSizeMultiplier={1}>{"+" + marks.more}</T>
        </View>
      )}
      {dots.map(({ lift, opacity }, index) => (
        <Animated.View key={index} style={{ position: "absolute", left: index * 13, top: FEED.RIPPLE_HEIGHT / 2 - 4, width: 8, height: 8, borderRadius: 4, backgroundColor: colors.muted,
          opacity: phase?.interpolate(opacity) ?? 1, transform: [{ translateY: phase?.interpolate(lift) ?? 0 }, { translateX: slide }] }} />
      ))}
    </View>
  );
});
