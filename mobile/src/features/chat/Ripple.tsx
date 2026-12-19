import { memo, useEffect } from "react";
import { Animated, StyleSheet, useAnimatedValue, View } from "react-native";
import { type StoreApi, useStore } from "zustand";
import { useLoopLedger, useMotion, useTheme } from "@/ui";
import { RIPPLE_PHASES, rippleLift, startRipple } from "../../../../desktop/src/shared/ripple";
import { FEED } from "./feedModel";

// One native value moves all three dots. Neither React nor the list sees the individual steps.
const dots = [0, 1, 2].map(dot => ({
  lift: { inputRange: RIPPLE_PHASES, outputRange: RIPPLE_PHASES.map(phase => -rippleLift(phase, dot)) },
  opacity: { inputRange: RIPPLE_PHASES, outputRange: RIPPLE_PHASES.map(phase => phase && !rippleLift(phase, dot) ? 0.72 : 1) },
}));

export const Ripple = memo(function Ripple({ active, inView }: { active: boolean; inView: StoreApi<boolean> }) {
  const { colors } = useTheme();
  const visible = useStore(inView);
  const moving = useMotion(active && visible);
  useLoopLedger("ChatRipple", moving, "steps");
  const phase = useAnimatedValue(0, { useNativeDriver: true });
  useEffect(() => {
    if (moving) return startRipple(n => phase.setValue(n));
  }, [moving, phase]);
  return (
    <View testID="chat-ripple" pointerEvents="none" accessible accessibilityLabel="Agent working"
      style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5,
        width: 76, height: FEED.RIPPLE_HEIGHT, marginBottom: FEED.GAP, borderRadius: 21, borderTopLeftRadius: 6,
        backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
      {dots.map(({ lift, opacity }, index) => (
        <Animated.View key={index} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.muted,
          opacity: phase.interpolate(opacity), transform: [{ translateY: phase.interpolate(lift) }] }} />
      ))}
    </View>
  );
});
