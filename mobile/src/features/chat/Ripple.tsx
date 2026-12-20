import { memo, useContext } from "react";
import { Animated, StyleSheet, View } from "react-native";
import { useTheme } from "@/ui";
import { ChatPhase } from "@/ui/chatMotion";
import { FEED } from "./feedModel";

// Sample a soft rise and fall once. Native interpolation fills the frames between these
// points. Each dot is back at its starting position and opacity before the shared rest.
const inputRange = Array.from({ length: 33 }, (_, i) => i / 32);
const dots = [0, 1, 2].map(index => {
  const wave = inputRange.map(t => {
    const x = (t - 0.1875 * index) / 0.5;
    return x <= 0 || x >= 1 ? 0 : Math.sin(Math.PI * x) ** 2;
  });
  return {
    lift: { inputRange, outputRange: wave.map(n => -5 * n) },
    opacity: { inputRange, outputRange: wave.map(n => 0.72 + 0.28 * n) },
  };
});

export const Ripple = memo(function Ripple() {
  const { colors } = useTheme();
  const phase = useContext(ChatPhase);
  return (
    <View testID="chat-ripple" pointerEvents="none" accessible accessibilityLabel="Agent working"
      style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5,
        width: 76, height: FEED.RIPPLE_HEIGHT, borderRadius: 21, borderTopLeftRadius: 6,
        backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
      {dots.map(({ lift, opacity }, index) => (
        <Animated.View key={index} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.muted,
          opacity: phase?.interpolate(opacity) ?? 1, transform: [{ translateY: phase?.interpolate(lift) ?? 0 }] }} />
      ))}
    </View>
  );
});
