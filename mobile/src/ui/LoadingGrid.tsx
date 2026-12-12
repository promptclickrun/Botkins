import { useEffect, useState } from "react";
import { Image, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withRepeat, withTiming } from "react-native-reanimated";
import { useTheme } from "./theme";
import { useLoopLedger, useMotion } from "./useMotion";

export const LOADING_GRID_DELAY_MS = 120;

export type LoadingGridProps = {
  delay?: number;
  size?: number;
  cellSize?: number;
  gap?: number;
  label?: string;
  style?: StyleProp<ViewStyle>;
};

export function LoadingGrid({ delay = LOADING_GRID_DELAY_MS, cellSize = 15, gap = 4,
  size = 3 * cellSize + 2 * gap, label = "Loading", style }: LoadingGridProps) {
  const [shown, setShown] = useState(delay <= 0);
  const { dark } = useTheme();
  const moving = useMotion(shown);
  useLoopLedger("LoadingGrid", moving);
  const clock = useSharedValue(0);
  useEffect(() => {
    setShown(delay <= 0);
    if (delay <= 0) return;
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);
  useEffect(() => {
    clock.value = 0;
    if (!moving) return;
    clock.value = withRepeat(withTiming(1, { duration: 3000, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(clock);
  }, [clock, moving]);
  const orbit = useAnimatedStyle(() => ({ transform: [{ rotate: `${clock.value * 360}deg` }] }));
  const beam = useAnimatedStyle(() => ({ transform: [{ rotate: `${19 * Math.sin(clock.value * Math.PI * 2) - 5}deg` }] }));
  if (!shown) return null;
  const d = size * .9;
  const dot = Math.max(3, size * .04);
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label} accessibilityLiveRegion="polite" style={style}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <View style={{ width: d, height: d, borderRadius: d / 2, overflow: "hidden" }}>
          <Image source={dark ? require("../../assets/cove/beacon-night.jpg") : require("../../assets/cove/beacon-day.jpg")} fadeDuration={0} style={{ width: d, height: d }} />
          <Animated.View style={[{ position: "absolute", left: -.008 * d, top: -.306 * d, width: 1.4 * d, height: 1.4 * d, justifyContent: "center" }, beam]}>
            <View style={{ width: 0, height: 0, borderLeftColor: "#ffe49988", borderColor: "transparent", borderLeftWidth: .7 * d, borderTopWidth: .1 * d, borderBottomWidth: .1 * d }} />
          </Animated.View>
        </View>
        <Animated.View style={[{ position: "absolute", width: size, height: size, borderRadius: size / 2, borderWidth: 1, borderColor: "#8093a450", borderTopColor: "#eda43b" }, orbit]}>
          <View style={{ position: "absolute", top: size * .1464 - dot / 2 - 1, right: size * .1464 - dot / 2 - 1, width: dot, height: dot, borderRadius: dot / 2, backgroundColor: "#efa839" }} />
        </Animated.View>
      </View>
    </View>
  );
}
