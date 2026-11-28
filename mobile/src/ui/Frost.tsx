// The frost under what floats over a page: the content blurs as it passes under the clock or a
// floating bar, whole at the screen's edge and easing off to nothing. There is no panel and no
// line: the blur itself fades, through a mask, and a little of the page's own color deepens it
// toward the edge so it holds on every theme and backdrop. Moving it (`shift`) costs nothing: it is
// one layer, slid toward its edge.
import MaskedViewClass from "@react-native-masked-view/masked-view";
import { BlurView } from "expo-blur";
import { LinearGradient } from "expo-linear-gradient";
import { type ComponentType, type ReactElement, type ReactNode, useEffect } from "react";
import { Animated, Easing, StyleSheet, useAnimatedValue, type ViewProps } from "react-native";
import { usePrefs } from "@/state/prefs";
import { backdropBaseColor } from "./backdrops";
import { tint, useTheme } from "./theme";

const MaskedView = MaskedViewClass as unknown as ComponentType<ViewProps & { maskElement: ReactElement; children?: ReactNode }>;

/** How the frost eases off between where it is whole and where it is gone: (how far along, how much is left). */
const EASE = [
  [0, 1],
  [0.3, 0.72],
  [0.62, 0.34],
  [0.84, 0.1],
  [1, 0],
] as const;

export type FrostProps = {
  edge: "top" | "bottom";
  /** Whole from the screen's edge to this many points in. */
  whole: number;
  /** Gone this many points in. */
  end: number;
  /** How far the frost has moved toward its edge, in points: what it sits behind has got shorter. */
  shift?: number;
  /** How long a change of `shift` takes (ms). */
  shiftMs?: number;
};

export function Frost({ edge, whole, end, shift = 0, shiftMs = 240 }: FrostProps) {
  const { colors, dark } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  // React Native's own Animated, on the native driver: one slide, no layout work (Design rule 9).
  const moved = useAnimatedValue(shift);
  useEffect(() => {
    const run = Animated.timing(moved, { toValue: shift, duration: shiftMs, easing: Easing.out(Easing.cubic), useNativeDriver: true });
    run.start();
    return () => run.stop();
  }, [shift, shiftMs, moved]);
  const top = edge === "top";
  const slide = { transform: [{ translateY: top ? Animated.multiply(moved, -1) : moved }] };
  if (end <= 0) return null;
  const from = Math.max(0, Math.min(whole, end)) / end;
  // The mask: opaque where the frost is whole, then easing to clear. Read from the screen's edge inward.
  const stops = [0, ...EASE.map(([along]) => from + (1 - from) * along)];
  const alphas = [1, ...EASE.map(([, left]) => left)];
  const mask = alphas.map((alpha) => "rgba(0,0,0," + alpha + ")");
  const base = backdrop !== "clean" ? backdropBaseColor(backdrop, dark, colors.canvas) : colors.canvas;
  // A little of the page's own color, most at the edge: the clock and the buttons stay readable over any chat.
  const deep = [tint(base, dark ? 0.55 : 0.6), tint(base, dark ? 0.28 : 0.32), tint(base, 0)];
  const order = <T,>(list: T[]) => (top ? list : [...list].reverse());
  const places = (list: number[]) => (top ? list : [...list].reverse().map((at) => 1 - at));
  return (
    <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, right: 0, height: end, ...(top ? { top: 0 } : { bottom: 0 }) }, slide]}>
      <MaskedView
        style={StyleSheet.absoluteFill}
        maskElement={<LinearGradient colors={order(mask) as [string, string, ...string[]]} locations={places(stops) as [number, number, ...number[]]} style={StyleSheet.absoluteFill} />}
      >
        <BlurView tint={dark ? "dark" : "light"} intensity={dark ? 38 : 46} style={StyleSheet.absoluteFill} />
        <LinearGradient colors={order(deep) as [string, string, string]} locations={places([0, from, 1]) as [number, number, number]} style={StyleSheet.absoluteFill} />
      </MaskedView>
    </Animated.View>
  );
}
