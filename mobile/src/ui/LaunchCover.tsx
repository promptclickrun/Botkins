// The launch screen. The native splash is the pink face alone; this draws the same face in the same
// place, then the other two come up below it. Never wait for them to arrive.
import { useEffect, useRef, useState } from "react";
import { Animated, Image, StyleSheet, View, useWindowDimensions } from "react-native";
import Svg, { Ellipse, Path } from "react-native-svg";
import { LAUNCH_FADE_MS, SPLASH_BACKGROUND, SPLASH_BACKGROUND_DARK, SPLASH_IMAGE_WIDTH } from "@/state/launch";
import { CREW_BANDS, CREW_COLORS, CREW_EYE_DROP, crewHead, crewUnit } from "../../../desktop/src/shared/crew";
import { useMotion } from "./useMotion";
import { useReducedMotion } from "./BotAvatar";
import { T } from "./Text";
import { useTheme } from "./theme";

export function LaunchCover({ holding, status, onLayout, onGone }: {
  /** False once the app can be shown: the cover fades and then calls `onGone`. */
  holding: boolean;
  /** The optional status below the name. */
  status?: string;
  /** The cover is on screen: the native splash may go. */
  onLayout?: () => void;
  onGone: () => void;
}) {
  const { dark } = useTheme();
  const { width, height } = useWindowDimensions();
  const colors = CREW_COLORS[dark ? "dark" : "light"];
  const unit = crewUnit(width, height);
  const fontSize = Math.min(64, width * 0.13, height * 0.1);
  const moving = useMotion(holding);
  const reduced = useReducedMotion();
  const rises = useRef(CREW_BANDS.map(() => new Animated.Value(0))).current;
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    if (!moving) {
      for (const rise of rises) rise.setValue(1);
      return;
    }
    started.current = true;
    for (const rise of rises) rise.setValue(0);
    Animated.stagger(110, rises.map((rise) => Animated.spring(rise, { toValue: 1, speed: 13, bounciness: 9, useNativeDriver: true, isInteraction: false }))).start();
  }, [moving, rises]);
  useEffect(() => () => rises.forEach((rise) => rise.stopAnimation()), [rises]);
  const opacity = useRef(new Animated.Value(1)).current;
  const words = useRef(new Animated.Value(0)).current;
  const [line, setLine] = useState(status);
  // The status line fades in once and changes in place: no shimmer, no spinner.
  useEffect(() => {
    if (status) setLine(status);
    const run = Animated.timing(words, { toValue: status ? 1 : 0, duration: reduced ? 0 : 240, useNativeDriver: true });
    run.start();
    return () => run.stop();
  }, [status, reduced, words]);
  useEffect(() => {
    if (holding) return;
    const run = Animated.timing(opacity, { toValue: 0, duration: reduced ? 0 : LAUNCH_FADE_MS, useNativeDriver: true });
    run.start(({ finished }) => finished && onGone());
    return () => run.stop();
  }, [holding, reduced, opacity, onGone]);
  return (
    <Animated.View
      pointerEvents={holding ? "auto" : "none"}
      onLayout={onLayout}
      accessibilityLabel={line ?? "Botkins"}
      accessibilityLiveRegion="polite"
      style={[StyleSheet.absoluteFill, { backgroundColor: dark ? SPLASH_BACKGROUND_DARK : SPLASH_BACKGROUND, alignItems: "center", overflow: "hidden", opacity, zIndex: 100 }]}
    >
      <Image
        source={dark ? require("../../assets/images/splash-dark.png") : require("../../assets/images/splash.png")}
        style={{ position: "absolute", left: (width - SPLASH_IMAGE_WIDTH) / 2, top: (height - SPLASH_IMAGE_WIDTH) / 2, width: SPLASH_IMAGE_WIDTH, height: SPLASH_IMAGE_WIDTH }}
        fadeDuration={0}
        accessibilityIgnoresInvertColors
      />
      {CREW_BANDS.map((band, index) => {
        const tall = band.rise * unit;
        const below = height * (1 - band.y);
        const eyes = band.rise - CREW_EYE_DROP;
        return (
          <Animated.View
            key={band.color}
            style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: below + tall, transform: [{ translateY: rises[index].interpolate({ inputRange: [0, 1], outputRange: [below + tall, 0] }) }] }}
          >
            {/* It reaches past the bottom, so a bounce never shows the page under it. */}
            <View style={{ position: "absolute", left: 0, right: 0, top: tall - 1, bottom: -80, backgroundColor: colors[band.color] }} />
            <Svg
              width={band.half * 2 * unit}
              height={(band.rise + 40) * unit}
              viewBox={`0 0 ${band.half * 2} ${band.rise + 40}`}
              style={{ position: "absolute", top: 0, left: width * band.x - band.half * unit }}
            >
              <Path d={crewHead(band)} fill={colors[band.color]} />
              {[-1, 1].map((side) => <Ellipse key={side} cx={band.half + (side * band.gap) / 2} cy={eyes} rx={band.eye / 2} ry={band.eye} fill={colors[`${band.color}Ink`]} />)}
            </Svg>
          </Animated.View>
        );
      })}
      <Animated.View style={{ position: "absolute", top: height > width ? "24%" : "9%", alignItems: "center", gap: 4, maxWidth: "90%", opacity: rises[0].interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolate: "clamp" }) }}>
        <T weight="700" style={{ color: colors.ink, fontSize, lineHeight: fontSize * 1.16, letterSpacing: -2 }}>Botkins</T>
        <Animated.View style={{ opacity: words }}>
          <T variant="footnote" center numberOfLines={1} style={{ color: colors.ink }}>
            {line ?? " "}
          </T>
        </Animated.View>
      </Animated.View>
    </Animated.View>
  );
}
