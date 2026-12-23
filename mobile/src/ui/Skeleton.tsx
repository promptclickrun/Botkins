// Placeholder rows shaped like the list about to replace them, for a chip or filter press whose
// results take a moment. The rows match the real ones (avatar, title, one or two lines), so when
// the list lands nothing moves.
//
// One light for the whole block, the way goodui's Skeleton does it, but kept to the battery rule
// (Design rule 9): the placeholders are drawn once, still, and a copy of them is the mask over a
// single soft band. The band is a native `Animated` value stepped on timers (shimmerSteps.ts:
// 12 steps a sweep, then a rest with no updates), so there is no frame loop and no React render
// per step. It runs only while useFaceMotion says so (Animations on, in view, the app in front). With Reduce Motion,
// the placeholders stay still: no band and no pulse.
import MaskedViewClass from "@react-native-masked-view/masked-view";
import { type ComponentType, type ReactElement, useEffect, useId, useRef, useState } from "react";
import { Animated, StyleSheet, useAnimatedValue, View, type StyleProp, type ViewInstance, type ViewProps, type ViewStyle } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { usePrefs } from "@/state/prefs";
import { useFaceMotion } from "./faceMotion";
import { LOADING_GRID_DELAY_MS } from "./LoadingGrid";
import { startShimmerSteps } from "./shimmerSteps";
import { space, tint, useTheme } from "./theme";
import { useLoopLedger } from "./useMotion";

const MaskedView = MaskedViewClass as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;

/** The band's width, in points. */
const BAND = 140;

export type SkeletonProps = {
  /** How many rows to draw. Draw as many as the list will show, where that is known. */
  rows?: number;
  /** The real rows' avatar size in points, or 0 for none. Default 48. */
  avatar?: number;
  /** Round avatar (a bot's face) or a rounded square (an icon tile). Default round. */
  shape?: "round" | "tile";
  /** Text lines under the title: 1 or 2. Default 1. */
  lines?: 1 | 2;
  /** The real rows' height in points. Default 72 (the chat list's). */
  rowHeight?: number;
  /** Space between the row's edge and its content, as in the real rows. Default 0. */
  inset?: number;
  /** Milliseconds before showing. Default 120, so a fast switch shows nothing. 0 shows at once. */
  delay?: number;
  /** The screen reader's name for the region. Default "Loading". */
  label?: string;
  style?: StyleProp<ViewStyle>;
};

// Title and line widths, varied by row so the block does not read as a pattern.
const TITLE = ["58%", "44%", "66%", "50%", "38%", "62%"] as const;
const LINE = ["86%", "72%", "90%", "64%", "80%", "70%"] as const;

function Bones({ rows, avatar, shape, lines, rowHeight, inset, color }: Required<Pick<SkeletonProps, "rows" | "avatar" | "shape" | "lines" | "rowHeight" | "inset">> & { color: string }) {
  const bar = (width: string, height: number) => (
    <View style={{ width: width as `${number}%`, height, borderRadius: height / 2, backgroundColor: color }} />
  );
  return (
    <View>
      {Array.from({ length: rows }, (_, i) => (
        <View key={i} style={{ minHeight: rowHeight, paddingHorizontal: inset, flexDirection: "row", alignItems: "center", gap: space.md }}>
          {avatar > 0 && <View style={{ width: avatar, height: avatar, borderRadius: shape === "round" ? avatar / 2 : Math.round(avatar * 0.28), backgroundColor: color }} />}
          <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
            {bar(TITLE[i % TITLE.length], 12)}
            {bar(LINE[i % LINE.length], 10)}
            {lines === 2 && bar("40%", 10)}
          </View>
        </View>
      ))}
    </View>
  );
}

export function Skeleton({
  rows = 5,
  avatar = 48,
  shape = "round",
  lines = 1,
  rowHeight = 72,
  inset = 0,
  delay = LOADING_GRID_DELAY_MS,
  label = "Loading",
  style,
}: SkeletonProps) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const [shown, setShown] = useState(delay <= 0);
  // Settings › Appearance › Animations, Reduce Motion, the app in front and in view (faceMotion.tsx).
  const frame = useRef<ViewInstance>(null);
  const moving = useFaceMotion(frame, shown);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const progress = useAnimatedValue(0, { useNativeDriver: true });
  const gradient = "skeleton-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const running = moving && size.width > 0;
  useLoopLedger("Skeleton", running, "steps");

  useEffect(() => {
    if (delay <= 0) {
      setShown(true);
      return;
    }
    setShown(false);
    const timer = setTimeout(() => setShown(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);

  useEffect(() => {
    progress.setValue(0);
    if (!running) return;
    return startShimmerSteps(progress);
  }, [running, progress]);

  if (!shown) return null;

  // Over a glass backdrop the page has no solid color, so the placeholders take a little ink.
  const bone = hasBackdrop ? tint(colors.ink, dark ? 0.14 : 0.08) : colors.sunken;
  const light = dark ? colors.lineStrong : colors.raised;
  const layout = { rows, avatar, shape, lines, rowHeight, inset };
  // The band crosses the block diagonally: rows lower down are reached a little later.
  const travel = size.width + size.height * 0.35 + BAND;
  const sweep = progress.interpolate({ inputRange: [0, 1], outputRange: [-BAND, travel - BAND] });

  return (
    <View
      ref={frame}
      collapsable={false}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      style={style}
    >
      <View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          if (width !== size.width || height !== size.height) setSize({ width, height });
        }}
      >
        <Bones {...layout} color={bone} />
        {running && (
          <MaskedView pointerEvents="none" style={StyleSheet.absoluteFill} maskElement={<Bones {...layout} color="#000" />}>
            <Animated.View style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: BAND, transform: [{ translateX: sweep }] }}>
              <Svg width={BAND} height="100%">
                <Defs>
                  <LinearGradient id={gradient} x1="0" y1="0" x2="1" y2="0.35">
                    <Stop offset="0" stopColor={light} stopOpacity={0} />
                    <Stop offset="0.5" stopColor={light} stopOpacity={dark ? 0.55 : 0.85} />
                    <Stop offset="1" stopColor={light} stopOpacity={0} />
                  </LinearGradient>
                </Defs>
                <Rect x={0} y={0} width={BAND} height="100%" fill={`url(#${gradient})`} />
              </Svg>
            </Animated.View>
          </MaskedView>
        )}
      </View>
    </View>
  );
}
