// Progressive glass frost under floating header and footer chrome: content blurs smoothly as it
// approaches the screen edge, with blur radius increasing from imperceptible at `end` to deep
// frosted glass at the edge. On iOS (when Reduce Transparency is off), overlapping unmasked
// sibling BlurViews compound real live UIVisualEffectView backdrop blur without a CALayer.mask
// (which would disable UIVisualEffectView compositing). A light eased canvas mist keeps the
// status bar and floating controls crisp on every theme and backdrop without washing out the blur.
// Moving it (`shift`) costs nothing: it is one Animated container slid toward its edge.
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { useEffect, useMemo } from "react";
import { Animated, Easing, Platform, StyleSheet, useAnimatedValue } from "react-native";
import { usePrefs } from "@/state/prefs";
import { backdropBaseColor } from "./backdrops";
import { buildFrostBands, buildFrostVeil } from "./frostBands";
import { useReduceTransparency } from "./Glass";
import { tint, useTheme } from "./theme";

export type FrostProps = {
  edge: "top" | "bottom";
  /** Strong blur reaches from the screen's edge to this many points in. */
  whole: number;
  /** Progressive blur begins and ends this many points in from the screen's edge. */
  end: number;
  /** How far the frost has moved toward its edge, in points: what it sits behind has got shorter. */
  shift?: number;
  /** How long a change of `shift` takes (ms). */
  shiftMs?: number;
};

export function Frost({ edge, whole, end, shift = 0, shiftMs = 240 }: FrostProps) {
  const { colors, dark } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const reduceTransparency = useReduceTransparency();
  // React Native's own Animated, on the native driver: one slide, no layout work (Design rule 9).
  const moved = useAnimatedValue(shift);
  useEffect(() => {
    const run = Animated.timing(moved, { toValue: shift, duration: shiftMs, easing: Easing.out(Easing.cubic), useNativeDriver: true });
    run.start();
    return () => run.stop();
  }, [shift, shiftMs, moved]);

  const top = edge === "top";
  const liveBlur = Platform.OS === "ios" && !reduceTransparency;
  const bands = useMemo(() => (liveBlur ? buildFrostBands(whole, end) : []), [liveBlur, whole, end]);
  const veil = useMemo(() => buildFrostVeil(edge, dark, liveBlur), [edge, dark, liveBlur]);

  if (end <= 0) return null;

  const slide = { transform: [{ translateY: top ? Animated.multiply(moved, -1) : moved }] };
  const base = backdrop !== "clean" ? backdropBaseColor(backdrop, dark, colors.canvas) : colors.canvas;
  const veilColors = veil.alphas.map((alpha) => tint(base, alpha)) as [string, string, ...string[]];
  const veilLocations = veil.locations as [number, number, ...number[]];
  const blurTint = dark ? "systemUltraThinMaterialDark" : "systemUltraThinMaterialLight";

  return (
    <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, right: 0, height: end, ...(top ? { top: 0 } : { bottom: 0 }) }, slide]}>
      {bands.map((band) => (
        <BlurView
          key={band.height}
          tint={blurTint}
          intensity={band.intensity}
          style={{ position: "absolute", left: 0, right: 0, height: band.height, ...(top ? { top: 0 } : { bottom: 0 }) }}
        />
      ))}
      <LinearGradient colors={veilColors} locations={veilLocations} style={StyleSheet.absoluteFill} />
    </Animated.View>
  );
}
