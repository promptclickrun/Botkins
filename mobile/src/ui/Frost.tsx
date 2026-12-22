// Glass frost under floating header and footer chrome: content softens as it approaches the
// screen edge. On iOS with Reduce Transparency off and a backdrop other than Clean, one live
// systemUltraThinMaterial BlurView per edge sits under an eased canvas veil that feathers its
// inner edge and keeps the status bar and floating controls crisp. On the Clean backdrop (a solid
// surface) and everywhere live blur is off, the veil alone does the work and no blur view mounts,
// so a chat no longer re-blurs a streaming list through stacked UIVisualEffectViews.
//
// The blur stays mounted while `(whole, end)` transition on the UI thread, so adapting between
// expanded and collapsed chrome never flickers or remounts the native view.
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { useContext, useEffect, useMemo, useRef } from "react";
import { Platform, StyleSheet } from "react-native";
import Animated, { Easing, type SharedValue, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import { usePrefs } from "@/state/prefs";
import { backdropBaseColor } from "./backdrops";
import { buildFrostVeil, FROST_INTENSITY, frostBlurCount, frostBlurHeight } from "./frostBands";
import { useReduceTransparency } from "./Glass";
import { ChatAccent, tint, useTheme } from "./theme";

export type FrostProps = {
  edge: "top" | "bottom";
  /** Strong blur reaches from the screen's edge to this many points in. */
  whole: number;
  /** Progressive blur begins and ends this many points in from the screen's edge. */
  end: number;
  /** Transition duration (ms) when `whole` or `end` changes dynamically. */
  duration?: number;
  /** Use the canvas gradient alone beneath a header that already draws glass. */
  veilOnly?: boolean;
};

type BlurTint = "systemUltraThinMaterialDark" | "systemUltraThinMaterialLight";

function FrostBlur({
  top,
  blurTint,
  wholeVal,
  endVal,
}: {
  top: boolean;
  blurTint: BlurTint;
  wholeVal: SharedValue<number>;
  endVal: SharedValue<number>;
}) {
  const style = useAnimatedStyle(() => ({
    height: frostBlurHeight(wholeVal.value, endVal.value),
  }));
  return (
    <Animated.View
      style={[{ position: "absolute", left: 0, right: 0, overflow: "hidden", ...(top ? { top: 0 } : { bottom: 0 }) }, style]}
    >
      <BlurView tint={blurTint} intensity={FROST_INTENSITY} style={StyleSheet.absoluteFill} />
    </Animated.View>
  );
}

export function Frost({ edge, whole, end, duration = 180, veilOnly }: FrostProps) {
  const { colors, dark } = useTheme();
  const chat = useContext(ChatAccent);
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
  const liveBlur = frostBlurCount({ ios: Platform.OS === "ios", reduceTransparency, backdrop, veilOnly }) > 0;
  const veil = useMemo(() => buildFrostVeil(edge, dark, liveBlur), [edge, dark, liveBlur]);
  const containerStyle = useAnimatedStyle(() => ({ height: Math.max(0, endVal.value) }));

  if (safeEnd <= 0) return null;

  const base = backdrop !== "clean" ? backdropBaseColor(backdrop, dark, colors.canvas) : (top && chat?.top) || colors.canvas;
  const veilColors = veil.alphas.map((alpha) => tint(base, alpha)) as [string, string, ...string[]];
  const veilLocations = veil.locations as [number, number, ...number[]];
  const blurTint: BlurTint = dark ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight";

  return (
    <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, right: 0, overflow: "hidden", ...(top ? { top: 0 } : { bottom: 0 }) }, containerStyle]}>
      {liveBlur && <FrostBlur top={top} blurTint={blurTint} wholeVal={wholeVal} endVal={endVal} />}
      <LinearGradient colors={veilColors} locations={veilLocations} style={StyleSheet.absoluteFill} />
    </Animated.View>
  );
}
