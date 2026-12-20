// A soft band of ink that sweeps across a muted line while the bot is on it, the way T3 Code marks
// the live row of a turn (ShimmeringWorkContent in apps/mobile/src/features/threads/thread-work-log.tsx).
//
// The line is drawn twice: `children` (muted) and `lit` (in ink) inside a window with soft edges
// (a gradient mask) that slides across with a native transform, while the copy inside slides back
// the same distance so it stays over the first. In a chat the dots, arc and labels share a
// native pass. An active label outside a chat owns its pass only while it can be seen.
import MaskedViewClass from "@react-native-masked-view/masked-view";
import { type ComponentType, type ReactElement, type ReactNode, useContext, useId, useMemo, useState } from "react";
import { Animated, StyleSheet, View, type ViewProps, type ViewStyle } from "react-native";
import { ChatPhase, useNativePass } from "./chatMotion";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

// The package's types build its class from React Native's old `NativeMethods` mixin, which React
// Native 0.88's types no longer fit. Its props are these. (It ships natively already: expo-router
// depends on it, and SDK 58 links a dependency's native code too.)
const MaskedView = MaskedViewClass as unknown as ComponentType<ViewProps & { maskElement: ReactElement }>;

/** The band's width, in points. */
const BAND = 72;

/**
 * `on`: the bot is on this line now. `children`: the line, drawn muted. `lit`: the same line in
 * ink, laid out exactly as `children`. Off, only `children` is drawn.
 */
type Props = { on: boolean; children: ReactNode; lit: ReactNode; style?: ViewStyle };

export function Shimmer(props: Props) {
  const shared = useContext(ChatPhase);
  if (!props.on) return <View style={props.style}>{props.children}</View>;
  return shared === undefined ? <Standalone {...props} /> : <Band {...props} progress={shared} />;
}

function Standalone(props: Props) {
  const progress = useNativePass(props.on, "Shimmer");
  return <Band {...props} progress={progress} />;
}

function Band({ children, lit, style, progress }: Props & { progress: Animated.Value | null }) {
  const [room, setRoom] = useState(0);
  const [width, setWidth] = useState(0);
  const mask = "shimmer-" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  // Streaming new text should leave the native graph intact at the same width.
  const motion = useMemo(() => progress && width > 0 ? {
    sweep: progress.interpolate({ inputRange: [0, 1], outputRange: [-BAND, width] }),
    back: progress.interpolate({ inputRange: [0, 1], outputRange: [BAND, -width] }),
  } : null, [progress, width]);
  if (!progress) return <View style={style}>{lit}</View>;
  return (
    <View style={[{ overflow: "hidden", minWidth: 0 }, style]} onLayout={(event) => setRoom(event.nativeEvent.layout.width)}>
      <View style={{ alignSelf: "flex-start", maxWidth: "100%" }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        {children}
      </View>
      {motion && room > 0 && (
        <Animated.View
          pointerEvents="none"
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: BAND, overflow: "hidden", transform: [{ translateX: motion.sweep }] }}
        >
          <MaskedView
            style={StyleSheet.absoluteFill}
            maskElement={
              <Svg width="100%" height="100%">
                <Defs>
                  <LinearGradient id={mask} x1="0%" x2="100%" y1="0%" y2="0%">
                    <Stop offset="0" stopColor="white" stopOpacity={0} />
                    <Stop offset="0.15" stopColor="white" stopOpacity={0.12} />
                    <Stop offset="0.35" stopColor="white" stopOpacity={0.55} />
                    <Stop offset="0.5" stopColor="white" stopOpacity={1} />
                    <Stop offset="0.65" stopColor="white" stopOpacity={0.55} />
                    <Stop offset="0.85" stopColor="white" stopOpacity={0.12} />
                    <Stop offset="1" stopColor="white" stopOpacity={0} />
                  </LinearGradient>
                </Defs>
                <Rect width="100%" height="100%" fill={`url(#${mask})`} />
              </Svg>
            }
          >
            <Animated.View style={{ width: room, transform: [{ translateX: motion.back }] }}>
              <View style={{ alignSelf: "flex-start", maxWidth: "100%" }}>{lit}</View>
            </Animated.View>
          </MaskedView>
        </Animated.View>
      )}
    </View>
  );
}
