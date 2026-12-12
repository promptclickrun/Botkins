// Cabin Light runs only while startup needs a cover. Never wait for the glint to arrive.
import { useEffect, useRef, useState } from "react";
import { Animated, Image, StyleSheet, View, useWindowDimensions } from "react-native";
import { LAUNCH_FADE_MS, SPLASH_BACKGROUND } from "@/state/launch";
import { useMotion } from "./useMotion";
import { useReducedMotion } from "./BotAvatar";
import { T } from "./Text";
import { useTheme } from "./theme";

// Equal-distance samples of the dotted paths in the two illustrations, in image coordinates.
const phone = {
  aspect: 626 / 1357,
  x: [.0799, .1367, .1936, .2497, .3042, .3559, .4043, .4496, .493, .5372, .5864, .6422, .6965],
  y: [.8416, .8429, .8415, .8372, .8296, .8186, .8048, .7889, .7719, .7553, .7422, .7383, .7458],
};
const landscape = {
  aspect: 1672 / 941,
  x: [.2189, .2688, .3238, .3789, .434, .4891, .5437, .5966, .6476, .6976, .7482, .8019, .8541],
  y: [.8183, .7777, .778, .7849, .7881, .7868, .7722, .7445, .7076, .666, .6272, .6065, .6334],
};
const inputRange = phone.x.map((_, index) => index / (phone.x.length - 1));

export function LaunchCover({ holding, status, onLayout, onGone }: {
  /** False once the app can be shown: the cover fades and then calls `onGone`. */
  holding: boolean;
  /** The optional status below the wordmark. */
  status?: string;
  /** The cover is on screen: the native splash may go. */
  onLayout?: () => void;
  onGone: () => void;
}) {
  const { dark } = useTheme();
  const { width, height } = useWindowDimensions();
  const wide = width >= height;
  const scene = wide ? landscape : phone;
  const artWidth = Math.max(width, height * scene.aspect);
  const artHeight = artWidth / scene.aspect;
  const left = (width - artWidth) * (wide ? .83 : .5);
  const top = (height - artHeight) * (wide ? .5 : .78);
  const fontSize = Math.min(76, width * .137, height * .1);
  const image = wide ? (dark ? require("../../assets/cove/cabin-wide-night.jpg") : require("../../assets/cove/cabin-wide-day.jpg"))
    : (dark ? require("../../assets/cove/cabin-phone-night.jpg") : require("../../assets/cove/cabin-phone-day.jpg"));
  const ink = dark ? "#fff6e0" : "#10273b";
  const moving = useMotion(holding);
  const travel = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!moving) return;
    travel.setValue(0);
    const trip = Animated.timing(travel, { toValue: 1, duration: 1900, useNativeDriver: true, isInteraction: false });
    trip.start();
    return () => trip.stop();
  }, [moving, travel]);
  const reduced = useReducedMotion();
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
      style={[StyleSheet.absoluteFill, { backgroundColor: dark ? "#142a40" : SPLASH_BACKGROUND, alignItems: "center", overflow: "hidden", opacity, zIndex: 100 }]}
    >
      <Image source={image} style={{ position: "absolute", left, top, width: artWidth, height: artHeight }} fadeDuration={0} accessibilityIgnoresInvertColors />
      {moving && <Animated.View style={{
        position: "absolute", left: left - 9, top: top - 9, width: 18, height: 18, borderRadius: 9,
        backgroundColor: "#fffbd4", borderWidth: 5, borderColor: "#ffbd5299",
        transform: [
          { translateX: travel.interpolate({ inputRange, outputRange: scene.x.map(v => v * artWidth) }) },
          { translateY: travel.interpolate({ inputRange, outputRange: scene.y.map(v => v * artHeight) }) },
        ],
      }} />}
      <View style={{ position: "absolute", top: wide ? "20%" : "29%", alignItems: "center", gap: 8, maxWidth: "90%" }}>
        <T weight="600" style={{ color: ink, fontSize, lineHeight: fontSize * 1.16, letterSpacing: -2 }}>Botkins</T>
        <Animated.View style={{ opacity: words }}>
          <T variant="footnote" center numberOfLines={1} style={{ color: ink }}>
            {line ?? " "}
          </T>
        </Animated.View>
      </View>
    </Animated.View>
  );
}
