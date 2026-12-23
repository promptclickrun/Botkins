import { useEffect, useRef, useState } from "react";
import { Animated, Easing, Image, useAnimatedValue, View, type StyleProp, type ViewInstance, type ViewStyle } from "react-native";
import { useFaceMotion } from "./faceMotion";
import { useTheme } from "./theme";
import { useLoopLedger } from "./useMotion";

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
  const frame = useRef<ViewInstance>(null);
  const moving = useFaceMotion(frame, shown);
  useLoopLedger("LoadingGrid", moving);
  const clock = useAnimatedValue(0, { useNativeDriver: true });
  useEffect(() => {
    setShown(delay <= 0);
    if (delay <= 0) return;
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);
  useEffect(() => {
    clock.setValue(0);
    if (!moving) return;
    const run = Animated.loop(Animated.timing(clock, {
      toValue: 1, duration: 3000, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    }));
    run.start();
    return () => run.stop();
  }, [clock, moving]);
  if (!shown) return null;
  const orbit = clock.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  const beam = clock.interpolate({
    inputRange: [0, .125, .25, .375, .5, .625, .75, .875, 1],
    outputRange: ["-5deg", "8deg", "14deg", "8deg", "-5deg", "-18deg", "-24deg", "-18deg", "-5deg"],
  });
  const d = size * .9;
  const dot = Math.max(3, size * .04);
  return (
    <View ref={frame} collapsable={false} accessible accessibilityRole="progressbar" accessibilityLabel={label} accessibilityLiveRegion="polite" style={style}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <View style={{ width: d, height: d, borderRadius: d / 2, overflow: "hidden" }}>
          <Image source={dark ? require("../../assets/cove/beacon-night.jpg") : require("../../assets/cove/beacon-day.jpg")} fadeDuration={0} style={{ width: d, height: d }} />
          {/* The lamp sits at (69.2%, 39.4%) in both scenes. Rotate about that point. */}
          <Animated.View style={{ position: "absolute", left: -.008 * d, top: -.306 * d, width: 1.4 * d, height: 1.4 * d, justifyContent: "center", transform: [{ rotate: beam }] }}>
            <View style={{ width: 0, height: 0, borderLeftColor: "#ffe49988", borderColor: "transparent", borderLeftWidth: .7 * d, borderTopWidth: .1 * d, borderBottomWidth: .1 * d }} />
          </Animated.View>
        </View>
        <Animated.View style={{ position: "absolute", width: size, height: size, borderRadius: size / 2, borderWidth: 1, borderColor: "#8093a450", borderTopColor: "#eda43b", transform: [{ rotate: orbit }] }}>
          <View style={{ position: "absolute", top: size * .1464 - dot / 2 - 1, right: size * .1464 - dot / 2 - 1, width: dot, height: dot, borderRadius: dot / 2, backgroundColor: "#efa839" }} />
        </Animated.View>
      </View>
    </View>
  );
}
