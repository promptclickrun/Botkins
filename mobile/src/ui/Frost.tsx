// Progressive glass frost under floating header and footer chrome: content blurs smoothly as it
// approaches the screen edge, with blur radius increasing from imperceptible at `end` to deep
// frosted glass at the edge. On iOS (when Reduce Transparency is off), overlapping unmasked
// sibling BlurViews compound real live UIVisualEffectView backdrop blur without a CALayer.mask
// (which would disable UIVisualEffectView compositing). A light eased canvas mist keeps the
// status bar and floating controls crisp on every theme and backdrop without washing out the blur.
//
// Band slots stay mounted with stable keys and fixed intensities while `(whole, end)` transition
// smoothly on the UI thread, so adapting between expanded/collapsed chrome never flickers,
// remounts native UIVisualEffectViews, or pushes inner status-bar blur bands off-screen.
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useMemo, useRef } from "react";
import { Platform, StyleSheet } from "react-native";
import Animated, { Easing, type SharedValue, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { usePrefs } from "@/state/prefs";
import { backdropBaseColor } from "./backdrops";
import { buildFrostVeil, FROST_INTENSITIES, frostBandHeight } from "./frostBands";
import { useReduceTransparency } from "./Glass";
import { tint, useTheme } from "./theme";

export type FrostProps = {
  edge: "top" | "bottom";
  /** Strong blur reaches from the screen's edge to this many points in. */
  whole: number;
  /** Progressive blur begins and ends this many points in from the screen's edge. */
  end: number;
  /** Transition duration (ms) when `whole` or `end` changes dynamically. */
  duration?: number;
};

type BlurTint = "systemUltraThinMaterialDark" | "systemUltraThinMaterialLight";

function FrostBandSlice({
  index,
  intensity,
  top,
  blurTint,
  wholeVal,
  endVal,
}: {
  index: number;
  intensity: number;
  top: boolean;
  blurTint: BlurTint;
  wholeVal: SharedValue<number>;
  endVal: SharedValue<number>;
}) {
  const style = useAnimatedStyle(() => ({
    height: frostBandHeight(index, wholeVal.value, endVal.value),
  }));
  return (
    <Animated.View
      style={[{ position: "absolute", left: 0, right: 0, overflow: "hidden", ...(top ? { top: 0 } : { bottom: 0 }) }, style]}
    >
      <BlurView tint={blurTint} intensity={intensity} style={StyleSheet.absoluteFill} />
    </Animated.View>
  );
}

export function Frost({ edge, whole, end, duration = 180 }: FrostProps) {
  const { colors, dark } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const reduceTransparency = useReduceTransparency();
  const reducedMotion = useReducedMotion();

  const safeEnd = Number.isFinite(end) && end > 0 ? end : 0;
  const safeWhole = Number.isFinite(whole) && safeEnd > 0 ? Math.max(0, Math.min(safeEnd, whole)) : 0;

  const wholeVal = useSharedValue(safeWhole);
  const endVal = useSharedValue(safeEnd);
  const prevEnd = useRef(safeEnd);

  useEffect(() => {
    const hadSpan = prevEnd.current > 0;
    prevEnd.current = safeEnd;
    if (!hadSpan || safeEnd <= 0 || reducedMotion || duration <= 0) {
      wholeVal.value = safeWhole;
      endVal.value = safeEnd;
      return;
    }
    const config = { duration, easing: Easing.out(Easing.cubic) };
    wholeVal.value = withTiming(safeWhole, config);
    endVal.value = withTiming(safeEnd, config);
  }, [safeWhole, safeEnd, duration, reducedMotion, wholeVal, endVal]);

  const top = edge === "top";
  const liveBlur = Platform.OS === "ios" && !reduceTransparency;
  const veil = useMemo(() => buildFrostVeil(edge, dark, liveBlur), [edge, dark, liveBlur]);
  const containerStyle = useAnimatedStyle(() => ({ height: Math.max(0, endVal.value) }));

  if (safeEnd <= 0) return null;

  const base = backdrop !== "clean" ? backdropBaseColor(backdrop, dark, colors.canvas) : colors.canvas;
  const veilColors = veil.alphas.map((alpha) => tint(base, alpha)) as [string, string, ...string[]];
  const veilLocations = veil.locations as [number, number, ...number[]];
  const blurTint: BlurTint = dark ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight";

  return (
    <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, right: 0, overflow: "hidden", ...(top ? { top: 0 } : { bottom: 0 }) }, containerStyle]}>
      {liveBlur &&
        FROST_INTENSITIES.map((intensity, index) => (
          <FrostBandSlice
            key={index}
            index={index}
            intensity={intensity}
            top={top}
            blurTint={blurTint}
            wholeVal={wholeVal}
            endVal={endVal}
          />
        ))}
      <LinearGradient colors={veilColors} locations={veilLocations} style={StyleSheet.absoluteFill} />
    </Animated.View>
  );
}
